/**
 * "A turn is when a row stops moving."
 *
 * The sessions list paints each row's dates (`createdAt`/`updatedAt`), and the store notifies one
 * write per history write (see `SessionRegistry.observeHistoryWrites`). A streaming turn writes
 * MANY times, and the list renders dates as `dd/mm hh:mm`: a value that moves inside the same
 * minute changes nothing on screen. So the patches are COALESCED here instead of crossing the
 * webview per write — `note()` remembers the newest dates per session id and arms a CEILING.
 *
 * They normally leave when the TURN ENDS (`flush()`, called from `onRunFinished` for every session
 * that ends a turn, background tabs included: their rows are on the same list, and the write
 * already happened). The ceiling is the fallback for a turn that does not end soon (a long stream,
 * an abort nobody reported): past it, whatever is pending goes out anyway. One minute is the
 * display's own granularity — anything finer is a message that cannot change a character.
 *
 * A full list supersedes the patches it already carries: `drop()` is what keeps "one patch per
 * turn" true even when the turn ends with a tab switch (see `postSwitchView`).
 */

export const SESSION_META_CEILING_MS = 60_000;

/** The dates of ONE session row: what the list shows and what a history write moves. */
export interface SessionMetaPatch {
  id: string;
  createdAt: number;
  updatedAt: number;
}

/** What the patches need from the panel. */
export interface SessionMetaPatchesDeps {
  /** Where a patch goes, or undefined while no page is on screen (nothing to patch). */
  target(): { postMessage(message: unknown): void } | undefined;
}

export class SessionMetaPatches {
  private readonly pending = new Map<string, SessionMetaPatch>();
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly deps: SessionMetaPatchesDeps) {}

  /** Remember a row's newest dates. The newest write per id wins; the ceiling is armed once. */
  note(summary: SessionMetaPatch): void {
    this.pending.set(summary.id, { id: summary.id, createdAt: summary.createdAt, updatedAt: summary.updatedAt });
    if (this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, SESSION_META_CEILING_MS);
    // Never keep the host alive for a patch that may never be worth sending.
    this.timer.unref?.();
  }

  /** Publish the row patches accumulated so far, NOW (turn end, or the ceiling firing). */
  flush(): void {
    this.disarm();
    if (this.pending.size === 0) return;
    const meta = [...this.pending.values()];
    this.pending.clear();
    // No page: nothing on screen to patch (the write itself already happened).
    this.deps.target()?.postMessage({ type: "sessionMeta", meta });
  }

  /** A FULL list is about to go out and carries every date it knows: the patches would be a
   *  second message for the same pixels. Also the right call on dispose — nobody is listening. */
  drop(): void {
    this.disarm();
    this.pending.clear();
  }

  private disarm(): void {
    if (this.timer === undefined) return;
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}
