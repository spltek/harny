// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from "vitest";
import { vi } from "vitest";
import {
  posted,
  loadView,
  messagesElLastContent,
  hostMessage,
  setupFixture,
} from "../../../tests/helpers/view-harness.test-utils";

// ONE fixture for the whole panel: every test starts from the same clean DOM, empty outbox and
// fresh module (see setupFixture in the harness).
beforeEach(() => {
  setupFixture();
});

describe("view webview client — streaming, thinking and the reason mid-answer", () => {
  it("blinks the PLAY button while working and stops after", async () => {
    await loadView();
    const btn = document.getElementById("send-btn") as HTMLButtonElement;
    expect(btn.classList.contains("blinking")).toBe(false);

    // Working -> the play button pulses (same animation as the chat bubble),
    // and stays locked/blinking for the whole run.
    hostMessage({ type: "status", active: true });
    expect(btn.classList.contains("blinking")).toBe(true);
    // Error / interrupt / clean finish all leave the working state.
    hostMessage({ type: "error", error: "boom" });
    expect(btn.classList.contains("blinking")).toBe(false);

    hostMessage({ type: "status", active: true });
    expect(btn.classList.contains("blinking")).toBe(true);
    hostMessage({ type: "interrupted" });
    expect(btn.classList.contains("blinking")).toBe(false);

    hostMessage({ type: "status", active: true });
    expect(btn.classList.contains("blinking")).toBe(true);
    hostMessage({ type: "done" });
    expect(btn.classList.contains("blinking")).toBe(false);
  });

  it("clamps the cache % to 100 when cached exceeds the context estimate", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        models: [],
        providerModels: [],
        contextWindow: 128000,
        contextTokens: 1815,
        cachedTokens: 8253,
      },
    });
    const el = document.getElementById("met-cache") as HTMLSpanElement;
    expect(el.textContent).toContain("(100%)");
  });

  it("finalizes the compaction bubble — or REMOVES it when nothing was compacted", async () => {
    await loadView();
    hostMessage({ type: "compactStart" });
    const working = [...document.querySelectorAll(".working")];
    expect(working.length).toBe(1);
    expect(working[0].textContent).toContain("Compacting");
    // The defensive path: a real compaction wipes this bubble with the rebuild that shows
    // the card, so finalizing it is only a fallback — but it must stay truthful.
    hostMessage({ type: "compactDone", ok: true });
    expect(document.querySelectorAll(".working").length).toBe(0);
    const block = document.querySelector(".thinking-block");
    expect(block).not.toBeNull();
    expect(block!.textContent).toContain("Conversation compacted");
    // quiet styling: NOT an assistant result bubble (blue/result reserved to output)
    const assistantText = document.querySelector(".msg.assistant")?.textContent ?? "";
    expect(assistantText).not.toContain("Conversation compacted");
  });

  it("REMOVES the provisional bubble when nothing was compacted", async () => {
    await loadView();
    hostMessage({ type: "compactStart" });
    expect(document.querySelectorAll(".working").length).toBe(1);
    hostMessage({ type: "compactDone", ok: false });
    // Gone, not spinning — and with no claim that anything was summarized.
    expect(document.querySelectorAll(".working").length).toBe(0);
    expect(document.querySelector(".thinking-block")).toBeNull();
    expect(document.querySelector(".compacted-hint")).toBeNull();
  });

  it("the compacting bubble joins the pulse cycle instead of restarting it", async () => {
    await loadView();
    hostMessage({ type: "compactStart" });
    const bubble = document.querySelector(".working") as HTMLElement;
    expect(bubble).toBeTruthy();
    // harny-pulse is a 1.2s cycle, but a CSS animation starts when its ELEMENT is created:
    // this bubble appears MID-RUN, so without a negative delay it beats on its own phase —
    // visibly out of sync with the Working bar and the play key (the reported defect).
    // phaseLockPulse() aligns it to the clock those already share.
    expect(bubble.style.animationDelay).toMatch(/^-\d+(\.\d+)?ms$/);
    // The halo beats on the bubble's ::after, and a pseudo-element takes no inline style: the same
    // offset has to reach it as a custom property, or the glow starts a full cycle late.
    expect(bubble.style.getPropertyValue("--pulse-delay")).toMatch(/^-\d+(\.\d+)?ms$/);
  });

  it("the pulse sweep survives an animation whose target is not an element", async () => {
    await loadView();
    // A attended surface: born mid-run, phase-locked by an offset the sweep has to retire.
    const surface = document.createElement("div");
    surface.style.animationDelay = "-300ms";
    surface.style.setProperty("--pulse-delay", "-300ms");
    document.body.appendChild(surface);
    const anim = (animationName: string, target: unknown): Record<string, unknown> => ({
      animationName,
      effect: { target },
      startTime: 5,
    });
    const real = document.getAnimations;
    (document as unknown as { getAnimations: () => unknown[] }).getAnimations = () => [
      anim("harny-pulse", surface),
      // A cancelled animation keeps its `effect`, but the effect's target is gone — and `null` has
      // no `style`: an unconditional write would throw out of the keydown that started the turn.
      anim("harny-pulse", null),
      // An SVG node is not an HTMLElement, and the sweep is written for inline HTML styles.
      anim("harny-pulse", document.createElementNS("http://www.w3.org/2000/svg", "circle")),
      // A finished animation can lose its effect entirely: reading `.target` off `null` throws.
      { animationName: "harny-pulse", effect: null, startTime: 5 },
      anim("other-animation", surface),
    ];
    try {
      const prompt = document.getElementById("user-input") as HTMLTextAreaElement;
      prompt.value = "start the run";
      // A turn START is what adopts the page onto the origin clock (`rebasePulse`).
      prompt.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      expect(surface.style.animationDelay).toBe("");
      expect(surface.style.getPropertyValue("--pulse-delay")).toBe("");
      expect(posted.some((m) => (m as { type?: string }).type === "send")).toBe(true);
    } finally {
      (document as unknown as { getAnimations: typeof real }).getAnimations = real;
      surface.remove();
    }
  });

  it("the Working bar and the play key land on the ONE clock, not on their own zero", async () => {
    const now = vi.spyOn(performance, "now");
    try {
      // The clock is the module's ORIGIN, taken when the panel is built: here 5.000ms — the same
      // reference every surface measures itself against, for the life of the page.
      now.mockReturnValue(5_000);
      await loadView();
      // The turn starts 600ms into a cycle.
      now.mockReturnValue(5_600);
      const prompt = document.getElementById("user-input") as HTMLTextAreaElement;
      prompt.value = "hello";
      prompt.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      const bar = document.getElementById("working-bar") as HTMLElement;
      const key = document.getElementById("send-btn") as HTMLElement;
      // send() -> addWorking() -> setStreaming(true): the bar is born here and the key's class starts
      // here, and BOTH are seeked 600ms into the beat — not to zero, which is where a clock re-dated
      // on each turn would have put them and where they would have jumped to a peak mid-cycle.
      expect(bar.style.animationDelay).toBe("-600ms");
      expect(key.style.animationDelay).toBe("-600ms");
    } finally {
      now.mockRestore();
    }
  });

  it("every pulsing surface rides the ONE clock, whenever it was born", async () => {
    const now = vi.spyOn(performance, "now");
    try {
      const PULSE = 1_200; // must match harny-pulse
      /** Where an element sits in the beat: the time since its animation started, plus the offset it
       *  carries, modulo the cycle. This is the browser's own arithmetic, so two surfaces are "in
       *  sync" exactly when these numbers are equal — the assertion does not care HOW the offset
       *  was computed, only that every surface ends up on the same phase. */
      const phase = (el: HTMLElement, bornAt: number, at: number): number => {
        const offset = -parseFloat(el.style.animationDelay || "0");
        return (((at - bornAt + offset) % PULSE) + PULSE) % PULSE;
      };

      now.mockReturnValue(1_000);
      await loadView(); // the clock's origin: 1.000
      // A turn starts 700ms into a cycle: the bar is born there, the key's class starts there.
      now.mockReturnValue(1_700);
      hostMessage({ type: "status", active: true });
      const bar = document.getElementById("working-bar") as HTMLElement;
      const key = document.getElementById("send-btn") as HTMLElement;
      // An auto-compaction lands 800ms later: the label is born mid-cycle and is seeked onto it.
      now.mockReturnValue(2_500);
      hostMessage({ type: "compactStart" });
      const label = document.querySelector("#messages .working") as HTMLElement;
      expect(label.style.animationDelay).toBe("-300ms"); // (2500 - 1000) % 1200

      // THREE births at three different moments, ONE phase at any instant.
      for (const at of [2_500, 3_100, 4_400]) {
        expect(phase(bar, 1_700, at), `bar vs key @${at}`).toBe(phase(key, 1_700, at));
        expect(phase(label, 2_500, at), `label vs bar @${at}`).toBe(phase(bar, 1_700, at));
      }

      // A run that STOPS AND STARTS does not re-date the clock: the key re-joins on its own edge
      // (its class restarts, so the offset is recomputed), the bar and the label are not touched
      // at all — and the three still agree, which is the whole point of a fixed origin.
      now.mockReturnValue(5_000);
      hostMessage({ type: "status", active: false });
      hostMessage({ type: "status", active: true });
      expect(bar.style.animationDelay).toBe("-700ms"); // untouched: still (1700 - 1000)
      expect(label.style.animationDelay).toBe("-300ms"); // untouched too
      expect(phase(label, 2_500, 5_500)).toBe(phase(bar, 1_700, 5_500));
      expect(phase(key, 5_000, 5_500)).toBe(phase(bar, 1_700, 5_500));
    } finally {
      now.mockRestore();
    }
  });

  // jsdom has no timeline, so the two tests below give the panel one. What they pin is the lever
  // the SHIPPED engine ends up on: an absolute anchor on the clock's origin, applied ONCE per turn
  // start over every animation in the page — not a read per pulsing surface, which would force a
  // style recalculation on the streaming path.
  const fakeTimeline = (target: object, anims: () => object[]) => {
    const had = Object.getOwnPropertyDescriptor(target, "getAnimations");
    Object.defineProperty(target, "getAnimations", { configurable: true, value: anims });
    return () => {
      if (had) Object.defineProperty(target, "getAnimations", had);
      else delete (target as { getAnimations?: unknown }).getAnimations;
    };
  };

  it("adopts every pulsing surface onto the ORIGIN at the turn start, and drops the delay", async () => {
    const now = vi.spyOn(performance, "now");
    try {
      now.mockReturnValue(1_000);
      await loadView(); // the clock's origin: 1.000
      const bar = document.getElementById("working-bar") as HTMLElement;
      // A surface born on its own zero, 4.3s away from the beat it has to join.
      const beats = [{ animationName: "harny-pulse", startTime: 3_300, effect: { target: bar } }];
      const restore = fakeTimeline(document as unknown as object, () => beats);
      try {
        now.mockReturnValue(5_600);
        hostMessage({ type: "status", active: true });
        // startTime is WHERE the animation sits on the timeline, so pointing it at the origin IS the
        // phase — whatever the animation was doing a moment ago, in one statement, with no
        // arithmetic about where it was. The bar is off by 4.3s and lands exactly on the clock.
        expect(beats[0].startTime).toBe(1_000);
        // …and the relative lever is DROPPED, not stacked: a delay on top of an anchor would shift
        // the beat it was just pinned to, which is how a fix becomes a second desync.
        expect(bar.style.animationDelay).toBe("");
        expect(bar.style.getPropertyValue("--pulse-delay")).toBe("");
      } finally {
        restore();
      }
    } finally {
      now.mockRestore();
    }
  });

  it("puts a drifted animation back on the beat at the turn start, and leaves the others alone", async () => {
    const now = vi.spyOn(performance, "now");
    try {
      now.mockReturnValue(1_000);
      await loadView();
      const bar = document.getElementById("working-bar") as HTMLElement;
      // Two animations in the page: the panel's beat, out of step, and something else entirely —
      // on ANOTHER element, so "the beat is adopted" and "everything is touched" cannot be the same
      // answer. Detached on purpose: the panel never writes to it, so its offset is only ours.
      const other = document.createElement("div");
      other.style.animationDelay = "-42ms";
      const beats = [
        { animationName: "harny-pulse", startTime: 9_999, effect: { target: bar } },
        { animationName: "spin", startTime: 42, effect: { target: other } },
      ];
      const restore = fakeTimeline(document as unknown as object, () => beats);
      try {
        now.mockReturnValue(5_000);
        // The sweep runs where the old clock RESET used to: the moment a turn starts. It needs no
        // selector list, because the engine already knows every animation it is running — which is
        // how a surface that restarted on its own (a settled bubble streaming again, a class
        // toggled twice in one style update) is found without anybody having had to remember it.
        hostMessage({ type: "status", active: true });
        expect(beats[0].startTime).toBe(1_000);
        expect(beats[1].startTime).toBe(42); // not ours: not touched
        expect(other.style.animationDelay).toBe("-42ms"); // …and neither is its offset
        // A TURN START is when this may cost a style read — not every status message. The falling
        // edge is the same message going the other way, and the beat has nothing to say about it.
        beats[0].startTime = 7_000; // as if something had moved it
        hostMessage({ type: "status", active: false });
        expect(beats[0].startTime).toBe(7_000);
        // Idempotent, so running it again is free — the property that makes it safe to run on every
        // turn start instead of only where a surface is born.
        hostMessage({ type: "status", active: true });
        expect(beats[0].startTime).toBe(1_000);
      } finally {
        restore();
      }
    } finally {
      now.mockRestore();
    }
  });

  it("shows a red interrupted bubble on abort", async () => {
    await loadView();
    hostMessage({ type: "interrupted" });
    const bubbles = [...document.querySelectorAll(".msg.assistant.error")];
    expect(bubbles.length).toBe(1);
    expect(bubbles[0].textContent).toContain("Processing interrupted");
    // no stray "(empty response)" appended later by done
    hostMessage({ type: "done" });
    expect(document.querySelectorAll(".msg.assistant.error").length).toBe(1);
    expect([...document.querySelectorAll(".msg")].some((m) => m.textContent?.includes("(empty response)"))).toBe(false);
  });

  it("does not append '(empty response)' after an error bubble when done follows", async () => {
    await loadView();
    hostMessage({ type: "error", error: "Loop not resolved [empty] after 3 intervention(s)" });
    hostMessage({ type: "done" });
    expect(document.querySelectorAll(".msg.assistant.error").length).toBe(1);
    expect([...document.querySelectorAll(".msg")].some((m) => m.textContent?.includes("(empty response)"))).toBe(false);
  });

  it("renders thinking blocks collapsed on initial load", async () => {
    await loadView();
    hostMessage({
      type: "refresh",
      messages: [
        { role: "user", content: "x", timestamp: 1 },
        { role: "assistant", content: "", thinking: "let me think", toolCalls: [], timestamp: 2 },
        { role: "assistant", content: "done", timestamp: 3 },
      ],
    });
    const blocks = document.querySelectorAll(".thinking-block");
    expect(blocks.length).toBe(1);
    // Thinking starts COLLAPSED (the chevron pointing right) and expands on click.
    expect(blocks[0].querySelector(".thinking-body")?.classList.contains("collapsed")).toBe(true);
    expect(blocks[0].querySelector(".toggle")?.classList.contains("is-open") ?? false).toBe(false);
    // Historical blocks re-rendered from the transcript are NOT live: no
    // streaming pulse, so they never keep animating.
    expect(blocks[0].classList.contains("streaming")).toBe(false);
    (blocks[0].querySelector(".thinking-header") as HTMLElement).click();
    expect(blocks[0].querySelector(".thinking-body")?.classList.contains("collapsed")).toBe(false);
    expect(blocks[0].querySelector(".toggle")?.classList.contains("is-open") ?? false).toBe(true);
    // The final textual response is the last message.
    const last = (messagesElLastContent() || "").trim();
    expect(last).toBe("done");
  });

  it("pulses the live streaming bubble with the streaming class and stops it on done", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click(); // sets the working bar

    hostMessage({ type: "textDelta", content: "hel" });
    let bubble = document.querySelector(".msg.assistant.streaming");
    expect(bubble).toBeTruthy();
    // Phase-locked to the play button: the animation starts mid-cycle so it
    // beats WITH the run key, not offset from it.
    expect((bubble as HTMLElement).style.animationDelay).toMatch(/^-\d+(\.\d+)?ms$/);
    hostMessage({ type: "textDelta", content: "lo" });
    // still the same pulsing bubble (throttled render may lag a beat).
    expect(document.querySelector(".msg.assistant.streaming")).toBe(bubble);

    // done: the bubble stops pulsing (class removed) and settles out
    // gracefully; it stays in the chat with the FULL flushed text.
    hostMessage({ type: "done" });
    expect(document.querySelector(".msg.assistant.streaming")).toBe(null);
    const final = document.querySelector(".msg.assistant");
    expect(final?.textContent).toContain("hello");
    // the pulse fades out rather than snapping: settling class is applied.
    expect(final?.classList.contains("settling")).toBe(true);
  });

  it("drops a text chunk that arrives with no running turn (nothing to paint into)", async () => {
    // A chunk can land AFTER the working bar is gone: the turn was stopped or finished and a
    // delta was already in flight. `ensureResult()` then has nothing to attach a bubble to,
    // and the chunk must be dropped — the alternative the mutation run kept alive is
    // `push(null, …)`, which paints into nothing.
    await loadView();
    hostMessage({ type: "textDelta", content: "late chunk" });
    expect(document.querySelectorAll(".msg.assistant")).toHaveLength(0);
    // …and the page still works afterwards: the next turn paints normally.
    (document.getElementById("user-input") as HTMLTextAreaElement).value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    hostMessage({ type: "textDelta", content: "real" });
    expect(document.querySelector(".msg.assistant")?.textContent).toContain("real");
  });

  it("keeps ONE answer bubble when the model reasons MID-answer (the reported split)", async () => {
    // Reported: a response began mid-word. The turn carried 10.9k characters of
    // reasoning, emitted after the first half of the sentence: the view closed the
    // bubble there and opened a new one for the rest, so the answer read as if it
    // had lost its beginning. Now the answer is ONE bubble and the reasoning is a
    // collapsible line just above it.
    await loadView();
    (document.getElementById("user-input") as HTMLTextAreaElement).value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();

    hostMessage({
      type: "textDelta",
      content: "I have everything to describe them without inventing anything. Writing the se",
    });
    hostMessage({ type: "thinkingDelta", content: "sto pensando a come dirlo meglio" });
    hostMessage({ type: "textDelta", content: "ction [Unreleased] — it covers the whole cycle." });
    await new Promise((r) => setTimeout(r, 40)); // let the throttled renderer paint

    const answers = [...document.querySelectorAll(".msg.assistant")];
    expect(answers).toHaveLength(1); // ONE answer, not two
    expect(answers[0].textContent).toContain(
      "I have everything to describe them without inventing anything. Writing the section [Unreleased] — it covers the whole cycle.",
    );
    // The reasoning is still there, one line above, collapsible.
    const marker = document.querySelector(".thinking-block") as HTMLElement;
    expect(marker).toBeTruthy();
    expect(marker.textContent).toContain("Thought during this answer");
    expect(marker.compareDocumentPosition(answers[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  describe("a boundary the host WROTE closes the segment", () => {
    const before = (a: Node, b: Node): boolean => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    const start = async (): Promise<void> => {
      await loadView();
      (document.getElementById("user-input") as HTMLTextAreaElement).value = "go";
      (document.getElementById("send-btn") as HTMLButtonElement).click();
    };
    const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 40));

    it("a nudge closes the reasoning: what comes after is a block of its own, BELOW it", async () => {
      // The host keeps ONE `thinking` string per SEGMENT (commit 280c155), and a nudge is written to
      // history as a message of its own: the next turn's reasoning is a NEW segment. Continuing the
      // old block would file the new thought above the nudge, where the end-of-run refresh will never
      // draw it.
      await start();
      hostMessage({ type: "thinkingDelta", content: "primo ragionamento" });
      await settle();
      hostMessage({ type: "harnessNudge", content: "**Stop** repeating and act." });
      hostMessage({ type: "thinkingDelta", content: "secondo ragionamento" });
      await settle();

      const blocks = [...document.querySelectorAll("#messages .thinking-block")] as HTMLElement[];
      expect(blocks).toHaveLength(2);
      expect(blocks[0].textContent).toContain("primo ragionamento");
      expect(blocks[1].textContent).toContain("secondo ragionamento");
      expect(blocks[1].textContent).not.toContain("primo ragionamento");
      const nudge = document.querySelector("#messages .msg.harness") as HTMLElement;
      expect(nudge).toBeTruthy();
      expect(before(blocks[0], nudge)).toBe(true); // what was thought before the nudge stays above it
      expect(before(nudge, blocks[1])).toBe(true); // …and the new segment lands below it
    });

    it("the answer after a nudge is a NEW bubble, and does not repaint what it already said", async () => {
      // `currentRawText` holds the whole answer of the segment. Releasing it with the bubble is the
      // point: reopening a bubble while it still held the text painted the finished answer AGAIN, on
      // top of the new one.
      await start();
      hostMessage({ type: "textDelta", content: "prima parte" });
      await settle();
      hostMessage({ type: "harnessNudge", content: "**Stop** repeating and act." });
      hostMessage({ type: "textDelta", content: "seconda parte" });
      await settle();

      const answers = [...document.querySelectorAll("#messages .msg.assistant")] as HTMLElement[];
      expect(answers).toHaveLength(2);
      expect(answers[0].textContent).toContain("prima parte");
      expect(answers[1].textContent).toContain("seconda parte");
      expect(answers[1].textContent).not.toContain("prima parte");
    });

    it("the reasoning after a turn badge opens a new block instead of growing above the bubble", async () => {
      // The badge is the END of a turn: the next turn's reasoning is another `thinking` string, so a
      // block of its own — below the badge — even though the previous block was still the one the
      // answer interrupted ("Thought during this answer").
      await start();
      hostMessage({ type: "thinkingDelta", content: "prima ipotesi" });
      hostMessage({ type: "textDelta", content: "risposta uno" });
      await settle();
      hostMessage({ type: "turnMeta", meta: { inputTokens: 1500, outputTokens: 30, durationMs: 1200 } });
      hostMessage({ type: "thinkingDelta", content: "seconda ipotesi" });
      await settle();

      const blocks = [...document.querySelectorAll("#messages .thinking-block")] as HTMLElement[];
      expect(blocks).toHaveLength(2);
      expect(blocks[0].textContent).toContain("prima ipotesi");
      expect(blocks[1].textContent).toContain("seconda ipotesi");
      expect(blocks[1].textContent).not.toContain("prima ipotesi");
      const badge = document.querySelector("#messages .msg-meta") as HTMLElement;
      expect(badge).toBeTruthy();
      expect(before(badge, blocks[1])).toBe(true);
    });

    it("the Analyze banner is a NOTE, not a segment: the answer keeps ONE bubble across it", async () => {
      // The banner is text the transcript shows but the host does not keep as a message: the answer
      // that was streaming keeps streaming in the SAME bubble. Splitting there would show two
      // bubbles for one message, and the refresh would fold them back into one.
      await start();
      hostMessage({ type: "textDelta", content: "prima parte della risposta" });
      hostMessage({ type: "previewReady" });
      hostMessage({ type: "textDelta", content: " e seconda parte" });
      await settle();

      const answers = [...document.querySelectorAll("#messages .msg.assistant")] as HTMLElement[];
      expect(answers).toHaveLength(1);
      expect(answers[0].textContent).toContain("prima parte della risposta e seconda parte");
      expect(document.querySelector("#messages .build-cta-static")).toBeTruthy();
    });
  });

  it("a host refusal takes back the optimistic paint and says why (the `denied` event)", async () => {
    // The panel paints the user bubble and "Working…" BEFORE the host answers, to feel instant.
    // A refusal must undo that paint: a message shown as sent that never left, plus a working
    // bar nothing will ever clear, is exactly the hang reported from the field.
    await loadView();
    (document.getElementById("user-input") as HTMLTextAreaElement).value = "ping";
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 20));
    const sent = (): boolean =>
      [...document.querySelectorAll("#messages .msg.user")].some((e) => (e.textContent ?? "").includes("ping"));
    expect(sent()).toBe(true); // painted before the host answered
    expect(document.getElementById("working-bar")?.classList.contains("hidden")).toBe(false);

    hostMessage({ type: "denied", action: "send", reason: "Harny cannot work here: no folder." });
    await new Promise((r) => setTimeout(r, 20));

    expect(sent()).toBe(false); // the bubble is gone
    expect(document.getElementById("working-bar")?.classList.contains("hidden")).toBe(true); // and so is the bar
    const note = document.querySelector("#messages .msg.assistant.error") as HTMLElement;
    expect(note.textContent?.trim()).toBe("❌ Harny cannot work here: no folder."); // the reason, in the transcript
    expect(document.querySelectorAll("#messages .msg.assistant.error").length).toBe(1);
    // The turn CLOSED with the reason: the Stop key went out with it.
    expect((document.getElementById("abort-btn") as HTMLButtonElement).disabled).toBe(true);
  });

  it("a refusal that has NO paint to take back leaves the live run working (a mode the host will not store)", async () => {
    // The mode is free to click during a run, and the host may say NO to storing it. That refusal
    // painted nothing — but the optimistic marker still holds the prompt the ACCEPTED run was
    // started with, so taking it back would delete a message the model is answering right now.
    await loadView();
    (document.getElementById("user-input") as HTMLTextAreaElement).value = "ping";
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    hostMessage({ type: "textDelta", content: "sto arrivando" });
    await new Promise((r) => setTimeout(r, 20));
    const stillSent = (): boolean =>
      [...document.querySelectorAll("#messages .msg.user")].some((e) => (e.textContent ?? "").includes("ping"));
    expect(stillSent()).toBe(true);

    hostMessage({ type: "denied", action: "setMode", reason: "Harny cannot build here." });
    await new Promise((r) => setTimeout(r, 20));

    expect(stillSent()).toBe(true); // the accepted prompt stays
    expect(document.getElementById("working-bar")?.classList.contains("hidden")).toBe(false); // so does the bar
    expect((document.getElementById("abort-btn") as HTMLButtonElement).disabled).toBe(false); // and the run is NOT closed
    // …and the answer keeps streaming into the bubble it already owns.
    hostMessage({ type: "textDelta", content: " ancora" });
    await new Promise((r) => setTimeout(r, 40));
    const answers = [...document.querySelectorAll("#messages .msg.assistant:not(.error)")];
    expect(answers.length).toBe(1);
    expect(answers[0].textContent).toContain("sto arrivando ancora");
    // The reason is written anyway: the user has to know the mode was not stored.
    expect(document.querySelector("#messages .msg.assistant.error")?.textContent?.trim()).toBe(
      "❌ Harny cannot build here.",
    );
  });

  it("a refused send with NO reason still says why (the fallback sentence)", async () => {
    await loadView();
    (document.getElementById("user-input") as HTMLTextAreaElement).value = "ping";
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 20));
    hostMessage({ type: "denied", action: "send" });
    await new Promise((r) => setTimeout(r, 20));
    expect(document.querySelector("#messages .msg.assistant.error")?.textContent?.trim()).toBe(
      "❌ The action was refused.",
    );
  });

  it("a refused send ends the turn the run never was: no `(empty response)`, and the next send is clean", async () => {
    await loadView();
    (document.getElementById("user-input") as HTMLTextAreaElement).value = "ping";
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 20));
    hostMessage({ type: "denied", action: "send", reason: "no folder" });
    await new Promise((r) => setTimeout(r, 20));
    // A terminal was already shown (the reason): a `done` after it adds nothing.
    hostMessage({ type: "done" });
    await new Promise((r) => setTimeout(r, 20));
    expect(document.querySelector("#messages")?.textContent).not.toContain("(empty response)");
    // …and the streaming state went with the refusal: the next turn streams into its OWN bubble.
    (document.getElementById("user-input") as HTMLTextAreaElement).value = "secondo";
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    hostMessage({ type: "textDelta", content: "risposta nuova" });
    await new Promise((r) => setTimeout(r, 40));
    const answers = [...document.querySelectorAll("#messages .msg.assistant:not(.error)")];
    expect(answers.length).toBe(1);
    expect(answers[0].textContent).toContain("risposta nuova");
  });

  it('a reasoning chunk that is only punctuation opens NO section (the stray ".")', async () => {
    // Providers sometimes emit a lone "." as a separator. It is not a thought: the block must
    // not hold a line in the transcript that says nothing, and must not stay behind either.
    await loadView();
    (document.getElementById("user-input") as HTMLTextAreaElement).value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();

    hostMessage({ type: "textDelta", content: "Answer." });
    hostMessage({ type: "thinkingDelta", content: "." });
    await new Promise((r) => setTimeout(r, 40));

    // No section AT ALL: the block is not opened until the reasoning says something. (Hiding it
    // was the first attempt and it did not work: the sheet has no generic `.hidden` rule, only
    // per-id ones — so the class was a no-op and the dot stayed on screen.)
    expect(document.querySelector(".thinking-block")).toBeNull();

    // …and still nothing once the turn closes.
    hostMessage({ type: "done" });
    await new Promise((r) => setTimeout(r, 40));
    expect(document.querySelector(".thinking-block")).toBeNull();
  });

  it("…and the same block shows up as soon as it has something to say", async () => {
    await loadView();
    (document.getElementById("user-input") as HTMLTextAreaElement).value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();

    hostMessage({ type: "textDelta", content: "Answer." });
    hostMessage({ type: "thinkingDelta", content: "." });
    hostMessage({ type: "thinkingDelta", content: " Now I check the store." });
    await new Promise((r) => setTimeout(r, 40));

    const block = document.querySelector(".thinking-block") as HTMLElement;
    expect(block).not.toBeNull(); // opened as soon as there is something to read
    expect(block.className).not.toContain("hidden");
    expect(block.textContent).toContain("Now I check the store");
  });

  it("keeps the reasoning readable: expanding the mid-answer marker shows it", async () => {
    await loadView();
    (document.getElementById("user-input") as HTMLTextAreaElement).value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();

    hostMessage({ type: "textDelta", content: "first part" });
    hostMessage({ type: "thinkingDelta", content: "the reasoning in the middle" });
    await new Promise((r) => setTimeout(r, 40));

    const marker = document.querySelector(".thinking-block") as HTMLElement;
    const header = marker?.querySelector(".thinking-header") as HTMLElement;
    const body = marker?.querySelector(".thinking-body") as HTMLElement;
    expect(body.classList.contains("collapsed")).toBe(true); // quiet by default
    header.click();
    expect(body.classList.contains("collapsed")).toBe(false);
    expect(body.textContent).toContain("the reasoning in the middle");
  });

  it("a padding chunk does NOT split one reasoning into two blocks (the second continuing the first)", async () => {
    // The reported symptom: two collapsible blocks one after the other, the second
    // completing the sentence of the first. A whitespace-only chunk cannot open an answer
    // bubble (`!currentRawText.trim()` → break), so it must not be enough to SETTLE the
    // reasoning either: one thought, one block.
    await loadView();
    (document.getElementById("user-input") as HTMLTextAreaElement).value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();

    hostMessage({ type: "thinkingDelta", content: "I have to read the file" });
    hostMessage({ type: "textDelta", content: "\n" }); // padding between two segments
    hostMessage({ type: "thinkingDelta", content: ", then the store." });
    await new Promise((r) => setTimeout(r, 40));

    const blocks = document.querySelectorAll(".thinking-block");
    expect(blocks.length).toBe(1);
    (blocks[0].querySelector(".thinking-header") as HTMLElement).click();
    expect(blocks[0].querySelector(".thinking-body")?.textContent).toContain("then the store");
  });

  it("keeps ONE thinking block when the reasoning RESUMES mid-answer (no second item)", async () => {
    // Reported: a "Thinking…" block, then the answer, then a SECOND "Thought during this
    // answer" block — and at the next repaint the two folded back into one. The host keeps ONE
    // `thinking` string per segment (before AND during the answer), so the finished turn and
    // the replay both render ONE block: the live view must show that same thing from the
    // start, i.e. the resumed reasoning EXTENDS the block already on screen.
    await loadView();
    (document.getElementById("user-input") as HTMLTextAreaElement).value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();

    hostMessage({ type: "thinkingDelta", content: "I look for where the skill is installed. " });
    hostMessage({ type: "textDelta", content: "Looking at the code." });
    hostMessage({ type: "thinkingDelta", content: "Forse in ~/.pi/agent/skills. " });
    hostMessage({ type: "textDelta", content: " Removing." });
    await new Promise((r) => setTimeout(r, 40));

    const blocks = document.querySelectorAll(".thinking-block");
    expect(blocks.length).toBe(1); // ONE item, not two collapsing later
    (blocks[0].querySelector(".thinking-header") as HTMLElement).click();
    const body = blocks[0].querySelector(".thinking-body")?.textContent ?? "";
    expect(body).toContain("I look for where the skill is installed"); // the first half
    expect(body).toContain("Forse in ~/.pi/agent/skills"); // the resumed half, same block

    // …and merging must not cost the answer its ONE bubble, nor reorder anything.
    const answers = [...document.querySelectorAll(".msg.assistant")];
    expect(answers).toHaveLength(1);
    expect(answers[0].textContent).toContain("Looking at the code. Removing.");
    // The block stays where the reasoning happened: above the answer.
    expect(blocks[0].compareDocumentPosition(answers[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("…but a TOOL call ends the segment: the reasoning that follows opens its own block", async () => {
    // Merging is per SEGMENT. A tool call commits the assistant message, so the reasoning that
    // comes after it is a different thought, in a different place in the story of the run —
    // extending the old block would file it before the tool output it is about.
    await loadView();
    (document.getElementById("user-input") as HTMLTextAreaElement).value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();

    hostMessage({ type: "thinkingDelta", content: "First phase" });
    hostMessage({ type: "textDelta", content: "Uso uno strumento." });
    hostMessage({ type: "toolCall", id: "c1", name: "Read", arguments: { path: "a.ts" } });
    hostMessage({ type: "thinkingDelta", content: "Second phase" });
    await new Promise((r) => setTimeout(r, 40));

    const blocks = [...document.querySelectorAll(".thinking-block")];
    expect(blocks.length).toBe(2);
    expect(blocks[1].textContent).toContain("Second phase");
    expect(blocks[0].textContent).not.toContain("Second phase");
  });

  it("a delta that carries NO text paints nothing and does not close the reasoning", async () => {
    // Providers emit a trailing/leading EMPTY chunk, and a malformed one can omit the field
    // outright: `currentRawText += undefined` would paint the word "undefined", so the guard
    // has to come first. Skipping such a chunk must not settle the block either.
    await loadView();
    (document.getElementById("user-input") as HTMLTextAreaElement).value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();

    hostMessage({ type: "thinkingDelta", content: "Sto ragionando" });
    hostMessage({ type: "textDelta" }); // no `content` field at all
    hostMessage({ type: "textDelta", content: "" }); // the ordinary empty chunk
    await new Promise((r) => setTimeout(r, 40));

    expect(document.querySelectorAll(".thinking-block").length).toBe(1);
    expect(messagesElLastContent()).not.toContain("undefined");
  });

  it("a delta with no working bar is held for the next segment, not thrown at", async () => {
    // The bar is the anchor `ensureResult()` needs, and with no send in flight there is none: the
    // chunk has to be KEPT (the next segment starts from it) instead of taking the handler down.
    await loadView();
    expect(() => hostMessage({ type: "textDelta", content: "orphan" })).not.toThrow();
    await new Promise((r) => setTimeout(r, 40));
    expect(document.querySelectorAll(".msg.assistant").length).toBe(0);
  });

  it("a MID-RUN rebuild keeps the working bar, and the answer keeps painting", async () => {
    // A compaction rebuilds the transcript while the run continues (refreshTranscript).
    // Without the bar, `ensureResult()` has no anchor to insert the bubble before, so the
    // answer stops painting — the reported "the bar vanished while everything kept going".
    await loadView();
    (document.getElementById("user-input") as HTMLTextAreaElement).value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    hostMessage({ type: "textDelta", content: "before" });

    hostMessage({ type: "compactStart" });
    hostMessage({ type: "refresh", messages: [], streaming: true, liveAnswer: "before" });
    const bar = document.getElementById("working-bar") as HTMLElement;
    expect(bar.classList.contains("hidden")).toBe(false);

    hostMessage({ type: "textDelta", content: " and after" });
    await new Promise((r) => setTimeout(r, 40));
    expect(messagesElLastContent()).toContain("before and after");
  });

  it("still gives reasoning its OWN block when it comes BEFORE the answer (the common case)", async () => {
    // The fix must not swallow the normal order: reason first, then answer. The
    // block stands on its own and the answer that follows is its own bubble.
    await loadView();
    (document.getElementById("user-input") as HTMLTextAreaElement).value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();

    hostMessage({ type: "thinkingDelta", content: "I think first" });
    hostMessage({ type: "textDelta", content: "the answer" });
    await new Promise((r) => setTimeout(r, 40));

    const marker = document.querySelector(".thinking-block") as HTMLElement;
    const answer = document.querySelector(".msg.assistant") as HTMLElement;
    expect(marker.textContent).toContain("Thinking");
    expect(marker.textContent).not.toContain("during this answer");
    expect(answer.textContent).toContain("the answer");
    // …and the answer is a SEPARATE bubble after it, not merged into the block.
    expect(marker.contains(answer)).toBe(false);
  });

  it("moves the pulse to the marker and KEEPS the answer streaming (mid-answer reasoning)", async () => {
    // This used to close the answer bubble on any new thinking phase. That is right
    // when the reasoning comes BEFORE the answer, and wrong while the answer is being
    // written: closing it there cut the sentence in two. The answer keeps streaming
    // and the pulse belongs to the reasoning marker until the turn ends.
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();

    hostMessage({ type: "textDelta", content: "partial" });
    expect(document.querySelector(".msg.assistant.streaming")).toBeTruthy();

    hostMessage({ type: "thinkingDelta", content: "reasoning..." });

    const answer = document.querySelector(".msg.assistant.streaming") as HTMLElement;
    expect(answer).toBeTruthy(); // the answer continues in the SAME bubble
    expect(answer.textContent).toContain("partial");
    const marker = document.querySelector(".thinking-block") as HTMLElement;
    expect(marker.classList.contains("streaming")).toBe(true); // the pulse moved here
  });

  describe("the answer never loses its beginning (reported: text starting mid-word)", () => {
    const FRASE =
      "I have everything to describe them without inventing anything. Writing the [Unreleased] section — it covers the whole unreleased cycle (16 commits), not just my part:";
    /** The real stream arrives in many small chunks, not in one piece. */
    const chunks = (text: string, size = 8): string[] => {
      const out: string[] = [];
      for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
      return out;
    };
    /** Let the throttled renderer paint (it coalesces within 16ms). */
    const frame = (): Promise<void> => new Promise((r) => setTimeout(r, 40));
    const showAssistant = (): string =>
      [...document.querySelectorAll(".msg.assistant")].map((e) => e.textContent ?? "").join("\n");

    async function startWorking(): Promise<void> {
      await loadView();
      (document.getElementById("user-input") as HTMLTextAreaElement).value = "go";
      (document.getElementById("send-btn") as HTMLButtonElement).click();
    }

    it("keeps the whole first segment when the stream is chunked and a tool follows", async () => {
      await startWorking();
      for (const c of chunks(FRASE)) hostMessage({ type: "textDelta", content: c });
      hostMessage({ type: "toolCall", id: "c1", name: "Shell", arguments: { command: "ls" } });
      await frame();

      const shown = showAssistant();
      expect(shown).toContain(FRASE);
      expect(shown).not.toMatch(/^\s*zione/);
    });

    it("keeps it across a full turn (text, tool, text)", async () => {
      await startWorking();
      for (const c of chunks(FRASE)) hostMessage({ type: "textDelta", content: c });
      hostMessage({ type: "toolCall", id: "c1", name: "Shell", arguments: { command: "ls" } });
      hostMessage({ type: "toolResult", toolCallId: "c1", output: "ok", isError: false });
      hostMessage({ type: "textDelta", content: "After the tool." });
      await frame();

      const shown = showAssistant();
      expect(shown).toContain(FRASE);
      expect(shown).toContain("After the tool.");
    });

    it("does NOT lose the live answer when a transcript REFRESH lands mid-stream", async () => {
      // A refresh rebuilds from COMMITTED messages only. The turn still streaming is
      // not committed: unless its live text travels with the refresh, the bubble is
      // rebuilt without it and the following deltas start a NEW one mid-word. The
      // host KNOWS that text (StreamTee.liveOf) — it has to come along.
      await startWorking();
      for (const c of chunks(FRASE)) hostMessage({ type: "textDelta", content: c });
      await frame();

      hostMessage({
        type: "refresh",
        messages: [{ role: "user", content: "guarda il readme", timestamp: 1 }],
        streaming: true,
        liveAnswer: FRASE,
        liveThinking: "",
      });
      await frame();

      const shown = showAssistant();
      expect(shown).toContain(FRASE); // the live text survived the rebuild
    });
  });

  it("ignores empty / whitespace-only text deltas (no empty bubble)", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();

    // Empty content delta: must NOT create a bubble.
    hostMessage({ type: "textDelta", content: "" });
    expect(document.querySelector(".msg.assistant")).toBe(null);
    // Whitespace-only delta (e.g. a lone newline): must NOT create a bubble.
    hostMessage({ type: "textDelta", content: "\n\n" });
    expect(document.querySelector(".msg.assistant")).toBe(null);
    hostMessage({ type: "thinkingDelta", content: "" });
    expect(document.querySelector(".thinking-block")).toBe(null);

    // Once real text arrives, the bubble appears with the accumulated text.
    hostMessage({ type: "textDelta", content: "hi" });
    expect(document.querySelector(".msg.assistant")?.textContent).toContain("hi");
  });

  it("does not create an empty bubble for whitespace-only text after thinking", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();

    hostMessage({ type: "thinkingDelta", content: "Let me try a different approach." });
    hostMessage({ type: "textDelta", content: "\n" }); // whitespace-only, no bubble
    hostMessage({ type: "toolCall", id: "c1", name: "Read", arguments: { path: "a.ts" } });

    expect(document.querySelector(".msg.assistant")).toBe(null);
    expect(document.querySelector(".msg.tool")).toBeTruthy();
  });

  it("pulses the live thinking block while streaming and stops the pulse on done", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();

    hostMessage({ type: "thinkingDelta", content: "think..." });
    const block = document.querySelector(".thinking-block") as HTMLElement;
    expect(block).toBeTruthy();
    expect(block.classList.contains("streaming")).toBe(true);
    // Phase-locked: same negative-delay trick, in sync with the play button.
    expect(block.style.animationDelay).toMatch(/^-\d+(\.\d+)?ms$/);

    hostMessage({ type: "done" });
    expect(block.classList.contains("streaming")).toBe(false);
    // the thinking block settles out (pulse fades) instead of snapping off.
    expect(block.classList.contains("settling")).toBe(true);
  });

  it("stops the thinking pulse as soon as the answer starts streaming (not only on done)", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();

    hostMessage({ type: "thinkingDelta", content: "reasoning" });
    const block = document.querySelector(".thinking-block") as HTMLElement;
    expect(block.classList.contains("streaming")).toBe(true);

    // Answer starts streaming: the thinking block must stop animating NOW.
    hostMessage({ type: "textDelta", content: "answer" });
    expect(block.classList.contains("streaming")).toBe(false);
    expect(block.classList.contains("settling")).toBe(true);
    // …while the answer bubble takes over the pulse.
    expect(document.querySelector(".msg.assistant.streaming")).toBeTruthy();
    // Even live, the thinking body stays collapsed while it fills.
    expect(block.querySelector(".thinking-body")?.classList.contains("collapsed")).toBe(true);
  });

  it("settles the active areas when the run errors", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();

    hostMessage({ type: "thinkingDelta", content: "think" });
    hostMessage({ type: "textDelta", content: "answer" });
    const thinking = document.querySelector(".thinking-block") as HTMLElement;
    const bubble = document.querySelector(".msg.assistant") as HTMLElement;
    expect(thinking.classList.contains("streaming")).toBe(false); // already settled at hand-off
    expect(bubble.classList.contains("streaming")).toBe(true);

    hostMessage({ type: "error", error: "boom" });
    // Nothing keeps animating after the error.
    expect(bubble.classList.contains("streaming")).toBe(false);
    expect(bubble.classList.contains("settling")).toBe(true);
    expect(thinking.classList.contains("streaming")).toBe(false);
  });

  it("removes the settling class once the pulse fade completes", async () => {
    vi.useFakeTimers();
    try {
      await loadView();
      const input = document.getElementById("user-input") as HTMLTextAreaElement;
      input.value = "go";
      (document.getElementById("send-btn") as HTMLButtonElement).click();
      hostMessage({ type: "textDelta", content: "x" });
      hostMessage({ type: "done" });

      const final = document.querySelector(".msg.assistant") as HTMLElement;
      expect(final.classList.contains("settling")).toBe(true);
      expect(final.classList.contains("streaming")).toBe(false);

      // After the 0.7s fade the temporary settling class is cleaned up.
      vi.advanceTimersByTime(750);
      expect(final.classList.contains("settling")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders thinking as markdown (bold, code, lists)", async () => {
    await loadView();
    hostMessage({ type: "thinkingDelta", content: "Step one\n\n- item one\n- item two\n\n**important** `code`" });
    const body = document.querySelector(".thinking-body") as HTMLElement;
    expect(body.querySelector("strong")?.textContent).toBe("important");
    expect(body.querySelector("code")?.textContent).toBe("code");
    expect(body.querySelector("li")?.textContent).toBe("item one");
  });

  it("coalesces rapid renders to the next frame and flushes the LATEST text", async () => {
    await loadView();
    hostMessage({ type: "thinkingDelta", content: "**bold**" });
    const body = document.querySelector(".thinking-body") as HTMLElement;
    // Leading edge: the first delta renders immediately.
    expect(body.querySelector("strong")?.textContent).toBe("bold");

    // Rapid deltas: they coalesce into ONE paint on the next animation frame,
    // which must render the LATEST accumulated text (getText closure).
    hostMessage({ type: "thinkingDelta", content: " part" });
    hostMessage({ type: "thinkingDelta", content: " **two**" });
    expect(body.textContent).toContain("bold"); // still the leading snapshot
    // The trailing render fires on the next animation frame: WAIT for it.
    await vi.waitFor(() => expect(body.querySelectorAll("strong").length).toBe(2), { timeout: 2000 });
    expect(body.querySelector("strong:last-child")?.textContent).toBe("two");
  });

  it("opens the in-panel name modal, submits and closes", async () => {
    await loadView();
    const modal = document.getElementById("name-modal") as HTMLElement;
    const input = document.getElementById("name-input") as HTMLInputElement;
    expect(modal.classList.contains("hidden")).toBe(true);

    hostMessage({ type: "modal", modalId: 1, kind: "name", mode: "create", current: undefined });
    expect(modal.classList.contains("hidden")).toBe(false);
    expect(input.value).toBe("New Session");
    input.value = "Cool Project";
    (document.getElementById("name-ok") as HTMLButtonElement).click();
    expect(posted).toContainEqual({ type: "modalResponse", id: 1, value: "Cool Project" });
    expect(modal.classList.contains("hidden")).toBe(true);
  });

  it("rename modal is prefilled and cancel responds undefined", async () => {
    await loadView();
    const modal = document.getElementById("name-modal") as HTMLElement;
    const input = document.getElementById("name-input") as HTMLInputElement;
    hostMessage({ type: "modal", modalId: 2, kind: "name", mode: "rename", id: "a", current: "Old Name" });
    expect(input.value).toBe("Old Name");
    (document.getElementById("name-cancel") as HTMLButtonElement).click();
    expect(posted).toContainEqual({ type: "modalResponse", id: 2, value: undefined });
    expect(modal.classList.contains("hidden")).toBe(true);
  });

  it("Enter submits the modal name, Escape cancels it", async () => {
    await loadView();
    const input = document.getElementById("name-input") as HTMLInputElement;
    const modal = document.getElementById("name-modal") as HTMLElement;
    hostMessage({ type: "modal", modalId: 3, kind: "name", mode: "rename", id: "a", current: "X" });
    input.value = "Entered Name";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(posted).toContainEqual({ type: "modalResponse", id: 3, value: "Entered Name" });
    expect(modal.classList.contains("hidden")).toBe(true);

    hostMessage({ type: "modal", modalId: 4, kind: "name", mode: "create", current: undefined });
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(posted).toContainEqual({ type: "modalResponse", id: 4, value: undefined });
    expect(modal.classList.contains("hidden")).toBe(true);
  });
});
