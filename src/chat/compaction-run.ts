import type { SessionRuntime } from "./session-registry";

/**
 * ONE compaction run, from the first byte to the last: the meter, the controller the Stop button
 * reaches, and the repaint that must survive a tab switch.
 *
 * Three decisions live here and nowhere else:
 *   - a STOP is not a failure (an aborted summary is simply a session that stays as it was);
 *     anything else that escapes `perform` is a failed WRITE and is logged, because the user must
 *     not see a silent "compacted" bubble;
 *   - "is this the session on screen" is asked BEFORE the await and READ AGAIN after it: a summary
 *     is a model call and outlives a tab switch, and the captured value painted this session's
 *     transcript into whatever tab the user had moved to;
 *   - the WORKING status belongs to the RUN, so it is cleared only when nothing is streaming — a run
 *     that started while this was summarizing keeps its indicator.
 */

/** What a compaction run needs from the panel. Seven, all questions or posts. */
export interface CompactionRunDeps {
  /** Compact the history (`CompactionService.performCompaction`): true = it was rewritten. */
  perform: (rt: SessionRuntime, signal: AbortSignal) => Promise<boolean>;
  /** Is this runtime the session on screen? Asked before the await and again after it. */
  isActive: (rt: SessionRuntime) => boolean;
  /** Post a message to the panel (a caller without a view makes this a no-op). */
  post: (message: unknown) => void;
  /** Repaint the transcript the compaction just rewrote. */
  refreshTranscript: (rt: SessionRuntime) => void;
  /** A lightweight config push for the numbers — no HTML rebuild. */
  configPush: () => void;
  /** Hand a message PARKED while the summary ran back to the engine. */
  resume: (rt: SessionRuntime) => Promise<void>;
  log: (message: string, error: unknown) => void;
}

export class CompactionRuns {
  /** One controller per summarizing session: what the Stop button aborts. */
  private readonly aborts = new Map<string, AbortController>();

  constructor(private readonly deps: CompactionRunDeps) {}

  /** Abort the summary running for this session; `false` = nothing was running. */
  cancel(sessionId: string): boolean {
    const ctrl = this.aborts.get(sessionId);
    if (!ctrl) return false;
    ctrl.abort();
    return true;
  }

  /**
   * Compact the session on screen (or any runtime it is handed), then repaint. A caller's signal
   * (a run being stopped) is forwarded to this run's own controller.
   */
  async run(rt: SessionRuntime, signal?: AbortSignal): Promise<void> {
    rt.engine.beginCompaction();
    const isActive = this.deps.isActive(rt);
    if (isActive) {
      this.deps.post({ type: "compactStart", sessionId: rt.sessionId });
      this.deps.post({ type: "status", active: true, message: "Compacting…" });
    }
    // Stop has to reach a compaction too. Since `working` includes it, the panel shows the Stop
    // button while a summary runs, and that button must do what it says: `abort` cancels the
    // summarizer's request through this controller (the rewrite/save paths are synchronous, so an
    // abort can never land mid-write).
    const own = new AbortController();
    if (signal) {
      if (signal.aborted) own.abort();
      else signal.addEventListener("abort", () => own.abort(), { once: true });
    }
    this.aborts.set(rt.sessionId, own);
    let compacted = false;
    try {
      compacted = await this.deps.perform(rt, own.signal);
    } catch (e: unknown) {
      // A Stop is not a failure to report — the session is simply not compacted. Anything else is
      // logged: `performCompaction` reports its own failures and leaves the window where it was, so
      // reaching here means the WRITE failed (busy store, no disk).
      if (!own.signal.aborted) {
        this.deps.log("compaction failed; nothing was rewritten:", e instanceof Error ? e.message : String(e));
      }
    } finally {
      this.aborts.delete(rt.sessionId);
      rt.engine.endCompaction();
      // RE-READ, never the value captured before the await: see the header.
      if (this.deps.isActive(rt)) {
        // Re-render the transcript so the SYNTHETIC user prompt (orange) + assistant response that
        // replaced the summarized span are visible.
        this.deps.refreshTranscript(rt);
        this.deps.post({ type: "compactDone", ok: compacted, sessionId: rt.sessionId });
        if (!rt.agent.streaming) this.deps.post({ type: "status", active: false });
      }
    }
    // Update the metrics immediately via a lightweight config push (no full HTML rebuild, so the
    // user's input/scroll are preserved).
    if (this.deps.isActive(rt)) this.deps.configPush();
    // A message typed while the summary ran was PARKED (see SessionEngine.working): deliver it now.
    // Inside a send this is a no-op — that run drains its own queue at the end.
    await this.deps.resume(rt);
  }
}
