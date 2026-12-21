// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import { createSteer, holdsSteerModifier, isMacPlatform, isSteerModifierKey, type Steer } from "./steer";

/**
 * The Queue/Steer hint on its own: which key means Steer on which OS, what the hint paints for the
 * three states, and the recovery when a `keyup` never arrives (⌘⇧4 takes it for the screenshot
 * overlay, and the window is never deactivated, so `blur` does not fire either).
 *
 * `view.test.ts` types Ctrl/Cmd and sends through the real panel; these pin the rules one at a
 * time — the platform split, the "only ever CLEARS" promise of the recovery, and the capture
 * ordering that lets the correction land before the key's own handler picks Queue vs Steer.
 */

const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36";
const LIN = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36";

function setUA(ua: string): void {
  Object.defineProperty(navigator, "userAgent", { value: ua, configurable: true });
}

let hint: HTMLSpanElement;
let label: HTMLSpanElement;
type TipFn = (el: HTMLElement, key: string) => void;
let tip: ReturnType<typeof vi.fn<TipFn>>;
let working: boolean;
let selecting: boolean;
let steer: Steer;

beforeEach(() => {
  document.body.innerHTML = `<span id="insert-hint"><span class="mode-pill-label"></span></span>`;
  hint = document.getElementById("insert-hint") as HTMLSpanElement;
  label = hint.querySelector(".mode-pill-label") as HTMLSpanElement;
  tip = vi.fn<TipFn>();
  working = false;
  selecting = false;
  setUA(LIN);
  steer = createSteer({
    hint,
    label,
    tip,
    working: () => working,
    hasSelection: () => selecting,
  });
});

/** A fresh instance whose listeners are the only ones on a private window would need a second
 *  jsdom; instead each test installs once and dispatches on the real window — the closures of
 *  previous instances write to detached elements and cannot be read back here. */
function install(s: Steer): void {
  s.install(window, document);
}

const key = (k: string, mods: { metaKey?: boolean; ctrlKey?: boolean } = {}): KeyboardEvent =>
  new KeyboardEvent("keydown", { key: k, cancelable: true, bubbles: true, ...mods });

describe("the platform rule", () => {
  it("reads the user agent lazily, and knows darwin", () => {
    setUA(MAC);
    expect(isMacPlatform()).toBe(true);
    setUA("node/darwin");
    expect(isMacPlatform()).toBe(true);
    setUA(LIN);
    expect(isMacPlatform()).toBe(false);
  });

  it("on macOS ⌘ or Ctrl both count, and both are modifier keys", () => {
    setUA(MAC);
    expect(holdsSteerModifier(key("a", { metaKey: true }))).toBe(true);
    expect(holdsSteerModifier(key("a", { ctrlKey: true }))).toBe(true);
    expect(holdsSteerModifier(key("a"))).toBe(false);
    expect(isSteerModifierKey(key("Meta"))).toBe(true);
    expect(isSteerModifierKey(key("Control"))).toBe(true);
    expect(isSteerModifierKey(key("Shift"))).toBe(false);
  });

  it("off macOS Meta is the Super key, so it does nothing at all", () => {
    setUA(LIN);
    expect(holdsSteerModifier(key("a", { metaKey: true }))).toBe(false);
    expect(holdsSteerModifier(key("a", { ctrlKey: true }))).toBe(true);
    expect(isSteerModifierKey(key("Meta"))).toBe(false);
    expect(isSteerModifierKey(key("Control"))).toBe(true);
  });
});

describe("mode", () => {
  it("is queue while idle, whatever the modifier says", () => {
    setUA(LIN);
    const s = createSteer({ hint, label, tip, working: () => working, hasSelection: () => false });
    working = false;
    s.holdIfModifier(key("x", { ctrlKey: true }));
    expect(s.mode()).toBe("queue");
  });

  it("is steer only while a run is live AND the modifier is held", () => {
    setUA(LIN);
    const s = createSteer({ hint, label, tip, working: () => working, hasSelection: () => false });
    working = true;
    expect(s.mode()).toBe("queue");
    s.holdIfModifier(key("x", { ctrlKey: true }));
    expect(s.mode()).toBe("steer");
    working = false;
    expect(s.mode()).toBe("queue");
  });

  it("a gesture without the modifier does not clear a held one", () => {
    setUA(LIN);
    const s = createSteer({ hint, label, tip, working: () => working, hasSelection: () => false });
    working = true;
    s.holdIfModifier(key("x", { ctrlKey: true }));
    s.holdIfModifier(key("Enter"));
    expect(s.mode()).toBe("steer");
  });
});

