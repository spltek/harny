// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import { createKeyboard, type Keyboard, type KeyboardDeps, type Overlay } from "./keyboard";

const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)";
const WIN = "Mozilla/5.0 (Windows NT 10.0; Win64; x64)";

function ua(value: string): void {
  Object.defineProperty(window.navigator, "userAgent", { value, configurable: true });
}

interface Rig {
  kb: Keyboard;
  find: { focusOrOpen: ReturnType<typeof vi.fn>; isOpen: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> };
  clip: {
    ownsSelection: ReturnType<typeof vi.fn>;
    copyable: ReturnType<typeof vi.fn>;
    copyText: ReturnType<typeof vi.fn>;
    isMenuOpen: ReturnType<typeof vi.fn>;
    hideMenu: ReturnType<typeof vi.fn>;
  };
  slash: { visible: ReturnType<typeof vi.fn> };
  post: ReturnType<typeof vi.fn>;
  /** How the three listeners were installed, in order: `capture` is the chord listener's phase. */
  installed: { capture: boolean }[];
  /** Press a key: the listeners run in the order they were installed, and a listener that stops the
   *  event keeps the rest from seeing it (what the window does for an event fired on the page). */
  press(init: KeyboardEventInit, target?: EventTarget): KeyboardEvent;
}

function setup(over: Partial<{ overlays: Overlay[]; open: boolean; detached: boolean; disabled: boolean }> = {}): Rig {
  const find = { focusOrOpen: vi.fn(), isOpen: vi.fn(() => false), close: vi.fn() };
  const clip = {
    ownsSelection: vi.fn(() => false),
    copyable: vi.fn(() => ({ text: "", range: null })),
    copyText: vi.fn(() => Promise.resolve(true)),
    isMenuOpen: vi.fn(() => false),
    hideMenu: vi.fn(),
  };
  const slash = { visible: vi.fn(() => false) };
  const post = vi.fn();
  const button = document.createElement("button");
  button.disabled = over.disabled === true;
  if (over.detached !== true) document.body.appendChild(button);
  const overlays = over.overlays ?? [{ visible: () => over.open === true, close: vi.fn() }];

  const handlers: { handler: (e: KeyboardEvent) => void; capture: boolean }[] = [];
  const installed: { capture: boolean }[] = [];
  const onKeydown = (handler: (e: KeyboardEvent) => void, capture = false) => {
    handlers.push({ handler, capture });
    installed.push({ capture });
  };
  const deps = {
    overlays,
    find,
    clipboard: clip,
    slash,
    abort: { button, post },
    onKeydown,
  } as unknown as KeyboardDeps;
  const kb = createKeyboard(deps);

  return {
    kb,
    find,
    clip,
    slash,
    post,
    installed,
    press(init, target = document.body) {
      const e = new KeyboardEvent("keydown", { cancelable: true, bubbles: true, ...init });
      Object.defineProperty(e, "target", { value: target, configurable: true });
      const stop = vi.spyOn(e, "stopPropagation");
      const stopNow = vi.spyOn(e, "stopImmediatePropagation");
      for (const { handler } of handlers) {
        handler(e);
        if (stop.mock.calls.length > 0 || stopNow.mock.calls.length > 0) break;
      }
      return e;
    },
  };
}

beforeEach(() => {
  ua(MAC);
  document.body.innerHTML = "";
});

describe("which surfaces count as an overlay", () => {
  it("says nothing is up when no surface is", () => {
    const { kb } = setup({ open: false });
    expect(kb.isOverlayVisible()).toBe(false);
  });

  it("counts ANY single surface as up", () => {
    const { kb } = setup({ open: true });
    expect(kb.isOverlayVisible()).toBe(true);
  });

  it("counts a surface that closes itself on Esc as up all the same", () => {
    const { kb } = setup({ overlays: [{ visible: () => true }] });
    expect(kb.isOverlayVisible()).toBe(true);
  });

  it("counts ONE open surface among closed ones as up", () => {
    const { kb } = setup({ overlays: [{ visible: () => false }, { visible: () => true }] });
    expect(kb.isOverlayVisible()).toBe(true);
  });

  it("asks the surfaces live, every time (an overlay opens after the matrix was built)", () => {
    let up = false;
    const { kb } = setup({ overlays: [{ visible: () => up }] });
    expect(kb.isOverlayVisible()).toBe(false);
    up = true;
    expect(kb.isOverlayVisible()).toBe(true);
  });
});

