// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createClipboard, type Clipboard } from "./clipboard";

/**
 * The copy mechanism on its own: what counts as a copy gesture, which selection wins, how the
 * payload reaches the clipboard, and the transcript's context menu.
 *
 * Two things are asserted over and over here because they are the ones users report: a copy that
 * silently copies something else (the remembered range resurrecting a passage nobody has selected
 * any more, an `execCommand` fallback taking the selection instead of the bubble's text), and the
 * menu offering Copy where there is nothing to copy.
 */

let transcript: HTMLDivElement;
let menu: HTMLDivElement;
let setTip: ReturnType<typeof vi.fn<(el: HTMLElement, key: string) => void>>;
let clipboard: Clipboard;
let writeText: ReturnType<typeof vi.fn<(text: string) => Promise<void>>>;

/** jsdom has no `navigator.clipboard`: each test states which side of the asymmetry it needs. */
function withClipboardApi(impl: (text: string) => Promise<void>): void {
  writeText = vi.fn(impl);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
}

function withoutClipboardApi(): void {
  Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
}

/** jsdom does not implement `execCommand`: the legacy path is measured through a spy. */
function withExecCommand(impl: () => boolean): ReturnType<typeof vi.fn<() => boolean>> {
  const fn = vi.fn(impl);
  Object.defineProperty(document, "execCommand", { value: fn, configurable: true, writable: true });
  return fn;
}

/** Select the text of the first paragraph of the transcript, the way a drag does. */
function selectProse(): Range {
  const node = transcript.querySelector("p")!.firstChild!;
  const range = document.createRange();
  range.setStart(node, 0);
  range.setEnd(node, node.textContent!.length);
  const sel = window.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
  return range;
}

/** The selection collapsed and the memory refreshed the way a real collapse would leave it. */
function collapseSelection(): void {
  window.getSelection()!.removeAllRanges();
}

