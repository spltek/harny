// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { vi } from "vitest";
import {
  posted,
  PARALLEL_ON,
  persistedState,
  setupFixture,
  loadView,
  hostMessage,
  fireResize,
  nextFrame,
} from "../../../tests/helpers/view-harness.test-utils";
import { tipTextOf } from "./tips";

// ONE fixture for the whole panel: every test starts from the same clean DOM, empty outbox and
// fresh module (see setupFixture in the harness).
beforeEach(() => {
  setupFixture();
});

describe("the reading position survives a transcript rebuild", () => {
  const MSGS = [
    { role: "user", content: "first question", timestamp: 1 },
    { role: "assistant", content: "first answer", timestamp: 2 },
    { role: "user", content: "second question", timestamp: 3 },
  ];

  const box = () => document.getElementById("messages") as HTMLElement;
  const rect = (top: number, height = 50) =>
    ({ top, bottom: top + height, left: 0, right: 0, width: 0, height, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;

  /** jsdom has no layout: EVERY rect is zero, so the anchor code would always conclude
   *  "nothing spans the edge". Fake the geometry on the prototype, and distinguish the
   *  OLD nodes from the ones the rebuild creates: the capture reads the old tree, the
   *  restore reads the new one, and only the difference between the two is the bug. */
  let topsBefore: number[] = [];
  let topsAfter: number[] = [];
  let oldNodes = new WeakSet<Element>();
  let scrollTop = 0;
  let originalRect: typeof HTMLElement.prototype.getBoundingClientRect;

  /** Lay the transcript out before the rebuild (`before`) and after it (`after`). */
  function setHeights(before: number[], after: number[]): void {
    topsBefore = before;
    topsAfter = after;
    oldNodes = new WeakSet<Element>();
    Array.from(box().children).forEach((el) => oldNodes.add(el));
  }

  beforeEach(() => {
    topsBefore = [];
    topsAfter = [];
    oldNodes = new WeakSet<Element>();
    scrollTop = 0;
    originalRect = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      if (this.id === "messages") return rect(0);
      const parent = this.parentElement;
      if (parent && parent.id === "messages") {
        // Old node → the layout as the reader sees it; anything else was built by the
        // rebuild that is running right now.
        const tops = oldNodes.has(this) ? topsBefore : topsAfter;
        const i = Array.from(parent.children).indexOf(this);
        return rect(tops[i] ?? -9999);
      }
      return originalRect.call(this);
    };
  });

  afterEach(() => {
    HTMLElement.prototype.getBoundingClientRect = originalRect;
  });

  /** Scroll metrics: a 1000px transcript in a 200px viewport. */
  function tether(at: number): void {
    scrollTop = at;
    const el = box();
    Object.defineProperty(el, "scrollHeight", { get: () => 1000, configurable: true });
    Object.defineProperty(el, "clientHeight", { get: () => 200, configurable: true });
    Object.defineProperty(el, "scrollTop", {
      get: () => scrollTop,
      set: (v: number) => {
        scrollTop = v;
      },
      configurable: true,
    });
  }

  const scrollTo = (at: number) => {
    scrollTop = at;
    // Parking is the SWITCH now: no gesture is read at all, so a simulated scroll-up that does not
    // flip the pill is just a position the enforcement would take back.
    (document.getElementById("autoscroll") as HTMLButtonElement).click();
    box().dispatchEvent(new Event("scroll"));
  };

  it("keeps the reader on the same bubble when the rebuild changes the height", async () => {
    await loadView();
    tether(1000);
    hostMessage({ type: "refresh", messages: MSGS });

    // Scroll up: 1000 - 300 - 200 is far from the bottom, so autoScroll goes false.
    tether(300);
    scrollTo(300);
    // The first child is entirely above the edge; the SECOND starts 100px above it —
    // and after the rebuild that same bubble sits 300px lower (content was inserted).
    setHeights([-100, 100, 200], [-100, 400, 500]);
    hostMessage({ type: "refresh", messages: MSGS });

    // The reader was at 300; the content above grew by 300 → 600 keeps them on the
    // SAME bubble. (The old behaviour left scrollTop at 300, i.e. a different place.)
    expect(box().scrollTop).toBe(600);
  });

  it("does NOTHING when the transcript grew but the list changed under the anchor", async () => {
    await loadView();
    tether(1000);
    hostMessage({ type: "refresh", messages: MSGS });
    tether(300);
    scrollTo(300);
    // The rebuild produces FEWER children (a cut): children[1] no longer exists.
    setHeights([-100, 100, 200], [-100]);
    hostMessage({ type: "refresh", messages: [{ role: "user", content: "solo", timestamp: 1 }] });

    // A wrong scroll would be worse than none: the position is left as the render left it.
    expect(box().scrollTop).toBe(300);
  });

  it("does NOTHING when the reader sits in the bottom padding (no bubble spans the edge)", async () => {
    await loadView();
    tether(1000);
    hostMessage({ type: "refresh", messages: MSGS });
    tether(300);
    scrollTo(300);
    // Every bubble ends above the edge: there is nothing to anchor to.
    setHeights([-300, -200, -100], [-300, 400, 500]);
    hostMessage({ type: "refresh", messages: MSGS });

    expect(box().scrollTop).toBe(300);
  });

  it("leaves FOLLOWING alone: a refresh still pins the transcript to the end", async () => {
    await loadView();
    tether(1000);
    hostMessage({ type: "refresh", messages: MSGS });
    // Still following (no scroll): autoScroll is true, so no anchor is captured.
    setHeights([-100, 100, 200], [-100, 400, 500]);

    hostMessage({ type: "refresh", messages: MSGS });

    nextFrame();
    expect(box().scrollTop).toBe(800); // the END (scrollHeight - clientHeight), not the height
  });

  it("survives an empty transcript", async () => {
    await loadView();
    tether(1000);
    expect(() => hostMessage({ type: "refresh", messages: [] })).not.toThrow();
  });
});
describe("transcript action pills (collapse all + autoscroll)", () => {
  /** One section of each kind: a thinking block, a tool bubble, a sub-agent. */
  async function withAllSections(): Promise<void> {
    await loadView();
    hostMessage({
      type: "switchView",
      sessions: [{ id: "a", name: "S", createdAt: 1, updatedAt: 2, messageCount: 2 }],
      openIds: ["a"],
      activeId: "a",
      messages: [
        { role: "user", content: "hi", timestamp: 1 },
        { role: "assistant", content: "ok", thinking: "deep thought", timestamp: 2 },
      ],
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        models: [],
        providerModels: [],
        contextWindow: 128000,
      },
      workingIds: [],
    });
    hostMessage(PARALLEL_ON);
    hostMessage({ type: "toolCall", id: "t1", name: "Read", arguments: { path: "a.ts" } });
    hostMessage({
      type: "toolCall",
      id: "s1",
      name: "Delegate",
      arguments: { id: "A", goal: "g", access: "read", resources: ["a.ts"] },
    });
  }

  const tab = () => document.getElementById("collapse-all") as HTMLButtonElement;
  const auto = () => document.getElementById("autoscroll") as HTMLButtonElement;
  const strip = () => document.getElementById("ctl-toggle") as HTMLElement;
  const openCount = () =>
    document.querySelectorAll(
      ".thinking-body:not(.collapsed), .tool-details:not(.collapsed), .subagent-body:not(.collapsed)",
    ).length;

  /** jsdom does no layout: fake the scroll metrics so the scroll listener can be
   * driven, and return a setter the tests use as the user's wheel position. */
  function tetherScroll(): (top: number) => void {
    const messages = document.getElementById("messages") as HTMLElement;
    let top = 0;
    Object.defineProperty(messages, "scrollHeight", { get: () => 1000, configurable: true });
    Object.defineProperty(messages, "clientHeight", { get: () => 200, configurable: true });
    Object.defineProperty(messages, "scrollTop", {
      get: () => top,
      set: (v: number) => {
        top = v;
      },
      configurable: true,
    });
    return (v) => {
      top = v;
    };
  }

  const emitScroll = () => (document.getElementById("messages") as HTMLElement).dispatchEvent(new Event("scroll"));

  it("ships all three pills present, and disabled is the only thing that changes", async () => {
    await withAllSections();
    // One of each kind, all created collapsed.
    expect(document.querySelector(".thinking-body.collapsed")).not.toBeNull();
    expect(document.querySelector(".msg.tool:not(.subagent) .tool-details.collapsed")).not.toBeNull();
    expect(document.querySelector(".subagent-body.collapsed")).not.toBeNull();
    // All three live in the right-aligned group, none hidden: the row must never reflow, so
    // visibility is never toggled. "Focus" is a MODE, so it is never disabled either — its state
    // rides on aria-pressed (its own tests are in the Focus block below).
    expect(document.querySelectorAll("#transcript-actions > button").length).toBe(3);
    expect(tab().disabled).toBe(true);
    // The Follow pill exists only ON THE CLOCK: this session is idle, so it is disabled and dark.
    // (Its own states are the block just below.)
    expect(auto().disabled).toBe(true);
    expect(auto().getAttribute("aria-pressed")).toBe("false");
    expect(tab().classList.contains("hidden")).toBe(false);
    expect(auto().classList.contains("hidden")).toBe(false);
  });

  it("a pending bubble is NOT part of Collapse all: it has nothing to close", async () => {
    await loadView();
    hostMessage({ type: "pending", items: [{ id: "q1", mode: "queue", text: "queued while it works" }] });
    const row = document.querySelector("#pending-area .pending-msg") as HTMLElement;

    // The rows are always whole now, so the pill's count is transcript sections only: a whole
    // session with nothing to fold leaves it disabled, pending bubbles and all.
    expect(row.className).not.toContain("text-collapsed");
    expect(row.querySelector(".pending-toggle")).toBeNull();
    expect(tab().disabled).toBe(true);

    tab().click();
    expect(row.className).not.toContain("text-collapsed");
    expect(tab().disabled).toBe(true);
  });

  it("Collapse all enables when a section is expanded and disables when it closes", async () => {
    await withAllSections();
    const header = document.querySelector(".thinking-header") as HTMLElement;
    header.click();
    expect(tab().disabled).toBe(false);
    header.click();
    expect(tab().disabled).toBe(true);
  });

  it("closes thinking, tool and sub-agent sections at once, resetting every arrow", async () => {
    await withAllSections();
    (document.querySelector(".thinking-header") as HTMLElement).click();
    const tool = document.querySelector(".msg.tool:not(.subagent)") as HTMLElement;
    (tool.querySelector(".tool-header") as HTMLElement).click();
    const sub = document.querySelector(".msg.tool.subagent") as HTMLElement;
    (sub.querySelector(".subagent-header") as HTMLElement).click();
    expect(openCount()).toBe(3);

    tab().click();

    expect(openCount()).toBe(0);
    expect(document.querySelector(".thinking-header .toggle")?.classList.contains("is-open") ?? false).toBe(false);
    expect(tool.querySelector(".tool-toggle")?.classList.contains("is-open") ?? false).toBe(false);
    expect(sub.querySelector(".tool-toggle")?.classList.contains("is-open") ?? false).toBe(false);
    expect(tab().disabled).toBe(true);
  });

  it("Collapse all never toggles the control stack: the whole strip is a click target", async () => {
    await withAllSections();
    (document.querySelector(".thinking-header") as HTMLElement).click();

    tab().click();

    // The strip's own handler must NOT have run: it is what toggles the stack.
    expect(document.body.classList.contains("controls-collapsed")).toBe(true);
    expect(strip().getAttribute("aria-expanded")).toBe("false");
    // Positive control, so the assertions above cannot pass vacuously.
    strip().click();
    expect(document.body.classList.contains("controls-collapsed")).toBe(false);
  });

  it("Collapse all is disabled again after a transcript rebuild", async () => {
    await withAllSections();
    (document.querySelector(".thinking-header") as HTMLElement).click();
    expect(tab().disabled).toBe(false);

    hostMessage({
      type: "switchView",
      sessions: [{ id: "a", name: "S", createdAt: 1, updatedAt: 2, messageCount: 1 }],
      openIds: ["a"],
      activeId: "a",
      messages: [{ role: "user", content: "again", timestamp: 3 }],
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        models: [],
        providerModels: [],
        contextWindow: 128000,
      },
      workingIds: [],
    });

    expect(tab().disabled).toBe(true);
  });

  /** ON THE CLOCK: the host's status is the cheapest honest run, and it is the one message the
   *  Follow's permission is read from. */
  const live = () => hostMessage({ type: "status", workingIds: ["a"], active: true });
  /** …and the run ends. */
  const idle = () => hostMessage({ type: "status", workingIds: [], active: false });

  it("the pill is INERT and dark while the session is stopped: nothing is writing, nothing to follow", async () => {
    await loadView();
    const setTop = tetherScroll();
    const messages = document.getElementById("messages") as HTMLElement;

    // Not enabled, and its card says why instead of leaving the reader guessing.
    expect(auto().disabled).toBe(true);
    expect(auto().getAttribute("aria-pressed")).toBe("false");
    expect(tipTextOf(auto())).toContain("nothing is running");

    // And it means it: stopped, the box is not dragged anywhere no matter where the reader goes.
    setTop(400);
    emitScroll();
    expect(messages.scrollTop).toBe(400);
  });

  it("a run STARTING lights it and takes the end by itself — the reader asks for nothing", async () => {
    await loadView();
    const setTop = tetherScroll();
    const messages = document.getElementById("messages") as HTMLElement;
    setTop(400);

    live();

    expect(auto().disabled).toBe(false);
    expect(auto().getAttribute("aria-pressed")).toBe("true");
    expect(messages.scrollTop).toBe(800); // …and the end is already taken

    // The run ENDING puts it back where it was: off, and properly inert.
    idle();
    expect(auto().disabled).toBe(true);
    expect(auto().getAttribute("aria-pressed")).toBe("false");
  });

  it("a park chosen MID-RUN survives the status messages the run keeps sending", async () => {
    await loadView();
    tetherScroll();
    live();
    auto().click(); // the reader parks while it works
    expect(auto().getAttribute("aria-pressed")).toBe("false");
    expect(auto().disabled).toBe(false); // still on the clock: still switchable

    live(); // the host says it again: no EDGE, so no grant
    expect(auto().getAttribute("aria-pressed")).toBe("false");
  });

  it("the pill is the switch BOTH ways while a run is live: a hand going back parks, the pill takes the end back", async () => {
    await loadView();
    const setTop = tetherScroll();
    const messages = document.getElementById("messages") as HTMLElement;
    live();

    setTop(400);
    emitScroll();
    // A HAND went back — the offset fell, the height did not — so the switch goes out and the box is
    // left where the hand put it. Being fought back to an end the reader just refused is the drag
    // this design exists to avoid.
    expect(auto().getAttribute("aria-pressed")).toBe("false");
    expect(messages.scrollTop).toBe(400);

    auto().click(); // OFF -> ON takes the end with it
    expect(auto().getAttribute("aria-pressed")).toBe("true");
    expect(messages.scrollTop).toBe(800);

    setTop(400); // …and a hand still wins: the switch is the reader's, not the box's
    emitScroll();
    expect(auto().getAttribute("aria-pressed")).toBe("false");
    expect(messages.scrollTop).toBe(400);
  });

  it("PARKED, a scroll is left alone: the reader stays exactly where they put themselves", async () => {
    await loadView();
    const setTop = tetherScroll();
    const messages = document.getElementById("messages") as HTMLElement;
    live();
    auto().click(); // parked
    setTop(400);
    emitScroll();
    expect(messages.scrollTop).toBe(400);
  });

  it("FOLLOWING, a hand that goes back is answered on the spot: the switch goes out, the box stays", async () => {
    await loadView();
    const setTop = tetherScroll();
    const messages = document.getElementById("messages") as HTMLElement;
    live();
    setTop(400);
    emitScroll();
    // The offset fell and the height did not: a hand, and the only move we are allowed to call one.
    expect(auto().getAttribute("aria-pressed")).toBe("false");
    expect(messages.scrollTop).toBe(400);
  });

  it("…a HOLD is the one exception, and the release brings the end back: the bar is not fought mid-drag", async () => {
    await loadView();
    const setTop = tetherScroll();
    const messages = document.getElementById("messages") as HTMLElement;
    live();

    messages.dispatchEvent(new Event("pointerdown"));
    setTop(400);
    emitScroll();
    expect(messages.scrollTop).toBe(400); // the hand is dragging: it may

    window.dispatchEvent(new Event("pointerup"));
    expect(messages.scrollTop).toBe(800); // let go: back to the end
  });

  it("Autoscroll never toggles the control stack either", async () => {
    await loadView();
    tetherScroll();
    live();
    expect(auto().disabled).toBe(false); // positive control: there is a pill to press

    auto().click();

    expect(document.body.classList.contains("controls-collapsed")).toBe(true);
    expect(strip().getAttribute("aria-expanded")).toBe("false");
    // Positive control.
    strip().click();
    expect(document.body.classList.contains("controls-collapsed")).toBe(false);
  });
});