describe("the listeners it installs", () => {
  it("installs three: the chord one in the CAPTURE phase, then Stop, then the overlay dispatcher", () => {
    const { installed } = setup();
    expect(installed).toEqual([{ capture: true }, { capture: false }, { capture: false }]);
  });
});

describe("the two chords the webview owns", () => {
  it("⌘F brings the reader TO the find field and keeps the chord from the host", () => {
    const { find, press } = setup();
    const e = press({ key: "f", metaKey: true });
    expect(find.focusOrOpen).toHaveBeenCalledTimes(1);
    expect(e.defaultPrevented).toBe(true);
    expect(e.stopPropagation).toHaveBeenCalled();
    expect(e.stopImmediatePropagation).toHaveBeenCalled();
  });

  it("takes the capital F too (shift is not part of the chord)", () => {
    const { find, press } = setup();
    press({ key: "F", metaKey: true });
    expect(find.focusOrOpen).toHaveBeenCalledTimes(1);
  });

  it("leaves ⌘⇧F and ⌘⌥F to the browser", () => {
    const { find, press } = setup();
    press({ key: "f", metaKey: true, shiftKey: true });
    press({ key: "f", metaKey: true, altKey: true });
    expect(find.focusOrOpen).not.toHaveBeenCalled();
  });

  it("is Ctrl+F off macOS — and ⌘F is not the chord there", () => {
    ua(WIN);
    const { find, press } = setup();
    press({ key: "f", metaKey: true });
    expect(find.focusOrOpen).not.toHaveBeenCalled();
    press({ key: "f", ctrlKey: true });
    expect(find.focusOrOpen).toHaveBeenCalledTimes(1);
  });

  it("is ⌘F on macOS — Ctrl+F is not", () => {
    const { find, press } = setup();
    press({ key: "f", ctrlKey: true });
    expect(find.focusOrOpen).not.toHaveBeenCalled();
  });

  it("⌘C copies what the transcript has selected, and keeps the chord from the host", () => {
    const { clip, press } = setup();
    const range = document.createRange();
    clip.copyable.mockReturnValue({ text: "prose", range });
    const e = press({ key: "c", metaKey: true });
    expect(clip.copyText).toHaveBeenCalledWith("prose", range);
    expect(e.defaultPrevented).toBe(true);
    expect(e.stopPropagation).toHaveBeenCalled();
    expect(e.stopImmediatePropagation).toHaveBeenCalled();
  });

  it("asks for a REMEMBERED selection only while nothing is over the transcript", () => {
    const down = setup({ open: false });
    down.clip.copyable.mockReturnValue({ text: "prose", range: null });
    down.press({ key: "c", metaKey: true });
    expect(down.clip.copyable).toHaveBeenLastCalledWith(true);

    const up = setup({ open: true });
    up.clip.copyable.mockReturnValue({ text: "prose", range: null });
    up.press({ key: "c", metaKey: true });
    expect(up.clip.copyable).toHaveBeenLastCalledWith(false);
  });

  it("does not prevent a copy that has nothing to copy as a gesture of its own", () => {
    const { clip, press } = setup();
    clip.copyable.mockReturnValue({ text: "", range: null });
    const e = press({ key: "c", metaKey: true });
    expect(clip.copyText).not.toHaveBeenCalled();
    expect(e.defaultPrevented).toBe(false);
    expect(e.stopPropagation).not.toHaveBeenCalled();
  });

  it("leaves a control's OWN selection to the control", () => {
    const { clip, press } = setup();
    const ta = document.createElement("textarea");
    document.body.appendChild(ta);
    clip.ownsSelection.mockReturnValue(true);
    clip.copyable.mockReturnValue({ text: "prose", range: null });
    press({ key: "c", metaKey: true }, ta);
    expect(clip.ownsSelection).toHaveBeenCalledWith(ta);
    expect(clip.copyable).not.toHaveBeenCalled();
    expect(clip.copyText).not.toHaveBeenCalled();
  });

  it("asks about the control it is INSIDE, not the node the caret is on", () => {
    const { clip, press } = setup();
    const wrap = document.createElement("div");
    const ta = document.createElement("textarea");
    const inner = document.createElement("span");
    ta.appendChild(inner);
    wrap.appendChild(ta);
    document.body.appendChild(wrap);
    clip.ownsSelection.mockReturnValue(true);
    press({ key: "c", metaKey: true }, inner);
    expect(clip.ownsSelection).toHaveBeenCalledWith(ta);
  });

  it("hands a chord fired on the page itself (no element) a null control", () => {
    const { clip, press } = setup();
    clip.copyable.mockReturnValue({ text: "prose", range: null });
    press({ key: "c", metaKey: true }, window);
    expect(clip.ownsSelection).toHaveBeenCalledWith(null);
  });

  it("leaves ⌘⇧C and ⌘⌥C alone, and is Ctrl+C off macOS", () => {
    const { clip, press } = setup();
    clip.copyable.mockReturnValue({ text: "prose", range: null });
    press({ key: "c", metaKey: true, shiftKey: true });
    press({ key: "c", metaKey: true, altKey: true });
    press({ key: "c", ctrlKey: true });
    expect(clip.copyable).not.toHaveBeenCalled();
    expect(clip.copyText).not.toHaveBeenCalled();

    ua(WIN);
    press({ key: "c", ctrlKey: true });
    expect(clip.copyText).toHaveBeenCalledTimes(1);
  });

  it("leaves the other ⌘ chords (⌘A) to the browser", () => {
    const { clip, press } = setup();
    clip.copyable.mockReturnValue({ text: "prose", range: null });
    const e = press({ key: "a", metaKey: true });
    expect(clip.copyable).not.toHaveBeenCalled();
    expect(clip.copyText).not.toHaveBeenCalled();
    expect(e.defaultPrevented).toBe(false);
  });

  it("a key that is not an Escape closes neither find nor the menu", () => {
    const { find, clip, press } = setup();
    find.isOpen.mockReturnValue(true);
    clip.isMenuOpen.mockReturnValue(true);
    const e = press({ key: "a" });
    expect(find.close).not.toHaveBeenCalled();
    expect(clip.hideMenu).not.toHaveBeenCalled();
    expect(e.defaultPrevented).toBe(false);
  });

  it("Esc closes find BEFORE the context menu — searching is the more local context", () => {
    const { find, clip, press } = setup();
    find.isOpen.mockReturnValue(true);
    clip.isMenuOpen.mockReturnValue(true);
    const e = press({ key: "Escape" });
    expect(find.close).toHaveBeenCalledTimes(1);
    expect(clip.hideMenu).not.toHaveBeenCalled();
    expect(e.defaultPrevented).toBe(true);
  });

  it("Esc closes the context menu when find is not up", () => {
    const { find, clip, press } = setup();
    clip.isMenuOpen.mockReturnValue(true);
    const e = press({ key: "Escape" });
    expect(clip.hideMenu).toHaveBeenCalledTimes(1);
    expect(find.close).not.toHaveBeenCalled();
    expect(e.defaultPrevented).toBe(true);
    expect(e.stopPropagation).toHaveBeenCalled();
  });

  it("Esc with neither up is nobody's chord here", () => {
    const { find, clip, press } = setup({ disabled: true });
    const e = press({ key: "Escape" });
    expect(find.close).not.toHaveBeenCalled();
    expect(clip.hideMenu).not.toHaveBeenCalled();
    expect(e.defaultPrevented).toBe(false);
  });

  it("and it never lets that Esc reach Stop either", () => {
    const { find, post, press } = setup();
    find.isOpen.mockReturnValue(true);
    press({ key: "Escape" });
    expect(post).not.toHaveBeenCalled();
  });
});

