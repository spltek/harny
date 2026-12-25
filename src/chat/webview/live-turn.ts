// ── The live turn ──
// The surfaces a RUNNING turn paints into, and the state that decides which of them the next chunk
// belongs to. All of it used to be thirteen `let`s at the top of `view.ts` that fifteen functions
// there read and wrote in whatever order the switch happened to fall: the answer bubble and its raw
// text, the thinking block and its text, the buffer that waits for a thought to say something, the
// bubble the panel painted before the host confirmed the send, the Working bar, the "Compacting…"
// bubble, the abort/terminal flags, the pending-set snapshot and the history index.
//
// The module OWNS them: `view.ts` asks for the three transitions it cannot take alone (`text`,
// `thinkingDelta`, and the lifecycle), and reads a surface through a method (`answer()`,
// `thinking()`) — never through a `state: { get, set }` bag, which would hand the ownership back
// without saying so. Nothing here decides WHAT is a turn, an error or a refusal: the switch in
// `view.ts` still owns the protocol. This module owns the surfaces and their invariants.
import { createThrottledMd } from "./stream-md";
import { phaseLockPulse } from "./run-chrome";
import { icon, toolIcon } from "../icons";
import { escapeHtml, toolLabel } from "./bubble-chrome";
import { SUBAGENT_ICON } from "./subagent-bubbles";

export interface LiveTurnDeps {
  /** The transcript box every live bubble is appended to. */
  messages: HTMLElement;
  /** The pulsing footer bar the module claims for the length of the run. */
  workingBar: HTMLDivElement;
  /** Markdown → HTML, for the bubble a repaint restores. */
  render: (text: string) => string;
  /** The live reasoning block builder (`addThinkingBlock`): it pulses and hands the block to Focus. */
  addThinking: (text: string, beforeEl?: HTMLElement | null, opts?: { label?: string }) => HTMLDivElement;
  /** Focus takes the section the agent is reasoning in (`focus.on`). */
  focus: (el: HTMLElement) => void;
  /** Drop the tool bubbles' in-flight bookkeeping (pending calls and sub-agent logs). */
  clearTools: () => void;
}

export interface LiveTurn {
  /** The answer bubble on screen, if the segment has one. */
  answer(): HTMLDivElement | null;
  /** The live reasoning block, if the segment has one. */
  thinking(): HTMLDivElement | null;
  /** Is this block still where the next delta belongs? (see `atLiveEdge`) */
  atLiveEdge(node: HTMLElement | null): boolean;
  /** An answer chunk: accumulate, settle the reasoning, open/extend the bubble, schedule the paint. */
  text(chunk: string): void;
  /** A reasoning chunk: the buffer, the settled block it may resume, the "during this answer" case. */
  thinkingDelta(chunk: string): void;
  /** Commit the renders the two coalescers hold. */
  flush(): void;
  /** End the segment's reasoning block for good (tool boundary, turn end, reset). */
  clearThinking(): void;
  /** Commit and close the answer bubble: the next text opens a NEW one. */
  clearAnswer(): void;
  /** A turn starts: what the previous one left behind is closed and forgotten. */
  begin(): void;
  /** The run ends: `(empty response)` if the turn said nothing at all, then reset. */
  finish(): void;
  /** Back to a blank turn (a repaint drops every reference it cannot see any more). */
  reset(): void;
  /** ⏹ was pressed: nothing more will arrive, and `done` must not add a fallback bubble. */
  abort(): void;
  /** A terminal bubble was already shown for this turn. */
  terminal(): void;
  /** Show the Working bar for a run. */
  showWorking(): void;
  /** Show it only if a run does not already hold it. */
  ensureWorking(): void;
  /** Hide the bar and release it. */
  hideWorking(): void;
  /** The bar's phase: `● Working...`, or with the tool that is running right now. */
  setPhase(toolName?: string): void;
  /** The provisional "Compacting…" bubble (idempotent: one per transcript). */
  ensureCompaction(): void;
  /** Hand the "Compacting…" bubble over to be folded or dropped, and forget it. */
  endCompaction(): HTMLDivElement | null;
  /** Remember the bubble painted before the host confirmed the send. */
  markOptimistic(el: HTMLElement): void;
  /** Take that bubble back (a refusal), or `null` if there is none. */
  takeOptimistic(): HTMLElement | null;
  /** The index the live user bubble is appended at, and the one the next message will get. */
  takeHistoryIndex(): number;
  /** The transcript was re-rendered: the live bubble's index is now this length. */
  noteHistory(length: number): void;
  /** The host re-pushed the pending set: has it changed since the last `pending` event? */
  pendingChanged(ids: string): boolean;
  /** Repaint the in-flight turn's text as live bubbles (a rebuild, not a delta). */
  appendLive(thinking: string, answer: string): void;
}

