/**
 * The tool bubbles still IN FLIGHT: the map a call's id is registered in the moment its bubble is
 * born (a live `toolCall`, or a replay after a rebuild) and dropped from when its result lands.
 *
 * The module OWNS that map and the two things read off it: which bubble a live sub-agent event
 * names, and the name of the most recent call that has NOT finished yet (the working bar's phase).
 * It also owns the REPLAY of a host projection — the same builders the live events use, so a
 * replayed bubble is indistinguishable from one that never left the page and the events still to
 * come keep updating it.
 *
 * The panel keeps the wiring: it decides WHEN a call opens, receives its result, a replay runs.
 */
import { renderMarkdown } from "./markdown";
import type { SessionLiveProjection } from "../session-live-state";
import type { SubAgentStatus, SubAgentStreamEvent } from "./subagent-bubbles";

export interface PendingToolsDeps {
  /** The tool bubble of a call (its pending shape). */
  transcript: { toolCall(name: string, args: unknown): HTMLDivElement };
  /** The `Delegate` bubble: a sub-agent is not a tool line, it is a bubble of its own. */
  subAgents: {
    add(args: unknown): HTMLDivElement;
    setStatus(el: HTMLElement, status: SubAgentStatus): void;
    onEvent(el: HTMLElement, event: SubAgentStreamEvent): void;
    flush(scope: Element): void;
  };
  /** The Output section of an ordinary tool bubble. */
  toolOutput: { renderToolOutput(out: HTMLPreElement, text: string): void };
  /** The working bar's phase follows the call that is running. */
  turn: { flush(): void; setPhase(toolName?: string): void; clearThinking(): void; clearAnswer(): void };
  /** Focus opens the bubble the agent works in right now. */
  focus: { on(el: HTMLElement | null): void; onLive(): void };
}

export interface PendingTools {
  /** Every bubble still waiting for its result. */
  values(): IterableIterator<HTMLDivElement>;
  /** Drop the bookkeeping: the turn is being torn down. */
  clear(): void;
  /** A call started: build its bubble, register it, say so on the bar. */
  open(msg: { id: string; name: string; arguments: unknown }): void;
  /** The delegate left the queue and is running now (concurrency cap made visible). */
  started(toolCallId: string): void;
  /** Nested live streaming from inside the running sub-agent. */
  event(toolCallId: string, event: SubAgentStreamEvent): void;
  /** A call is over: paint what it produced and hand the bar to the next one. */
  result(msg: { toolCallId: string; output: unknown; isError?: boolean }): void;
  /** Rebuild the in-flight turn's bubbles from the host's projection. */
  replay(lt: SessionLiveProjection | undefined): void;
}