describe("Esc is Stop only when nothing else owns it", () => {
  it("posts the abort and swallows the keystroke", () => {
    const { post, press } = setup({ open: false });
    const e = press({ key: "Escape" });
    expect(post).toHaveBeenCalledTimes(1);
    expect(e.defaultPrevented).toBe(true);
  });

  it("does nothing for any other key", () => {
    const { post, press } = setup({ open: false });
    press({ key: "Enter" });
    press({ key: "a" });
    expect(post).not.toHaveBeenCalled();
  });

  it("does nothing while a run is NOT live (the button is disabled)", () => {
    const { post, press } = setup({ open: false, disabled: true });
    press({ key: "Escape" });
    expect(post).not.toHaveBeenCalled();
  });

  it("does nothing for a detached button (a stale view left on the shared window)", () => {
    const { post, press } = setup({ open: false, detached: true });
    press({ key: "Escape" });
    expect(post).not.toHaveBeenCalled();
  });

  it("does nothing while the slash menu owns Esc", () => {
    const { post, slash, press } = setup({ open: false });
    slash.visible.mockReturnValue(true);
    press({ key: "Escape" });
    expect(post).not.toHaveBeenCalled();
  });

  it("still aborts when the key was dispatched on the window itself (no element to ask)", () => {
    const { post, press } = setup({ open: false });
    const e = press({ key: "Escape" }, window);
    expect(post).toHaveBeenCalledTimes(1);
    expect(e.defaultPrevented).toBe(true);
  });

  it.each([
    ["an input", "input"],
    ["a textarea", "textarea"],
    ["a select", "select"],
    ["a button", "button"],
    ["an editable box", "div"],
  ])("does nothing when the keystroke is dismissing %s", (_label, tag) => {
    const { post, press } = setup({ open: false });
    const el = document.createElement(tag);
    if (tag === "div") el.setAttribute("contenteditable", "true");
    document.body.appendChild(el);
    press({ key: "Escape" }, el);
    expect(post).not.toHaveBeenCalled();
  });

  it("does nothing while an overlay is up", () => {
    const { post, press } = setup({ open: true });
    press({ key: "Escape" });
    expect(post).not.toHaveBeenCalled();
  });
});

