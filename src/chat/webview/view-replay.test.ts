// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { vi } from "vitest";
import {
  posted,
  persistedState,
  setupDom,
  reloadView,
  loadView,
  hostMessage,
  nextFrame,
  setVisibility,
  stubTranscriptBox,
  fakeTranscriptLayout,
  setupFixture,
} from "../../../tests/helpers/view-harness.test-utils";

// ONE fixture for the whole panel: every test starts from the same clean DOM, empty outbox and
// fresh module (see setupFixture in the harness).
beforeEach(() => {
  setupFixture();
});

describe("view webview client — the follow, the parked reader and a replayed live turn", () => {
  it("shows the working bar as a glued footer (outside the transcript) and hides it on done", async () => {
    await loadView();
    const bar = document.getElementById("working-bar") as HTMLElement;
    const msgs = document.getElementById("messages") as HTMLElement;
    expect(bar.classList.contains("hidden")).toBe(true);

    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click(); // shows the footer bar
    expect(bar.classList.contains("hidden")).toBe(false);

    hostMessage({ type: "thinkingDelta", content: "thinking" });
    hostMessage({ type: "textDelta", content: "answer" });
    hostMessage({ type: "toolCall", id: "c1", name: "Read", arguments: {} });
    hostMessage({ type: "thinkingDelta", content: "more thinking" });
    // The bar is NOT part of the transcript flow…
    expect(msgs.querySelector(".working")).toBeNull();
    // …and sections stay in arrival order (the last thinking block arrived
    // after the tool section, since toolCall resets the thinking state).
    expect(msgs.lastElementChild?.classList.contains("thinking-block")).toBe(true);

    hostMessage({ type: "done" });
    expect(bar.classList.contains("hidden")).toBe(true);
  });

  it("re-pins to the bottom even when the trailing throttled render fires later", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    try {
      await loadView();
      const msgs = document.getElementById("messages") as HTMLElement;
      Object.defineProperty(msgs, "scrollHeight", { configurable: true, value: 500 });
      Object.defineProperty(msgs, "scrollTop", { configurable: true, value: 0, writable: true });
      // A run must be live: following is the one thing this panel does not do off the clock.
      hostMessage({ type: "status", workingIds: ["a"], active: true });
      hostMessage({ type: "thinkingDelta", content: "**one**" }); // leading render → laid out below
      nextFrame();
      expect(msgs.scrollTop).toBe(500);

      // The viewport drifts up during the trailing window (rendered content
      // grows below the anchor) — the trailing render must re-pin it.
      Object.defineProperty(msgs, "scrollTop", { configurable: true, value: 100, writable: true });
      hostMessage({ type: "thinkingDelta", content: " **two**" }); // queued trailing render
      vi.advanceTimersByTime(200);
      nextFrame(); // the trailing render landed and was laid out: the end comes back
      expect(msgs.scrollTop).toBe(500);
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes the end at the CLOSE of a turn, before the clock stops refusing the growth its last paint made", async () => {
    // The reported defect: the bar stopped halfway, only sometimes, only when a turn ended. The last
    // paint of the answer is committed to the DOM inside the `done` handler, and the geometry
    // delivery for it arrives AFTER that handler — by which time the run is over, the Follow is out
    // and `pinToBottom` refuses. So the one growth that belongs to the turn was the one growth nobody
    // took: the box kept its pixel offset while the ceiling rose, and the bar sat mid-track.
    await loadView();
    const msgs = document.getElementById("messages") as HTMLElement;
    Object.defineProperty(msgs, "scrollHeight", { configurable: true, value: 500 });
    Object.defineProperty(msgs, "scrollTop", { configurable: true, value: 500, writable: true });
    hostMessage({ type: "status", workingIds: ["a"], active: true });
    hostMessage({ type: "textDelta", content: "the answer" });
    // The final paint lands and the transcript is taller — measured HERE, because the browser would
    // measure it just after this handler returned.
    Object.defineProperty(msgs, "scrollHeight", { configurable: true, value: 900 });

    hostMessage({ type: "done" });

    expect(msgs.scrollTop).toBe(900);
  });

  it("…while a PARKED reader is left exactly where the close found them", async () => {
    // The close is a pin, not an override: the permission is the same one every other pin asks for,
    // so a reader who took the Follow back is not dragged to an end they refused — not even once.
    await loadView();
    const msgs = document.getElementById("messages") as HTMLElement;
    Object.defineProperty(msgs, "scrollHeight", { configurable: true, value: 500 });
    Object.defineProperty(msgs, "scrollTop", { configurable: true, value: 500, writable: true });
    hostMessage({ type: "status", workingIds: ["a"], active: true });
    (document.getElementById("autoscroll") as HTMLButtonElement).click(); // parked, mid-run
    Object.defineProperty(msgs, "scrollHeight", { configurable: true, value: 900 });

    hostMessage({ type: "done" });

    expect(msgs.scrollTop).toBe(500);
  });

  it("closes on the LAST line of the turn: an interrupt's stop bubble is inside the end it takes", async () => {
    // Why the terminal paths were reordered: `endTurn` is the pin, so a stop line written AFTER it
    // is a line that grows a box nobody may follow any more — the same half-track bar, on the one
    // message that tells the reader what happened.
    await loadView();
    const msgs = document.getElementById("messages") as HTMLElement;
    Object.defineProperty(msgs, "scrollHeight", { configurable: true, value: 500 });
    Object.defineProperty(msgs, "scrollTop", { configurable: true, value: 500, writable: true });
    hostMessage({ type: "status", workingIds: ["a"], active: true });
    hostMessage({ type: "textDelta", content: "half an ans" });
    Object.defineProperty(msgs, "scrollHeight", { configurable: true, value: 900 });

    hostMessage({ type: "interrupted" });

    expect(msgs.querySelector(".msg.error")?.textContent).toContain("interrupted");
    expect(msgs.scrollTop).toBe(900);
  });

  // ── The tab goes away and comes back (retainContextWhenHidden: the DOM survives, the GEOMETRY
  // does not) ──
  // Reported defect: coming back to the panel from another tab, the last shell block of the turn
  // was not on screen and the stop line sat higher than the end of the list — the transcript had
  // grown while the tab was hidden and nothing had taken the end back. While the view is away the
  // box is COLLAPSED (`clientHeight` 0), so no pin taken there means anything: the position has to
  // be re-taken on the way BACK, and the run may even have finished meanwhile (the Follow is out
  // and `pinToBottom` refuses), which is exactly the case that leaves the tail below the fold.
  it("coming back to the panel takes the end a hidden stream grew away from", async () => {
    await loadView();
    const box = stubTranscriptBox();
    box.scrollTo(200); // at the end: 500 - 300
    hostMessage({ type: "status", workingIds: ["a"], active: true });
    hostMessage({ type: "textDelta", content: "one" });
    nextFrame();
    expect(box.top).toBe(200);

    // Away: the box collapses and the stream keeps arriving (only frames and timers are throttled).
    setVisibility("hidden");
    box.hide();
    box.grow(900);
    hostMessage({ type: "textDelta", content: " and two" });

    box.show();
    setVisibility("visible");
    nextFrame();

    expect(box.top).toBe(600); // 900 - 300: the END, not the offset from before the switch
  });

  it("…and takes it even when the run ENDED while the tab was away", async () => {
    // The reported case: the Interrupt landed while another tab was in front, so on the way back the
    // clock is stopped and `pinToBottom` refuses — yet a reader who was AT the end is entitled to
    // find it again: the stop line lives at the end of the turn, not below the fold.
    await loadView();
    const box = stubTranscriptBox();
    box.scrollTo(200);
    hostMessage({ type: "status", workingIds: ["a"], active: true });
    hostMessage({ type: "textDelta", content: "half an ans" });
    nextFrame();
    expect(box.top).toBe(200);

    setVisibility("hidden");
    box.hide();
    box.grow(900);
    hostMessage({ type: "textDelta", content: "wer" });
    hostMessage({ type: "interrupted" });
    // The host also stops the clock — the set first, then the terminal `done` (which is what
    // `endTurn` needs before it can put the panel's own flag out). From here `sessionBusy()` is
    // false, so `pinToBottom` refuses every geometry that lands from now on: including the one that
    // arrives on the way BACK. That is the whole defect.
    hostMessage({ type: "status", workingIds: [], active: true });
    hostMessage({ type: "done" });

    box.show();
    setVisibility("visible");
    nextFrame();

    expect(document.querySelector("#messages .msg.error")?.textContent).toContain("interrupted");
    expect(box.top).toBe(600);
  });

  it("…while a PARKED reader comes back exactly where they left the box", async () => {
    // The return is a pin, not an override: the permission is the same one every other pin asks for,
    // so a reader who took the Follow back is not dragged to an end they refused — not even once.
    await loadView();
    const box = stubTranscriptBox();
    box.scrollTo(120);
    hostMessage({ type: "status", workingIds: ["a"], active: true });
    hostMessage({ type: "textDelta", content: "one" });
    nextFrame();
    // The reader takes the box BACK by hand, which is what puts the Follow out (the pill goes dark
    // from here: the permission the return asks for is the same one every other pin asks for).
    box.scrollTo(120);
    (document.getElementById("messages") as HTMLElement).dispatchEvent(new Event("scroll"));
    expect(document.getElementById("autoscroll")?.getAttribute("aria-pressed")).toBe("false");
    expect(box.top).toBe(120);

    setVisibility("hidden");
    box.hide();
    box.grow(900);
    hostMessage({ type: "textDelta", content: " and two" });

    box.show();
    setVisibility("visible");
    nextFrame();

    expect(box.top).toBe(120); // mid-track: the reader's line, not the end
  });

  it("a run-end refresh puts a following reader back at the END, not at the top of the chat", async () => {
    // Reported defect: the run ends, the host re-sends the committed history, and the reader who was
    // watching the end of the turn lands on the FIRST message of the chat. The wipe does it — an
    // `innerHTML = ""` resets the offset to the top — and both ways back are closed: a following
    // reader has no anchor (that is the point of `captureScrollAnchor` returning null) and the net
    // that would take the end asks `sessionBusy()`, which the `done` just stopped.
    await loadView();
    const box = stubTranscriptBox(900);
    box.scrollTo(600); // the end: 900 - 300
    hostMessage({ type: "status", workingIds: ["a"], active: true });
    hostMessage({ type: "textDelta", content: "the answer" });
    nextFrame();
    expect(box.top).toBe(600);
    hostMessage({ type: "done" }); // the clock stops here: nothing may follow on its own from now on

    hostMessage({
      type: "refresh",
      messages: [
        { role: "user", content: "hi", timestamp: 1 },
        { role: "assistant", content: "the answer", timestamp: 2 },
      ],
    });
    nextFrame();

    expect(box.top).toBe(600); // the end, 900 - 300 — not the top the wipe left behind
  });

  /** `n` committed messages: enough to give the transcript `n` children, which is what the anchor
   * counts. The roles alternate so the list survives any renderer that treats a turn as a unit. */
  const turn = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `line ${i}`,
      timestamp: i + 1,
    }));

  describe("a rebuild that cannot put the reader back on the same line", () => {
    afterEach(() => vi.restoreAllMocks());

    /** A session that is OPEN and painted: a rebuild of the transcript needs one — with no active id
     * the panel paints the shell and there is no list to be anchored in. */
    const openSession = (messages: unknown[]) =>
      hostMessage({
        type: "switchView",
        sessions: [{ id: "a", name: "A", createdAt: 1, updatedAt: 2, messageCount: messages.length }],
        openIds: ["a"],
        activeId: "a",
        messages,
        config: {
          provider: "openai",
          model: "gpt-4o",
          hasKey: true,
          models: [],
          providerModels: [],
          contextWindow: 128000,
        },
        workingIds: [],
        streaming: false,
      });

    it("lands a following reader on the END, not on the first message of the chat", async () => {
      await loadView();
      const box = stubTranscriptBox(900, 300);
      fakeTranscriptLayout();
      box.scrollTo(600); // the end
      hostMessage({ type: "status", workingIds: ["a"], active: true });
      hostMessage({ type: "refresh", messages: turn(18) });
      nextFrame();
      expect(box.top).toBe(600);
      hostMessage({ type: "done" }); // the clock stops here: nothing takes the end on its own after
      // …and the LAST PAINT of the turn lands 20px under the pin, so the distance to the end is no
      // longer zero and the rebuild reads it as a park. It is not one: the reader never moved.
      box.grow(920);
      // The host re-sends the committed history, and the five bubbles one turn was on screen
      // rebuild into ONE: the line they were on does not exist in the new list.
      hostMessage({ type: "refresh", messages: turn(3) });
      expect(box.top).toBe(620); // the END of the rebuilt transcript, not the wipe's offset 0
    });

    it("does the same for a rebuild that arrives while the run is still live", async () => {
      await loadView();
      const box = stubTranscriptBox(900, 300);
      fakeTranscriptLayout();
      box.scrollTo(600);
      hostMessage({ type: "status", workingIds: ["a"], active: true });
      hostMessage({ type: "refresh", messages: turn(18) });
      nextFrame();
      box.grow(920); // a coalesced paint landed under the pin; the run is still going
      hostMessage({ type: "refresh", messages: turn(3) }); // a compaction, a ✂ cut, a new model
      // No frame: a live run would pin on the next delivery anyway, and the whole point is where the
      // rebuild leaves a reader who had no anchor to be pinned FROM.
      expect(box.top).toBe(620);
    });

    it("…and leaves a PARKED reader on the line they chose", async () => {
      await loadView();
      const box = stubTranscriptBox(900, 300);
      // The panel does not start at the window's 0: the anchor is measured against the box's own top
      // edge, and an arithmetic that ADDED it instead of subtracting would land 2×40px off.
      fakeTranscriptLayout(900, 300, 40);
      openSession(turn(18));
      // The switch wiped the box, and a wiped box has no height to clamp against: let the geometry
      // come back before parking on a real offset.
      nextFrame();
      box.scrollTo(300); // parked mid-transcript, three screens from the end
      hostMessage({ type: "refresh", messages: turn(18) }); // a rebuild that keeps the list
      expect(box.top).toBe(300); // their line — not the end, and not the first message
    });

    it("keeps the tolerance: 2px above the box's edge is still the END", async () => {
      await loadView();
      // 22px of content the offset can never reach (the box's own padding): the distance the rebuild
      // reads is 20, past BOTTOM_EPS, while the END is 2px under the bottom edge.
      const box = stubTranscriptBox(920, 300);
      fakeTranscriptLayout(902, 300);
      openSession(turn(18));
      nextFrame();
      box.scrollTo(600);
      hostMessage({ type: "refresh", messages: turn(18) });
      expect(box.top).toBe(620); // the end — BOTTOM_EPS is the allowance, not a special case
    });

    it("leaves the position alone when the rebuild DELETED the anchored child", async () => {
      await loadView();
      const box = stubTranscriptBox(900, 300);
      fakeTranscriptLayout();
      openSession(turn(18));
      nextFrame();
      box.scrollTo(300); // parked on a line that the next rebuild will not have
      hostMessage({ type: "refresh", messages: turn(2) });
      // NOTHING is invented from a list that no longer contains the answer: a wrong scroll is worse
      // than no scroll. (The wipe's 0 is all we know — the rule is about not guessing.)
      expect(box.top).toBe(0);
    });

    it("does not crash a refresh on an EMPTY transcript", async () => {
      await loadView();
      const box = stubTranscriptBox(900, 300);
      fakeTranscriptLayout();
      const msgs = document.getElementById("messages") as HTMLElement;
      msgs.innerHTML = ""; // wiped, no children at all
      hostMessage({ type: "refresh", messages: [] });
      // The capture runs BEFORE the wipe, and there is no child to read a rect from: the guard is
      // what keeps it from throwing and taking the whole refresh (and its repaint) down with it.
      expect(msgs.children.length).toBeGreaterThan(0);
      expect(box.top).toBe(0);
    });
  });

  it("applies a switchView in place: restores the working state and locks delete for working sessions", async () => {
    await loadView();
    const off = document.getElementById("thinking-off") as HTMLInputElement;
    hostMessage({
      type: "switchView",
      sessions: [
        { id: "a", name: "Refactor", createdAt: 1, updatedAt: 2, messageCount: 3 },
        { id: "w", name: "Working", createdAt: 1, updatedAt: 2, messageCount: 1 },
      ],
      openIds: ["a", "w"],
      activeId: "w",
      messages: [{ role: "user", content: "go", timestamp: 1 }],
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        thinkingMode: "bool",
        thinkingLevel: "high",
        models: [],
        providerModels: [],
        contextWindow: 128000,
      },
      workingIds: ["w"],
      streaming: true,
    });
    // Live working bar restored (footer, outside the transcript flow).
    expect((document.getElementById("working-bar") as HTMLElement).classList.contains("hidden")).toBe(false);
    expect(off.disabled).toBe(true);
    // The working session keeps its rename/delete buttons disabled; the idle one not.
    expect((document.querySelector('.srow[data-id="w"] .del') as HTMLButtonElement).disabled).toBe(true);
    expect((document.querySelector('.srow[data-id="w"] .rename') as HTMLButtonElement).disabled).toBe(true);
    expect((document.querySelector('.srow[data-id="a"] .del') as HTMLButtonElement).disabled).toBe(false);
    expect((document.querySelector('.srow[data-id="a"] .rename') as HTMLButtonElement).disabled).toBe(false);
    // A status update that clears workingIds re-enables the buttons.
    hostMessage({ type: "status", active: false, workingIds: [] });
    expect((document.querySelector('.srow[data-id="w"] .del') as HTMLButtonElement).disabled).toBe(false);
    expect((document.querySelector('.srow[data-id="w"] .rename') as HTMLButtonElement).disabled).toBe(false);
  });

  it("clears stale live tool sections when switching sessions (re-renders committed history only)", async () => {
    await loadView();
    // a LIVE (uncommitted) tool section exists on the current view
    hostMessage({ type: "toolCall", id: "c1", name: "Read", arguments: {} });
    expect(document.querySelectorAll(".msg.tool").length).toBe(1);

    hostMessage({
      type: "switchView",
      sessions: [{ id: "b", name: "B", createdAt: 1, updatedAt: 2, messageCount: 0 }],
      openIds: ["b"],
      activeId: "b",
      messages: [{ role: "user", content: "hi", timestamp: 1 }],
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        models: [],
        providerModels: [],
        contextWindow: 128000,
      },
      workingIds: [],
      streaming: false,
    });
    // the stale live tool section is gone; only committed history is shown
    expect(document.querySelectorAll(".msg.tool").length).toBe(0);
    expect(document.querySelector(".msg.user")?.textContent).toBe("hi");
  });

  it("switchView replays the live thinking/answer of a still-working session", async () => {
    await loadView();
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
        thinkingMode: "bool",
        thinkingLevel: "high",
        models: [],
        providerModels: [],
        contextWindow: 128000,
      },
      workingIds: ["a"],
      streaming: true,
      liveThinking: "**thinking** about this",
      liveAnswer: "partial answer",
    });
    // The pre-existing thinking is replayed (markdown included) + working bubble.
    const body = document.querySelector(".thinking-body") as HTMLElement;
    expect(body.querySelector("strong")?.textContent).toBe("thinking");
    expect((document.getElementById("working-bar") as HTMLElement).classList.contains("hidden")).toBe(false);
    // Subsequent deltas continue the restored buffers (thinking and answer).
    hostMessage({ type: "thinkingDelta", content: " more" });
    expect(body.textContent).toContain("thinking");
    hostMessage({ type: "textDelta", content: " more" });
    const bubbles = [...document.querySelectorAll(".msg.assistant")];
    expect(bubbles[bubbles.length - 1].textContent).toContain("partial answer more");
  });

  it("switchView rebuilds the in-flight TOOL and SUB-AGENT bubbles from liveTurn", async () => {
    // The history does not contain them: the assistant turn (tool calls
    // included) is committed only when the WHOLE batch ends. Before liveTurn,
    // returning to a working session showed a bare "Working…" bar until Stop.
    const frame = (): Promise<void> => new Promise((r) => setTimeout(r, 40));
    await loadView();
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
        thinkingMode: "bool",
        thinkingLevel: "high",
        models: [],
        providerModels: [],
        contextWindow: 128000,
      },
      workingIds: ["a"],
      streaming: true,
      liveThinking: "",
      liveAnswer: "Lancio tre sub-agent.",
      liveTurn: {
        thinking: "",
        answer: "Lancio tre sub-agent.",
        textAfterTools: false,
        toolCalls: [
          { id: "d1", name: "Delegate", args: { id: "api", goal: "read the API" }, done: false, isError: false },
          {
            id: "d2",
            name: "Delegate",
            args: { id: "db", goal: "read the schema" },
            done: true,
            isError: false,
            output: "schema letto",
          },
        ],
        subAgents: { d1: { status: "running", events: [{ type: "text_delta", content: "sto leggendo" }] } },
      },
    });
    await frame();

    const subAgents = [...document.querySelectorAll(".msg.tool.subagent")];
    expect(subAgents).toHaveLength(2);
    // Per-sub-agent status survives: one still running, one already reported.
    expect(subAgents[0].querySelector(".subagent-status")?.textContent).toBe("running…");
    expect(subAgents[1].querySelector(".subagent-status")?.textContent).toBe("done");
    expect(subAgents[1].textContent).toContain("schema letto");
    // The nested live log survived the rebuild (it is NOT in the history either).
    expect(subAgents[0].textContent).toContain("sto leggendo");

    // The preamble was written BEFORE the Delegate calls: it stays ABOVE them.
    const all = [...document.querySelectorAll("#messages > *")];
    const textIdx = all.findIndex((el) => (el.textContent || "").includes("Lancio tre sub-agent."));
    const toolIdx = all.findIndex((el) => el.classList.contains("subagent"));
    expect(textIdx).toBeGreaterThan(-1);
    expect(toolIdx).toBeGreaterThan(textIdx);

    // …and the events still arriving keep updating the REBUILT bubbles.
    hostMessage({ type: "subagentEvent", toolCallId: "d1", event: { type: "text_delta", content: " e scrivo" } });
    await frame();
    expect(subAgents[0].textContent).toContain("e scrivo");
  });

  it("places the replayed text AFTER the bubbles when it was written after a tool result", async () => {
    const frame = (): Promise<void> => new Promise((r) => setTimeout(r, 40));
    await loadView();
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
      liveAnswer: "Here is what I read.",
      liveTurn: {
        thinking: "",
        answer: "Here is what I read.",
        textAfterTools: true,
        toolCalls: [{ id: "c1", name: "Read", args: { path: "a.ts" }, done: true, isError: false, output: "body" }],
        subAgents: {},
      },
    });
    await frame();

    const all = [...document.querySelectorAll("#messages > *")];
    const toolIdx = all.findIndex((el) => el.classList.contains("tool"));
    const textIdx = all.findIndex((el) => (el.textContent || "").includes("Here is what I read."));
    expect(toolIdx).toBeGreaterThan(-1);
    expect(textIdx).toBeGreaterThan(toolIdx);
  });

  it("keeps the ⏹ of a sub-agent disabled after a rebuild (abort already pressed)", async () => {
    await loadView();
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
          {
            id: "d1",
            name: "Delegate",
            args: { id: "api", goal: "g" },
            done: false,
            isError: false,
            abortRequested: true,
          },
        ],
        subAgents: { d1: { status: "running", events: [] } },
      },
    });

    const el = document.querySelector(".msg.tool.subagent") as HTMLElement;
    expect(el.dataset.aborting).toBe("1");
    const abortBtn = el.querySelector(".subagent-abort") as HTMLButtonElement;
    expect(abortBtn.disabled).toBe(true);
    expect(abortBtn.classList.contains("pending")).toBe(true);
  });
});