export function createPendingTools(deps: PendingToolsDeps): PendingTools {
  const { transcript, subAgents, toolOutput, turn, focus } = deps;
  /** The live tool bubbles by call id. */
  const pending = new Map<string, HTMLDivElement>();

  /** The tool of the most recent call that has NOT finished yet, if any. */
  function running(): string | undefined {
    const calls = [...pending.values()];
    return calls[calls.length - 1]?.dataset.tool;
  }

  function open(msg: { id: string; name: string; arguments: unknown }): void {
    // A tool phase ends the current answer segment: commit pending renders
    // and close the bubble — later text becomes a NEW blue bubble.
    turn.flush();
    // Sub-agents get their own visible bubble (goal + status + resources).
    // A Delegate call is always a SUB-AGENT bubble. The host hides the tool
    // when Parallel is OFF, so gating the UI on the (async) Parallel state
    // only caused a race that rendered it as a plain tool.
    const toolEl =
      msg.name === "Delegate" ? subAgents.add(msg.arguments) : transcript.toolCall(msg.name, msg.arguments);
    pending.set(msg.id, toolEl);
    toolEl.dataset.toolCallId = msg.id;
    // Focus: this bubble is where the agent works now, so it opens and the previous one folds
    // (one step late, so a tool's output is still readable when it lands). No name test here:
    // a sub-agent bubble is excluded inside `focusTargetOf`, in one place instead of two.
    focus.on(toolEl);
    turn.setPhase(msg.name);
    turn.clearThinking();
    turn.clearAnswer();
  }

  function started(toolCallId: string): void {
    // Concurrency cap made visible: queued bubbles flip to running only when they actually start.
    const el = pending.get(toolCallId);
    if (el) subAgents.setStatus(el, "running");
  }

  function event(toolCallId: string, ev: SubAgentStreamEvent): void {
    const el = pending.get(toolCallId);
    if (el) subAgents.onEvent(el, ev);
  }

  function result(msg: { toolCallId: string; output: unknown; isError?: boolean }): void {
    const el = pending.get(msg.toolCallId);
    // The call is over whatever became of its bubble: the map decides which tool the bar names,
    // so an id with no element (a rebuild raced it) must not stay "pending" for ever.
    pending.delete(msg.toolCallId);
    if (el) {
      el.classList.remove("tool-call-pending");
      const isSubAgent = el.classList.contains("subagent");
      if (isSubAgent) {
        const out = String(msg.output);
        subAgents.setStatus(
          el,
          !msg.isError ? "done" : /aborted/i.test(out) || /interrupted/i.test(out) ? "aborted" : "failed",
        );
      }
      // The nested live log ends here: paint its buffered chunk BEFORE the
      // final report lands below it.
      if (isSubAgent) subAgents.flush(el);
      const resultEl = el.querySelector(".tool-result");
      if (resultEl) {
        // A sub-agent report is Markdown (its own answer); ordinary tool
        // output stays the plain/diff-aware renderer.
        if (isSubAgent) resultEl.innerHTML = renderMarkdown(String(msg.output).slice(0, 12000));
        else toolOutput.renderToolOutput(resultEl as HTMLPreElement, String(msg.output).slice(0, 12000));
        resultEl.classList.toggle("tool-result-error", !!msg.isError);
      }
    }
    // Another call may still be running (Parallel, or a sub-agent's tools): the bar keeps a name
    // until the LAST one lands, then goes back to plain "Working…".
    turn.setPhase(running());
  }

  function replay(lt: SessionLiveProjection | undefined): void {
    if (!lt) return;
    for (const tc of lt.toolCalls ?? []) {
      const el = tc.name === "Delegate" ? subAgents.add(tc.args) : transcript.toolCall(tc.name, tc.args);
      el.dataset.toolCallId = tc.id;
      // Kept registered: the run continues, so the next live event for this call
      // must land HERE (otherwise it would be dropped — no bubble to paint).
      pending.set(tc.id, el);
      if (tc.abortRequested && !tc.done) {
        // The user already pressed ⏹ on this sub-agent before the rebuild: keep the
        // button pending instead of resurrecting it as clickable.
        el.dataset.aborting = "1";
        const abortBtn = el.querySelector(".subagent-abort") as HTMLButtonElement | null;
        if (abortBtn) {
          abortBtn.disabled = true;
          abortBtn.classList.add("pending");
        }
      }
      if (tc.done) {
        el.classList.remove("tool-call-pending");
        const out = el.querySelector(".tool-result") as HTMLElement | null;
        const text = String(tc.output ?? "");
        if (out) {
          if (tc.name === "Delegate") {
            out.innerHTML = renderMarkdown(text.slice(0, 12000));
            subAgents.setStatus(
              el,
              /aborted|interrupted/i.test(text) ? "aborted" : tc.isError || / failed:/.test(text) ? "failed" : "done",
            );
          } else {
            toolOutput.renderToolOutput(out as HTMLPreElement, text.slice(0, 12000));
            out.classList.toggle("tool-result-error", tc.isError);
          }
        }
      } else {
        // The in-flight call is the run's current phase: say so on the bar.
        turn.setPhase(tc.name);
      }
    }
    // Then the nested logs, through the SAME handler the live events use
    // (markdown coalescing, tool lines, terminal states included).
    for (const [parentId, sa] of Object.entries(lt.subAgents ?? {})) {
      const el = pending.get(parentId);
      if (!el) continue;
      for (const ev of sa.events) subAgents.onEvent(el, ev);
      // Paint the replayed log NOW: the markdown coalescer would otherwise wait a
      // frame, and a rebuild must show what the bubble already contained.
      subAgents.flush(el);
      subAgents.setStatus(el, sa.status);
    }
    // A rebuild is not an ACTIVATION, so nothing opens on its own here — but a run that CONTINUES
    // must not be left with nothing on screen: Focus re-opens the tool it is still inside. Only
    // that one: the calls already done are the transcript's business, not the mode's.
    focus.onLive();
  }

  return { values: () => pending.values(), clear: () => pending.clear(), open, started, event, result, replay };
}