beforeEach(() => {
  document.body.innerHTML =
    '<div id="messages"><p>the first passage</p><p>the second passage</p></div>' +
    '<div id="ctx-menu" class="hidden" role="menu"></div>' +
    '<textarea id="prompt"></textarea>' +
    '<div id="editable" contenteditable="true"></div>';
  transcript = document.getElementById("messages") as HTMLDivElement;
  menu = document.getElementById("ctx-menu") as HTMLDivElement;
  setTip = vi.fn<(el: HTMLElement, key: string) => void>();
  clipboard = createClipboard({ transcript, menu }, { setTip });
  withClipboardApi(async () => {});
  withExecCommand(() => true);
  collapseSelection();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("what counts as a copy gesture", () => {
  it("is silent when nothing is selected", () => {
    expect(clipboard.hasTextSelection()).toBe(false);
  });

  it("is loud when the reader has prose selected in the transcript", () => {
    selectProse();
    expect(clipboard.hasTextSelection()).toBe(true);
  });

  it("is NOT the prompt's own selection: the textarea's is not the transcript's", () => {
    // The textarea's selection is the control's; window.getSelection() only sees it in a real
    // browser, so the check is the one the code makes: the selection sits inside a control.
    const prompt = document.getElementById("prompt")!;
    const fake = {
      isCollapsed: false,
      rangeCount: 1,
      anchorNode: prompt,
      getRangeAt: () => document.createRange(),
      toString: () => "half-typed prompt",
      removeAllRanges: () => {},
      addRange: () => {},
    } as unknown as Selection;
    vi.spyOn(window, "getSelection").mockReturnValue(fake);
    expect(clipboard.hasTextSelection()).toBe(false);
  });

  it("is not a selection made of whitespace alone", () => {
    transcript.innerHTML = "<p>   </p>";
    selectProse();
    expect(clipboard.hasTextSelection()).toBe(false);
  });
});

describe("ownsSelection", () => {
  it("is true for a control whose selection covers text", () => {
    const prompt = document.getElementById("prompt") as HTMLTextAreaElement;
    prompt.value = "hello";
    prompt.setSelectionRange(0, 5);
    expect(clipboard.ownsSelection(prompt)).toBe(true);
  });

  it("is false for a control with no selection of its own (the caret only)", () => {
    const prompt = document.getElementById("prompt") as HTMLTextAreaElement;
    prompt.value = "hello";
    prompt.setSelectionRange(2, 2);
    expect(clipboard.ownsSelection(prompt)).toBe(false);
  });

  it("is false for nothing at all", () => {
    expect(clipboard.ownsSelection(null)).toBe(false);
  });

  it("assumes the selection is the element's own when it cannot measure it", () => {
    // A contenteditable exposes no selectionStart: its selection is its own, and the browser is
    // the only one that can copy it. The panel only ever asks about `input, textarea,
    // [contenteditable='true']`, so this branch is never reached by a plain <p>.
    expect(clipboard.ownsSelection(document.getElementById("editable"))).toBe(true);
  });
});

describe("the payload a copy sends", () => {
  it("is the LIVE selection while there is one, with the range it came from", () => {
    const range = selectProse();
    const payload = clipboard.copyable();
    expect(payload.text).toBe("the first passage");
    expect(payload.range?.toString()).toBe(range.toString());
  });

  it("is the REMEMBERED one after the selection collapses (a repaint, the caret back in the prompt)", () => {
    selectProse();
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    collapseSelection();
    // Without the memory the gesture reads the textarea's empty selection and copies nothing.
    expect(clipboard.hasTextSelection()).toBe(false);
    expect(clipboard.copyable().text).toBe("the first passage");
  });

  it("is nothing while a modal covers the transcript — a passage left selected BEHIND it", () => {
    selectProse();
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    collapseSelection();
    expect(clipboard.copyable(false).text).toBe("");
    // …and the memory is not thrown away by the question: it answers again once the dialog closes.
    expect(clipboard.copyable().text).toBe("the first passage");
  });

  it("is the remembered selection even when a NEW drag starts inside a control", () => {
    selectProse();
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    collapseSelection();
    selectProse();
    expect(clipboard.copyable().text).toBe("the first passage");
  });

  it("drops the memory when its nodes are no longer on screen (a rebuild, a session switch)", () => {
    selectProse();
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    collapseSelection();
    transcript.querySelector("p")!.remove();
    expect(clipboard.copyable().text).toBe("");
    // …and it does not come back if the same text is put back: the memory was the range, not the words.
    transcript.innerHTML = "<p>the first passage</p>";
    expect(clipboard.copyable().text).toBe("");
  });

  it("ignores a selection made outside the transcript", () => {
    const outside = document.getElementById("editable")!;
    outside.textContent = "a dialog's own text";
    const node = outside.firstChild!;
    const range = document.createRange();
    range.selectNodeContents(node);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    collapseSelection();
    expect(clipboard.copyable().text).toBe("");
  });
});

describe("copyText — the ⌘C path", () => {
  it("writes through navigator.clipboard when there is one", async () => {
    const ok = await clipboard.copyText("hello", null);
    expect(ok).toBe(true);
    expect(writeText).toHaveBeenCalledWith("hello");
  });

  it("has nothing to copy from an empty or blank payload, and does not touch the clipboard", async () => {
    expect(await clipboard.copyText("", null)).toBe(false);
    expect(await clipboard.copyText("   ", null)).toBe(false);
    expect(writeText).not.toHaveBeenCalled();
  });

  it("falls back to execCommand when the async write is refused", async () => {
    withClipboardApi(async () => {
      throw new Error("denied");
    });
    const exec = withExecCommand(() => true);
    expect(await clipboard.copyText("hello", null)).toBe(true);
    expect(exec).toHaveBeenCalledWith("copy");
  });

  it("falls back too when the webview has no clipboard API at all", async () => {
    withoutClipboardApi();
    const exec = withExecCommand(() => true);
    expect(await clipboard.copyText("hello", null)).toBe(true);
    expect(exec).toHaveBeenCalledWith("copy");
  });

  it("RE-SELECTS the remembered range before the legacy copy, which copies the selection", async () => {
    selectProse();
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    collapseSelection();
    withoutClipboardApi();
    const exec = withExecCommand(() => true);

    await clipboard.copyText(clipboard.copyable().text, clipboard.copyable().range);

    expect(window.getSelection()!.toString()).toBe("the first passage");
    expect(exec).toHaveBeenCalledWith("copy");
  });

  it("reports the legacy copy's refusal instead of pretending success", async () => {
    withoutClipboardApi();
    withExecCommand(() => false);
    expect(await clipboard.copyText("hello", null)).toBe(false);
  });

  it("answers false when execCommand throws", async () => {
    withoutClipboardApi();
    withExecCommand(() => {
      throw new Error("not supported");
    });
    expect(await clipboard.copyText("hello", null)).toBe(false);
  });
});

describe("copyBubbleText — the copy key in a bubble's action pill", () => {
  it("writes the bubble's text through navigator.clipboard", async () => {
    expect(await clipboard.copyBubbleText("**markdown**")).toBe(true);
    expect(writeText).toHaveBeenCalledWith("**markdown**");
  });

  it("has nothing to copy from an empty bubble", async () => {
    expect(await clipboard.copyBubbleText("")).toBe(false);
    expect(await clipboard.copyBubbleText(" \n ")).toBe(false);
    expect(writeText).not.toHaveBeenCalled();
  });

  it("NEVER copies the reader's selection: the legacy path carries its own payload", async () => {
    // ⌘C's fallback copies the selection, which is right there and wrong here: the pill's payload
    // is a string (the markdown source), not what happens to be highlighted.
    selectProse();
    withoutClipboardApi();
    const exec = withExecCommand(() => {
      // What the browser would copy at that moment: the holder we just selected.
      const holder = document.querySelector("textarea:not(#prompt)") as HTMLTextAreaElement | null;
      expect(holder?.value).toBe("**markdown**");
      return true;
    });

    expect(await clipboard.copyBubbleText("**markdown**")).toBe(true);
    expect(exec).toHaveBeenCalledWith("copy");
    // The selection the reader had is untouched, and the holder is gone.
    expect(window.getSelection()!.toString()).toBe("the first passage");
    expect(document.querySelectorAll("textarea")).toHaveLength(1);
  });

  it("puts the payload in an off-screen readonly holder for the length of the copy", async () => {
    let seen: { value?: string; readonly?: string | null; style?: string } = {};
    withoutClipboardApi();
    const exec = withExecCommand(() => {
      const holder = document.querySelector("textarea:not(#prompt)") as HTMLTextAreaElement;
      seen = {
        value: holder.value,
        readonly: holder.getAttribute("readonly"),
        style: holder.style.cssText,
      };
      expect(holder.selectionEnd - holder.selectionStart).toBe(holder.value.length);
      return true;
    });

    expect(await clipboard.copyBubbleText("the answers")).toBe(true);
    expect(exec).toHaveBeenCalledWith("copy");

    expect(seen.value).toBe("the answers");
    expect(seen.readonly).toBe("");
    expect(seen.style).toContain("position: fixed");
    // …and the holder does not outlive the gesture, even when the copy throws.
    expect(document.querySelector("textarea:not(#prompt)")).toBeNull();
  });

  it("removes the holder even when execCommand throws", async () => {
    withoutClipboardApi();
    withExecCommand(() => {
      throw new Error("nope");
    });
    expect(await clipboard.copyBubbleText("the answers")).toBe(false);
    expect(document.querySelector("textarea:not(#prompt)")).toBeNull();
  });

  it("falls back to the legacy path when the async write is refused", async () => {
    withClipboardApi(async () => {
      throw new Error("denied");
    });
    const exec = withExecCommand(() => true);
    expect(await clipboard.copyBubbleText("the answers")).toBe(true);
    expect(exec).toHaveBeenCalledWith("copy");
  });
});

describe("the transcript's context menu", () => {
  it("is closed until something opens it", () => {
    expect(clipboard.isMenuOpen()).toBe(false);
  });

  it("offers Copy and Select all, and nothing else", () => {
    clipboard.showMenu(10, 10);
    const rows = [...menu.querySelectorAll("button")].map((b) => b.textContent);
    expect(rows).toEqual(["Copy", "Select all"]);
    expect([...menu.querySelectorAll("button")].every((b) => b.getAttribute("role") === "menuitem")).toBe(true);
    expect(clipboard.isMenuOpen()).toBe(true);
  });

  it("DISABLES Copy when there is nothing to copy, and says why", () => {
    clipboard.showMenu(10, 10);
    const copy = menu.querySelector("button")!;
    expect(copy.disabled).toBe(true);
    expect(setTip).toHaveBeenCalledWith(copy, "copy.none");
  });

  it("enables Copy over a selection (live or remembered) and says what it copies", () => {
    selectProse();
    clipboard.showMenu(10, 10);
    const copy = menu.querySelector("button")!;
    expect(copy.disabled).toBe(false);
    expect(setTip).toHaveBeenCalledWith(copy, "copy.selection");
  });

  it("copies on Copy, then closes", async () => {
    selectProse();
    clipboard.showMenu(10, 10);
    (menu.querySelector("button") as HTMLButtonElement).click();
    await Promise.resolve();
    expect(writeText).toHaveBeenCalledWith("the first passage");
    expect(clipboard.isMenuOpen()).toBe(false);
    expect(menu.innerHTML).toBe("");
  });

  it("Select all selects the whole transcript, then closes", () => {
    clipboard.showMenu(10, 10);
    (menu.querySelectorAll("button")[1] as HTMLButtonElement).click();
    expect(window.getSelection()!.toString()).toContain("the first passage");
    expect(window.getSelection()!.toString()).toContain("the second passage");
    expect(clipboard.isMenuOpen()).toBe(false);
  });

  it("anchors at the pointer and clamps inside the panel", () => {
    clipboard.showMenu(40, 60);
    expect(menu.style.left).toBe("40px");
    expect(menu.style.top).toBe("60px");

    clipboard.showMenu(999999, 999999);
    expect(parseInt(menu.style.left, 10)).toBeLessThanOrEqual(window.innerWidth);
    expect(parseInt(menu.style.top, 10)).toBeLessThanOrEqual(window.innerHeight);
    // …and never negative, whatever the menu measures.
    clipboard.showMenu(-50, -50);
    expect(menu.style.left).toBe("2px");
    expect(menu.style.top).toBe("2px");
  });

  it("rebuilds itself on every opening: no row accumulates", () => {
    clipboard.showMenu(10, 10);
    clipboard.hideMenu();
    clipboard.showMenu(10, 10);
    expect(menu.querySelectorAll("button")).toHaveLength(2);
  });

  it("closes on a click outside, and stays open on a click on one of its own rows", () => {
    clipboard.showMenu(10, 10);
    menu.querySelector("button")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(clipboard.isMenuOpen()).toBe(true);

    document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(clipboard.isMenuOpen()).toBe(false);
  });

  it("closes when the transcript scrolls: the pointer it was anchored to means nothing now", () => {
    clipboard.showMenu(10, 10);
    transcript.dispatchEvent(new Event("scroll"));
    expect(clipboard.isMenuOpen()).toBe(false);
  });
});