export function createLiveTurn(deps: LiveTurnDeps): LiveTurn {
  const { messages, workingBar, render, addThinking, focus, clearTools } = deps;

  // ── State: chronological, per active chat ──
  let resultEl: HTMLDivElement | null = null;
  let thinkingEl: HTMLDivElement | null = null;
  /**
   * The thinking block of the CURRENT segment once the answer has started: settled (not pulsing)
   * but still the block of this segment. The host keeps ONE `thinking` string per segment (it
   * appends every delta, before AND during the answer — see session-live-state), so the finished
   * transcript renders ONE block, and the replay path does the same. A second live block would be
   * a duplicate that disappears at the next repaint: what the panel showed for a moment and what
   * it shows afterwards must be the same thing. Reasoning that resumes mid-answer therefore
   * EXTENDS this node (`settleThinking` keeps it) instead of opening another.
   */
  let settledThinking: HTMLDivElement | null = null;
  /** The reasoning of the open block (or of the last one: every block takes its text with it
   *  when it is closed) — always assigned before the first read, see `thinkingDelta`. */
  let thinkingText: string;
  /**
   * Reasoning accumulated BEFORE its block exists. A block used to be opened at the first chunk to
   * keep its POSITION in the transcript — but punctuation alone (a stray `.` some providers emit
   * as a separator) is not a thought, and hiding the block afterwards is not an option: the sheet
   * has NO generic `.hidden` rule (only per-id ones like `#working-bar.hidden`), so a class the
   * panel never styles was invisible to CSS and the block stayed on screen. The buffer waits
   * until there is something to say; the block is created there, still in front of the answer
   * bubble, which is where it gets inserted anyway.
   */
  let pendingThinking = "";
  /**
   * The bubble the panel painted BEFORE the host confirmed the send (see `markOptimistic`). Kept
   * only so a refusal can take it back: showing a message as sent when it never left is worse than
   * no message at all.
   */
  let optimisticEl: HTMLElement | null = null;
  let rawText = "";
  let working: HTMLDivElement | null = null;
  let compactionEl: HTMLDivElement | null = null;
  let aborted = false;
  /** A terminal bubble (error/interrupted) was already shown for this turn, so
   * `finish` must NOT append a bogus "(empty response)" fallback. */
  let terminalShown = false;
  /** The pending set the host last pushed: a NEW one is what moves the panel to Follow. */
  let pendingSnapshot: string | null = null;
  /** History length at the last full render; the LIVE user bubble's index for the
   * ✂ cut key is this value (the new message is appended at that position). */
  let historyLength = 0;

  // ── Throttled markdown for streaming text ──
  // The pacing, the deferred paint under a selection and the release that lands it live in
  // `stream-md.ts`; what lives here is the two surfaces and the text they read.
  const thinkingMd = createThrottledMd();
  const answerMd = createThrottledMd();

  /**
   * Is this reasoning worth a line in the transcript?
   *
   * Some providers emit a stray `.` (or just punctuation/whitespace) as a separator, and the
   * panel would open a "Thought during this answer" section with a single dot inside it — a
   * block that says nothing but takes space in the story of the run. A block becomes visible
   * when it has a letter or a digit, and is dropped if it never gets one.
   */
  function hasMeaningfulThinking(text: string): boolean {
    return /[^\s\p{P}\p{S}]/u.test(text);
  }

  /** Settle an area's pulse when it stops streaming: the animation ends with a
   * smooth ~0.7s fade to the resting state instead of dropping abruptly. */
  function settlePulse(el: HTMLElement | null): void {
    if (!el) return;
    el.classList.remove("streaming");
    el.classList.add("settling");
    el.style.animationDelay = "";
    // The halo's phase offset lives on its own property: leaving it behind would hand it to the
    // NEXT bubble that reuses this element, out of phase with the clock.
    el.style.removeProperty("--pulse-delay");
    window.setTimeout(() => el.classList.remove("settling"), 700);
  }

  function flush(): void {
    const tb = thinkingEl?.querySelector(".thinking-body") ?? null;
    thinkingMd.flush(tb, () => thinkingText);
    answerMd.flush(resultEl, () => rawText);
  }

  function showWorking(): void {
    working = workingBar;
    workingBar.classList.remove("hidden");
    setPhase();
    // The bar can appear MID-turn (a sub-agent, a resumed run): join the cycle where the
    // play button already is instead of restarting it from zero.
    phaseLockPulse(workingBar);
  }

  function ensureWorking(): void {
    if (!working) showWorking();
  }

  /**
   * The bar's phase: `● Working...` alone, or with the tool that is running RIGHT NOW.
   *
   * ONE place decides it, because the answer used to be written in four and the fourth ("any result
   * resets to plain Working…") was wrong: with two calls in flight — Parallel, or a sub-agent's own
   * tools — the FIRST result wiped the name while the second was still running, so the bar denied
   * work that was happening. The name now belongs to a call that has not finished.
   */
  function setPhase(toolName?: string): void {
    if (!working) return;
    if (!toolName) {
      working.textContent = "● Working...";
      return;
    }
    working.innerHTML =
      toolName === "Delegate"
        ? "● Working... " + SUBAGENT_ICON + " sub-agent"
        : "● Working... " + toolIcon(toolName) + escapeHtml(toolLabel(toolName));
  }

  function hideWorking(): void {
    working = null;
    workingBar.classList.add("hidden");
  }

  function ensureResult(): HTMLDivElement | null {
    if (resultEl) return resultEl;
    if (!working) return null;
    // Each emission segment (after a thinking/tool phase) gets its OWN blue
    // bubble, appended in chronological order — nothing ever moves. The
    // "streaming" class pulses its border (same cadence as the play button).
    resultEl = document.createElement("div");
    resultEl.className = "msg assistant streaming";
    phaseLockPulse(resultEl);
    messages.appendChild(resultEl);
    return resultEl;
  }

  /** Close the live streaming bubble: stop its border pulse before it becomes
   * a permanent transcript entry (final flush / new segment / reset). */
  function clearAnswer(): void {
    const el = resultEl;
    if (el) {
      // The bubble still OWNS the render in flight (`answerMd` was asked to paint it and has not
      // yet, or the paint was deferred by a selection): commit it HERE, before the reference goes
      // away. Otherwise the pending render is dropped and an EMPTY blue bubble stays in the
      // transcript for ever — the answer was written, and the reader sees a blank bar.
      answerMd.flush(el, () => rawText);
      // What the thinking surface already does (`hasMeaningfulThinking`): a bubble that never said
      // anything is not a message. Nothing is lost — the next delta opens a fresh one.
      if (!String(el.textContent).trim()) el.remove();
    }
    settlePulse(el);
    resultEl = null;
    // The text goes with the bubble it was written for: a closer owns what it closes, so no call
    // site has to remember (`clearAnswer(); rawText = ""` was written at seven of them, and the one
    // that forgot repainted a finished answer into a new bubble).
    rawText = "";
  }

  /** Stop the live thinking block's pulse and keep it EXTENDABLE (`settledThinking`):
   * the answer started, but the model may go back to reasoning before the segment ends — and that
   * reasoning belongs in the same block, in the same place (see `settledThinking`). */
  function settleThinking(): void {
    if (!thinkingEl) return;
    // Commit what this block already owns: the reasoning phase is over, and the reference is
    // cleared below (the `toolCall`/`done` flush that follows then has no element to aim at —
    // `flush` falls back to the pending target, but only if the pending render is still there).
    thinkingMd.flush(thinkingEl.querySelector(".thinking-body"), () => thinkingText);
    // The reasoning is over — the answer streams now, or the next step starts. Focus holds nothing
    // here: what it opened stays open, which is the mode.
    settlePulse(thinkingEl);
    // The block is kept EXTENDABLE: the buffer already guarantees it says something (see
    // `pendingThinking`), so there is nothing here to drop.
    settledThinking = thinkingEl;
    thinkingEl = null;
  }

  /** End the segment's thinking block for good (tool boundary, turn end, reset): nothing more may
   * extend it, so a later reasoning phase opens a block of its own after the tool call. */
  function clearThinking(): void {
    settleThinking();
    settledThinking = null;
    // Same rule as the bubble above: the text is the block's, and leaves with it.
    thinkingText = "";
  }

  /** Is this the block the next delta belongs to? A block that is being written must be at the LIVE
   * EDGE: nothing after it but NOTES, or the answer bubble it interrupted (the "Thought during this
   * answer" line, see `thinkingDelta` — one thought per segment, commit 280c155).
   *
   * A note is text the transcript shows but the host does not keep as a message of its own (the
   * Analyze banner): the answer keeps streaming in the SAME bubble across it. Everything else — a
   * nudge, a loop-guard notice, a steer bubble, a metrics badge, an error — is a history entry the
   * host already wrote, and the end-of-run refresh files the continuation in a block of its OWN,
   * BELOW it. So a block that is no longer at the edge is not this text's block: it is closed and
   * the delta opens a fresh one where the refresh will put it. Moving it there instead would show
   * one block for what the host keeps as two (the divergence 280c155 exists to prevent), and would
   * carry the text written BEFORE the boundary under it. */
  function atLiveEdge(node: HTMLElement | null): boolean {
    if (!node) return false;
    for (let next = node.nextElementSibling; next; next = next.nextElementSibling) {
      // The bubble this block interrupted is still the edge for IT ("Thought during this answer"),
      // but it is skipped over, not accepted: a badge BELOW the bubble is a turn end, and the
      // reasoning that comes after it belongs to the next turn, in a block of its own.
      if (next === resultEl) continue;
      if (!next.classList.contains("build-cta-static")) return false;
    }
    return true;
  }

  function text(chunk: string): void {
    // No `atLiveEdge` guard here, and the mutation run is what proved it: every boundary that can
    // be written after the bubble (a steer bubble, a badge, a nudge) closes the segment ITSELF, so
    // `resultEl` is already null when this line runs — the guard could not be entered, and
    // `clearAnswer()` is also what releases `rawText` (a new bubble that kept the old text would
    // repaint the finished answer on top of itself).
    // Accumulate ALWAYS, but only CREATE the bubble once the segment has
    // MEANINGFUL text: a whitespace-only chunk (e.g. a lone newline after a
    // thinking/tool phase) must not create an empty bubble.
    rawText += chunk;
    if (!rawText.trim()) return;
    // Thinking phase is over (the answer is streaming now): the thinking
    // block stops pulsing and settles, instead of animating until done.
    // ONLY once the answer is REAL: a padding chunk that may not create a bubble
    // must not be enough to settle the reasoning either — closing it there split ONE
    // thought into two blocks, the second completing the sentence of the first (the
    // reported defect: reason, a lone newline, reason again).
    // No `if (thinkingEl)` here: settling a block that was never opened is the
    // function's own first line, and a guard repeating it is a branch no test can
    // distinguish (the mutation run said so: `if (true)` survived).
    settleThinking();
    const el = ensureResult();
    if (el) {
      // `push` schedules a paint; the geometry net takes the end after that paint, once. A scroll
      // HERE would be one forced layout per delta, even when the coalescer never painted.
      answerMd.push(el, () => rawText);
    }
  }

  function thinkingDelta(chunk: string): void {
    // The open block is no longer at the live edge: a boundary was written after it (a nudge, a
    // loop-guard notice, a badge) and the host already saved that as one `thinking` segment. This
    // text is the NEXT segment — a block of its own, below, exactly as a tool call leaves it.
    if (thinkingEl && !atLiveEdge(thinkingEl)) {
      clearThinking();
    }
    if (!thinkingEl && settledThinking?.isConnected && atLiveEdge(settledThinking)) {
      // Reasoning RESUMED while the answer streams: extend the segment's own block (it is
      // still on screen, just above the bubble) instead of opening a second one that the
      // next repaint would fold away. The "must say something" rule still applies, or a
      // stray "." would re-pulse a settled block.
      pendingThinking += chunk;
      if (!hasMeaningfulThinking(pendingThinking)) return;
      thinkingEl = settledThinking;
      settledThinking = null;
      thinkingEl.classList.remove("settling"); // re-pulsing, not fading out
      thinkingEl.classList.add("streaming");
      phaseLockPulse(thinkingEl);
      // Reasoning resumed in the block that settled a moment ago ("Thought during this
      // answer"): it is the live section again, so Focus re-opens what it had folded.
      focus(thinkingEl);
      thinkingText += pendingThinking;
      pendingThinking = "";
    } else if (!thinkingEl) {
      // Buffer until the reasoning SAYS something (see pendingThinking): a lone "." must not
      // leave a section behind — neither now nor after a repaint (`appendLive` applies the
      // same rule, or the guard would only hold until the next repaint).
      pendingThinking += chunk;
      if (!hasMeaningfulThinking(pendingThinking)) return;
      const openingText = pendingThinking;
      pendingThinking = "";
      // A reasoning phase BEFORE the answer opens its own block (the common case:
      // reason, then answer) and the answer that follows gets its own bubble.
      // One that arrives DURING the answer is a different thing: closing the bubble
      // there cuts the sentence in two, and the continuation reads like a response
      // that lost its beginning (the model reasoned mid-sentence). So the answer
      // keeps ONE bubble and the reasoning becomes a collapsible line just ABOVE
      // it — where the model actually paused — with the text continuing below.
      // The bubble exists only while it holds text (`rawText` is blank otherwise), so what
      // decides is whether it is still the live edge: a boundary below it ends the sentence.
      const duringAnswer = atLiveEdge(resultEl);
      flush();
      if (duringAnswer) {
        thinkingEl = addThinking(openingText, resultEl, {
          label: icon("thinking", 13) + "Thought during this answer",
        });
        thinkingText = openingText;
        // NOTE: the bubble is NOT closed and `rawText` is NOT reset: the
        // next deltas repaint the SAME bubble with the whole answer.
      } else {
        thinkingEl = addThinking(openingText);
        thinkingText = openingText;
        clearAnswer();
      }
    } else {
      thinkingText += chunk;
    }
    const body = thinkingEl.querySelector(".thinking-body");
    // `push`/`paint` scrolls (see the answer path).
    if (body) thinkingMd.push(body, () => thinkingText);
  }

  /** The provisional "Compacting…" bubble (idempotent: one per transcript). */
  function ensureCompaction(): void {
    if (compactionEl) return;
    compactionEl = document.createElement("div");
    compactionEl.className = "working";
    compactionEl.textContent = "● Compacting…";
    // Same beat as the Working bar and the play key. This bubble is created mid-run,
    // so a plain CSS animation would start its cycle at zero and pulse OUT OF PHASE
    // with everything already on screen — the reported defect.
    phaseLockPulse(compactionEl);
    messages.appendChild(compactionEl);
  }

  function endCompaction(): HTMLDivElement | null {
    const el = compactionEl;
    compactionEl = null;
    return el;
  }

  function begin(): void {
    clearAnswer();
    clearThinking();
    pendingThinking = "";
    aborted = false;
    terminalShown = false;
    clearTools();
  }

  function reset(): void {
    terminalShown = false;
    // Close the surfaces BEFORE the coalescers are reset: closing is what commits the renders
    // still in flight (see `clearAnswer`/`settleThinking`), and `reset()` destroys
    // them. Reset first and every run end left the transcript one chunk short — the last of a
    // reasoning block, the last of an answer.
    clearAnswer();
    clearThinking();
    thinkingMd.reset();
    answerMd.reset();
    pendingThinking = "";
    hideWorking();
    aborted = false;
    clearTools();
    // The compaction bubble is DOM-only state pointing at a node that is about to be
    // thrown away: keeping it would make `compactStart` skip re-creating it, so the
    // bubble never came back after a tab switch.
    compactionEl = null;
  }

  function finish(): void {
    // When interrupted or an error bubble was already shown, never append a
    // stray "(empty response)" fallback for that case.
    if (!resultEl && !aborted && !terminalShown) {
      const el = document.createElement("div");
      el.className = "msg assistant";
      el.innerHTML = "<em>(empty response)</em>";
      messages.appendChild(el);
    }
    reset();
  }

  function appendLive(thinking: string, answer: string): void {
    // The SAME rule as the delta path: a repaint must not resurrect what a chunk was not allowed
    // to create (that is exactly how a lone "." came back at every switchView).
    if (thinking && hasMeaningfulThinking(thinking)) {
      thinkingText = thinking;
      thinkingEl = addThinking(thinking);
    }
    // Trimmed: a whitespace-only live answer is nothing to show, and painting it would leave an
    // empty bubble that no delta ever fills (the rebuilds are the only thing that would create it).
    if (answer.trim()) {
      rawText = answer;
      resultEl = document.createElement("div");
      resultEl.className = "msg assistant streaming";
      phaseLockPulse(resultEl);
      resultEl.innerHTML = render(answer);
      messages.appendChild(resultEl);
    }
  }

  return {
    answer: () => resultEl,
    thinking: () => thinkingEl,
    atLiveEdge,
    text,
    thinkingDelta,
    flush,
    clearThinking,
    clearAnswer,
    begin,
    finish,
    reset,
    // `aborted` is what keeps the fallback away (`finish`), and `reset` clears it with the run.
    abort: () => {
      aborted = true;
      hideWorking();
    },
    terminal: () => {
      terminalShown = true;
    },
    showWorking,
    ensureWorking,
    hideWorking,
    setPhase,
    ensureCompaction,
    endCompaction,
    markOptimistic: (el) => {
      optimisticEl = el;
    },
    takeOptimistic: () => {
      const el = optimisticEl;
      optimisticEl = null;
      return el;
    },
    takeHistoryIndex: () => historyLength++,
    noteHistory: (length) => {
      historyLength = length;
    },
    pendingChanged: (ids) => {
      const changed = pendingSnapshot !== null && ids !== pendingSnapshot;
      pendingSnapshot = ids;
      return changed;
    },
    appendLive,
  };
}
