// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from "vitest";
import { posted, loadView, hostMessage, setupFixture } from "../../../tests/helpers/view-harness.test-utils";

// ONE fixture for the whole panel: every test starts from the same clean DOM, empty outbox and
// fresh module (see setupFixture in the harness).
beforeEach(() => {
  setupFixture();
});

describe("view webview client — find in the transcript, the context menu and the slash menu", () => {
  it("text that is still streaming can be SELECTED: the repaint waits for the selection", async () => {
    // The bubble is repainted per delta with `innerHTML = renderMarkdown(...)`, which drops a
    // selection under the cursor: copying a passage while the answer arrived was impossible.
    await loadView();
    // A run in progress: the answer bubble is created under the working bar.
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    hostMessage({ type: "textDelta", content: "first part " });
    for (let i = 0; i < 40; i++) hostMessage({ type: "textDelta", content: `word${i} ` });
    await new Promise((r) => setTimeout(r, 40)); // let the throttled renderer paint
    const bubble = document.querySelector(".msg.assistant.streaming") as HTMLElement;
    expect(bubble.textContent).toContain("word0");

    // The user drags a selection INSIDE it…
    const sel = window.getSelection()!;
    const range = document.createRange();
    range.selectNodeContents(bubble);
    sel.removeAllRanges();
    sel.addRange(range);
    const before = bubble.textContent;

    // …and the stream keeps arriving: the DOM must NOT be rebuilt under the selection.
    hostMessage({ type: "textDelta", content: "ULTIMO-CIUFFO" });
    await new Promise((r) => setTimeout(r, 40));
    expect(bubble.textContent).toBe(before);
    expect(sel.toString()).toBe(before); // the selection survived, intact

    // Releasing it lets the deferred paint land, with everything that arrived meanwhile.
    sel.removeAllRanges();
    document.dispatchEvent(new Event("selectionchange"));
    await new Promise((r) => setTimeout(r, 10));
    expect(document.getElementById("messages")!.textContent).toContain("ULTIMO-CIUFFO");
    // …and normal streaming is back to being live.
    hostMessage({ type: "textDelta", content: "-AFTER" });
    await new Promise((r) => setTimeout(r, 40));
    expect(document.getElementById("messages")!.textContent).toContain("-AFTER");
  });

  it("⌘F / Ctrl+F opens find in the transcript: count, next/prev with wrap, Esc closes", async () => {
    await loadView();
    hostMessage({
      type: "refresh",
      messages: [
        { role: "user", content: "alpha beta alpha", timestamp: 1 },
        { role: "assistant", content: "gamma ALPHA delta", timestamp: 2 },
      ],
    });
    const bar = document.getElementById("find-bar") as HTMLElement;
    const input = document.getElementById("find-input") as HTMLInputElement;
    const count = document.getElementById("find-count") as HTMLElement;
    expect(bar.classList.contains("hidden")).toBe(true);

    // macOS: ⌘F. (On Windows/Linux it is Ctrl+F — covered by the OS matrix test.)
    Object.defineProperty(window.navigator, "userAgent", {
      value: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
      configurable: true,
    });
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", metaKey: true }));
    expect(bar.classList.contains("hidden")).toBe(false);
    expect(document.activeElement).toBe(input);

    // Case-insensitive, across bubbles: 3 occurrences (alpha, alpha, ALPHA).
    input.value = "alpha";
    input.dispatchEvent(new Event("input"));
    await new Promise((r) => setTimeout(r, 150)); // the debounce
    expect(count.textContent).toBe("1/3");
    // The highlight is NOT a document selection (that would blur the field): see the caret test.
    // Here, without the Highlight API, the fallback deliberately paints nothing while we type.
    expect(window.getSelection()!.toString()).toBe("");
    expect(document.activeElement).toBe(input);

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(count.textContent).toBe("2/3");
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(count.textContent).toBe("3/3");
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(count.textContent).toBe("1/3"); // wraps
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true }));
    expect(count.textContent).toBe("3/3"); // …backwards too

    // A query that matches nothing says so, in the warning colour, and selects nothing.
    input.value = "zzz";
    input.dispatchEvent(new Event("input"));
    await new Promise((r) => setTimeout(r, 150));
    expect(count.textContent).toBe("no match");
    expect(count.classList.contains("none")).toBe(true);

    // Esc closes it and clears the highlight…
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(bar.classList.contains("hidden")).toBe(true);
    expect(input.value).toBe("");
    // …and Esc while find is open never reaches Stop.
    expect(posted.some((m: any) => m.type === "abort")).toBe(false);
  });

  it("finding a match does NOT steal the caret: you keep typing in the find field", async () => {
    // The reported bug: type one character, the match scrolls into view and you can no longer type
    // — setting a document SELECTION blurs the field in Chromium. The highlight is therefore
    // painted with the CSS Custom Highlight API, which needs no selection at all.
    await loadView();
    hostMessage({
      type: "refresh",
      messages: [
        { role: "user", content: "alpha beta alpha", timestamp: 1 },
        { role: "assistant", content: "gamma alpha", timestamp: 2 },
      ],
    });
    // jsdom has no Highlight API: give it one, and make `addRange` behave like Chromium (it drops
    // the focus), so a regression that goes back to the selection cannot pass silently.
    const registered = new Map<string, { size: number }>();
    (window as any).Highlight = class {
      ranges: Range[];
      constructor(...ranges: Range[]) {
        this.ranges = ranges;
      }
      get size(): number {
        return this.ranges.length;
      }
    };
    (window as any).CSS = { ...((window as any).CSS ?? {}), highlights: registered };
    const makeHighlights = (): Map<string, unknown> => new Map();
    (window as any).CSS.highlights = makeHighlights();
    const seen = (window as any).CSS.highlights as Map<string, unknown>;
    const realAddRange = Selection.prototype.addRange;
    Selection.prototype.addRange = function (this: Selection, r: Range): void {
      realAddRange.call(this, r);
      (document.activeElement as HTMLElement | null)?.blur?.(); // what Chromium does
    };
    try {
      const input = document.getElementById("find-input") as HTMLInputElement;
      // Both modifiers: the test must open the bar on any host (macOS wants ⌘, Windows/Linux
      // Ctrl) without depending on the UA jsdom happens to report.
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", metaKey: true, ctrlKey: true }));
      input.focus();
      input.value = "alpha";
      input.selectionStart = input.selectionEnd = input.value.length;
      input.dispatchEvent(new Event("input"));
      await new Promise((r) => setTimeout(r, 150)); // the debounce

      // The three matches are highlighted, the current one separately…
      expect(seen.size).toBe(2);
      expect((seen.get("harny-find") as { size: number }).size).toBe(3);
      expect((seen.get("harny-find-current") as { size: number }).size).toBe(1);
      // …NO selection was made, so the caret never left the field…
      expect(window.getSelection()!.toString()).toBe("");
      expect(document.activeElement).toBe(input);
      expect(input.selectionStart).toBe(5);
      input.value += "x"; // …and the next keystroke lands where you are typing
      expect(input.value).toBe("alphax");
      // Nothing was injected into the transcript: highlights are painted, not DOM.
      expect(document.getElementById("messages")!.textContent).not.toContain("<mark");

      // Closing removes them (no stale paint left behind).
      document.getElementById("find-close")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      expect(seen.size).toBe(0);
    } finally {
      Selection.prototype.addRange = realAddRange;
      delete (window as any).Highlight;
      delete (window as any).CSS;
    }
  });

  it("without the Highlight API it falls back to the selection — and never steals the caret", async () => {
    // An older host: the selection is the only highlight available. It is used ONLY when nothing
    // of ours has the focus, because moving it is what broke typing.
    await loadView();
    hostMessage({ type: "refresh", messages: [{ role: "assistant", content: "beta beta", timestamp: 1 }] });
    const input = document.getElementById("find-input") as HTMLInputElement;
    expect((window as any).Highlight).toBeUndefined(); // jsdom: no API
    // Open through the HOST route, which is a real path (VS Code owns ⌘F and posts this): the chord
    // itself is covered by the platform tests, and computing its modifier here with a different
    // regex than the app's `isMacPlatform` (which also knows `darwin`) made this test green while
    // never opening the bar at all.
    hostMessage({ type: "openFind" });
    input.focus();
    input.value = "beta";
    input.dispatchEvent(new Event("input"));
    await new Promise((r) => setTimeout(r, 150));
    // The caret stayed in the field: the fallback refused to move the selection.
    expect(document.activeElement).toBe(input);
    expect(window.getSelection()!.toString()).toBe("");
    // Scrolling still happened through the match itself (no selection involved).
    expect(document.getElementById("find-count")!.textContent).toBe("1/2");
  });

  it("EVERY change recomputes the highlights: no stale paint on 'no match' or an emptied field", async () => {
    // The paint used to live inside showMatch, which returns early when there is no match: the
    // previous query's highlights stayed on screen, marking text that no longer matched.
    await loadView();
    hostMessage({
      type: "refresh",
      messages: [
        { role: "user", content: "alpha beta", timestamp: 1 },
        { role: "assistant", content: "gamma alpha", timestamp: 2 },
      ],
    });
    const highlights = new Map<string, { size: number }>();
    (window as any).Highlight = class {
      size: number;
      constructor(...ranges: Range[]) {
        this.size = ranges.length;
      }
    };
    (window as any).CSS = { ...((window as any).CSS ?? {}), highlights };
    try {
      const input = document.getElementById("find-input") as HTMLInputElement;
      const count = document.getElementById("find-count") as HTMLElement;
      // Both modifiers: the test must open the bar on any host (macOS wants ⌘, Windows/Linux
      // Ctrl) without depending on the UA jsdom happens to report.
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", metaKey: true, ctrlKey: true }));
      const type = async (text: string): Promise<void> => {
        input.value = text;
        input.dispatchEvent(new Event("input"));
        await new Promise((r) => setTimeout(r, 150));
      };

      await type("alpha");
      expect(highlights.get("harny-find")!.size).toBe(2);
      expect(highlights.get("harny-find-current")!.size).toBe(1);

      // One character less (a BACKSPACE, or the ✕ in a search field): recomputed, not stale.
      await type("alph");
      expect(highlights.get("harny-find")!.size).toBe(2);

      // …and a query that matches nothing CLEARS them instead of leaving the old ones.
      await type("zzz");
      expect(count.textContent).toBe("no match");
      expect(highlights.has("harny-find")).toBe(false);
      expect(highlights.has("harny-find-current")).toBe(false);

      // Emptying the field clears them too (the counter goes away with them).
      await type("alpha");
      expect(highlights.get("harny-find")!.size).toBe(2);
      await type("");
      expect(count.textContent).toBe("");
      expect(highlights.has("harny-find")).toBe(false);
    } finally {
      delete (window as any).Highlight;
      delete (window as any).CSS;
    }
  });

  it("the highlights follow the transcript as it grows, without moving the view", async () => {
    await loadView();
    hostMessage({ type: "refresh", messages: [{ role: "assistant", content: "one two", timestamp: 1 }] });
    const highlights = new Map<string, { size: number }>();
    (window as any).Highlight = class {
      size: number;
      constructor(...ranges: Range[]) {
        this.size = ranges.length;
      }
    };
    (window as any).CSS = { ...((window as any).CSS ?? {}), highlights };
    const list = document.getElementById("messages") as HTMLElement;
    Object.defineProperty(list, "scrollHeight", { value: 5000, configurable: true });
    Object.defineProperty(list, "clientHeight", { value: 800, configurable: true });
    list.scrollTop = 1000;
    (document.getElementById("autoscroll") as HTMLButtonElement).click(); // reading above the bottom: parked
    try {
      const input = document.getElementById("find-input") as HTMLInputElement;
      const count = document.getElementById("find-count") as HTMLElement;
      // Both modifiers: the test must open the bar on any host (macOS wants ⌘, Windows/Linux
      // Ctrl) without depending on the UA jsdom happens to report.
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", metaKey: true, ctrlKey: true }));
      input.value = "two";
      input.dispatchEvent(new Event("input"));
      await new Promise((r) => setTimeout(r, 150));
      expect(count.textContent).toBe("1/1");

      // A run streams more text with the same word: the Ranges we hold point at replaced nodes, so
      // the scan follows the DOM — the count grows, and the reader is NOT dragged to the bottom.
      const prompt = document.getElementById("user-input") as HTMLTextAreaElement;
      prompt.value = "go";
      (document.getElementById("send-btn") as HTMLButtonElement).click(); // sending takes the Follow with it
      list.scrollTop = 1000; // so the reader parks again, on purpose…
      (document.getElementById("autoscroll") as HTMLButtonElement).click(); // …by the only switch there is
      hostMessage({ type: "textDelta", content: " and still two" });
      await new Promise((r) => setTimeout(r, 400)); // the rescan debounce
      expect(count.textContent).toBe("1/2");
      expect(highlights.get("harny-find")!.size).toBe(2);
      expect(list.scrollTop).toBe(1000); // no jump: recomputing is not navigating
    } finally {
      delete (window as any).Highlight;
      delete (window as any).CSS;
    }
  });

  it("find follows the host OS, and rebuilds a stale list while the run streams", async () => {
    await loadView();
    const bar = document.getElementById("find-bar") as HTMLElement;
    const input = document.getElementById("find-input") as HTMLInputElement;
    const count = document.getElementById("find-count") as HTMLElement;
    hostMessage({ type: "refresh", messages: [{ role: "assistant", content: "one two", timestamp: 1 }] });

    // Windows: ⌘ (Meta) is the OS key, Ctrl+F is find; and Ctrl+F does NOT open it while… it does.
    Object.defineProperty(window.navigator, "userAgent", {
      value: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
      configurable: true,
    });
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", metaKey: true }));
    expect(bar.classList.contains("hidden")).toBe(true); // Win key: not ours
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true }));
    expect(bar.classList.contains("hidden")).toBe(false);

    input.value = "two";
    input.dispatchEvent(new Event("input"));
    await new Promise((r) => setTimeout(r, 150));
    expect(count.textContent).toBe("1/1");

    // More text arrives: navigated from a stale list, the scan is rebuilt instead of pointing at
    // ranges that no longer exist.
    const prompt = document.getElementById("user-input") as HTMLTextAreaElement;
    prompt.value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click(); // a run is now working
    hostMessage({ type: "textDelta", content: " and still two" });
    await new Promise((r) => setTimeout(r, 40));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(count.textContent).toMatch(/^[12]\/2$/);
  });

  it("right-click on the transcript offers OUR Copy and Select all, on every OS", async () => {
    await loadView();
    hostMessage({ type: "refresh", messages: [{ role: "assistant", content: "text to copy", timestamp: 1 }] });
    const menu = document.getElementById("ctx-menu") as HTMLElement;
    const bubble = document.querySelector("#messages .msg") as HTMLElement;
    const sel = window.getSelection()!;
    sel.removeAllRanges();

    // No selection: the menu exists, Copy is offered but disabled (as in any editor).
    const ev = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 30 });
    bubble.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true); // no dependence on the host's menu
    expect(menu.classList.contains("hidden")).toBe(false);
    const [copy, all] = [...menu.querySelectorAll("button")] as HTMLButtonElement[];
    expect(copy.textContent).toBe("Copy");
    expect(copy.disabled).toBe(true);
    expect(all.textContent).toBe("Select all");

    // Select all → Copy writes the transcript text to the clipboard.
    const written: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async (t: string) => void written.push(t) },
      configurable: true,
    });
    all.click();
    expect(sel.toString()).toContain("text to copy");
    expect(menu.classList.contains("hidden")).toBe(true); // a choice closes it

    bubble.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }));
    const [copy2] = [...menu.querySelectorAll("button")] as HTMLButtonElement[];
    expect(copy2.disabled).toBe(false); // the selection from "Select all" is still there
    copy2.click();
    await new Promise((r) => setTimeout(r, 10));
    expect(written[0]).toContain("text to copy");
  });

  it("the context menu closes on Esc, on a click elsewhere, and on scroll", async () => {
    await loadView();
    hostMessage({ type: "refresh", messages: [{ role: "assistant", content: "line", timestamp: 1 }] });
    const menu = document.getElementById("ctx-menu") as HTMLElement;
    const bubble = document.querySelector("#messages .msg") as HTMLElement;
    const open = (): void => {
      bubble.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    };

    open();
    expect(menu.classList.contains("hidden")).toBe(false);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(menu.classList.contains("hidden")).toBe(true);
    expect(posted.some((m: any) => m.type === "abort")).toBe(false); // Esc closed the menu, not the run

    open();
    document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(menu.classList.contains("hidden")).toBe(true);

    open();
    (document.getElementById("messages") as HTMLElement).dispatchEvent(new Event("scroll"));
    expect(menu.classList.contains("hidden")).toBe(true);
  });

  it("the host's openFind message opens the bar and puts the caret in it", async () => {
    // The path taken when VS Code consumes ⌘F first: its keybinding (scoped to our view) runs a
    // command that posts this message. The panel must end up focused in the find field — not in
    // VS Code's own find widget, which is what happened before the chord was claimed.
    await loadView();
    const bar = document.getElementById("find-bar") as HTMLElement;
    const input = document.getElementById("find-input") as HTMLInputElement;
    expect(bar.classList.contains("hidden")).toBe(true);
    hostMessage({ type: "openFind" });
    expect(bar.classList.contains("hidden")).toBe(false);
    expect(document.activeElement).toBe(input);
    // With text already there, opening again SELECTS it (typing replaces the query).
    input.value = "alpha";
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", metaKey: true, ctrlKey: true }));
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(5);
  });

  it("a fold shows the SAME chevron open and closed: only its class (and rotation) changes", async () => {
    // The old triangle was swapped for another triangle: two glyphs, two shapes. A fold now holds
    // ONE svg; the state is a class, so the drawing (and the box) never changes.
    await loadView();
    hostMessage({
      type: "refresh",
      messages: [{ role: "assistant", content: "", thinking: "un pensiero", toolCalls: [], timestamp: 1 }],
    });
    const thinking = document.querySelector(".thinking-header") as HTMLElement;
    const toggle = thinking.querySelector(".toggle") as HTMLElement;
    const svgBefore = toggle.innerHTML;
    expect(toggle.querySelector(".toggle-chevron")).not.toBe(null);
    expect(toggle.classList.contains("is-open")).toBe(false);

    thinking.click(); // open it
    expect(toggle.classList.contains("is-open")).toBe(true);
    // Byte-identical markup: the same chevron, rotated by CSS.
    expect(toggle.innerHTML).toBe(svgBefore);
    // …and no triangle glyph is left behind in the transcript.
    expect(document.getElementById("messages")!.textContent).not.toContain("▶");
    expect(document.getElementById("messages")!.textContent).not.toContain("▼");
  });

  it("typing '/' at the start of the prompt shows the skill list", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        contextWindow: 128000,
        skills: [{ name: "pptx", description: "Make decks" }],
      },
    });
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "/";
    input.dispatchEvent(new Event("input"));
    const menu = document.getElementById("slash-menu") as HTMLElement;
    expect(menu.classList.contains("hidden")).toBe(false);
    expect(menu.textContent).toContain("/skill pptx");
    expect(menu.textContent).toContain("/skills");

    const items = [...menu.querySelectorAll(".slash-item")] as HTMLElement[];
    const pptxItem = items.find((el) => el.textContent?.includes("pptx"))!;
    pptxItem.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(input.value).toBe("/skill pptx ");
    expect(menu.classList.contains("hidden")).toBe(true);
  });

  it("the slash menu only triggers at the START and with no spaces", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    const menu = document.getElementById("slash-menu") as HTMLElement;
    input.value = "see /path"; // "/" mid-text → no menu
    input.dispatchEvent(new Event("input"));
    expect(menu.classList.contains("hidden")).toBe(true);
    input.value = "/skill pptx done"; // space → no menu
    input.dispatchEvent(new Event("input"));
    expect(menu.classList.contains("hidden")).toBe(true);
  });

  it("Enter picks the highlighted slash item instead of sending", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        contextWindow: 128000,
        skills: [{ name: "pptx", description: "d" }],
      },
    });
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "/";
    input.dispatchEvent(new Event("input"));
    posted.length = 0;
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(input.value).toBe("/skills "); // first item
    expect(posted.some((m) => (m as { type?: string }).type === "send")).toBe(false);
  });
});

