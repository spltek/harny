import { contextOverSendNote, overContext, type ContextOverFacts } from "./context-over-notes";
import type { SessionRuntime } from "./session-registry";

/**
 * The two automatic compaction gates around a turn, and the ONE refusal that follows from them.
 *
 * Before every turn the fill against the thresholds decides — the same routine as the manual
 * Compact button. A session ALREADY past what its context can read is not refused there: it is the
 * case this check exists for, and the compaction is the way out. Both compactions are best-effort:
 * a summarizer that errors (network) must not take the request with it, so the failure is logged
 * and the turn goes on.
 *
 * What follows the BEFORE gate is the only refusal: if the window still cannot hold the request
 * (nothing was left to summarize, the span is bigger than the model reads, no compactor
 * configured) the provider would refuse it, so the turn cannot go out at all. The refusal is TYPED
 * and carries the same `usableContext` numbers the bar and the threshold use — the bar and the
 * refusal cannot disagree — and the panel takes its paint back.
 */

/** What the automatic gates ask the panel. Six, and every one of them is a question. */
export interface AutoCompactDeps {
  /** Would this turn cross the auto-compaction threshold? */
  needed: (rt: SessionRuntime) => boolean;
  /** Is a summary already running for this session? (One at a time.) */
  running: (sessionId: string) => boolean;
  /** Compact and repaint. */
  compact: (rt: SessionRuntime) => Promise<void>;
  /** The guard's facts for the request about to go out; `undefined` = no usage recorded yet. */
  facts: (rt: SessionRuntime) => ContextOverFacts | undefined;
  /** Tell the panel that a send was refused, with the note naming the numbers. */
  deny: (note: string) => void;
  log: (message: string, error: unknown) => void;
}

/**
 * Before the turn: compact when the threshold says so, then answer whether the request can still
 * go out. `false` = it was refused and the panel has been told why.
 */
export async function compactBeforeRun(deps: AutoCompactDeps, rt: SessionRuntime): Promise<boolean> {
  if (deps.needed(rt) && !deps.running(rt.sessionId)) {
    try {
      await deps.compact(rt);
    } catch (e: unknown) {
      deps.log(
        "auto-compaction failed; continuing with the request:",
        e instanceof Error && e.message !== "" ? e.message : String(e),
      );
    }
  }
  const facts = deps.facts(rt);
  if (!facts || !overContext(facts)) return true;
  deps.deny(contextOverSendNote(facts));
  return false;
}

/** After the final answer: evaluate the CURRENT fill and compact when it says so. */
export async function compactAfterRun(deps: AutoCompactDeps, rt: SessionRuntime): Promise<void> {
  if (!deps.needed(rt) || deps.running(rt.sessionId)) return;
  try {
    await deps.compact(rt);
  } catch (e: unknown) {
    deps.log("post-response auto-compaction failed:", e instanceof Error && e.message !== "" ? e.message : String(e));
  }
}