describe("render", () => {
  it("idle: Queue, dimmed, and the idle card", () => {
    working = false;
    steer.render();
    expect(label.textContent).toBe("Queue");
    expect(hint.classList.contains("is-idle")).toBe(true);
    expect(hint.classList.contains("is-steer")).toBe(false);
    expect(tip).toHaveBeenCalledWith(hint, "insert.queue");
  });

  it("working without the modifier: Queue, raised, and the 'queue while working' card", () => {
    working = true;
    steer.render();
    expect(label.textContent).toBe("Queue");
    expect(hint.classList.contains("is-idle")).toBe(false);
    expect(hint.classList.contains("is-steer")).toBe(false);
    expect(tip).toHaveBeenCalledWith(hint, "insert.queueActive");
  });

  it("working with the modifier: Steer and its own card", () => {
    working = true;
    steer.holdIfModifier(key("x", { ctrlKey: true }));
    steer.render();
    expect(label.textContent).toBe("Steer");
    expect(hint.classList.contains("is-steer")).toBe(true);
    expect(hint.classList.contains("is-idle")).toBe(false);
    expect(tip).toHaveBeenCalledWith(hint, "insert.steer");
  });
});

describe("install: the modifier key and its release", () => {
  it("a bare Ctrl keydown lights the pill while a run is live", () => {
    install(steer);
    working = true;
    window.dispatchEvent(key("Control", { ctrlKey: true }));
    expect(steer.mode()).toBe("steer");
    expect(label.textContent).toBe("Steer");
  });

  it("keyup releases it", () => {
    install(steer);
    working = true;
    window.dispatchEvent(key("Control", { ctrlKey: true }));
    window.dispatchEvent(new KeyboardEvent("keyup", { key: "Control", bubbles: true }));
    expect(steer.mode()).toBe("queue");
    expect(label.textContent).toBe("Queue");
  });

  it("blur releases it (the keyup went to another window)", () => {
    install(steer);
    working = true;
    window.dispatchEvent(key("Control", { ctrlKey: true }));
    window.dispatchEvent(new Event("blur"));
    expect(steer.mode()).toBe("queue");
  });

  it("a selection in the transcript keeps the modifier for Copy", () => {
    install(steer);
    working = true;
    selecting = true;
    window.dispatchEvent(key("Control", { ctrlKey: true }));
    expect(steer.mode()).toBe("queue");
  });

  it("any other key leaves the flag alone", () => {
    install(steer);
    working = true;
    window.dispatchEvent(key("a"));
    expect(steer.mode()).toBe("queue");
  });
});

describe("install: the stuck-modifier recovery", () => {
  it("a mouse move with the modifier up releases the pill", () => {
    install(steer);
    working = true;
    window.dispatchEvent(key("Control", { ctrlKey: true }));
    window.dispatchEvent(new MouseEvent("mousemove"));
    expect(steer.mode()).toBe("queue");
  });

  it("a mouse move with the modifier still down changes nothing", () => {
    install(steer);
    working = true;
    window.dispatchEvent(key("Control", { ctrlKey: true }));
    window.dispatchEvent(new MouseEvent("mousemove", { ctrlKey: true }));
    expect(steer.mode()).toBe("steer");
  });

  it("never SETS the flag: no mouse, focus or visibility event can light the pill", () => {
    install(steer);
    working = true;
    window.dispatchEvent(new MouseEvent("mousedown", { metaKey: true, ctrlKey: true }));
    window.dispatchEvent(new MouseEvent("mousemove", { metaKey: true, ctrlKey: true }));
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
    expect(steer.mode()).toBe("queue");
  });

  it("coming back to the window starts clean, and hiding the tab does too", () => {
    install(steer);
    working = true;
    window.dispatchEvent(key("Control", { ctrlKey: true }));
    window.dispatchEvent(new Event("focus"));
    expect(steer.mode()).toBe("queue");
    window.dispatchEvent(key("Control", { ctrlKey: true }));
    expect(steer.mode()).toBe("steer");
    Object.defineProperty(document, "hidden", { value: true, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    Object.defineProperty(document, "hidden", { value: false, configurable: true });
    expect(steer.mode()).toBe("queue");
  });

  it("CAPTURES: the correction lands before the key's own handler reads the mode", () => {
    install(steer);
    working = true;
    window.dispatchEvent(key("Control", { ctrlKey: true }));
    expect(steer.mode()).toBe("steer");
    // The textarea's Enter handler is a bubble listener; the stale flag would make it STEER.
    let seen: string | null = null;
    const read = (): void => {
      seen = steer.mode();
    };
    window.addEventListener("keydown", read);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    window.removeEventListener("keydown", read);
    expect(seen).toBe("queue");
    expect(label.textContent).toBe("Queue");
  });

  it("with the modifier still down, the capture pass keeps the pill on Steer", () => {
    setUA(MAC);
    install(steer);
    working = true;
    window.dispatchEvent(key("Meta", { metaKey: true }));
    // ⌘↵: the keydown carries Meta, so the flag survives into the handler.
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true }));
    expect(steer.mode()).toBe("steer");
  });
});

describe("render: no side effects on the viewport", () => {
  it("never scrolls the transcript (a ⌘C press must not yank a parked reader)", () => {
    const scroll = document.createElement("div");
    document.body.appendChild(scroll);
    const scrollSpy = vi.fn();
    scroll.scrollTo = scrollSpy as unknown as typeof scroll.scrollTo;
    working = true;
    steer.holdIfModifier(key("x", { ctrlKey: true }));
    steer.render();
    expect(scrollSpy).not.toHaveBeenCalled();
    expect(steer.mode()).toBe("steer");
  });
});