describe("⌘C / Ctrl+C: the OS copy shortcut (webview)", () => {
  // A webview has no native Copy we can rely on: the browser copies the FOCUSED frame's selection,
  // and here that frame is the panel — where the caret lives in the prompt as often as in the
  // transcript. Reported from the field: the first ⌘C loaded the clipboard, every one after it
  // kept the FIRST capture. The chord is owned now (see `copyableSelection`), and these tests pin
  // both halves of it: it reads the selection at every keystroke, and it still finds the passage
  // when the DOM selection has been collapsed by the caret coming back to the prompt.
  const COPY = { key: "c", metaKey: true, ctrlKey: true };

  /** A clipboard that records what reached it, and the undo for it. */
  function spyClipboard(): { written: string[]; restore: () => void } {
    const before = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    const written: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async (t: string) => void written.push(t) },
      configurable: true,
    });
    return {
      written,
      restore: () => {
        if (before) Object.defineProperty(navigator, "clipboard", before);
        else Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
      },
    };
  }

  /** Select one rendered message, exactly as a drag would, and let the panel notice (jsdom does
   *  not fire `selectionchange` on its own; every real browser does). */
  function selectMessage(index: number): string {
    const bubble = document.querySelectorAll("#messages .msg")[index]!;
    const range = document.createRange();
    range.selectNodeContents(bubble);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
    return sel.toString();
  }

  function pressCopy(target: EventTarget = window): KeyboardEvent {
    const ev = new KeyboardEvent("keydown", { ...COPY, bubbles: true, cancelable: true });
    target.dispatchEvent(ev);
    return ev;
  }

  const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 10));

  it("copies the selection at EVERY keystroke — the second copy replaces the first", async () => {
    await loadView();
    hostMessage({
      type: "refresh",
      messages: [
        { role: "assistant", content: "first passage", timestamp: 1 },
        { role: "assistant", content: "second passage", timestamp: 2 },
      ],
    });
    const clip = spyClipboard();
    try {
      const first = selectMessage(0);
      const ev1 = pressCopy();
      await settle();
      expect(ev1.defaultPrevented).toBe(true); // the chord is ours, not the host's
      expect(clip.written).toEqual([first]);
      // The selection SURVIVES the copy: it can be repeated, and it is still what the user sees.
      expect(window.getSelection()!.toString()).toBe(first);

      const second = selectMessage(1);
      expect(second).not.toBe(first);
      pressCopy();
      await settle();
      expect(clip.written).toEqual([first, second]); // NOT stuck on the first capture
    } finally {
      clip.restore();
    }
  });

  it("still copies the passage when the caret went back to the prompt (selection collapsed)", async () => {
    // The field bug, exactly: the live DOM selection is gone (a repaint, or the caret returning to
    // the prompt after a `done`), the focus is in the textarea — and the native copy then copies
    // the TEXTAREA's (empty) selection, so the clipboard keeps the previous content for ever.
    await loadView();
    hostMessage({ type: "refresh", messages: [{ role: "assistant", content: "the passage", timestamp: 1 }] });
    const clip = spyClipboard();
    try {
      const passage = selectMessage(0);
      const prompt = document.getElementById("user-input") as HTMLTextAreaElement;
      prompt.focus();
      window.getSelection()!.removeAllRanges(); // Chromium: the textarea owns the selection now
      expect(window.getSelection()!.isCollapsed).toBe(true);

      const ev = pressCopy(prompt);
      await settle();
      // The textarea has NO selection of its own, so the gesture is the transcript's.
      expect(ev.defaultPrevented).toBe(true);
      expect(clip.written).toEqual([passage]);
    } finally {
      clip.restore();
    }
  });

  it("leaves a copy of the PROMPT's own text to the browser", async () => {
    await loadView();
    hostMessage({ type: "refresh", messages: [{ role: "assistant", content: "the passage", timestamp: 1 }] });
    selectMessage(0); // a transcript selection is still around, and must not win
    const clip = spyClipboard();
    try {
      const prompt = document.getElementById("user-input") as HTMLTextAreaElement;
      prompt.value = "typed by the user";
      prompt.focus();
      prompt.setSelectionRange(0, 5);

      const ev = pressCopy(prompt);
      await settle();
      expect(ev.defaultPrevented).toBe(false); // the browser's copy, as in any text field
      expect(clip.written).toEqual([]); // we did not put the transcript on the clipboard
    } finally {
      clip.restore();
    }
  });

  it("does nothing at all when there is no selection anywhere", async () => {
    await loadView();
    hostMessage({ type: "refresh", messages: [{ role: "assistant", content: "the passage", timestamp: 1 }] });
    window.getSelection()!.removeAllRanges();
    const clip = spyClipboard();
    try {
      const ev = pressCopy();
      await settle();
      expect(ev.defaultPrevented).toBe(false);
      expect(clip.written).toEqual([]);
    } finally {
      clip.restore();
    }
  });
});