describe("view webview client — a session opened from nothing, and the sections kept across switches", () => {
  describe("a session is opened from nothing", () => {
    /** `#messages` as the browser treats it across a tab switch: ONE box, and a content height that
     * belongs to whichever transcript is in it — so a switch has to be told the height the NEW one
     * will have, which is exactly what the panel cannot know before the rebuild. */
    function switchBox(current: number) {
      const msgs = document.getElementById("messages") as HTMLElement;
      let height = current;
      Object.defineProperty(msgs, "scrollHeight", { configurable: true, get: () => height });
      Object.defineProperty(msgs, "clientHeight", { configurable: true, value: 300 });
      Object.defineProperty(msgs, "scrollTop", { configurable: true, writable: true, value: 0 });
      return {
        msgs,
        /** The rebuilt transcript: the bubbles are in the box, so this is its height now. */
        rebuild(to: number) {
          height = to;
        },
        /** The browser reporting a movement of the offset it kept from the other session — the clamp
         * of a wipe, or the re-anchor onto nodes it has never seen. jsdom emits none of this on its
         * own, and it always arrives BEFORE the geometry net's notification: that is the race. */
        report() {
          msgs.dispatchEvent(new Event("scroll"));
        },
      };
    }

    const A = { id: "a", name: "A", createdAt: 1, updatedAt: 2, messageCount: 1 };
    const B = { id: "b", name: "B", createdAt: 1, updatedAt: 2, messageCount: 1 };
    const go = (id: "a" | "b", seq: number, workingIds: string[] = []) =>
      hostMessage({
        type: "switchView",
        switchSeq: seq,
        sessions: [A, B],
        openIds: ["a", "b"],
        activeId: id,
        messages: [{ role: "user", content: "go", timestamp: 1 }],
        config: {},
        workingIds,
        streaming: workingIds.length > 0,
      });

    it("lands on the end of the session you ENTER, not on the pixel of the one you left", async () => {
      await loadView(); // activeId "a"
      const box = switchBox(500); // A: 500px of transcript, a 300px box → its end is 200
      box.msgs.scrollTop = 200; // …and that is where A was left
      box.rebuild(1200); // B's transcript is TALLER, so the carried offset is a valid MID-point of it
      go("b", 1);
      box.report(); // the browser's own movement during the rebuild, before the net's notification
      nextFrame();

      expect(box.msgs.scrollTop).toBe(900); // 1200 - 300, the end of the session that is now open
    });

    it("…and it does not wait for a frame: a stopped session has no second chance", async () => {
      await loadView();
      const box = switchBox(500);
      box.msgs.scrollTop = 200;
      box.rebuild(1200);
      go("b", 1);

      // No `nextFrame()`: the delivery may never come (a webview that is not laid out), or a scroll
      // event may spend the allowance before it does. Off the clock there is no `pinToBottom` and no
      // enabled pill, so "the net will take it" is not an answer for a session nobody is running.
      expect(box.msgs.scrollTop).toBe(900);
    });

    it("keeps the end when the transcript's LAST paint lands after the opening", async () => {
      // The opening lands on the end of what is in the DOM at the first layout — and a decoded
      // image, a swapped font or a coalesced markdown flush lands after it. Nothing follows an idle
      // transcript by itself, so the box used to stay one screen short of its end for as long as the
      // session was open: the reported "bar in the middle of the chat".
      await loadView();
      const box = switchBox(500);
      box.msgs.scrollTop = 200;
      box.rebuild(1200);
      go("b", 1);
      nextFrame();
      expect(box.msgs.scrollTop).toBe(900); // the opening

      box.rebuild(1500); // the last paint grows the ceiling under a reader who never moved
      nextFrame();
      expect(box.msgs.scrollTop).toBe(1200); // 1500 - 300
    });

    it("…and leaves a PARKED reader where they are: that rule is the ceiling's, not the layout's", async () => {
      await loadView();
      const box = switchBox(500);
      box.msgs.scrollTop = 200;
      box.rebuild(1200);
      go("b", 1);
      nextFrame();

      box.msgs.scrollTop = 300; // the reader walks up…
      box.report(); // …a proven hand, and the ledger now holds THEIR offset
      box.rebuild(1500);
      nextFrame();

      expect(box.msgs.scrollTop).toBe(300); // never yanked to an end they refused
    });

    it("a switch does not put out the Follow of the session it opens", async () => {
      // The session you enter is WORKING, so this is not about the allowance: the ledger the panel
      // carries describes the session you LEFT. A clamp delivered during the rebuild moves the offset
      // down while the ceiling stays where it was — the arithmetic's own signature of a hand — so the
      // switch parked a Follow it had just granted, and the entered session came up dark and halfway
      // down. Same heights on both sides is the coincidence that let a broken ledger hide.
      await loadView();
      const box = switchBox(500);
      box.msgs.scrollTop = 200; // A at its end: the ledger says 200 of 200
      box.report();

      box.rebuild(500); // B has the very same height
      go("b", 1, ["b"]); // …and it is working, so the Follow is granted by the open itself
      box.msgs.scrollTop = 0; // the wipe's clamp, as the browser lays the empty box out
      box.report();
      nextFrame();

      expect(document.getElementById("autoscroll")?.getAttribute("aria-pressed")).toBe("true");
      expect(box.msgs.scrollTop).toBe(200);
    });

    it("the clamp may arrive before a frame, and the opening still takes the end", async () => {
      // The order of the two is the browser's business, not ours: the clamp is queued while the box
      // is empty and the geometry net's notification comes from the layout that follows, but a
      // delivery can also land in between — and the allowance must survive EITHER order.
      await loadView();
      const box = switchBox(500);
      box.msgs.scrollTop = 200; // A at its end
      box.report();

      box.rebuild(1200); // B is taller
      go("b", 1);
      box.msgs.scrollTop = 0; // the wipe's clamp, reported BEFORE any delivery
      box.report();
      nextFrame();

      expect(box.msgs.scrollTop).toBe(900);
    });

    it("two pixels short is the end: the allowance is the EPS, not less", async () => {
      await loadView();
      const box = switchBox(500);
      box.msgs.scrollTop = 200;
      box.rebuild(1200);
      go("b", 1);
      nextFrame();
      expect(box.msgs.scrollTop).toBe(900);

      // The reader stops 2px short of the end — BOTTOM_EPS, the same allowance the switch and the
      // net use everywhere else. Then a late paint of the same transcript grows the ceiling: a
      // reader who was AT the end is owed the new one, and one who was not is owed nothing.
      box.msgs.scrollTop = 898;
      box.report();
      box.rebuild(1000);
      nextFrame();

      expect(box.msgs.scrollTop).toBe(700); // 1000 - 300
    });
  });

  it("keeps the sections you had opened across a tab switch (and the ones you had not)", async () => {
    const messages = [
      { role: "user", content: "go", timestamp: 1 },
      { role: "assistant", content: "answer", timestamp: 2, thinking: "deep thought" },
      {
        role: "assistant",
        content: "🔧 Tools: Read",
        timestamp: 3,
        toolCalls: [{ id: "c1", name: "Read", arguments: { path: "a.ts" } }],
      },
      { role: "tool", toolCallId: "c1", content: "body", timestamp: 4 },
    ];
    await loadView();
    const A = { id: "a", name: "A", createdAt: 1, updatedAt: 2, messageCount: 4 };
    const B = { id: "b", name: "B", createdAt: 1, updatedAt: 2, messageCount: 1 };
    const go = (id: string, seq: number) =>
      hostMessage({
        type: "switchView",
        switchSeq: seq,
        sessions: [A, B],
        openIds: ["a", "b"],
        activeId: id,
        messages: id === "a" ? messages : [{ role: "user", content: "other", timestamp: 9 }],
        config: {},
        workingIds: [],
        streaming: false,
      });

    go("a", 1);
    const thinkingBody = document.querySelector(".thinking-body") as HTMLElement;
    const toolBody = document.querySelector(".tool-details") as HTMLElement;
    expect(thinkingBody.classList.contains("collapsed")).toBe(true);
    expect(toolBody.classList.contains("collapsed")).toBe(true);

    // The user opens the THINKING block only.
    (thinkingBody.parentElement!.querySelector(".thinking-header") as HTMLElement).click();
    expect(thinkingBody.classList.contains("collapsed")).toBe(false);

    go("b", 2); // away…
    go("a", 3); // …and back: the transcript is rebuilt from the same history

    const thinkingAfter = document.querySelector(".thinking-body") as HTMLElement;
    const toolAfter = document.querySelector(".tool-details") as HTMLElement;
    expect(thinkingAfter.classList.contains("collapsed")).toBe(false); // still open
    expect(thinkingAfter.parentElement!.querySelector(".toggle")?.classList.contains("is-open") ?? false).toBe(true);
    expect(toolAfter.classList.contains("collapsed")).toBe(true); // never opened: stays closed
  });

  it("keeps the open sections across a run-end refresh too", async () => {
    const messages = [
      { role: "user", content: "go", timestamp: 1 },
      { role: "assistant", content: "answer", timestamp: 2, thinking: "deep thought" },
    ];
    await loadView();
    hostMessage({ type: "refresh", messages });
    const body = document.querySelector(".thinking-body") as HTMLElement;
    (body.parentElement!.querySelector(".thinking-header") as HTMLElement).click();
    expect(body.classList.contains("collapsed")).toBe(false);

    // The host refreshes the transcript (a completed turn): folding everything back
    // would be the same loss as on a switch.
    hostMessage({ type: "refresh", messages });
    const after = document.querySelector(".thinking-body") as HTMLElement;
    expect(after.classList.contains("collapsed")).toBe(false);
  });

  // ── Drafts that survive a webview RELOAD (state round-trip) ──
  // `loadView()` twice is a reload: the second instance starts from what the first
  // persisted (see `persistedState` in the harness).
  it("an attachment picked before a reload is still attached after it", async () => {
    await loadView();
    hostMessage({
      type: "attachments",
      files: [{ name: "relazione.pdf", path: "/tmp/relazione.pdf", size: 4096, isImage: false }],
    });
    (document.getElementById("user-input") as HTMLTextAreaElement).value = "summarize this";
    // Switching tab is what parks the composition (and persists it).
    hostMessage({
      type: "switchView",
      switchSeq: 1,
      sessions: [
        { id: "a", name: "A", createdAt: 1, updatedAt: 2, messageCount: 1 },
        { id: "b", name: "B", createdAt: 1, updatedAt: 2, messageCount: 1 },
      ],
      openIds: ["a", "b"],
      activeId: "b",
      messages: [{ role: "user", content: "go", timestamp: 1 }],
      config: {},
      workingIds: [],
      streaming: false,
    });

    await reloadView();

    // Session "a" is not the active one, but its composition is intact…
    expect(JSON.stringify(persistedState.draftFiles)).toContain("relazione.pdf");
    // …and going back brings the chip and the text with it.
    hostMessage({
      type: "switchView",
      switchSeq: 2,
      sessions: [
        { id: "a", name: "A", createdAt: 1, updatedAt: 2, messageCount: 1 },
        { id: "b", name: "B", createdAt: 1, updatedAt: 2, messageCount: 1 },
      ],
      openIds: ["a", "b"],
      activeId: "a",
      messages: [{ role: "user", content: "go", timestamp: 1 }],
      config: {},
      workingIds: [],
      streaming: false,
    });
    const chips = document.querySelectorAll(".attach-chip");
    expect(chips).toHaveLength(1);
    expect(chips[0].textContent).toContain("relazione.pdf");
    expect((document.getElementById("user-input") as HTMLTextAreaElement).value).toBe("summarize this");
  });

  it("a SMALL pasted image keeps its data across a reload (and is sent with it)", async () => {
    await loadView();
    const dataUri = "data:image/png;base64," + "A".repeat(2048); // ~2KB: under the budget
    hostMessage({ type: "attachments", files: [{ name: "shot.png", path: "", size: 2048, isImage: true, dataUri }] });
    hostMessage({
      type: "switchView",
      switchSeq: 1,
      sessions: [
        { id: "a", name: "A", createdAt: 1, updatedAt: 2, messageCount: 1 },
        { id: "b", name: "B", createdAt: 1, updatedAt: 2, messageCount: 1 },
      ],
      openIds: ["a", "b"],
      activeId: "b",
      messages: [],
      config: {},
      workingIds: [],
      streaming: false,
    });

    await reloadView();
    // Back to "a", type something and send: the payload must travel again.
    hostMessage({
      type: "switchView",
      switchSeq: 2,
      sessions: [
        { id: "a", name: "A", createdAt: 1, updatedAt: 2, messageCount: 1 },
        { id: "b", name: "B", createdAt: 1, updatedAt: 2, messageCount: 1 },
      ],
      openIds: ["a", "b"],
      activeId: "a",
      messages: [],
      config: {},
      workingIds: [],
      streaming: false,
    });
    (document.getElementById("user-input") as HTMLTextAreaElement).value = "what's this?";
    (document.getElementById("send-btn") as HTMLButtonElement).click();

    const send = posted.find((m) => (m as { type?: string }).type === "send") as
      { attachments?: { name: string; dataUri?: string }[] } | undefined;
    expect(send).toBeDefined();
    expect(send!.attachments?.[0].dataUri).toBe(dataUri);
  });

  it("a LARGE pasted image is marked instead of bloating the state, and is refused instead of sent empty", async () => {
    await loadView();
    const huge = "data:image/png;base64," + "B".repeat(300 * 1024); // over the 256KB budget
    hostMessage({
      type: "attachments",
      files: [{ name: "big.png", path: "", size: huge.length, isImage: true, dataUri: huge }],
    });
    hostMessage({
      type: "switchView",
      switchSeq: 1,
      sessions: [
        { id: "a", name: "A", createdAt: 1, updatedAt: 2, messageCount: 1 },
        { id: "b", name: "B", createdAt: 1, updatedAt: 2, messageCount: 1 },
      ],
      openIds: ["a", "b"],
      activeId: "b",
      messages: [],
      config: {},
      workingIds: [],
      streaming: false,
    });

    // The state must NOT carry the payload: that is the whole point of the budget.
    expect(JSON.stringify(persistedState.draftFiles)).not.toContain("BBBB");
    expect(JSON.stringify(persistedState.draftFiles).length).toBeLessThan(4096);

    await reloadView();
    hostMessage({
      type: "switchView",
      switchSeq: 2,
      sessions: [
        { id: "a", name: "A", createdAt: 1, updatedAt: 2, messageCount: 1 },
        { id: "b", name: "B", createdAt: 1, updatedAt: 2, messageCount: 1 },
      ],
      openIds: ["a", "b"],
      activeId: "a",
      messages: [],
      config: {},
      workingIds: [],
      streaming: false,
    });
    // The chip is still there, marked…
    const chip = document.querySelector(".attach-chip") as HTMLElement;
    expect(chip.textContent).toContain("big.png");
    expect(chip.textContent).toContain("⚠");

    posted.length = 0;
    (document.getElementById("user-input") as HTMLTextAreaElement).value = "describe";
    (document.getElementById("send-btn") as HTMLButtonElement).click();

    // …and NOTHING was sent: an empty attachment must never reach the model silently.
    expect(posted.some((m) => (m as { type?: string }).type === "send")).toBe(false);
    const bodies = [...document.querySelectorAll("#messages .msg")].map((el) => el.textContent ?? "");
    expect(bodies.some((t) => t.includes("Re-attach") && t.includes("big.png"))).toBe(true);
  });

  it("clears the persisted draft (attachments included) once the message is sent", async () => {
    await loadView();
    hostMessage({ type: "attachments", files: [{ name: "a.ts", path: "/w/a.ts", size: 10, isImage: false }] });
    (document.getElementById("user-input") as HTMLTextAreaElement).value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();

    expect(posted.some((m) => (m as { type?: string }).type === "send")).toBe(true);
    expect(JSON.stringify(persistedState.draftFiles ?? {})).not.toContain("a.ts");
  });

  it("still restores the TEXT from a state written by an older version (files map absent)", async () => {
    setupDom({}, { drafts: { a: "draft written by the old version" } });
    await loadView();

    expect((document.getElementById("user-input") as HTMLTextAreaElement).value).toBe(
      "draft written by the old version",
    );
    expect(document.querySelectorAll(".attach-chip")).toHaveLength(0);
  });

  it("a malformed persisted attachment is ignored instead of crashing the panel", async () => {
    setupDom({}, { draftFiles: { a: [{ name: 42 }, null, { path: "nameless" }] } });
    await loadView();

    expect(document.querySelectorAll(".attach-chip")).toHaveLength(0);
  });

  it("a transcript that SHRANK (a compaction) drops the open sections instead of guessing", async () => {
    // The open sections are keyed by document order: after a compaction the kept
    // messages slide down, so index 3 stops being the section you opened. Closed is the
    // honest default — opening a section nobody asked for is the one outcome to avoid.
    const long = [
      { role: "user", content: "go", timestamp: 1 },
      { role: "assistant", content: "a1", timestamp: 2, thinking: "deep thought" },
      { role: "assistant", content: "a2", timestamp: 3, thinking: "second thought" },
    ];
    await loadView();
    hostMessage({ type: "refresh", messages: long });
    const bodies = () => [...document.querySelectorAll(".thinking-body")] as HTMLElement[];
    (bodies()[0].parentElement!.querySelector(".thinking-header") as HTMLElement).click();
    (bodies()[1].parentElement!.querySelector(".thinking-header") as HTMLElement).click();
    expect(bodies().every((b) => !b.classList.contains("collapsed"))).toBe(true);

    // FOLDED: the head became a summary, so the transcript is shorter.
    hostMessage({
      type: "refresh",
      messages: [
        { role: "user", content: "## Goal\nsummary", timestamp: 9 },
        { role: "assistant", content: "a2", timestamp: 3, thinking: "second thought" },
      ],
    });

    const after = bodies();
    expect(after.length).toBe(1);
    expect(after[0].classList.contains("collapsed")).toBe(true); // closed, not random
  });

  it("a transcript that GREW keeps them (the append case is what the keys are for)", async () => {
    const messages = [
      { role: "user", content: "go", timestamp: 1 },
      { role: "assistant", content: "a1", timestamp: 2, thinking: "deep thought" },
    ];
    await loadView();
    hostMessage({ type: "refresh", messages });
    const body = () => document.querySelector(".thinking-body") as HTMLElement;
    (body().parentElement!.querySelector(".thinking-header") as HTMLElement).click();
    expect(body().classList.contains("collapsed")).toBe(false);

    hostMessage({
      type: "refresh",
      messages: [...messages, { role: "user", content: "next", timestamp: 3 }],
    });

    expect(body().classList.contains("collapsed")).toBe(false); // still open
  });

  it("does not confuse a SMALLER session with a rewritten one (the size is per session)", async () => {
    // A global counter would read "A had 4 messages, B has 1" as a rewrite and wipe B's
    // open sections every time you switch to it.
    const A = { id: "a", name: "A", createdAt: 1, updatedAt: 2, messageCount: 4 };
    const B = { id: "b", name: "B", createdAt: 1, updatedAt: 2, messageCount: 1 };
    const bigA = [
      { role: "user", content: "go", timestamp: 1 },
      { role: "assistant", content: "a1", timestamp: 2, thinking: "A thought" },
      { role: "assistant", content: "a2", timestamp: 3 },
      { role: "user", content: "more", timestamp: 4 },
    ];
    const smallB = [
      { role: "user", content: "go", timestamp: 1 },
      { role: "assistant", content: "b1", timestamp: 2, thinking: "B thought" },
    ];
    const go = (id: string, seq: number) =>
      hostMessage({
        type: "switchView",
        switchSeq: seq,
        sessions: [A, B],
        openIds: ["a", "b"],
        activeId: id,
        messages: id === "a" ? bigA : smallB,
        config: {},
        workingIds: [],
        streaming: false,
      });

    await loadView();
    go("b", 1);
    const bBody = () => document.querySelector(".thinking-body") as HTMLElement;
    (bBody().parentElement!.querySelector(".thinking-header") as HTMLElement).click();
    expect(bBody().classList.contains("collapsed")).toBe(false);

    go("a", 2); // a BIGGER session
    go("b", 3); // back to the small one: 4 -> 2 messages, but not a rewrite

    expect(bBody().classList.contains("collapsed")).toBe(false);
  });

  it("the switch decides: parked it is not moved, following it takes the end back", async () => {
    await loadView();
    // ON THE CLOCK first: the Follow only exists while a run writes into the box (see the block
    // "transcript action pills"), and the metrics are faked AFTER so the grant's pin cannot decide
    // the positions this test is about.
    hostMessage({ type: "status", workingIds: ["a"], active: true });
    const auto = () => document.getElementById("autoscroll") as HTMLButtonElement;
    const msgs = document.getElementById("messages") as HTMLElement;
    Object.defineProperty(msgs, "scrollHeight", { configurable: true, value: 500 });
    Object.defineProperty(msgs, "clientHeight", { configurable: true, value: 100 });
    Object.defineProperty(msgs, "scrollTop", { configurable: true, value: 10, writable: true });

    auto().click(); // parked
    hostMessage({ type: "thinkingDelta", content: "first line" }); // a pin would move it
    nextFrame();
    expect(msgs.scrollTop).toBe(10); // NOT forced to the bottom

    msgs.scrollTop = 400; // back to the end by hand
    auto().click(); // following again
    expect(msgs.scrollTop).toBe(400); // already at the end: the pin has nothing to move
    hostMessage({ type: "thinkingDelta", content: "new line" });
    nextFrame();
    expect(msgs.scrollTop).toBe(msgs.scrollHeight - msgs.clientHeight); // forced to the end
  });

  it("the pill beats on the Play key's clock: lit it carries the shared offset, parked it drops it", async () => {
    await loadView();
    const auto = () => document.getElementById("autoscroll") as HTMLButtonElement;
    hostMessage({ type: "status", workingIds: ["a"], active: true });
    expect(auto().getAttribute("aria-pressed")).toBe("true");
    // Lit mid-cycle is lit IN PHASE: the animation starts the moment the attribute lands, so the
    // offset is what puts it into the shared 1.2s beat instead of at its own zero (jsdom runs no
    // animations — what is asserted is the delay handed to the compositor).
    expect(auto().style.animationDelay).toMatch(/^-\d+(\.\d+)?ms$/);
    expect(auto().style.getPropertyValue("--pulse-delay")).toMatch(/^-\d+(\.\d+)?ms$/);

    auto().click(); // parked: the pill goes dark and the offset describes a cycle it left
    expect(auto().getAttribute("aria-pressed")).toBe("false");
    expect(auto().style.animationDelay).toBe("");
    expect(auto().style.getPropertyValue("--pulse-delay")).toBe("");

    auto().click(); // re-followed MID-RUN: it must re-join the clock now, not keep the grant's offset
    expect(auto().getAttribute("aria-pressed")).toBe("true");
    expect(auto().style.animationDelay).toMatch(/^-\d+(\.\d+)?ms$/);
  });

  it("a lock pass does NOT re-seek a beat that is already running", async () => {
    // `animation-delay` is TIMING, not a start parameter: writing it on an animation in flight
    // seeks it instead of re-phasing it. So the offset belongs to the edge that lights the pill,
    // and a pass that finds it lit must not touch it — every status message of a run is such a
    // pass, and the accumulated seeks were what made the Follow beat faster than the Play key and
    // jump on each one, while the key and the Working bar (locked once, when they are born) stayed
    // in step. The probe is a sentinel no clock can produce: if a pass writes, it replaces it.
    await loadView();
    const auto = () => document.getElementById("autoscroll") as HTMLButtonElement;
    hostMessage({ type: "status", workingIds: ["a"], active: true });
    expect(auto().getAttribute("aria-pressed")).toBe("true");
    auto().style.animationDelay = "-4711ms";
    // The same run, more passes: another status, a chunk, a policy refresh.
    hostMessage({ type: "status", workingIds: ["a"], active: true });
    hostMessage({ type: "textDelta", content: "x" });
    nextFrame();
    hostMessage({ type: "status", workingIds: ["a"], active: true });
    expect(auto().getAttribute("aria-pressed")).toBe("true");
    expect(auto().style.animationDelay).toBe("-4711ms");
    expect(auto().style.getPropertyValue("--pulse-delay")).not.toBe("-4711ms");
    // …and a REAL restart is a real edge, so that one writes: park, then follow again.
    auto().click();
    expect(auto().style.animationDelay).toBe("");
    auto().click();
    expect(auto().style.animationDelay).not.toBe("-4711ms");
    expect(auto().style.animationDelay).toMatch(/^-\d+(\.\d+)?ms$/);
  });

  it("the FLOW, in the order it arrives: one run, one light, and nothing left lit at the end", async () => {
    // The whole point of the derived state: the pill is not asked to remember anything, so walking
    // the real message order — the click, the host's ack, the deltas, the end, the trailing status —
    // has to come out as one light that follows the run and then goes out.
    await loadView();
    const auto = () => document.getElementById("autoscroll") as HTMLButtonElement;
    const mode = () => document.getElementById("mode-btn") as HTMLButtonElement;
    // 1. Idle: dark and inert. Nothing to follow, so nothing to press.
    expect(auto().getAttribute("aria-pressed")).toBe("false");
    expect(auto().disabled).toBe(true);
    // 2. Play. The panel lights the run it is starting WITHOUT waiting for the host — the reader
    //    acted on a run, and the run starts where they are looking.
    (document.getElementById("user-input") as HTMLTextAreaElement).value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    expect(auto().getAttribute("aria-pressed")).toBe("true");
    expect(mode().disabled).toBe(false); // Parallel is OFF: a switch here still lands on the NEXT turn
    // 3. The host's ack, then four chunks: the light stays where it is, and every pass is a
    //    re-derivation of the same two facts, so nothing drifts.
    hostMessage({ type: "status", active: true, workingIds: ["a"] });
    expect(auto().getAttribute("aria-pressed")).toBe("true");
    for (const chunk of ["one ", "two ", "three ", "four"]) hostMessage({ type: "textDelta", content: chunk });
    expect(auto().getAttribute("aria-pressed")).toBe("true");
    // 4. The turn ends. `done` is the panel's own word: light out, controls back.
    hostMessage({ type: "done" });
    expect(auto().getAttribute("aria-pressed")).toBe("false");
    expect(auto().disabled).toBe(true);
    expect(mode().disabled).toBe(false); // …and the mode was never taken away from the reader
    // 5. The trailing status says the same thing again. Idempotent: the same answer, not a flip.
    hostMessage({ type: "status", active: false, workingIds: [] });
    expect(auto().getAttribute("aria-pressed")).toBe("false");
    expect(auto().disabled).toBe(true);
  });

  it("a turn that ENDS releases the working set, so the Follow cannot outlive what it was following", async () => {
    await loadView();
    const auto = () => document.getElementById("autoscroll") as HTMLButtonElement;
    // A panel opened on a run the HOST dispatched (a queue, another window) holds a working set
    // while its own streaming flag is still false — that is what the set is for. The Follow is lit:
    // something is writing, and `sessionBusy()` is the honest answer to "is anything writing".
    hostMessage({ type: "status", active: false, workingIds: ["a"] });
    expect(auto().getAttribute("aria-pressed")).toBe("true");
    // It ends. `done` is the panel's OWN knowledge that this turn is over, and it does NOT arrive as
    // a transition of the streaming flag — there is no edge to fall here, which is how a set that
    // outlived its run left the pill attached to nothing. Termination is a statement, not an edge.
    hostMessage({ type: "done" });
    expect(auto().getAttribute("aria-pressed")).toBe("false");
    // …and the pill goes back to being what it is off the clock: dark AND inert.
    expect(auto().disabled).toBe(true);
  });

  it("the host's `active:false` is the specific word: it drops a set the panel was still holding", async () => {
    await loadView();
    const auto = () => document.getElementById("autoscroll") as HTMLButtonElement;
    const closeB = () => document.querySelector('.tab[data-id="b"] .close') as HTMLElement;
    // A list naming BOTH the session on screen and a background one, with the flag still false: a run
    // the HOST dispatched, which is the whole reason `sessionBusy()` ORs the two sources.
    hostMessage({ type: "status", active: false, workingIds: ["a", "b"] });
    expect(auto().getAttribute("aria-pressed")).toBe("true");
    // A status that carries no list at all (the compaction's "status out") is not a bulk answer: the
    // one we hold is the PREVIOUS one. The specific `active:false` about the session on screen is the
    // fresher fact, so the set cannot keep the Follow lit over a turn that is over…
    hostMessage({ type: "status", active: false });
    expect(auto().getAttribute("aria-pressed")).toBe("false");
    // …and it says nothing about "b", so nothing about "b" is withdrawn: the answer was not
    // repeated, not retracted (an omitted list is not an empty one).
    expect(closeB().classList.contains("disabled")).toBe(true);
  });

  it("a `status` with no list that says active:true withdraws nothing at all", async () => {
    await loadView();
    const closeA = () => document.querySelector('.tab[data-id="a"] .close') as HTMLElement;
    hostMessage({ type: "status", active: false, workingIds: ["a"] }); // the set alone holds it
    expect(closeA().classList.contains("disabled")).toBe(true);
    // The specific word here is "working": only `active:false` releases the session on screen, so a
    // message without a list cannot empty the set either way — the id stays working.
    hostMessage({ type: "status", active: true });
    expect(closeA().classList.contains("disabled")).toBe(true);
  });

  it("a park is about ONE run: the next run lights itself again", async () => {
    await loadView();
    const auto = () => document.getElementById("autoscroll") as HTMLButtonElement;
    hostMessage({ type: "status", workingIds: ["a"], active: true });
    auto().click(); // the reader parks THIS run
    expect(auto().getAttribute("aria-pressed")).toBe("false");
    hostMessage({ type: "done" }); // …which then ends: there is nothing left to have chosen
    expect(auto().disabled).toBe(true);
    // A new run is a new question, and nobody has answered it: off the clock the park was wiped with
    // the run it belonged to, so the Following comes back on its own instead of inheriting a "no"
    // about a turn the reader never saw.
    hostMessage({ type: "status", workingIds: ["a"], active: true });
    expect(auto().getAttribute("aria-pressed")).toBe("true");
  });

  it("a `status` message is not a reason to move a reader who is following: only the GRANT takes the end", async () => {
    // The grant (a run starting) takes the end. Every later pass of the same run re-derives the same
    // answer and must leave the box alone: a status message is bookkeeping, and a reader who moved
    // between two deliveries is reading, not waiting to be dragged back.
    await loadView();
    const msgs = document.getElementById("messages") as HTMLElement;
    Object.defineProperty(msgs, "scrollHeight", { configurable: true, value: 500 });
    Object.defineProperty(msgs, "clientHeight", { configurable: true, value: 100 });
    Object.defineProperty(msgs, "scrollTop", { configurable: true, value: 10, writable: true });
    hostMessage({ type: "status", workingIds: ["a"], active: true }); // the GRANT: it takes the end
    expect(msgs.scrollTop).toBe(400);
    msgs.scrollTop = 10; // the reader moves, and no delivery follows
    hostMessage({ type: "status", workingIds: ["a"], active: true }); // a pass, not a grant
    expect(msgs.scrollTop).toBe(10);
  });

  it("a parked box stays parked delivery after delivery: a layout may not arm the pin", async () => {
    // The opening paint has an allowance of exactly ONE layout (see `paintPin`): it lands on the
    // end once and is then SPENT. A later delivery must ask the switch like any other — the mutant
    // that re-arms the flag inside the observer would land on the end on the delivery AFTER the
    // opening one, which is why this test fires two and moves the reader in between.
    await loadView();
    const msgs = document.getElementById("messages") as HTMLElement;
    Object.defineProperty(msgs, "scrollHeight", { configurable: true, value: 500 });
    Object.defineProperty(msgs, "clientHeight", { configurable: true, value: 100 });
    Object.defineProperty(msgs, "scrollTop", { configurable: true, value: 400, writable: true });

    nextFrame(); // the opening layout: the allowance is spent here, on the end
    expect(msgs.scrollTop).toBe(400);

    // The session is idle, so the switch is OFF and nothing may take the end. Written directly, not
    // scrolled: the scroll listener clears the flag itself, and clearing it is not what is under test.
    msgs.scrollTop = 10;
    nextFrame(); // a second layout must not be treated as another opening
    expect(msgs.scrollTop).toBe(10); // never moved
  });
});