// ── Focus (the section the agent is working in) ──
// The mode exists because sections are born folded: following a run by hand is one click per
// thought and one per tool. Armed, the transcript opens the section the agent STARTS working in
// and folds the one it LEFT BEHIND — one step later, so a tool's output is still readable in the
// instant it lands. What these pin, in order: the pill's own contract, the step-to-step handover,
// the three things the mode must NOT do (sub-agent logs, manual folds, history replays), and the
// cost — arming it mid-run must open what is live NOW, without waiting for the next step.
describe("Focus: the transcript follows the run", () => {
  const focusBtn = () => document.getElementById("focus-mode") as HTMLButtonElement;
  const collapseAll = () => document.getElementById("collapse-all") as HTMLButtonElement;
  const bodies = () =>
    Array.from(document.querySelectorAll<HTMLElement>(".thinking-body, .tool-details, .subagent-body"));
  const toolBodies = () => Array.from(document.querySelectorAll<HTMLElement>(".msg.tool:not(.subagent) .tool-details"));
  const thinkingBody = () => document.querySelector<HTMLElement>(".thinking-body");
  const isOpen = (el: Element | null): boolean => !!el && !el.classList.contains("collapsed");
  const anyOpen = () => bodies().some(isOpen);

  /** A run that has just started: the gesture the user makes before anything arrives. */
  async function startRun(): Promise<void> {
    await loadView();
    (document.getElementById("user-input") as HTMLTextAreaElement).value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();
  }

  /** A tab switch, as the host answers the click: the whole view state in place, no page reload. */
  const switchTo = (id: string, extra: Record<string, unknown> = {}): void =>
    hostMessage({
      type: "switchView",
      sessions: [
        { id: "a", name: "Refactor", createdAt: 1, updatedAt: 2, messageCount: 3 },
        { id: "b", name: "Debug", createdAt: 2, updatedAt: 1, messageCount: 1 },
      ],
      openIds: ["a", "b"],
      activeId: id,
      messages: [],
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        models: [],
        providerModels: [],
        contextWindow: 128000,
      },
      workingIds: [],
      ...extra,
    });

  const auto = () => document.getElementById("autoscroll") as HTMLButtonElement;
  const messagesEl = () => document.getElementById("messages") as HTMLElement;

  /** jsdom does no layout, so the COST of the Follow is faked and counted instead of assumed:
   *  `reads()` is how many times the box had to measure itself (one forced layout each — the only
   *  thing a pin actually costs) and `pins()` how many times it was moved. `at` puts the reader
   *  somewhere, `scroll` lets the listener read that position (what a wheel does), `grow` lets the
   *  content settle AFTER the write (what a tool card does: markdown, a diff, an image). */
  function tetherScroll(): {
    at: (top: number) => void;
    scroll: () => void;
    deliver: () => void;
    park: (by?: number) => void;
    up: () => void;
    grow: (by: number) => void;
    drift: (by: number) => void;
    shrink: (by: number) => void;
    pins: () => number;
    reads: () => number;
  } {
    const messages = messagesEl();
    let top = 790; // 10px short of the end: following, but a pin that moves stays OBSERVABLE
    let height = 1000;
    const view = 200; // the BOX, not the content: the geometry net is what answers a change here
    const end = () => Math.max(0, height - view);
    let pins = 0;
    let reads = 0;
    Object.defineProperty(messages, "scrollHeight", {
      get: () => {
        reads += 1;
        return height;
      },
      configurable: true,
    });
    Object.defineProperty(messages, "clientHeight", { get: () => view, configurable: true });
    // The CONTENT width, so "the press landed on the scrollbar" is a computable fact here too: the
    // band the browser reserves for the bar is exactly what lies past it.
    Object.defineProperty(messages, "clientWidth", { get: () => 300, configurable: true });
    Object.defineProperty(messages, "scrollTop", {
      get: () => top,
      set: (v: number) => {
        top = v;
        pins += 1;
      },
      configurable: true,
    });
    return {
      at: (v) => {
        top = v;
      },
      scroll: () => messages.dispatchEvent(new Event("scroll")),
      // The reader sits just short of the end — still following, but with somewhere to go: AT the
      // end a pin has nothing to move, which is the point of the guard inside it.
      park: (by = 10) => {
        top = Math.max(0, end() - by);
        messages.dispatchEvent(new Event("scroll"));
      },
      grow: (by) => {
        height += by;
      },
      /** The reader's own way out: a CLICK on the pill. The gestures that take it away now are only
       * the ones we can prove (a wheel back, an offset that fell with the height unchanged), so a test
       * that parks the box by writing `top` is testing a hand, not a click. */
      up: () => (document.getElementById("autoscroll") as HTMLButtonElement).click(),
      drift: (by) => {
        top += by;
      },
      /** Content ABOVE the viewport gets shorter — a fold closing, an image removed, a rebuild — and
       * the browser takes the same amount off the offset so the reader stays on the same line. This
       * is the move that used to be read as a hand: the offset falls, and the height falls WITH it. */
      shrink: (by) => {
        height -= by;
        top -= by;
      },
      // The delivery of a move WE made. A real box reports it back as a `scroll` event, and it always
      // arrives BEFORE the reader can move again — a test where a hand acts right after a pin has to
      // let this land first, or the model would be swallowing a move no browser swallows.
      deliver: () => messages.dispatchEvent(new Event("scroll")),
      pins: () => pins,
      reads: () => reads,
    };
  }

  it("a card that lands takes the end back at once, before any delta arrives", async () => {
    await startRun();
    const box = tetherScroll(); // scrollHeight 1000, clientHeight 200 → the end is 800
    box.at(790);
    box.scroll(); // 10px up: still following, and NOT already at the end

    hostMessage({ type: "toolCall", id: "t1", name: "Read", arguments: { path: "a.ts" } });

    // The card grows the transcript, the box is laid out, the notification arrives: the end is
    // taken back before the frame is painted — not "at the next delta", which for a tool bubble
    // that lands off-screen would be the Follow already lost.
    nextFrame();
    expect(messagesEl().scrollTop).toBe(800);
    expect(auto().getAttribute("aria-pressed")).toBe("true");
  });

  it("a segment SPLIT (a nudge mid-answer) keeps the Follow: the box ends on the new block too", async () => {
    // Splitting is a change of SHAPE, and the Follow is a POSITION: the transcript becomes four
    // nodes (answer, nudge, reasoning, answer) instead of two, and none of that may read as a hand.
    // The old block is closed and the new one grows BELOW it, so the ceiling only ever grows — the
    // one direction the ledger already knows is not a gesture (it is the reflow case, inverted).
    await startRun();
    const box = tetherScroll();
    box.park(); // following, ten pixels short — somewhere for a pin to go

    hostMessage({ type: "textDelta", content: "prima parte della risposta" });
    nextFrame();
    hostMessage({ type: "harnessNudge", content: "**Stop** repeating and act." });
    hostMessage({ type: "thinkingDelta", content: "ci ripenso" });
    hostMessage({ type: "textDelta", content: "seconda parte della risposta" });
    nextFrame();

    expect(auto().getAttribute("aria-pressed")).toBe("true");
    expect(messagesEl().scrollTop).toBe(messagesEl().scrollHeight - messagesEl().clientHeight);
    // …and the split is real, or this would be a test of nothing.
    expect(document.querySelectorAll("#messages .msg.assistant").length).toBe(2);
  });

  it("the opening paint's allowance dies at the first scroll: a card below does not yank a reader", async () => {
    // A fresh context opens AT its end, and that first landing is a PAINT, not a Follow: it is written
    // before the switch has an owner. The allowance is for that one landing — once the reader moves,
    // a geometry tick that still saw it would land on the end unconditionally, over a parked reader.
    await startRun();
    const box = tetherScroll();
    box.park(); // following, ten pixels short
    box.at(300); // the reader walks up…
    box.scroll(); // …which spends the allowance
    expect(auto().getAttribute("aria-pressed")).toBe("false");
    // No hold of ours behind that scroll, and a release with no hold is inert — said out loud so the
    // tick below cannot be answering a press some earlier test left down.
    window.dispatchEvent(new Event("pointerup"));
    box.grow(400); // a card lands below and is laid out
    nextFrame(); // the geometry net ticks
    expect(messagesEl().scrollTop).toBe(300); // nothing written: the reader is parked where they are
  });

  it("a fold closing above the viewport is a REFLOW, not a hand: the ceiling fell with the offset", async () => {
    // The offset falls by 400 and the ceiling falls by 400 with it: the reader was kept on the same
    // line, and nobody touched anything. Read as a hand it kills the Follow mid-run — the reported
    // "it went dark while I was reading nothing". The one thing that tells the two apart is the
    // CEILING, so this case has to be measured away from the end: at the end every reading converges
    // (the fold's own re-light, the pin) and a broken ledger hides behind it.
    await startRun();
    const box = tetherScroll();
    box.at(800); // at the end, following
    box.scroll();
    expect(auto().getAttribute("aria-pressed")).toBe("true");
    box.at(700); // a wheel back off the end…
    box.scroll(); // …is a proven hand, and it parks the box: the ledger now holds this ceiling
    box.up(); // the reader asks to follow again
    expect(auto().getAttribute("aria-pressed")).toBe("true");
    box.grow(300); // content lands below: the end moves down to 1100, the offset stays 800
    box.shrink(400); // a fold closes above: height 900, the offset compensates to 400
    box.scroll(); // the delivery, 300px short of the new end (700)
    expect(auto().getAttribute("aria-pressed")).toBe("true"); // not a hand: the Follow survives…
    expect(messagesEl().scrollTop).toBe(700); // …and the next frame takes the end it still owns
  });

  it("OUR OWN write is not a hand — and it does not blunt the NEXT hand", async () => {
    // `syncLedger` re-reads the ceiling after a write of OURS (a card landing below takes the end).
    // If it stored the wrong numbers, the very next hand would be read as a reflow and the Follow
    // would stay on over a reader who had walked away — so both halves are asserted here.
    await startRun();
    const box = tetherScroll();
    box.park(); // following, ten px short
    box.grow(200); // content lands below: the end moves down
    nextFrame(); // the net takes the new end — OUR write, and the ledger moves with it
    expect(box.pins()).toBeGreaterThan(0);

    box.at(700); // then the reader walks up, the ceiling unchanged
    box.scroll();
    expect(auto().getAttribute("aria-pressed")).toBe("false");
  });

  it("a DIFF landing in a card is OUR restructure, not a hand — and the next hand still counts", async () => {
    // `populateToolDiff` appends a section BELOW the bubble: the box moves without a hand, so the
    // ledger is re-read right there (`syncLedger`). Store the wrong numbers and the very next hand is
    // read as a reflow instead: the box gets yanked back to the end over a reader who walked away.
    await startRun();
    const box = tetherScroll();
    box.park(); // following, ten px short
    hostMessage({ type: "toolCall", id: "w1", name: "Write", arguments: { path: "/w/a.ts" } });
    hostMessage({
      type: "toolResult",
      toolCallId: "w1",
      output: "Wrote 2 bytes to /w/a.ts\n\nDiff (+1/-0):\n```diff\n@@ -0,0 +1 @@\n+x\n```",
      isError: false,
    });

    box.at(700); // the reader walks up afterwards, the ceiling unchanged
    box.scroll();
    expect(auto().getAttribute("aria-pressed")).toBe("false");
    expect(messagesEl().scrollTop).toBe(700); // and the box is NOT fought back
  });

  it("a hand that goes back to the END during a run re-lights the Follow", async () => {
    // The counterpart of the reflow rule below: an offset that RISES to the end is the reader coming
    // home, and home during a run is what the Follow is for. Only a run can light it (off the clock
    // there is nothing to follow), so this needs `sessionBusy()`.
    await startRun();
    const box = tetherScroll();
    box.park(); // following, ten px short: the ledger now holds this box
    box.at(300); // the reader walks up…
    box.scroll(); // …a proven hand
    expect(auto().getAttribute("aria-pressed")).toBe("false");

    box.at(800); // back to the end, still by hand
    box.scroll();
    expect(auto().getAttribute("aria-pressed")).toBe("true");
    expect(messagesEl().scrollTop).toBe(800);
  });

  it("a two-pixel twitch is ROUNDING, not a hand: the ceiling did not move at all", async () => {
    // `BOTTOM_EPS` is a rounding guard and not a threshold: a fractional offset the browser reports
    // back must not be corrected for ever. Two pixels is where that guard lives, so it needs a test
    // on the boundary itself — a wider move proves the hand rule, and says nothing about the guard.
    await startRun();
    const box = tetherScroll();
    box.at(800); // at the end, following
    box.scroll();
    expect(auto().getAttribute("aria-pressed")).toBe("true");
    box.at(798); // two pixels, no wheel behind it
    box.scroll();
    expect(auto().getAttribute("aria-pressed")).toBe("true"); // the Follow survives the twitch
    // …and the box stays where the browser put it: two pixels short is the END, so `settle` has
    // nothing to pin and nothing to refuse. Both readings of the guard meet here, which is why the
    // boundary itself is not what the tests can tell apart — only the hand rule above it is.
    expect(messagesEl().scrollTop).toBe(798);
  });

  it("a fold that moves the ceiling by rounding still does not explain a REAL move", async () => {
    // The other side of the same guard: the ceiling moved by 2 (a fractional fold) and the offset fell
    // by 5. The reader's own 3px still count — a guard that swallowed them would take every small
    // drag for a reflow and leave the Follow on.
    await startRun();
    const box = tetherScroll();
    box.at(800);
    box.scroll();
    box.shrink(2); // height 998, the offset compensated to 798
    box.at(795); // …and the reader pulled three more
    box.scroll();
    expect(auto().getAttribute("aria-pressed")).toBe("false");
    expect(messagesEl().scrollTop).toBe(795);
  });

  it("a card that grows AFTER the pin keeps the Follow: the box's own report is not a gesture", async () => {
    await startRun();
    const box = tetherScroll();
    box.at(790); // following, ten pixels short — so the pin has somewhere to GO
    box.scroll();

    // The reported bug, in miniature: the card lands and the box is laid out (the notification pins
    // the end), THEN its height settles and the scroll event the write produced is delivered against
    // the grown box. Read as a movement it said "800px from the end": the Follow died with the view
    // sitting at the end. It is a position, so it decides nothing.
    for (const msg of [
      { type: "toolCall", id: "t1", name: "Read", arguments: { path: "a.ts" } },
      { type: "toolResult", toolCallId: "t1", output: "the file body", isError: false },
    ]) {
      hostMessage(msg);
      nextFrame(); // the card was laid out: the end comes back
      box.grow(1000); // …and only now does the box grow under the write
      box.scroll(); // the late delivery
      expect(auto().getAttribute("aria-pressed")).toBe("true");
    }

    // An `error` ENDS the run, and a run that ends takes the Follow with it: there is no live edge
    // left to follow, so the pill goes dark and inert (its own contract, in the pills block).
    hostMessage({ type: "error", error: "boom" });
    expect(auto().getAttribute("aria-pressed")).toBe("false");
    expect(auto().disabled).toBe(true);

    // Positive control: the same grown box, moved by a HAND, still detaches.
    await startRun();
    tetherScroll();
    box.at(300);
    box.up();
    box.scroll();
    expect(auto().getAttribute("aria-pressed")).toBe("false");
  });

  it("an echo that comes back ONE pixel off is still ours: rounding, not a gesture", async () => {
    await startRun();
    const box = tetherScroll();
    box.park();

    hostMessage({ type: "toolCall", id: "t1", name: "Read", arguments: { path: "a.ts" } });
    nextFrame(); // pins
    box.grow(1000); // the card settles…
    box.drift(1); // …and the box reports 801 where it holds the 800 we wrote
    box.scroll();

    // A fractional device pixel ratio reports a whole pixel off what we asked for. Judged as a
    // gesture it would put the reader 799px from the end of a transcript that is AT the end.
    expect(auto().getAttribute("aria-pressed")).toBe("true");
  });

  it("a box that changes SHAPE brings the end back: a resize fires no scroll event at all", async () => {
    await startRun();
    const box = tetherScroll();
    box.park();

    // The window, the panel split, the control stack opening: the transcript gets a different
    // clientHeight and nothing scrolls, so no listener of ours can ever hear about it — the
    // geometry notification is the only channel that carries it.
    fireResize(messagesEl());
    expect(messagesEl().scrollTop).toBe(800); // the end, re-taken against the new shape
    box.deliver(); // …and the box reports that move back, as it always does before a hand can act

    // A parked reader is not dragged into it: the guard lives INSIDE the pin…
    box.at(300);
    box.up();
    box.scroll(); // …so it has to be a gesture that parks them, not merely a position
    fireResize(messagesEl());
    expect(messagesEl().scrollTop).toBe(300);
  });

  /** Every box the panel watches, across every observer it created (see the setup stub). */
  const observedBoxes = (): Element[] => (globalThis as unknown as { __observed: () => Element[] }).__observed();

  it("watches the box itself, not only the bubbles inside it", async () => {
    await loadView();
    // The box reports growth that no bubble owns (a gap, a fold, an expanded card). It is a target of
    // its own: watching only the children would miss all of it.
    expect(observedBoxes()).toContain(messagesEl());
  });

  it("watches the bubbles a rebuild lands: an unwatched bubble is a Follow that dies silently", async () => {
    await startRun();
    // A rebuild REPLACES the children: the bubbles that were watched are gone, and the ones that
    // took their place have to be subscribed. Nothing else in the panel would notice if they were
    // not — the view would just stop following on the next delta, which is the original bug with a
    // different cause. This is the one point of failure the net has, so it is pinned here.
    hostMessage({
      type: "refresh",
      messages: [
        { role: "user", content: "go", timestamp: 1 },
        { role: "assistant", content: "done", timestamp: 2 },
      ],
    });
    await Promise.resolve(); // the mutation observer's microtask: the new bubbles subscribe

    const watched = observedBoxes();
    const messages = messagesEl();
    expect(watched).toContain(messages);
    expect(messages.children.length).toBeGreaterThan(0);
    for (const child of Array.from(messages.children)) expect(watched).toContain(child);
    // Subscribing is not idempotent in cost: a box observed twice is reported twice, so a rebuild
    // that re-added them would grow the watch list for the life of the panel.
    const inTranscript = watched.filter((el) => el === messages || Array.from(messages.children).includes(el));
    expect(new Set(inTranscript).size).toBe(inTranscript.length);
  });

  it("arms from the pill, stays armed, and is never disabled", async () => {
    await loadView();
    expect(focusBtn().getAttribute("aria-pressed")).toBe("false");
    expect(focusBtn().disabled).toBe(false); // a MODE has nothing to disable

    focusBtn().click();
    expect(focusBtn().getAttribute("aria-pressed")).toBe("true");
    expect(focusBtn().disabled).toBe(false);

    focusBtn().click();
    expect(focusBtn().getAttribute("aria-pressed")).toBe("false");
    // The strip toggles the control stack: the pill must never let its click through.
    expect(document.body.classList.contains("controls-collapsed")).toBe(true);
  });

  it("is the arming of a SESSION: a reload brings back the one you armed", async () => {
    setupFixture({}, { focusModeBySession: { a: true } });
    await loadView();
    expect(focusBtn().getAttribute("aria-pressed")).toBe("true");
    expect(persistedState.focusModeBySession).toEqual({ a: true });
  });

  it("a NEW session starts OFF, and going back restores the one you armed", async () => {
    await loadView(); // on session a
    focusBtn().click();
    expect(persistedState.focusModeBySession).toEqual({ a: true });

    switchTo("b");
    expect(focusBtn().getAttribute("aria-pressed")).toBe("false");
    // …and it BEHAVES as disarmed: the next section is born folded, like any new session's.
    hostMessage({ type: "toolCall", id: "t1", name: "Read", arguments: { path: "a.ts" } });
    expect(isOpen(toolBodies()[0])).toBe(false);

    switchTo("a");
    expect(focusBtn().getAttribute("aria-pressed")).toBe("true");
  });

  it("a closed tab takes its arming with it", async () => {
    await loadView();
    focusBtn().click(); // a armed
    expect(persistedState.focusModeBySession).toEqual({ a: true });

    // a is gone from the strip: its preference must not outlive it (nor come back if the session
    // is opened again tomorrow, which starts folded like any other).
    switchTo("b", {
      sessions: [{ id: "b", name: "Debug", createdAt: 2, updatedAt: 1, messageCount: 1 }],
      openIds: ["b"],
    });
    expect(persistedState.focusModeBySession).toEqual({});
  });

  it("switching back to a WORKING session re-opens the section it is inside", async () => {
    // The ordering pin: the arming of the session being entered must be applied BEFORE the switch
    // replays its live stream — that replay is what re-opens the running tool, and it asks the
    // mode. Applied after, you would land on an armed session with nothing open.
    setupFixture({}, { focusModeBySession: { a: true } });
    await loadView();
    // Leave the armed session first: with the mode still on screen, the assertion below would hold
    // for free and pin nothing.
    switchTo("b");
    expect(focusBtn().getAttribute("aria-pressed")).toBe("false");

    switchTo("a", {
      workingIds: ["a"],
      streaming: true,
      liveTurn: {
        thinking: "",
        answer: "",
        textAfterTools: false,
        toolCalls: [{ id: "t1", name: "Read", args: { path: "a.ts" }, done: false, isError: false }],
        subAgents: {},
      },
    });

    expect(isOpen(toolBodies()[0])).toBe(true);
  });

  it("never tells the host: nothing of it reaches the session record", async () => {
    await loadView();
    focusBtn().click();
    // The whole point of keeping the map in the webview state: there is no message, no
    // `saveSettings`, nothing to restore from the store.
    expect((posted as { type?: unknown }[]).filter((m) => /focus/i.test(String(m?.type)))).toEqual([]);
  });

  it("opens the section the agent starts in, and never takes it away", async () => {
    await startRun();
    focusBtn().click();

    hostMessage({ type: "thinkingDelta", content: "I have to read the store first" });
    expect(isOpen(thinkingBody())).toBe(true);

    // The work moves on: the tool opens…
    hostMessage({ type: "toolCall", id: "t1", name: "Read", arguments: { path: "a.ts" } });
    expect(isOpen(toolBodies()[0])).toBe(true);
    // …and the reasoning STAYS open. Focus closes nothing, so the run is read top to bottom.
    expect(isOpen(thinkingBody())).toBe(true);

    // Nor is it taken away when its output lands: it stays open for good.
    hostMessage({ type: "toolResult", toolCallId: "t1", output: "the file body", isError: false });
    expect(isOpen(toolBodies()[0])).toBe(true);

    hostMessage({ type: "toolCall", id: "t2", name: "Grep", arguments: { pattern: "x" } });
    expect(bodies().filter(isOpen)).toHaveLength(3);
  });

  it("parallel calls open side by side: nothing is hidden behind the newest", async () => {
    await startRun();
    focusBtn().click();

    hostMessage({ type: "toolCall", id: "p1", name: "Read", arguments: { path: "a.ts" } });
    hostMessage({ type: "toolCall", id: "p2", name: "Grep", arguments: { pattern: "x" } });

    expect(bodies().filter(isOpen).length).toBe(2);
  });

  it("the run comes to rest on the answer, with the steps still open above it", async () => {
    await startRun();
    focusBtn().click();
    hostMessage({ type: "thinkingDelta", content: "I need the file first." });
    hostMessage({ type: "toolCall", id: "t1", name: "Read", arguments: { path: "a.ts" } });
    hostMessage({ type: "toolResult", toolCallId: "t1", output: "body", isError: false });
    hostMessage({ type: "textDelta", content: "The file says hi." });

    hostMessage({ type: "done" });
    // `done` closes nothing: every fold being taken away at the end of a turn is exactly the
    // compression the mode does not do. "Collapse all" is the reader's word for the opposite.
    expect(isOpen(toolBodies()[0])).toBe(true);
    expect(document.querySelector(".msg.assistant")?.textContent).toContain("The file says hi.");
  });

  it("disarming closes nothing: the mode simply stops opening", async () => {
    await startRun();
    focusBtn().click();
    hostMessage({ type: "thinkingDelta", content: "reasoning about the store" });
    expect(isOpen(thinkingBody())).toBe(true);

    // What it opened is the transcript of a run the reader is still reading: it stays.
    focusBtn().click();
    expect(isOpen(thinkingBody())).toBe(true);

    // The NEXT section is the one that comes back folded — that is what disarming means.
    hostMessage({ type: "toolCall", id: "t1", name: "Read", arguments: { path: "a.ts" } });
    expect(isOpen(toolBodies()[0])).toBe(false);
  });

  it("opens what is live RIGHT NOW when armed mid-run", async () => {
    await startRun();
    hostMessage({ type: "toolCall", id: "t1", name: "Read", arguments: { path: "a.ts" } });
    expect(anyOpen()).toBe(false); // disarmed: everything is folded, as it always was

    focusBtn().click();

    // No waiting for the next step: the running tool is the section the agent is inside.
    expect(isOpen(toolBodies()[0])).toBe(true);

    // A call whose result already landed is NOT where the agent is: arming opens nothing, instead
    // of resurrecting the last card of the step before — and the one already open stays open.
    hostMessage({ type: "toolResult", toolCallId: "t1", output: "the file body", isError: false });
    focusBtn().click();
    focusBtn().click();
    expect(bodies().filter(isOpen).length).toBe(1);
  });

  it("never opens a sub-agent log: that one is opened by hand", async () => {
    await loadView();
    hostMessage(PARALLEL_ON);
    focusBtn().click();

    hostMessage({
      type: "toolCall",
      id: "s1",
      name: "Delegate",
      arguments: { id: "A", goal: "g", access: "read", resources: ["a.ts"] },
    });

    const log = document.querySelector(".subagent-body");
    expect(log).not.toBeNull(); // the bubble is there…
    expect(isOpen(log)).toBe(false); // …and stays closed, armed or not
  });

  it("a section the reader folds by hand is never re-opened behind their back", async () => {
    await startRun();
    focusBtn().click();
    hostMessage({ type: "thinkingDelta", content: "reasoning about the store" });
    expect(isOpen(thinkingBody())).toBe(true);

    // Folded by hand: it stays folded while the agent is still inside it, and the next step does
    // not resurrect it. No mark, no exception: Focus only opens what is BORN.
    (document.querySelector(".thinking-header") as HTMLElement).click();
    expect(isOpen(thinkingBody())).toBe(false);
    hostMessage({ type: "thinkingDelta", content: " and the plan" });
    hostMessage({ type: "toolCall", id: "t1", name: "Read", arguments: { path: "a.ts" } });
    expect(isOpen(thinkingBody())).toBe(false);
    expect(isOpen(toolBodies()[0])).toBe(true);

    // The other way round is just as true: a section the reader OPENED stays open.
    (document.querySelector(".thinking-header") as HTMLElement).click();
    hostMessage({ type: "toolCall", id: "t2", name: "Grep", arguments: { pattern: "x" } });
    expect(isOpen(thinkingBody())).toBe(true);
  });

  it("Collapse all closes the live section and Focus leaves it closed", async () => {
    await startRun();
    focusBtn().click();
    hostMessage({ type: "thinkingDelta", content: "reasoning about the store" });
    expect(isOpen(thinkingBody())).toBe(true);

    collapseAll().click();
    expect(anyOpen()).toBe(false);

    // The reader closed it, so it stays closed — but the NEXT section is new to the mode and
    // behaves normally: that is exactly the handover the mode promises.
    hostMessage({ type: "toolCall", id: "t1", name: "Read", arguments: { path: "a.ts" } });
    expect(isOpen(thinkingBody())).toBe(false);
    expect(isOpen(toolBodies()[0])).toBe(true);
  });

  it("a rebuild of a run that CONTINUES re-opens the tool it is still inside", async () => {
    await startRun();
    focusBtn().click();
    hostMessage({ type: "toolCall", id: "t1", name: "Read", arguments: { path: "a.ts" } });
    expect(isOpen(toolBodies()[0])).toBe(true);

    // The host rebuilds the transcript mid-run (compaction, panel reload). The turn is not in the
    // history yet, so the bubbles come back from `liveTurn` — one done, one still running.
    hostMessage({
      type: "switchView",
      sessions: [{ id: "a", name: "A", createdAt: 1, updatedAt: 2, messageCount: 1 }],
      openIds: ["a"],
      activeId: "a",
      messages: [{ role: "user", content: "go", timestamp: 1 }],
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        models: [],
        providerModels: [],
        contextWindow: 128000,
      },
      workingIds: ["a"],
      streaming: true,
      liveThinking: "",
      liveAnswer: "",
      liveTurn: {
        thinking: "",
        answer: "",
        textAfterTools: false,
        toolCalls: [
          { id: "t0", name: "Grep", args: { pattern: "x" }, done: true, isError: false, output: "hit" },
          { id: "t1", name: "Read", args: { path: "a.ts" }, done: false, isError: false },
        ],
        subAgents: {},
      },
    });

    const rebuilt = toolBodies();
    expect(rebuilt).toHaveLength(2);
    // The rebuild is not an activation — but a run that continues must not be left with nothing
    // open, so the call it is inside comes back open and the finished one stays folded.
    expect(isOpen(rebuilt[0])).toBe(false);
    expect(isOpen(rebuilt[1])).toBe(true);
  });

  it("a rebuild is not an activation: history comes back folded", async () => {
    await startRun();
    focusBtn().click();
    hostMessage({ type: "thinkingDelta", content: "reasoning about the store" });
    expect(isOpen(thinkingBody())).toBe(true);

    hostMessage({
      type: "switchView",
      sessions: [{ id: "a", name: "S", createdAt: 1, updatedAt: 2, messageCount: 1 }],
      openIds: ["a"],
      activeId: "a",
      messages: [
        { role: "user", content: "go", timestamp: 1 },
        { role: "assistant", content: "done", thinking: "old reasoning", timestamp: 2 },
      ],
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        models: [],
        providerModels: [],
        contextWindow: 128000,
      },
      workingIds: [],
    });

    // The replay carries the reasoning of that turn, and the mode must not open it: a re-render
    // is not the agent working anywhere. (A stale reference surviving the rebuild would also fold
    // a detached node — this is the same guard, seen from the other side.)
    expect(thinkingBody()).not.toBeNull();
    expect(anyOpen()).toBe(false);
  });

  // ── the Follow, driven by the reader's gestures instead of by inference ──

  it("Collapse all puts the Follow back — ONCE, after the last section, not one per section", async () => {
    await startRun();
    focusBtn().click();
    hostMessage({ type: "thinkingDelta", content: "reasoning" });
    hostMessage({ type: "toolCall", id: "t1", name: "Read", arguments: { path: "a.ts" } });
    hostMessage({ type: "toolCall", id: "t2", name: "Grep", arguments: { pattern: "x" } });
    expect(bodies().filter(isOpen).length).toBe(3);

    const box = tetherScroll();
    box.park(); // 10px short of the end: a pin that re-asserts it is a MOVE
    expect(auto().getAttribute("aria-pressed")).toBe("true"); // following, and it has nothing to press

    const before = box.pins();
    collapseAll().click(); // three sections in ONE gesture
    nextFrame(); // …and ONE geometry notification for the batch

    expect(anyOpen()).toBe(false);
    // One re-assertion for the batch: closing three sections must not read layout three times.
    expect(box.pins() - before).toBe(1);
    expect(auto().getAttribute("aria-pressed")).toBe("true"); // …and the Follow is still on, as it was
  });

  it("…and it MEASURES the box once: the layout it forces is the only thing a pin costs", async () => {
    await startRun();
    focusBtn().click();
    hostMessage({ type: "thinkingDelta", content: "reasoning" });
    hostMessage({ type: "toolCall", id: "t1", name: "Read", arguments: { path: "a.ts" } });
    hostMessage({ type: "toolCall", id: "t2", name: "Grep", arguments: { pattern: "x" } });
    const box = tetherScroll();
    box.park();

    const measured = box.reads();
    collapseAll().click(); // three sections in one gesture
    nextFrame();

    // `scrollHeight` is the whole bill: reading it after a DOM change forces a synchronous layout,
    // and the old code paid for it in every bubble, every rebuild and every section.
    expect(box.reads() - measured).toBe(1);
  });

  it("a fold the reader makes while following re-asserts the bottom", async () => {
    await startRun();
    focusBtn().click();
    hostMessage({ type: "thinkingDelta", content: "reasoning" });
    const box = tetherScroll();
    box.park(); // 10px short of the end: a pin that re-asserts it is a MOVE

    const before = box.pins();
    (document.querySelector(".thinking-header") as HTMLElement).click();
    nextFrame();

    expect(isOpen(thinkingBody())).toBe(false);
    expect(box.pins() - before).toBe(1);
    expect(auto().getAttribute("aria-pressed")).toBe("true");
  });

  it("…and a fold does NOT drag a reader who had scrolled away", async () => {
    await startRun();
    focusBtn().click();
    hostMessage({ type: "thinkingDelta", content: "reasoning" });
    const box = tetherScroll();
    box.at(300);
    box.up();
    box.scroll();
    expect(auto().getAttribute("aria-pressed")).toBe("false"); // parked, halfway up

    const before = box.pins();
    (document.querySelector(".thinking-header") as HTMLElement).click();

    expect(box.pins() - before).toBe(0);
    expect(messagesEl().scrollTop).toBe(300); // exactly where the reader left it
    expect(auto().getAttribute("aria-pressed")).toBe("false");
  });

  it("a wheel that goes BACK is the one proof: a key, a touch, a click are not", async () => {
    await startRun();
    tetherScroll();
    const messages = messagesEl();

    // No code of ours can emit a wheel, and the sign is the whole message: a hand is on the
    // transcript and it is going back. A mouse notch, two fingers and a trackball are the same
    // event — which is exactly why the device is never asked for.
    messages.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
    expect(auto().getAttribute("aria-pressed")).toBe("false");

    // The same wheel the other way, a pinch-zoom and a sideways swipe are NOT that message.
    auto().click();
    expect(auto().getAttribute("aria-pressed")).toBe("true");
    messages.dispatchEvent(new WheelEvent("wheel", { deltaY: 100, bubbles: true }));
    messages.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, ctrlKey: true, bubbles: true }));
    messages.dispatchEvent(new WheelEvent("wheel", { deltaY: 0, deltaX: -100, bubbles: true }));
    expect(auto().getAttribute("aria-pressed")).toBe("true");

    // A key, a finger and a release with no press behind it are hands, but not PROOF: nothing is
    // written that says where they land, so the switch stays where the reader put it.
    for (const key of ["PageUp", "ArrowUp", "Home"]) {
      messages.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    }
    messages.dispatchEvent(new Event("touchstart"));
    messages.dispatchEvent(new Event("touchend"));
    window.dispatchEvent(new Event("pointerup"));
    expect(auto().getAttribute("aria-pressed")).toBe("true");
    expect(messages.scrollTop).toBe(800);
  });

  it("at the end a scroll is FREE: the guard answers before the pin, so nothing is written", async () => {
    await startRun();
    const box = tetherScroll(); // the end is 800
    box.at(800);
    const atEnd = box.pins();
    box.scroll();
    expect(box.pins()).toBe(atEnd); // no write: already there

    // …and BOTTOM_EPS is a ROUNDING guard, not a threshold: two pixels short is still the end, and
    // a fractional offset the browser reports back must not be "corrected" forever.
    box.at(798);
    const twoShort = box.pins();
    box.scroll();
    expect(box.pins()).toBe(twoShort);
  });

  it("a release with no hold behind it costs nothing: a click that ended inside the panel", async () => {
    await startRun();
    const box = tetherScroll();
    box.at(300); // moved by nobody: the switch decides, and no hand was ever down
    const pins = box.pins();
    window.dispatchEvent(new Event("pointerup"));
    expect(box.pins()).toBe(pins); // no hold to drop, no write to make
  });

  it("a touch drag is a hold like any other: free under the finger, at the end when it lifts", async () => {
    await startRun();
    const box = tetherScroll();
    const messages = messagesEl();

    messages.dispatchEvent(new Event("touchstart"));
    box.at(300);
    box.scroll();
    expect(messages.scrollTop).toBe(300); // the finger is dragging: it may

    box.grow(200); // and content landing under the finger does not yank it either
    nextFrame();
    expect(messages.scrollTop).toBe(300);

    messages.dispatchEvent(new Event("touchend"));
    expect(messages.scrollTop).toBe(1000); // let go: the end, where the grown box now ends
  });

  it("…and a CANCEL releases it too: a gesture the browser took away leaves no hand behind", async () => {
    await startRun();
    const box = tetherScroll();
    messagesEl().dispatchEvent(new Event("touchstart"));
    box.at(300);
    box.scroll();
    expect(messagesEl().scrollTop).toBe(300); // held
    messagesEl().dispatchEvent(new Event("touchcancel"));
    expect(messagesEl().scrollTop).toBe(800); // released by the browser, not by the reader
  });

  it("…and a POINTER cancel, which lands on the window: the drag ended outside the panel", async () => {
    await startRun();
    const box = tetherScroll();
    messagesEl().dispatchEvent(new Event("pointerdown"));
    box.at(300);
    box.scroll();
    expect(messagesEl().scrollTop).toBe(300); // held
    window.dispatchEvent(new Event("pointercancel"));
    expect(messagesEl().scrollTop).toBe(800); // let go, wherever the pointer was
  });

  it("is born following: the panel takes the end before any event has happened", async () => {
    // `let autoScroll = true` is the module's first decision, and the one message that precedes every
    // other — `init` — GRANTS the Follow outright (opening a session is a new context: there is no
    // reader in place yet to keep). So the born value is not observable from outside, only the
    // behaviour it stands for: the end is taken with no wheel, no press and no scroll event behind it.
    await startRun();
    focusBtn().click();
    hostMessage({ type: "thinkingDelta", content: "reasoning" });
    const box = tetherScroll();
    box.at(300); // a position, with nothing behind it: no gesture, no event
    hostMessage({ type: "thinkingDelta", content: " and more" });
    nextFrame();
    expect(messagesEl().scrollTop).toBe(800);
  });

  it("a box that gets SHORTER is not a hand: the Follow survives a fold, an image, a rebuild", async () => {
    // THE reported bug, as a rule. After Play, with the mouse resting on the blinking button, the
    // Follow kept letting go: the transcript rearranges itself under the reader — a fold closing, a
    // card settling, a rebuild — and the browser lowers the offset to keep them on the same line.
    // That move and a hand are the same NUMBER; they are not the same EVENT, because the height goes
    // down with it and a hand never touches the height.
    await startRun();
    focusBtn().click();
    hostMessage({ type: "thinkingDelta", content: "reasoning" });
    const box = tetherScroll();
    nextFrame(); // the box as it IS: the pin reads these numbers into the ledger
    box.at(800);
    box.scroll();
    expect(auto().getAttribute("aria-pressed")).toBe("true");

    // 400px of the transcript disappear above the viewport, and the browser compensates: the offset
    // falls by 400 with the height. No hand, so no switch.
    box.shrink(400);
    box.scroll();
    expect(auto().getAttribute("aria-pressed")).toBe("true");

    // …and the next delta takes the end back, because the Follow was never lost.
    const pinned = box.pins();
    hostMessage({ type: "thinkingDelta", content: " and more" });
    nextFrame();
    expect(box.pins()).toBe(pinned + 1);
    expect(messagesEl().scrollTop).toBe(400); // 600 of content in a 200 box: the new end
  });

  it("an offset that fell with the height UNCHANGED is a hand with no wheel behind it: the drag", async () => {
    // The scrollbar sends no `wheel` and no pointer events at all — during a thumb drag the browser
    // keeps the gesture to itself. What it cannot hide is the arithmetic: only the offset moves.
    await startRun();
    focusBtn().click();
    hostMessage({ type: "thinkingDelta", content: "reasoning" });
    const box = tetherScroll();
    box.at(800);
    box.scroll();
    expect(auto().getAttribute("aria-pressed")).toBe("true");

    box.drift(-300); // the reader drags the thumb up: the height does not care
    box.scroll();
    expect(auto().getAttribute("aria-pressed")).toBe("false");
    expect(messagesEl().scrollTop).toBe(500); // left where the hand put it
  });

  it("a HOLD on the box is not a drag of the bar: the press means the hand is on content", async () => {
    // A selection that auto-scrolls at the edge is a press plus a movement, and it is NOT an intent
    // to leave the Follow: the reader is dragging over text. The scrollbar never sends a press, so
    // the press is exactly what tells the two apart.
    await startRun();
    focusBtn().click();
    hostMessage({ type: "thinkingDelta", content: "reasoning" });
    const box = tetherScroll();
    box.at(800);
    box.scroll();

    messagesEl().dispatchEvent(new Event("pointerdown"));
    box.drift(-300); // the edge of the selection drags the box with it
    box.scroll();
    expect(auto().getAttribute("aria-pressed")).toBe("true");

    window.dispatchEvent(new Event("pointerup")); // let go: back to the end, as any hold
    expect(messagesEl().scrollTop).toBe(800);
  });

  it("Play from a parked view takes the END at once, so the churn it causes cannot read as a gesture", async () => {
    await loadView();
    const box = tetherScroll(); // scrollHeight 1000, clientHeight 200 → the end is 800
    box.at(400); // the reader is reading, 400px from the live edge
    box.up();
    box.scroll();
    expect(auto().getAttribute("aria-pressed")).toBe("false");
    hostMessage({ type: "status", active: false }); // and the agent is idle

    (document.getElementById("user-input") as HTMLTextAreaElement).value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();

    // The grant is ATOMIC: the box is on the end before the click returns, so the scroll event that
    // the Working row and the bubbles produce is judged against the end. Set the flag alone and that
    // event read the PARKED gap — 400 away — as a movement, and the Follow let go a moment after it
    // was granted (reported: "I press play, it takes the Follow, and then it lets go almost at once").
    expect(messagesEl().scrollTop).toBe(800);
    expect(auto().getAttribute("aria-pressed")).toBe("true");
    box.scroll(); // the late delivery, against the grown box
    expect(auto().getAttribute("aria-pressed")).toBe("true");
  });

  it("a run STARTING takes the Follow; a session switch leaves the parked position alone", async () => {
    await startRun();
    focusBtn().click();
    hostMessage({ type: "thinkingDelta", content: "reasoning" });
    const box = tetherScroll();
    box.deliver(); // whatever the start of the run may have written, its delivery has landed
    hostMessage({ type: "status", active: false }); // the run ended: the panel is idle
    box.at(400);
    box.up();
    box.scroll();
    expect(auto().getAttribute("aria-pressed")).toBe("false");

    // Play, and the host announcing a run: somebody ASKED for this, and where they look is the live
    // edge. The gesture rule is intact — this is an event (a press), never a proximity.
    hostMessage({ type: "status", active: true });
    expect(auto().getAttribute("aria-pressed")).toBe("true");
    box.deliver(); // the pin that took the end back reports itself, as always

    // But a session switch asks for nothing: the position that comes back is that session's own.
    box.at(400);
    box.up();
    box.scroll();
    expect(auto().getAttribute("aria-pressed")).toBe("false");
    hostMessage({
      type: "switchSession",
      id: "a",
      messages: [{ role: "user", content: "again", timestamp: 3 }],
      streaming: true, // the session is busy, and that still does not grant
      workingIds: ["a"],
      pending: [],
    } as never);
    expect(auto().getAttribute("aria-pressed")).toBe("false");
  });
});