describe("Esc closes the TOP-MOST overlay only (LIFO)", () => {
  it("closes the first surface in the list and stops there", () => {
    const outer = { visible: vi.fn(() => true), close: vi.fn() };
    const inner = { visible: vi.fn(() => true), close: vi.fn() };
    const { post, press } = setup({ overlays: [outer, inner] });
    const e = press({ key: "Escape" });
    expect(outer.close).toHaveBeenCalledTimes(1);
    expect(inner.close).not.toHaveBeenCalled();
    expect(e.defaultPrevented).toBe(true);
    expect(post).not.toHaveBeenCalled();
  });

  it("walks past the surfaces that are not up, asking them in order", () => {
    const hidden = { visible: vi.fn(() => false), close: vi.fn() };
    const open = { visible: vi.fn(() => true), close: vi.fn() };
    const { press } = setup({ overlays: [hidden, open] });
    press({ key: "Escape" });
    expect(hidden.close).not.toHaveBeenCalled();
    expect(open.close).toHaveBeenCalledTimes(1);
    expect(hidden.visible.mock.invocationCallOrder[0]).toBeLessThan(open.visible.mock.invocationCallOrder[0]);
  });

  it("skips a surface that closes ITSELF, and still closes the one under it", () => {
    const selfClosing = { visible: vi.fn(() => true) };
    const under = { visible: vi.fn(() => true), close: vi.fn() };
    const { press } = setup({ overlays: [selfClosing, under] });
    expect(() => press({ key: "Escape" })).not.toThrow();
    expect(under.close).toHaveBeenCalledTimes(1);
  });

  it("leaves the page alone when nothing is up — no overlay asked to close, no keystroke eaten", () => {
    const hidden = { visible: vi.fn(() => false), close: vi.fn() };
    const { press } = setup({ overlays: [hidden], disabled: true });
    const e = press({ key: "Escape" });
    expect(hidden.close).not.toHaveBeenCalled();
    expect(e.defaultPrevented).toBe(false);
  });

  it("ignores every other key", () => {
    const open = { visible: vi.fn(() => true), close: vi.fn() };
    const { post, press } = setup({ overlays: [open] });
    press({ key: "a" });
    expect(open.close).not.toHaveBeenCalled();
    expect(open.visible).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });
});
