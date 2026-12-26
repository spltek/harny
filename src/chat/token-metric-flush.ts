/**
 * Coalescing window for the context-token METRIC write. Generous on purpose: the value is
 * recomputed by the next turn, so a lost tail is worth nothing, while one transaction per turn
 * per session is a real cost on the single host thread.
 */
export const CONTEXT_TOKENS_FLUSH_MS = 400;

export interface TokenMetricFlushDeps {
  /** The live runtime of a session, or undefined once it is closed or gone. */
  runtime(id: string): { contextTokens?: number } | undefined;
  /** Write one session's metric into the store. */
  save(id: string, tokens: number): void;
  /** A metric must never take a run down with it: failures land here instead. */
  log(message: string, error: unknown): void;
}

/**
 * The context-token METRIC, written coalesced.
 *
 * It used to be one `saveSettings` — a synchronous, single-threaded SQLite transaction (upsert +
 * a count query) — on EVERY usage report, i.e. every turn of every session. With ten sessions
 * streaming that is ten transactions per turn for a number that is (a) recomputed from scratch by
 * the next turn and (b) read by the UI from MEMORY (`rt.contextTokens`), never from the DB. So the
 * writes bought nothing and cost the host thread the thing it has least of.
 *
 * Coalesced, not dropped: the last value lands when the debounce fires, and IMMEDIATELY when the
 * run ends or the session is closed (a closed session would otherwise lose it, since the runtime
 * it is read from is gone right after).
 */
export class TokenMetricFlush {
  private readonly pending = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly deps: TokenMetricFlushDeps) {}

  /** The metric of one session changed: remember to write it, starting the window if idle. */
  note(id: string): void {
    this.pending.add(id);
    if (this.timer !== undefined) return;
    this.timer = setTimeout(() => this.flush(), CONTEXT_TOKENS_FLUSH_MS);
    this.timer.unref?.();
  }

  /** Write every pending metric NOW (run end, tab close, dispose, or the debounce firing). */
  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const ids = [...this.pending];
    this.pending.clear();
    for (const id of ids) {
      const rt = this.deps.runtime(id);
      if (!rt || typeof rt.contextTokens !== "number") continue;
      try {
        this.deps.save(id, rt.contextTokens);
      } catch (e) {
        // A metric must never take a run down with it.
        this.deps.log("could not persist the token metric:", e);
      }
    }
  }
}
