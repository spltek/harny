/**
 * What the HOST says about the RUN ON SCREEN: the deltas being streamed, the tool calls in flight,
 * the notices a turn may carry (a loop guard, a harness nudge, a compaction) and the four ways it
 * can end (`done`, `interrupted`, `denied`, `error`).
 *
 * Every one of them is answered by a module that already owns the reacting state — the turn
 * (`live-turn.ts`), the tool bubbles in flight (`pending-tools.ts`), the transcript renderer
 * (`transcript-render.ts`), the bubble builders (`bubbles.ts`) — so this file owns NOTHING: it is
 * the table that says which of them a message type belongs to, in the order a turn happens.
 *
 * The turn's END is the panel's own knowledge (`ui.endTurn` releases the session and stops the
 * clock; `ui.focusPrompt` puts the caret back), and the footer's change is the one gesture that
 * moves the reader (`ui.goLive`): both are the panel's, not a module's.
 */
import { escapeHtml } from "./bubble-chrome";
import type { LiveTurn } from "./live-turn";
import type { PendingTools } from "./pending-tools";
import type { TranscriptRender } from "./transcript-render";
import type { Follow } from "./follow";
import type { PendingSection, PendingViewItem } from "./pending-section";
import type { Policy } from "./policy";
import type { SubAgentStreamEvent } from "./subagent-bubbles";
import type { ViewAttachment } from "./state";
import type { MessageMeta } from "../../core/history/types";
import type { HostHandler } from "./host-router";

export interface StreamMessagesDeps {
  /** The turn streaming on screen. */
  turn: LiveTurn;
  /** The tool bubbles still waiting for their result. */
  pendingTools: PendingTools;
  /** The one thing in a compaction that is not the turn: the note under the summary. */
  transcript: Pick<TranscriptRender, "thinking">;
  /** The bubbles a turn appends to the transcript. */
  bubbles: {
    addMessage(role: string, content: string, attachments?: ViewAttachment[], images?: string[]): HTMLDivElement;
    addHarnessMessage(content: string): HTMLDivElement;
    addCompactedHint(): void;
    addSwitchToBuildBanner(reason: "preview" | "blocked"): void;
    appendTurnBadge(meta: MessageMeta | undefined): void;
  };
  /** The reader's position, for the one message that both removes a bubble and appends one. */
  follow: Pick<Follow, "syncLedger">;
  /** The queue/steer footer. */
  pending: PendingSection;
  /** The two pills, repainted from the policies the run says it is enforcing. */
  policy: Pick<Policy, "applyRunPolicy">;
  /** What the panel knows about a turn ending. */
  ui: { endTurn(): void; focusPrompt(): void; goLive(): void };
}

