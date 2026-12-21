// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from "vitest";
import {
  posted,
  persistedState,
  setupDom,
  setupFixture,
  loadView,
  hostMessage,
} from "../../../tests/helpers/view-harness.test-utils";
import { tipTextOf } from "./tips";

// ONE fixture for the whole panel: every test starts from the same clean DOM, empty outbox and
// fresh module (see setupFixture in the harness).
beforeEach(() => {
  setupFixture();
});

describe("soft steering + pending bubbles (webview)", () => {
  function startWorking(): void {
    hostMessage({ type: "status", active: true });
  }

  it("holding Ctrl/Cmd to COPY does not yank the viewport down nor steal the focus", async () => {
    // The reported bug: reading above the bottom during a run, press ⌘ (half of ⌘C) and the
    // transcript jumped to the last message and the pill lit up. The modifier is an INDICATOR:
    // it must never move the view or focus the prompt.
    await loadView();
    startWorking();
    const list = document.getElementById("messages")!;
    // Park the reader above the bottom.
    Object.defineProperty(list, "scrollHeight", { value: 5000, configurable: true });
    Object.defineProperty(list, "clientHeight", { value: 800, configurable: true });
    list.scrollTop = 1000;
    (document.getElementById("autoscroll") as HTMLButtonElement).click(); // the reader parks
    list.dispatchEvent(new Event("scroll"));
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.blur();

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Meta", bubbles: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Control", bubbles: true }));

    expect(list.scrollTop).toBe(1000); // no jump to the bottom
    expect(document.activeElement).not.toBe(input); // no focus stolen from the selection
    // The indicator still does its job.
    expect(document.getElementById("insert-hint")!.classList.contains("is-steer")).toBe(true);
  });

  it("with text selected, a bare modifier is a COPY, not a steer: the pill stays quiet", async () => {
    await loadView();
    startWorking();
    const first = document.querySelector("#messages .msg")!;
    // A real selection over the transcript, exactly what a user drags before ⌘C.
    const range = document.createRange();
    range.selectNodeContents(first);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    expect(sel.toString().trim().length).toBeGreaterThan(0);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Meta", bubbles: true }));
    expect(document.getElementById("insert-hint")!.classList.contains("is-steer")).toBe(false);
    // …and the selection survives the keystroke, which is the point.
    expect(window.getSelection()!.toString()).toBe(sel.toString());
  });

  it("Copy reports the truth when the clipboard API is missing (no silent 'done')", async () => {
    // `navigator.clipboard?.writeText(...)` awaited resolves to undefined: reporting success there
    // meant claiming a copy that never happened, and skipping the legacy path.
    await loadView();
    const bubble = document.querySelector("#messages .msg")!;
    const sel = window.getSelection()!;
    const range = document.createRange();
    range.selectNodeContents(bubble);
    sel.removeAllRanges();
    sel.addRange(range);

    const legacy: boolean[] = [];
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    const realExec = document.execCommand;
    (document as unknown as { execCommand: (c: string) => boolean }).execCommand = (c: string) => {
      legacy.push(c === "copy");
      return true;
    };
    try {
      bubble.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      const [copy] = [...document.querySelectorAll("#ctx-menu button")] as HTMLButtonElement[];
      copy.click();
      await new Promise((r) => setTimeout(r, 10));
      expect(legacy).toEqual([true]); // the fallback ran…
      // …and with NO way to copy at all, the menu still closes without pretending anything.
      (document as unknown as { execCommand: () => boolean }).execCommand = () => false;
      bubble.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      const [copy2] = [...document.querySelectorAll("#ctx-menu button")] as HTMLButtonElement[];
      copy2.click();
      await new Promise((r) => setTimeout(r, 10));
      expect(document.getElementById("ctx-menu")!.classList.contains("hidden")).toBe(true);
    } finally {
      (document as unknown as { execCommand: unknown }).execCommand = realExec;
      Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    }
  });

  it("a fold header is a disclosure BUTTON: role, tab stop, keyboard and announced state", async () => {
    // `aria-expanded` on a bare div is announced to nobody, and a click-only div is unreachable
    // from the keyboard: the three transcript folds were both.
    await loadView();
    hostMessage({ type: "refresh", messages: [{ role: "assistant", content: "", thinking: "penso", timestamp: 1 }] });
    const header = document.querySelector(".thinking-header") as HTMLElement;
    const toggle = header.querySelector(".toggle") as HTMLElement;
    const body = document.querySelector(".thinking-body") as HTMLElement;
    expect(header.getAttribute("role")).toBe("button");
    expect(header.getAttribute("tabindex")).toBe("0");
    expect(header.getAttribute("aria-expanded")).toBe("false");

    // Enter opens it (space too), and the state follows both the click and the key.
    header.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(body.classList.contains("collapsed")).toBe(false);
    expect(header.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.classList.contains("is-open")).toBe(true);
    header.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
    expect(body.classList.contains("collapsed")).toBe(true);
    expect(header.getAttribute("aria-expanded")).toBe("false");
  });

  it("closing find disarms the debounce: nothing runs after the bar is gone", async () => {
    // Type, then Esc within the 120ms debounce: the timer stayed armed and fired after the close,
    // re-scanning the transcript and clearing a selection made in the meantime.
    await loadView();
    hostMessage({ type: "refresh", messages: [{ role: "assistant", content: "alpha beta", timestamp: 1 }] });
    const input = document.getElementById("find-input") as HTMLInputElement;
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", metaKey: true, ctrlKey: true }));
    input.value = "alpha";
    input.dispatchEvent(new Event("input")); // the debounce starts…
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); // …and we close

    // A selection made right after closing must survive the (cancelled) timer.
    const bubble = document.querySelector("#messages .msg")!;
    const sel = window.getSelection()!;
    const range = document.createRange();
    range.selectNodeContents(bubble);
    sel.removeAllRanges();
    sel.addRange(range);
    await new Promise((r) => setTimeout(r, 250)); // well past the debounce

    expect(window.getSelection()!.toString()).toContain("alpha beta");
    expect(document.getElementById("find-bar")!.classList.contains("hidden")).toBe(true);
  });

  it("finding text inside a FOLDED section opens it — the jump must land on something visible", async () => {
    // A folded body is display:none: the count was right and the scroll went nowhere.
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    // The payload is FLAT (id / name / arguments), as the host sends it.
    hostMessage({ type: "toolCall", id: "t1", name: "Read", arguments: { file_path: "a.ts" } });
    hostMessage({ type: "toolResult", toolCallId: "t1", output: "contenuto SEGRETO del file", isError: false });
    await new Promise((r) => setTimeout(r, 30));
    const card = document.querySelector(".msg.tool") as HTMLElement;
    const details = card.querySelector(".tool-details") as HTMLElement;
    const toggle = card.querySelector(".tool-toggle") as HTMLElement;
    const header = card.querySelector(".tool-header") as HTMLElement;
    expect(details.classList.contains("collapsed")).toBe(true); // born folded
    // The state lives on the CONTROL (the header), which is a disclosure button for AT.
    expect(header.getAttribute("role")).toBe("button");
    expect(header.getAttribute("aria-expanded")).toBe("false");

    const find = document.getElementById("find-input") as HTMLInputElement;
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", metaKey: true, ctrlKey: true }));
    find.value = "SEGRETO";
    find.dispatchEvent(new Event("input"));
    await new Promise((r) => setTimeout(r, 150));

    // Opening it is what makes the match visible at all…
    expect(details.classList.contains("collapsed")).toBe(false);
    // …and the header follows: chevron turned, state announced.
    expect(toggle.classList.contains("is-open")).toBe(true);
    expect(header.getAttribute("aria-expanded")).toBe("true");
    expect(document.getElementById("find-count")!.textContent).toBe("1/1");
  });

  it("a query of only spaces is not a search: no 'no match', no stale count", async () => {
    await loadView();
    hostMessage({ type: "refresh", messages: [{ role: "assistant", content: "alpha", timestamp: 1 }] });
    const input = document.getElementById("find-input") as HTMLInputElement;
    const count = document.getElementById("find-count") as HTMLElement;
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", metaKey: true, ctrlKey: true }));
    input.value = "alpha";
    input.dispatchEvent(new Event("input"));
    await new Promise((r) => setTimeout(r, 150));
    expect(count.textContent).toBe("1/1");

    input.value = "   ";
    input.dispatchEvent(new Event("input"));
    await new Promise((r) => setTimeout(r, 150));
    expect(count.textContent).toBe(""); // a blank query says nothing at all
    expect(count.classList.contains("none")).toBe(false);
  });

  it("a right-click on a selection shows OUR menu with Copy enabled", async () => {
    // The transcript's prose menu is ours (the host's is not a contract): a right-click on a
    // selection must offer Copy, and it must never be swallowed.
    await loadView();
    const menu = document.getElementById("ctx-menu") as HTMLElement;
    const bubble = document.querySelector("#messages .msg")!;
    const sel = window.getSelection()!;
    const range = document.createRange();
    range.selectNodeContents(bubble);
    sel.removeAllRanges();
    sel.addRange(range);

    const onSelection = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    bubble.dispatchEvent(onSelection);
    expect(onSelection.defaultPrevented).toBe(true); // we own the menu here
    expect(menu.classList.contains("hidden")).toBe(false);
    const [copy] = [...menu.querySelectorAll("button")] as HTMLButtonElement[];
    expect(copy.disabled).toBe(false); // a selection is there: Copy is live
    expect(sel.toString().length).toBeGreaterThan(0);

    // …and the same on a CONTROL inside the transcript when the selection is over it: the
    // everyday case (select a line in a tool card, right-click to copy).
    menu.classList.add("hidden");
    const header = document.createElement("div");
    header.className = "tool-header";
    header.textContent = "read_file";
    document.getElementById("messages")!.appendChild(header);
    const r2 = document.createRange();
    r2.selectNodeContents(header);
    sel.removeAllRanges();
    sel.addRange(r2);
    const onControl = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    header.dispatchEvent(onControl);
    // A control header keeps the host's menu (it is chrome, not prose).
    expect(onControl.defaultPrevented).toBe(false);
    expect(menu.classList.contains("hidden")).toBe(true);
  });

  it("while working, Enter queues the message (no optimistic user bubble)", async () => {
    await loadView();
    startWorking();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    const before = document.querySelectorAll("#messages .msg.user").length;
    input.value = "then also check Milan";

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

    const send = posted.find((m: any) => m.type === "send") as any;
    expect(send).toMatchObject({ type: "send", mode: "queue", text: "then also check Milan" });
    expect(typeof send.id).toBe("string");
    // No optimistic user bubble: the host owns the pending bubble.
    expect(document.querySelectorAll("#messages .msg.user").length).toBe(before);
    expect(input.value).toBe("");
  });

  it("while working, Ctrl+Enter steers", async () => {
    await loadView();
    startWorking();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "no, use Rome";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
    expect(posted.find((m: any) => m.type === "send")).toMatchObject({ mode: "steer", text: "no, use Rome" });
  });

  it("while idle, Enter sends normally (no mode)", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "hello";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    const send = posted.find((m: any) => m.type === "send") as any;
    expect(send.text).toBe("hello");
    expect(send.mode).toBeUndefined();
    // Idle sends are optimistic: the user bubble appears at once.
    expect(document.querySelectorAll("#messages .msg.user").length).toBeGreaterThan(0);
  });

  it("renders pending bubbles and cancels them", async () => {
    await loadView();
    hostMessage({
      type: "pending",
      items: [
        { id: "q1", mode: "queue", text: "later" },
        { id: "s1", mode: "steer", text: "not Florence" },
      ],
    });
    const area = document.getElementById("pending-area") as HTMLElement;
    expect(area.classList.contains("hidden")).toBe(false);
    const rows = area.querySelectorAll(".pending-msg");
    expect(rows.length).toBe(2);
    // Steer group first, queue group below — even though q1 arrived first.
    expect(rows[0].classList.contains("pending-steer")).toBe(true);
    expect(rows[0].textContent).toContain("Steer");
    expect(rows[1].querySelector(".mode-pill-label")?.textContent).toBe("Queue");

    (rows[1].querySelector(".pending-cancel") as HTMLButtonElement).click();
    expect(posted).toContainEqual({ type: "cancelPending", id: "q1" });

    hostMessage({ type: "pending", items: [] });
    // With nothing pending the whole SECTION goes away (header included).
    expect((document.getElementById("pending-section") as HTMLElement).classList.contains("hidden")).toBe(true);
  });

  it("a CHANGE in the pending footer brings the caret back to the prompt", async () => {
    await loadView();
    const prompt = document.getElementById("user-input") as HTMLTextAreaElement;
    const two = [
      { id: "q1", mode: "queue" as const, text: "later" },
      { id: "s1", mode: "steer" as const, text: "not Florence" },
    ];
    // Prime the baseline, then move the caret away: a RE-PUSH of the SAME list is what a
    // reload sends, and it must leave the reader exactly where they are.
    hostMessage({ type: "pending", items: two });
    prompt.blur();
    hostMessage({ type: "pending", items: two });
    expect(document.activeElement).not.toBe(prompt);

    // ADDING one: the user is talking about the run in progress.
    prompt.blur();
    hostMessage({ type: "pending", items: [...two, { id: "q2", mode: "queue" as const, text: "also" }] });
    expect(document.activeElement).toBe(prompt);

    // CONVERTING one (same id, other mode) is a Queue <-> Steer switch.
    prompt.blur();
    hostMessage({ type: "pending", items: [{ ...two[0], mode: "steer" as const }, two[1]] });
    expect(document.activeElement).toBe(prompt);

    // CANCELLING one.
    prompt.blur();
    hostMessage({ type: "pending", items: [two[1]] });
    expect(document.activeElement).toBe(prompt);
  });

  it("holding the modifier lights the hint but does NOT bring the caret back", async () => {
    // It used to focus the prompt here, to "bring the caret where the next keystroke belongs" —
    // but that same keystroke is ⌘C, and focusing the prompt discarded the selection being
    // copied. The caret returns when the user actually SENDS (or a pending item changes), not
    // when a modifier is merely held.
    await loadView();
    hostMessage({ type: "status", active: true }); // a run is in progress
    const prompt = document.getElementById("user-input") as HTMLTextAreaElement;
    prompt.blur();
    // Holding Ctrl really flips the mode: the next message becomes a STEER.
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Control", ctrlKey: true }));
    expect(document.getElementById("insert-hint")!.classList.contains("is-steer")).toBe(true);
    expect(document.activeElement).not.toBe(prompt);
    // Release it, so the module state does not leak into the next test.
    window.dispatchEvent(new KeyboardEvent("keyup", { key: "Control" }));
  });

  it("the Steer modifier is the OS's own: ⌘ on macOS, Ctrl on Windows/Linux", async () => {
    const setUa = (ua: string): void => {
      Object.defineProperty(window.navigator, "userAgent", { value: ua, configurable: true });
    };
    const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15";
    const WIN = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36";
    const LINUX = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36";
    const isSteer = () => document.getElementById("insert-hint")!.classList.contains("is-steer");
    /** Hold the key, READ the hint, then release: the state exists only while it is held. */
    const holdAndRead = (key: string): boolean => {
      window.getSelection()?.removeAllRanges(); // a leftover selection reads as a copy gesture
      window.dispatchEvent(new Event("blur")); // start from "nothing held"
      window.dispatchEvent(new KeyboardEvent("keydown", { key }));
      const lit = isSteer();
      window.dispatchEvent(new KeyboardEvent("keyup", { key }));
      return lit;
    };

    // macOS: ⌘ works, and Ctrl is an accepted alias (the hint says "Ctrl/Cmd").
    setUa(MAC);
    await loadView();
    hostMessage({ type: "status", active: true });
    expect(holdAndRead("Meta")).toBe(true);
    expect(holdAndRead("Control")).toBe(true);

    // Windows/Linux: Ctrl works, but a bare Win/Super key belongs to the OS, not to us.
    for (const ua of [WIN, LINUX]) {
      setUa(ua);
      await loadView();
      hostMessage({ type: "status", active: true });
      expect(holdAndRead("Meta")).toBe(false);
      expect(holdAndRead("Control")).toBe(true);
    }
    setUa(MAC);
  });

  it("Ctrl/Cmd+Enter steers on every OS; Shift+Enter is always a newline", async () => {
    // ONE loaded view: reloading it per platform would leave the previous instances (which still
    // own the session's activeId) answering the keystrokes with their own stale state.
    const setUa = (ua: string): void => {
      Object.defineProperty(window.navigator, "userAgent", { value: ua, configurable: true });
    };
    const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)";
    const WIN = "Mozilla/5.0 (Windows NT 10.0; Win64; x64)";
    setUa(MAC);
    await loadView();
    window.getSelection()?.removeAllRanges();
    hostMessage({ type: "status", active: true });

    const sendMode = (init: KeyboardEventInit): string | undefined => {
      window.dispatchEvent(new Event("blur")); // nothing held ("blur" is the app's own reset)
      posted.length = 0;
      const input = document.getElementById("user-input") as HTMLTextAreaElement;
      input.value = "no, use Rome";
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, ...init }));
      return (posted.find((m: any) => m.type === "send") as any)?.mode;
    };

    setUa(MAC);
    expect(sendMode({ metaKey: true })).toBe("steer");
    setUa(WIN);
    expect(sendMode({ ctrlKey: true })).toBe("steer");
    // Shift+Enter never sends, anywhere: the browser inserts the newline.
    expect(sendMode({ shiftKey: true })).toBeUndefined();
    expect(sendMode({ metaKey: true, shiftKey: true })).toBeUndefined();
    // The Windows/Super key is the OS's: ⌘+Enter is not a steer there.
    expect(sendMode({ metaKey: true })).toBe("queue");
    setUa(MAC);
  });

  it("a right-click on a control is suppressed only on macOS (Ctrl+click is a click there)", async () => {
    const setUa = (ua: string): void => {
      Object.defineProperty(window.navigator, "userAgent", { value: ua, configurable: true });
    };
    const rightClickControl = (): boolean => {
      const ev = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
      (document.querySelector("button") as HTMLElement).dispatchEvent(ev);
      return ev.defaultPrevented;
    };

    setUa("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)");
    await loadView();
    window.getSelection()?.removeAllRanges();
    expect(rightClickControl()).toBe(true);

    setUa("Mozilla/5.0 (Windows NT 10.0; Win64; x64)");
    await loadView();
    window.getSelection()?.removeAllRanges();
    expect(rightClickControl()).toBe(false); // native menu, nothing hijacked
    setUa("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)");
  });

  it("offers a convert button on each bubble, labelled with the EFFECT it will have", async () => {
    await loadView();
    hostMessage({
      type: "pending",
      items: [
        { id: "q1", mode: "queue", text: "later" },
        { id: "s1", mode: "steer", text: "not Florence" },
      ],
    });
    const rows = [...document.querySelectorAll("#pending-area .pending-msg")];
    const steer = rows[0].querySelector(".pending-convert") as HTMLButtonElement;
    const queued = rows[1].querySelector(".pending-convert") as HTMLButtonElement;

    // On a steer: the button OFFERS the queue, and says what that means.
    expect(steer.querySelector(".mode-pill-label")?.textContent).toBe("→ Queue");
    expect(tipTextOf(steer)).toMatch(/after the run/i);
    // On a queued message: the button OFFERS the steer, i.e. delivery FIRST.
    expect(queued.querySelector(".mode-pill-label")?.textContent).toBe("→ Steer");
    expect(tipTextOf(queued)).toMatch(/first/i);
    // The TWO commands are ONE width: each carries the badge's ruler (both directions, stacked in
    // one cell, hidden), so a steer row's "→ Queue" is exactly as wide as a queued row's "→ Steer"
    // and converting a message cannot resize the button under the pointer.
    for (const btn of [steer, queued]) {
      const ruler = btn.querySelector(".mode-pill-sizer");
      expect([...(ruler?.children ?? [])].map((c) => c.textContent)).toEqual(["→ Queue", "→ Steer"]);
      expect(ruler?.getAttribute("aria-hidden")).toBe("true");
      expect(btn.querySelector(".mode-pill-label")).toBeTruthy();
    }
    // The row is mode mark + badge + message + commands: the MARK LEADS, in the place a tool call
    // wears its own icon, and the commands close it. There is no fold any more (see the module
    // comment in pending-section.ts), so the mark takes the fold's old place instead of following it.
    const row = rows[0];
    expect(row.firstElementChild).toBe(row.querySelector(".pending-mark"));
    expect(row.children[1]).toBe(row.querySelector(".pending-badge"));
    // Each mode wears its OWN arrow of the same pair: steer cuts the line, so the arrow reaches
    // the TOP; a queued message waits at the END, so its arrow leaves the bottom.
    expect(row.querySelector(".pending-mark svg")).toBeTruthy();
    expect(row.querySelector(".pending-mark")?.innerHTML).toContain("m16 8-3-3 3-3");
    expect(rows[1].querySelector(".pending-mark")?.innerHTML).toContain("m16 16-3 3 3 3");
    // ONE pill width, measured on the WIDER of the two labels: every badge carries a hidden sizer
    // holding BOTH ("Queue" and "Steer") and reads out only its own label — converting a message
    // cannot resize it, and the footer hint (same sizer, same recipe) is exactly as wide.
    const sizer = row.querySelector(".pending-badge .mode-pill-sizer");
    expect([...(sizer?.children ?? [])].map((c) => c.textContent)).toEqual(["Queue", "Steer"]);
    expect(row.querySelector(".pending-badge .mode-pill-label")?.textContent).toBe("Steer");
    expect(rows[1].querySelector(".pending-badge .mode-pill-label")?.textContent).toBe("Queue");
    expect(sizer?.getAttribute("aria-hidden")).toBe("true");
    const actions = row.querySelector(".pending-actions");
    expect(actions?.contains(steer)).toBe(true);
    expect(actions?.children.length).toBe(2);
    // The text is the middle column, so the attachments can sit under it.
    expect(row.querySelector(".pending-main > .pending-text")).toBeTruthy();
  });

  it("posts the conversion, asking for the OPPOSITE mode", async () => {
    await loadView();
    hostMessage({
      type: "pending",
      items: [
        { id: "q1", mode: "queue", text: "later" },
        { id: "s1", mode: "steer", text: "not Florence" },
      ],
    });
    const rows = [...document.querySelectorAll("#pending-area .pending-msg")];

    (rows[0].querySelector(".pending-convert") as HTMLButtonElement).click();
    (rows[1].querySelector(".pending-convert") as HTMLButtonElement).click();

    expect(posted).toContainEqual({ type: "setPendingMode", id: "s1", mode: "queue" });
    expect(posted).toContainEqual({ type: "setPendingMode", id: "q1", mode: "steer" });
  });

  it("shows the WHOLE pending text: multi-line, no truncation", async () => {
    await loadView();
    const long = "first line\nsecond line\n" + "x".repeat(300);
    hostMessage({ type: "pending", items: [{ id: "q1", mode: "queue", text: long }] });
    const body = document.querySelector("#pending-area .pending-text") as HTMLElement;

    // The full text is in the DOM (the earlier version ellipsised it after one
    // line); wrapping and the section scroll are CSS, asserted in view-html.test.ts.
    expect(body.textContent).toBe(long);
    expect(body.textContent).toContain("\n");
  });

  it("shows a message's attachments INSIDE its bubble, as a user bubble does", async () => {
    await loadView();
    hostMessage({
      type: "pending",
      items: [
        {
          id: "q1",
          mode: "queue",
          text: "look at these",
          attachments: [
            { name: "shot.png", size: 10, isImage: true, dataUri: "data:image/png;base64,AAAA" },
            { name: "notes.txt", size: 5 },
          ],
        },
      ],
    });
    const row = document.querySelector("#pending-area .pending-msg") as HTMLElement;
    const extras = row.querySelector(".pending-extras") as HTMLElement;
    // The SAME row a user bubble renders: the image as a clickable thumbnail…
    expect((extras.querySelector("img") as HTMLImageElement).getAttribute("src")).toBe("data:image/png;base64,AAAA");
    // …and the non-image as a card carrying its name.
    expect(extras.textContent).toContain("notes.txt");
    // The paperclip still leads the text (the row says WHAT is attached at a glance).
    expect(row.querySelector(".pending-text")?.textContent).toContain("📎");
    // Attachments and all: the row shows everything at once — there is no fold to open them.
    expect(row.classList.contains("text-collapsed")).toBe(false);
    expect(row.querySelector(".pending-toggle")).toBeNull();
  });

  /**
   * The per-row fold is GONE (see the module comment in pending-section.ts): what a row typed
   * while the agent works can never be collapsible, so the only fold left is the SECTION header.
   * These tests hold that door shut — the machinery was measured, re-measured on resize and kept
   * in sync with a class, and it must not creep back one element at a time.
   */
  describe("a pending row is always whole", () => {
    it("has no fold control at all, and is never born collapsed", async () => {
      await loadView();
      hostMessage({
        type: "pending",
        items: [
          { id: "q1", mode: "queue", text: "short" },
          { id: "s1", mode: "steer", text: "also short" },
        ],
      });
      const rows = [...document.querySelectorAll<HTMLElement>("#pending-area .pending-msg")];
      expect(rows).toHaveLength(2);
      // No chevron, no `text-collapsed` — not even on the row just typed, and not even
      // when a measurement would have said "two lines" (nothing measures any more).
      expect(rows.every((r) => r.querySelector(".pending-toggle") === null)).toBe(true);
      expect(rows.every((r) => !r.classList.contains("text-collapsed"))).toBe(true);
      expect(document.querySelectorAll("#pending-area button[aria-expanded]")).toHaveLength(0);
    });

    it("leads with the MARK, then the badge, then the text, then the commands", async () => {
      await loadView();
      hostMessage({ type: "pending", items: [{ id: "q1", mode: "queue", text: "later" }] });
      const row = document.querySelector<HTMLElement>("#pending-area .pending-msg")!;
      // The mark now takes the fold's old place: the eye lands on it first, exactly where a tool
      // call wears its icon.
      expect(row.children[0]).toBe(row.querySelector(".pending-mark"));
      expect(row.children[1]).toBe(row.querySelector(".pending-badge"));
      expect(row.children[2]).toBe(row.querySelector(".pending-main"));
      expect(row.children[3]).toBe(row.querySelector(".pending-actions"));
    });
  });

  describe("the pending section collapses like the sessions list", () => {
    it("starts expanded, and the header collapses/expands the list", async () => {
      await loadView();
      hostMessage({
        type: "pending",
        items: [
          { id: "q1", mode: "queue", text: "later" },
          { id: "s1", mode: "steer", text: "now" },
        ],
      });
      const head = document.getElementById("pending-head") as HTMLElement;
      const area = document.getElementById("pending-area") as HTMLElement;
      expect(area.classList.contains("hidden")).toBe(false);
      expect(head.getAttribute("aria-expanded")).toBe("true");

      head.click();

      expect(area.classList.contains("hidden")).toBe(true);
      expect(head.getAttribute("aria-expanded")).toBe("false");
      expect(head.querySelector(".toggle")?.classList.contains("is-open") ?? false).toBe(false);

      head.click();
      expect(area.classList.contains("hidden")).toBe(false);
      expect(head.querySelector(".toggle")?.classList.contains("is-open") ?? false).toBe(true);
    });

    it("answers to Enter/Space too (a header that is a control, not a decoration)", async () => {
      await loadView();
      hostMessage({ type: "pending", items: [{ id: "q1", mode: "queue", text: "later" }] });
      const head = document.getElementById("pending-head") as HTMLElement;
      const area = document.getElementById("pending-area") as HTMLElement;

      head.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      expect(area.classList.contains("hidden")).toBe(true);
      head.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
      expect(area.classList.contains("hidden")).toBe(false);
    });

    it("shows the counts in the header, so a collapsed section still says what is waiting", async () => {
      await loadView();
      hostMessage({
        type: "pending",
        items: [
          { id: "q1", mode: "queue", text: "a" },
          { id: "q2", mode: "queue", text: "b" },
          { id: "s1", mode: "steer", text: "c" },
        ],
      });

      expect((document.getElementById("pending-head-text") as HTMLElement).textContent).toBe("Steer (1) · Queue (2)");
    });

    it("keeps the counts header VISIBLE while the section is collapsed", async () => {
      // The header is the stable label of the area, not an artefact of collapsing:
      // it stays put, so a collapsed block still says what is waiting.
      await loadView();
      hostMessage({
        type: "pending",
        items: [
          { id: "q1", mode: "queue", text: "a" },
          { id: "s1", mode: "steer", text: "b" },
        ],
      });
      const section = document.getElementById("pending-section") as HTMLElement;
      const head = document.getElementById("pending-head") as HTMLElement;
      const area = document.getElementById("pending-area") as HTMLElement;

      head.click();

      expect(section.classList.contains("hidden")).toBe(false); // still there
      expect(head.textContent).toContain("Steer (1)"); // the count sits in parentheses
      expect(head.textContent).toContain("Queue (1)");
      expect(area.classList.contains("hidden")).toBe(true); // only the items fold
    });

    it("re-opens a collapsed section when a NEW message arrives", async () => {
      await loadView();
      hostMessage({ type: "pending", items: [{ id: "q1", mode: "queue", text: "one" }] });
      const head = document.getElementById("pending-head") as HTMLElement;
      const area = document.getElementById("pending-area") as HTMLElement;
      head.click();
      expect(area.classList.contains("hidden")).toBe(true);

      hostMessage({
        type: "pending",
        items: [
          { id: "q1", mode: "queue", text: "one" },
          { id: "q2", mode: "queue", text: "two" },
        ],
      });

      expect(area.classList.contains("hidden")).toBe(false);
    });

    it("keeps a deliberate collapse when an item is DELIVERED (only new ones re-open)", async () => {
      await loadView();
      hostMessage({
        type: "pending",
        items: [
          { id: "q1", mode: "queue", text: "one" },
          { id: "q2", mode: "queue", text: "two" },
        ],
      });
      const head = document.getElementById("pending-head") as HTMLElement;
      const area = document.getElementById("pending-area") as HTMLElement;
      head.click();

      hostMessage({ type: "pending", items: [{ id: "q2", mode: "queue", text: "two" }] });

      expect(area.classList.contains("hidden")).toBe(true);
    });
  });

  it("groups steers above queued messages, each group in arrival order", async () => {
    await loadView();
    hostMessage({
      type: "pending",
      items: [
        { id: "q1", mode: "queue", text: "queue one" },
        { id: "s1", mode: "steer", text: "steer one" },
        { id: "q2", mode: "queue", text: "queue two" },
        { id: "s2", mode: "steer", text: "steer two" },
      ],
    });
    const rows = [...document.querySelectorAll("#pending-area .pending-msg")].map((r) => r.textContent);
    expect(rows).toEqual([
      expect.stringContaining("steer one"),
      expect.stringContaining("steer two"),
      expect.stringContaining("queue one"),
      expect.stringContaining("queue two"),
    ]);
  });

  it("turns a steer into a real user bubble when the host reports it applied", async () => {
    await loadView();
    hostMessage({ type: "pending", items: [{ id: "s1", mode: "steer", text: "not Florence" }] });
    hostMessage({ type: "steerApplied", ids: ["s1"], content: "not Florence" });
    const last = document.querySelector("#messages .msg.user:last-of-type") as HTMLElement;
    expect(last.textContent).toContain("not Florence");
    expect(last.classList.contains("steer-msg")).toBe(true);
  });

  it("puts a HANDED-BACK steer in the box instead of sending it", async () => {
    await loadView(); // the active session is "a"
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "already drafted";
    hostMessage({ type: "pending", items: [{ id: "s1", mode: "steer", text: "use tabs" }] });

    // The run stopped on its own terms, so this steer has no turn left to land on.
    hostMessage({ type: "steerReturned", sessionId: "a", text: "use tabs" });

    // APPENDED, never overwritten: a hand-back must not eat what was already there.
    expect(input.value).toBe("already drafted\n\nuse tabs");
    // It is NOT a message: the transcript stays as it was, and the words go where a message
    // that never left the composer belongs.
    expect(document.querySelector("#messages .msg.user.steer-msg")).toBeNull();
    //…and it survives the tab going away, like any other draft.
    expect(persistedState.drafts).toBeUndefined(); // nothing written for the LIVE box
  });

  it("hands a BACKGROUND session's steer back to ITS OWN draft, not to the visible box", async () => {
    await loadView(); // active "a", "b" open in the background
    const input = document.getElementById("user-input") as HTMLTextAreaElement;

    hostMessage({ type: "steerReturned", sessionId: "b", text: "order by name" });

    // The words belong to b: they are not dropped here, and they do not leak into a.
    expect(input.value).toBe("");
    expect(persistedState.drafts).toEqual({ b: "order by name" });
  });

  it("renders a QUEUED message's bubble when the host says it started running", async () => {
    await loadView();
    // The view never appends a bubble for a queued message: it waits in the
    // pending footer, and the host tells the view when it actually runs.
    hostMessage({ type: "pending", items: [{ id: "q1", mode: "queue", text: "look here" }] });
    hostMessage({
      type: "userMessage",
      content: "look here",
      images: ["data:image/png;base64,iVBORw0KGgo="],
      attachments: [{ name: "relazione.pdf", path: "/tmp/relazione.pdf", size: 42, isImage: false }],
    });
    const last = document.querySelector("#messages .msg.user:last-of-type") as HTMLElement;
    expect(last.textContent).toContain("look here");
    expect(last.querySelector(".msg-attachments")).not.toBeNull();
    expect(last.querySelector(".msg-attach-file-name")?.textContent).toBe("relazione.pdf");
  });

  it("renders a STEERED message's attachments in the live bubble", async () => {
    await loadView();
    hostMessage({
      type: "steerApplied",
      ids: ["s1"],
      content: "look at this",
      images: ["data:image/png;base64,iVBORw0KGgo="],
      attachments: [
        { name: "report.pdf", path: "/tmp/report.pdf", size: 12, isImage: false },
        { name: "shot.png", path: "", size: 3, isImage: true },
      ],
    });
    const last = document.querySelector("#messages .msg.user:last-of-type") as HTMLElement;
    // The bug: the files reached the model but the bubble was built with the
    // text alone, so no attachment row was rendered at all.
    expect(last.querySelector(".msg-attachments")).not.toBeNull();
    expect(last.querySelector(".msg-attach-file-name")?.textContent).toBe("report.pdf");
    expect(last.textContent).toContain("look at this");
  });

  it("shows a paperclip in a pending row that carries attachments, even with text", async () => {
    await loadView();
    hostMessage({
      type: "pending",
      items: [
        { id: "q1", mode: "queue", text: "andrea", attachments: [{ name: "relazione.pdf", size: 10 }] },
        { id: "q2", mode: "queue", text: "no attachments" },
        { id: "q3", mode: "queue", text: "", attachments: [{ name: "foto.png", size: 4 }] },
      ],
    });
    const rows = [...document.querySelectorAll("#pending-area .pending-msg")];
    const text = (i: number) => rows[i].querySelector(".pending-text") as HTMLElement;
    // Text AND a file: the paperclip is what makes the file visible at all.
    expect(text(0).textContent).toBe("📎 andrea");
    // …and the names stay reachable through the tooltip.
    expect(text(0).getAttribute("title")).toBe("andrea\nrelazione.pdf");
    // No attachments: no paperclip.
    expect(text(1).textContent).toBe("no attachments");
    // Attachment-only still shows the names as the body, now behind the clip.
    expect(text(2).textContent).toBe("📎 foto.png");
  });

  it("marks a historical steer message with the steer class", async () => {
    setupDom({
      messages: [
        { role: "user", content: "start", timestamp: 1 },
        { role: "assistant", content: "working", timestamp: 2 },
        { role: "user", content: "correction", timestamp: 3, steer: true },
      ],
    });
    await loadView();
    const steers = document.querySelectorAll("#messages .msg.user.steer-msg");
    expect(steers.length).toBe(1);
    expect(steers[0].textContent).toContain("correction");
  });
});
describe("the test platform is PINNED (otherwise the suite mirrors the host OS)", () => {
  it("jsdom would report the HOST's OS — the fixture overrides it with a known one", async () => {
    // Why this test exists: the CI runs on Ubuntu and Windows, where jsdom's own UA says `linux` /
    // `win32`. Anything reading `navigator.userAgent` (the ⌘/Ctrl matrix, the Chrome-only
    // context-menu suppression) then behaves one way on the maintainer's Mac and another on the
    // build machines — which is exactly how four tests were green here and red there, while the
    // non-macOS branches were never executed anywhere.
    //
    // `setupFixture` pins it. This asserts the PIN, not the value jsdom would have chosen, so it is
    // deterministic on every OS: remove the pin and it fails wherever it runs.
    setupFixture();
    expect(navigator.userAgent).toContain("Macintosh");
    // …and the app reads the SAME source it is pinned to.
    expect(navigator.userAgent).toMatch(/Macintosh|Mac OS X/);
  });
});
describe("Insert-in hint — Queue/Steer (webview)", () => {
  const hint = () => document.getElementById("insert-hint") as HTMLElement;
  // The pill, and the LABEL inside it: the pill also holds a hidden sizer (both mode names), so its
  // textContent is not what the user reads.
  const pill = () => document.getElementById("insert-hint-word") as HTMLElement;
  const word = () => pill().querySelector(".mode-pill-label") as HTMLElement;
  const input = () => document.getElementById("user-input") as HTMLTextAreaElement;

  it("defaults to Queue and is dim while idle", async () => {
    await loadView();
    expect(word().textContent).toBe("Queue");
    // The pill measures BOTH mode names, not the one on screen: a hidden sizer shares its grid cell
    // with the visible label, exactly like a pending badge, so the two boxes are the same width and
    // switching Queue ⇄ Steer never resizes this one.
    const sizer = pill().querySelector(".mode-pill-sizer") as HTMLElement;
    expect([...sizer.children].map((c) => c.textContent)).toEqual(["Queue", "Steer"]);
    expect(sizer.getAttribute("aria-hidden")).toBe("true");
    // Not a button any more: idleness is the dimmed class, not `disabled`.
    expect(hint().classList.contains("is-idle")).toBe(true);
    expect(hint().classList.contains("is-steer")).toBe(false);
    hostMessage({ type: "status", active: true });
    expect(hint().classList.contains("is-idle")).toBe(false);
    expect(word().textContent).toBe("Queue");
    hostMessage({ type: "status", active: false });
    expect(hint().classList.contains("is-idle")).toBe(true);
  });

  it("is a plain indicator: it is not a button and has no click handler", async () => {
    await loadView();
    hostMessage({ type: "status", active: true });
    expect(hint().querySelector("button")).toBe(null);
    hint().click();
    expect(word().textContent).toBe("Queue");
    hint().click();
    expect(word().textContent).toBe("Queue");
  });

  it("shows Steer ONLY while working with Ctrl/Cmd held, reverts on release", async () => {
    await loadView();
    // idle: the modifier has no effect
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Control" }));
    expect(word().textContent).toBe("Queue");
    // working: the already-held modifier now shows Steer
    hostMessage({ type: "status", active: true });
    expect(word().textContent).toBe("Steer");
    expect(hint().classList.contains("is-steer")).toBe(true);
    window.dispatchEvent(new KeyboardEvent("keyup", { key: "Control" }));
    expect(word().textContent).toBe("Queue");
    expect(hint().classList.contains("is-steer")).toBe(false);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Meta" }));
    expect(word().textContent).toBe("Steer");
    // the run ends while the modifier is held → back to Queue
    hostMessage({ type: "status", active: false });
    expect(word().textContent).toBe("Queue");
  });

  it("suppresses the native context menu on controls but keeps it in the prompt", async () => {
    await loadView();
    const onButton = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    (document.getElementById("ctl-toggle-btn") as HTMLButtonElement).dispatchEvent(onButton);
    expect(onButton.defaultPrevented).toBe(true);

    const onInput = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    input().dispatchEvent(onInput);
    expect(onInput.defaultPrevented).toBe(false);
  });

  it("blur releases the Ctrl/Cmd override", async () => {
    await loadView();
    hostMessage({ type: "status", active: true });
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Meta" }));
    expect(word().textContent).toBe("Steer");
    window.dispatchEvent(new Event("blur"));
    expect(word().textContent).toBe("Queue");
  });

  it("a sent steer stays Steer while the key is held, Queue once released", async () => {
    await loadView();
    hostMessage({ type: "status", active: true });
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Control" }));
    input().value = "use Rome";
    input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
    expect(posted.find((m: any) => m.type === "send")).toMatchObject({ mode: "steer" });
    expect(word().textContent).toBe("Steer"); // still held
    window.dispatchEvent(new KeyboardEvent("keyup", { key: "Control" }));
    expect(word().textContent).toBe("Queue");
  });

  it("the working bar NAMES the tool that is running — and keeps it until the LAST one lands", async () => {
    // The rule, in one place: the name belongs to a call that has NOT finished. It used to be
    // cleared by ANY result, so with two calls in flight (Parallel, or a sub-agent's own tools) the
    // bar dropped the name while work was still happening — which read as random.
    await loadView();
    const bar = document.getElementById("working-bar") as HTMLElement;
    hostMessage({ type: "status", active: true });
    expect(bar.textContent).toBe("● Working...");

    // A call starts: the name appears.
    hostMessage({ type: "toolCall", id: "c1", name: "Shell", arguments: {} });
    expect(bar.textContent).toContain("Shell");

    // A SECOND call starts before the first lands: the newest name wins.
    hostMessage({ type: "toolCall", id: "c2", name: "Read", arguments: {} });
    expect(bar.textContent).toContain("Read");

    // The FIRST result lands: `Read` may still be running, so the name does not vanish.
    hostMessage({ type: "toolResult", toolCallId: "c1", output: "ok", isError: false });
    expect(bar.textContent).toContain("Read");
    // The last one lands: back to plain, and no leftover name.
    hostMessage({ type: "toolResult", toolCallId: "c2", output: "ok", isError: false });
    expect(bar.textContent).toBe("● Working...");
  });

  it("a Delegate call says sub-agent, not the tool name", async () => {
    await loadView();
    const bar = document.getElementById("working-bar") as HTMLElement;
    hostMessage({ type: "status", active: true });
    hostMessage({ type: "toolCall", id: "d1", name: "Delegate", arguments: {} });
    expect(bar.textContent).toContain("sub-agent");
    expect(bar.textContent).not.toContain("Delegate");
  });

  it("a result for an UNKNOWN call does not disturb the name of the real one", async () => {
    // The host can deliver a result for an id this panel never saw (a rebuild raced it). It must be
    // inert: the map is the truth for the bar, so the pending call keeps its name and the stray id
    // does not clear it. (The `delete` outside the `if` is DEFENSIVE — see the comment there: it
    // cannot be reached through the public events, because `get` and `delete` share the same map.)
    await loadView();
    const bar = document.getElementById("working-bar") as HTMLElement;
    hostMessage({ type: "status", active: true });
    hostMessage({ type: "toolCall", id: "c1", name: "Shell", arguments: {} });
    expect(bar.textContent).toContain("Shell");
    hostMessage({ type: "toolResult", toolCallId: "something-else", output: "ok", isError: false });
    expect(bar.textContent).toContain("Shell"); // c1 is still pending: the name is still true
    hostMessage({ type: "toolResult", toolCallId: "c1", output: "ok", isError: false });
    expect(bar.textContent).toBe("● Working...");
  });

  it("shows the working bar when a run starts without an optimistic send (queued dispatch)", async () => {
    await loadView();
    const bar = document.getElementById("working-bar") as HTMLElement;
    expect(bar.classList.contains("hidden")).toBe(true);
    // A queued message the host dispatches only sends `status`, not a local
    // send: the bar must still appear.
    hostMessage({ type: "status", active: true });
    expect(bar.classList.contains("hidden")).toBe(false);
    hostMessage({ type: "done" });
    expect(bar.classList.contains("hidden")).toBe(true);
  });

  it("Enter steers while Ctrl/Cmd is held", async () => {
    await loadView();
    hostMessage({ type: "status", active: true });
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Control" }));
    input().value = "use Rome";
    input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
    expect(posted.find((m: any) => m.type === "send")).toMatchObject({ mode: "steer", text: "use Rome" });
  });

  it("the play key steers while Ctrl/Cmd is held", async () => {
    await loadView();
    hostMessage({ type: "status", active: true });
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Meta" }));
    input().value = "use Rome";
    (document.getElementById("send-btn") as HTMLButtonElement).dispatchEvent(
      new MouseEvent("click", { bubbles: true }),
    );
    expect(posted.find((m: any) => m.type === "send")).toMatchObject({ mode: "steer", text: "use Rome" });
  });

  it("a keyup swallowed by a system overlay does not leave Steer stuck (macOS ⌘⇧4 / ⌘⇧5)", async () => {
    // The screenshot / screen-recording overlay takes Cmd's keyup for itself, and the VS Code window
    // is never deactivated — so neither `keyup` nor `blur` ever reaches this page (field report: "the
    // steer state stays stuck"). The next ordinary KEY carries the real modifier state, so the
    // pill cannot stay lit until the user happens to tap Ctrl/Cmd again.
    await loadView();
    hostMessage({ type: "status", active: true });
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Meta", metaKey: true }));
    expect(word().textContent).toBe("Steer");

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "a", metaKey: false, ctrlKey: false }));

    expect(word().textContent).toBe("Queue");
    expect(hint().classList.contains("is-steer")).toBe(false);
  });

  it("…and it is corrected BEFORE Enter reads it: a plain ⏎ QUEUES", async () => {
    // The damage of a stuck flag is not the pill: `effectiveSendMode()` reads the same value, so the
    // next plain Enter would have STEERED into the running loop. The correction listener runs in the
    // CAPTURE phase for exactly this reason — a bubble listener on window fires after the
    // textarea's own handler, one event too late.
    await loadView();
    hostMessage({ type: "status", active: true });
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Meta", metaKey: true }));

    input().value = "andrea";
    input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: false, bubbles: true }));

    expect(posted.find((m: any) => m.type === "send")).toMatchObject({ mode: "queue", text: "andrea" });
  });

  it("a mouse move, a click or coming back into the panel also clears it (all three OSes)", async () => {
    await loadView();
    hostMessage({ type: "status", active: true });
    const stuck = (): void => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Meta", metaKey: true }));
      expect(word().textContent).toBe("Steer");
    };
    // Motion carries the real modifier state.
    stuck();
    window.dispatchEvent(new MouseEvent("mousemove", { metaKey: false, ctrlKey: false }));
    expect(word().textContent).toBe("Queue");
    // …and so does a press, for a pointer that never moved (a click, a pen, a touch tap).
    stuck();
    window.dispatchEvent(new MouseEvent("mousedown", { metaKey: false, ctrlKey: false }));
    expect(word().textContent).toBe("Queue");
    // Back from another app: the state is UNKNOWABLE, so it starts clean.
    stuck();
    window.dispatchEvent(new Event("focus"));
    expect(word().textContent).toBe("Queue");
  });

  it("while the modifier IS held none of those events clear it (the fix only ever releases)", async () => {
    await loadView();
    hostMessage({ type: "status", active: true });
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Meta", metaKey: true }));
    // A ⌘C copy is a keystroke WITH the modifier: it must keep Steer lit.
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "c", metaKey: true }));
    expect(word().textContent).toBe("Steer");
    window.dispatchEvent(new MouseEvent("mousemove", { metaKey: true, ctrlKey: false }));
    expect(word().textContent).toBe("Steer");
  });

  // ── the OTHER platform, tested on purpose ──
  //
  // Everything above runs with the UA pinned to macOS (see `MAC_USER_AGENT`): the fixture used to
  // `delete navigator.userAgent`, a NO-OP that left jsdom's host-derived value in place, so these
  // tests were green on a Mac and RED on Ubuntu and Windows — and the non-macOS branches of
  // `isMacPlatform()` were never executed anywhere. They are executed here.
  describe("off macOS: Ctrl only, and the native menu is kept", () => {
    const setUa = (ua: string): void => {
      Object.defineProperty(window.navigator, "userAgent", { value: ua, configurable: true });
    };
    const WINDOWS = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko)";
    const LINUX = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko)";

    for (const [name, ua] of [
      ["Windows", WINDOWS],
      ["Linux", LINUX],
    ] as const) {
      it(`on ${name} the modifier is Ctrl, and Meta does nothing`, async () => {
        setupFixture();
        setUa(ua);
        await loadView();
        hostMessage({ type: "status", active: true });
        // Meta is NOT the modifier there: the hint stays Queue.
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Meta" }));
        expect(word().textContent).toBe("Queue");
        expect(hint().classList.contains("is-steer")).toBe(false);
        // Ctrl is.
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Control", ctrlKey: true }));
        expect(word().textContent).toBe("Steer");
        expect(hint().classList.contains("is-steer")).toBe(true);
      });

      it(`on ${name} a stuck Ctrl is released exactly the same way`, async () => {
        setupFixture();
        setUa(ua);
        await loadView();
        hostMessage({ type: "status", active: true });
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Control", ctrlKey: true }));
        expect(word().textContent).toBe("Steer");
        // The keyup went to another window/app (Alt+Tab, a system tool): the next mouse move knows.
        window.dispatchEvent(new MouseEvent("mousemove", { ctrlKey: false, metaKey: false }));
        expect(word().textContent).toBe("Queue");
        // …and here Meta is the SUPER key: a tap of it must not light the pill (it never did).
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Meta", metaKey: true }));
        expect(word().textContent).toBe("Queue");
      });
    }

    it("on Windows/Linux the native context menu on a CONTROL is kept (the suppression is Chrome's)", async () => {
      setupFixture();
      setUa(WINDOWS);
      await loadView();
      const onButton = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
      (document.getElementById("ctl-toggle-btn") as HTMLButtonElement).dispatchEvent(onButton);
      // Not prevented: there the native menu is the one that knows Cut/Copy/Paste.
      expect(onButton.defaultPrevented).toBe(false);
      // The transcript's PROSE still uses our menu: that part is not platform-specific.
      const onProse = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
      (document.querySelector("#messages .msg") as HTMLElement).dispatchEvent(onProse);
      expect(onProse.defaultPrevented).toBe(true);
    });
  });

  it("keeps the prompt enabled while working with a mode hint", async () => {
    await loadView();
    hostMessage({ type: "status", active: true });
    expect(input().disabled).toBe(false);
    expect(input().placeholder.toLowerCase()).toContain("steer");
    hostMessage({ type: "status", active: false });
    expect(input().placeholder).toContain("Enter to send");
  });
});
describe("steer target removed (webview)", () => {
  it("a Delegate bubble has the abort key but NO steer-target key", async () => {
    await loadView();
    hostMessage({
      type: "toolCall",
      id: "tc-1",
      name: "Delegate",
      arguments: { id: "f", goal: "temperature of Florence" },
    });
    const header = document.querySelector(".subagent-header") as HTMLElement;
    expect(header.querySelector(".subagent-abort")).toBeTruthy();
    expect(header.querySelector(".subagent-steer")).toBeNull();
    expect(document.getElementById("steer-target")).toBeNull();
  });
});