// Symptom: the panel went unresponsive when the window was resized during a run
// with parallel sub-agents. Two causes, both pinned here:
//  1. every sub-agent delta re-rendered its WHOLE log as markdown on the spot
//     (hundreds of O(log) renders + forced layouts per second) instead of
//     coalescing into a frame: the message backlog never drained;
//  2. the only paint channel was requestAnimationFrame, which Chromium starves
//     for the entire duration of a resize (visibly so on Windows) — buffered
//     text had no way to land.
//
// These tests are DELIBERATELY clock-free: no "not painted yet within X ms" —
// that encodes a race, and a loaded runner can legitimately paint after a quiet
// gap. What is asserted instead is countable (how many paints a burst triggers,
// all inside ONE synchronous block) or eventual (the text does land, within a
// generous bound), so the only thing that can fail them is the behaviour itself.
describe("streaming paint coalescing (resize / parallel sub-agents)", () => {
  /** Long enough to leave the "cheap render" fast path (> FAST_PAINT_CHARS). */
  const LONG = "x".repeat(4200);

  /**
   * Count the PAINTS of a node. Every paint is a full markdown render of the whole
   * accumulated log — the cost this regression is about — so counting them IS the
   * property under test. The accessor is installed on the node itself (the real
   * descriptor stays on Element.prototype), which makes it exact and clock-free:
   * everything read around it happens in one synchronous block.
   */
  function countPaints(node: HTMLElement): () => number {
    let paints = 0;
    for (let proto: object | null = node; proto; proto = Object.getPrototypeOf(proto)) {
      const desc = Object.getOwnPropertyDescriptor(proto, "innerHTML");
      if (!desc?.get || !desc.set) continue;
      Object.defineProperty(node, "innerHTML", {
        configurable: true,
        get: () => desc.get!.call(node) as string,
        set: (value: string) => {
          paints++;
          desc.set!.call(node, value);
        },
      });
      return () => paints;
    }
    throw new Error("innerHTML accessor not found");
  }

  /** Wait (generous, bounded) for the coalesced text to LAND. It only asks that a
   * paint happens at all — never that it happens within some narrow window — so a
   * slow machine cannot make it flaky: the frame and the timer both satisfy it. */
  const eventually = (read: () => string, needle: string): Promise<void> =>
    vi.waitFor(() => expect(read()).toContain(needle), { timeout: 2000 });

  const startRun = (): void => {
    (document.getElementById("user-input") as HTMLTextAreaElement).value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();
  };
  /** A Delegate bubble, already marked as running. */
  const streamDelegate = (id: string): void => {
    hostMessage({
      type: "toolCall",
      id,
      name: "Delegate",
      arguments: { id, goal: "g", access: "read", resources: ["a.ts"] },
    });
    hostMessage({ type: "subagentStart", toolCallId: id });
  };
  const subAgentEvent = (id: string, event: unknown): void => {
    hostMessage({ type: "subagentEvent", toolCallId: id, event });
  };

  it("paints a SHORT chunk immediately (the stream stays live)", async () => {
    await loadView();
    startRun();

    // Under the cheap-render threshold the paint is immediate — no frame, no
    // timer, no clock: asserting it synchronously is exact.
    hostMessage({ type: "textDelta", content: "hello" });
    const bubble = document.querySelector(".msg.assistant") as HTMLElement;
    expect(bubble.textContent).toContain("hello");
  });

  it("renders a long answer AT MOST once per burst of deltas", async () => {
    await loadView();
    startRun();
    hostMessage({ type: "textDelta", content: LONG + "HEAD" });
    const bubble = document.querySelector(".msg.assistant") as HTMLElement;
    await eventually(() => bubble.textContent ?? "", "HEAD");

    // 30 chunks in ONE synchronous block: a whole-log markdown render per delta is
    // exactly what pinned the panel. At most one paint may happen here (the leading
    // edge, when a stall made the gap look quiet) — never thirty.
    const paints = countPaints(bubble);
    for (let i = 0; i < 30; i++) hostMessage({ type: "textDelta", content: "." });
    expect(paints()).toBeLessThanOrEqual(1);

    // …and every buffered character still lands, in order.
    await eventually(() => bubble.textContent ?? "", "HEAD" + ".".repeat(30));
  });

  it("renders a sub-agent's log AT MOST once per burst of deltas", async () => {
    await loadView();
    hostMessage(PARALLEL_ON);
    streamDelegate("s1");
    subAgentEvent("s1", { type: "text_delta", content: LONG + "HEAD" });
    const answer = document.querySelector(".sa-answer") as HTMLElement;
    await eventually(() => answer.textContent ?? "", "HEAD");

    const paints = countPaints(answer);
    for (let i = 0; i < 30; i++) subAgentEvent("s1", { type: "text_delta", content: "." });
    expect(paints()).toBeLessThanOrEqual(1);

    await eventually(() => answer.textContent ?? "", "HEAD" + ".".repeat(30));
  });

  it("keeps a pending paint per sub-agent (parallel streams never overwrite each other)", async () => {
    await loadView();
    hostMessage(PARALLEL_ON);
    streamDelegate("s1");
    streamDelegate("s2");
    subAgentEvent("s1", { type: "text_delta", content: LONG + "A" });
    subAgentEvent("s2", { type: "text_delta", content: LONG + "B" });
    const logs = [...document.querySelectorAll(".sa-answer")] as HTMLElement[];
    expect(logs).toHaveLength(2);
    await eventually(() => logs[0].textContent ?? "", "A");
    await eventually(() => logs[1].textContent ?? "", "B");

    const paints1 = countPaints(logs[0]);
    const paints2 = countPaints(logs[1]);
    // Alternating chunks in ONE tick, for two different bubbles: with a SHARED
    // coalescer the last push would clobber the other bubble's pending paint, and
    // its tail would be lost for good (the `eventually` calls below would hang).
    for (let i = 0; i < 20; i++) {
      subAgentEvent("s1", { type: "text_delta", content: "1" });
      subAgentEvent("s2", { type: "text_delta", content: "2" });
    }
    expect(paints1()).toBeLessThanOrEqual(1);
    expect(paints2()).toBeLessThanOrEqual(1);

    await eventually(() => logs[0].textContent ?? "", "A" + "1".repeat(20));
    await eventually(() => logs[1].textContent ?? "", "B" + "2".repeat(20));
  });

  it("a terminal event paints what is still buffered, at once", async () => {
    await loadView();
    hostMessage(PARALLEL_ON);
    streamDelegate("s1");
    subAgentEvent("s1", { type: "text_delta", content: LONG + "HEAD" });
    const answer = document.querySelector(".sa-answer") as HTMLElement;
    await eventually(() => answer.textContent ?? "", "HEAD");

    // The last chunk is buffered (nothing can paint it in between: no time passes,
    // and the counter is not involved). The terminal event must paint it
    // SYNCHRONOUSLY, or a finished sub-agent looks like it stopped mid-sentence.
    subAgentEvent("s1", { type: "text_delta", content: "-end" });
    subAgentEvent("s1", { type: "done" });
    expect(answer.textContent).toContain("HEAD-end");
  });

  it("paints buffered text with the TIMER when requestAnimationFrame never fires", async () => {
    // Windows resize: for the whole duration of a drag Chromium delivers no frame.
    // After the last chunk nothing else will push, so if the timer fallback were
    // missing the buffered text would never appear — the wait below would hang.
    const realRaf = window.requestAnimationFrame;
    window.requestAnimationFrame = () => 0;
    try {
      await loadView();
      startRun();
      hostMessage({ type: "textDelta", content: LONG + "HEAD" });
      for (let i = 0; i < 5; i++) hostMessage({ type: "textDelta", content: "." });

      const bubble = document.querySelector(".msg.assistant") as HTMLElement;
      await eventually(() => bubble.textContent ?? "", "HEAD" + ".".repeat(5));
    } finally {
      window.requestAnimationFrame = realRaf;
    }
  });
});

/**
 * THE LOCK TABLE — one row per control, one column per scenario.
 *
 * This exists because the same bug was reported four times in two days (the models gear twice, the
 * MCP gear once, and each time the rule was right but applied on ONE path): the "what is blocked
 * while a session works" policy lived in seven functions with no single owner. As a TABLE it is
 * read once, and every future control is three cells — not a search through the file.
 *
 * Scenarios, exactly as the panel can meet them:
 *   · idle     — nothing runs anywhere
 *   · thisBusy — the session ON SCREEN runs (what the per-session locks follow)
 *   · otherBusy— another session runs; this one is idle
 */