export function createStreamMessages(deps: StreamMessagesDeps): {
  handlers: Record<string, HostHandler>;
} {
  const { turn, pendingTools, transcript, bubbles, follow, pending, policy, ui } = deps;

  const handlers: Record<string, HostHandler> = {
    // ── The stream itself ──
    textDelta(msg) {
      // Ignore empty chunks (some providers emit a trailing/leading empty
      // content delta).
      if (!msg.content) return;
      // The segment's own bookkeeping — when a bubble exists, when the reasoning settles, what the
      // coalescer paints — is in `live-turn.ts` (`text`).
      turn.text(msg.content);
    },
    thinkingDelta(msg) {
      // Empty thinking chunks must not create an empty thinking block.
      if (!msg.content) return;
      // Which block this chunk belongs to (the buffer, the settled block it may resume, the
      // "Thought during this answer" line) is in `live-turn.ts` (`thinkingDelta`).
      turn.thinkingDelta(msg.content);
    },
    turnMeta(msg) {
      // A turn just ended: append its REAL metrics badge at the end of the
      // transcript (no re-render). Nothing is closed here on purpose: the badge
      // belongs AFTER this turn's answer, and closing the segment would leave
      // the answer bubble empty for `finish` (a stray "(empty response)").
      // The next delta closes the segment itself, through `atLiveEdge`.
      bubbles.appendTurnBadge(msg.meta);
    },
    // ── The calls in flight ──
    toolCall(msg) {
      pendingTools.open(msg as { id: string; name: string; arguments: unknown });
    },
    subagentStart(msg) {
      pendingTools.started(msg.toolCallId);
    },
    subagentEvent(msg) {
      // Nested live streaming from inside the running sub-agent.
      pendingTools.event(msg.toolCallId, msg.event as SubAgentStreamEvent);
    },
    toolResult(msg) {
      pendingTools.result(msg as { toolCallId: string; output: unknown; isError?: boolean });
    },
    // ── Notices: the run continues, the transcript gains a line ──
    compactStart() {
      // Animated in-chat bubble while the LLM-backed compaction is running.
      turn.ensureCompaction();
    },
    compactDone(msg) {
      const compaction = turn.endCompaction();
      if (compaction) {
        if (msg.ok) {
          // Should not normally happen (a real compaction wiped this bubble with the
          // rebuild), but if it does, keep it truthful.
          transcript.thinking("🧹 Conversation compacted.", "The summary now opens the context window.", compaction);
        } else {
          // Nothing was moved: the provisional bubble must not claim it was.
          compaction.remove();
        }
      }
      // A real compaction leaves its card at the HEAD of the window (see addCompactedHint).
      if (msg.ok) bubbles.addCompactedHint();
    },
    previewReady(msg) {
      // Analyze prepared changes that are not applied: prominent CTA. It is a NOTE, not a
      // segment: the answer keeps streaming in the same bubble across it (`atLiveEdge`).
      // `reason: "blocked"` is the same note for the case where nothing could be prepared
      // because the mode refused the work.
      bubbles.addSwitchToBuildBanner(msg.reason === "blocked" ? "blocked" : "preview");
    },
    runPolicy(msg) {
      // The policies the RUN is enforcing changed (a turn boundary took the switch, or the run
      // just started): repaint the pill from them — this is what keeps it from claiming a mode
      // the current turn does not enforce, and what clears the pending mark when the click lands.
      policy.applyRunPolicy({ streaming: true, runMode: msg.mode, runParallel: msg.parallel });
    },
    loopIntervention(msg) {
      // The loop guard broke a degenerate loop and the run CONTINUES: settle the
      // interrupted segment and show an amber notice (not a red error).
      turn.flush();
      turn.clearAnswer();
      const el = bubbles.addMessage("assistant", `🔁 **Loop guard** [${msg.loopType}] — ${msg.message}`);
      el.classList.add("loop");
    },
    harnessNudge(msg) {
      // A corrective HARNESS prompt: show the light-blue "Nudge" bubble LIVE
      // (not only on the end-of-run refresh, which an error stop skips).
      turn.flush();
      turn.clearAnswer();
      bubbles.addHarnessMessage(String(msg.content || ""));
    },
    // ── The user's own words, delivered by the host ──
    userMessage(msg) {
      // A QUEUED message just started running. The view never appended its bubble
      // when it was typed (it waited in the pending footer) and the host owns
      // that list, so the host tells the view to show it now. No cut key here:
      // the end-of-run refresh rebuilds the transcript and attaches it.
      bubbles.addMessage("user", String(msg.content || ""), msg.attachments, msg.images);
    },
    steerApplied(msg) {
      // The soft-steer message reached a turn boundary: show it as a real user
      // bubble now (the end-of-run refresh rebuilds the transcript anyway).
      // The attachments ride along: without them the files reached the model but
      // the bubble showed the text only.
      const el = bubbles.addMessage("user", String(msg.content || ""), msg.attachments, msg.images);
      el.classList.add("steer-msg");
    },
    pending(msg) {
      const items = (msg.items as PendingViewItem[]) || [];
      pending.render(items);
      // A CHANGE in the footer — one added, one cancelled, one converted — is the user
      // acting on the run in progress: go back to the live edge and into the prompt. The
      // FIRST render only primes the baseline: on reload the host re-pushes the list, and
      // following the footer there would fight the restored reading position.
      const ids = items.map((i) => `${i.id}:${i.mode}`).join("|");
      if (turn.pendingChanged(ids)) ui.goLive();
    },
    // ── The four ways a turn ends ──
    done() {
      turn.flush();
      turn.finish();
      ui.endTurn();
      ui.focusPrompt();
    },
    interrupted() {
      // User cancelled the run: keep any partial output, stop the working
      // state and append a red bubble. State resets when `done` arrives.
      turn.flush();
      turn.abort();
      const stopEl = bubbles.addMessage("assistant", "❌ ⏹ Processing interrupted.");
      stopEl.classList.add("error");
      // The turn closes on the STOP line, not before it: `endTurn` takes the end, and a line written
      // after the clock has stopped grows a box nobody is allowed to follow any more.
      ui.endTurn();
      ui.focusPrompt();
    },
    denied(msg) {
      // The host said NO to something the panel had already painted optimistically (the user
      // bubble and its "Working…" bar). Undo the paint, then say why in the TRANSCRIPT — the
      // surface the user is looking at — instead of a dialog on top of it.
      //
      // The undo belongs to THAT paint and happens only when there is one — and only for a refused
      // SEND. A refusal of something else (a mode the host will not store) arrives while a run may
      // be LIVE — the mode is free to click in a run without Parallel — and the marker still holds
      // the prompt that run was started with: taking THAT back would delete a message the model is
      // answering right now, and tearing the streaming state down would kill a working bar that is
      // honestly working.
      const taken = msg.action === "send" ? turn.takeOptimistic() : null;
      const live = taken !== null;
      if (taken) {
        turn.reset(); // …and the reset puts the Working bar out with the rest of the run
        taken.remove();
        follow.syncLedger(); // the bubble left ABOVE and the reason lands below — not a hand
        // The run never started: no "(empty response)" fallback if a `done` follows.
        turn.terminal();
      }
      const whyEl = bubbles.addMessage("assistant", "❌ " + (msg.reason || "The action was refused."));
      whyEl.classList.add("error");
      // The turn closes on the REASON, not before it (see `endTurn`): a line written after the clock
      // has stopped is a line nobody is allowed to follow.
      if (live) ui.endTurn();
      ui.focusPrompt();
    },
    error(msg) {
      turn.flush();
      turn.hideWorking();
      const answerEl = turn.answer();
      if (answerEl) {
        answerEl.classList.add("error");
        answerEl.innerHTML = "<strong>" + escapeHtml(msg.error) + "</strong>";
      } else {
        // Always surface an error: dropping it when no bubble was open made
        // the run look like it silently stopped.
        const errEl = bubbles.addMessage("assistant", "❌ " + (msg.error || "error"));
        errEl.classList.add("error");
      }
      // The turn closes on the ERROR, not before it (see `endTurn`).
      ui.endTurn();
      turn.reset();
      // An error already produced a visible terminal bubble: suppress the
      // "(empty response)" fallback when `done` follows (it always does).
      turn.terminal();
      ui.focusPrompt();
    },
  };

  return { handlers };
}
