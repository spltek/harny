import type { DbVacuumResult, DbVacuumStats, PendingMaintenance } from "../core/sessions/types";

/**
 * The DATABASE COMPACTION policy of the panel: the two VS Code settings, when to SUGGEST a
 * VACUUM, the confirm modal, and the "a bocce ferme" run the user asked for.
 *
 * A VACUUM is synchronous: it freezes the extension host while it copies the file. Everything
 * here exists to never let that happen over a live turn.
 */

/** Delay of the one-shot startup check: time for the page to be up. */
export const STARTUP_VACUUM_DELAY_MS = 3000;

/** How long a user-requested run waits for the sessions to go idle before giving up. */
export const VACUUM_WAIT_MS = 5 * 60_000;

/** Re-check interval of the wait loop. */
const POLL_MS = 1000;

export interface DbVacuumSettings {
  get(key: string): unknown;
  update(key: string, value: number, global: boolean): PromiseLike<void>;
}

export interface DbVacuumStore {
  /** What the store OWES: a pass refused because another connection was reading,
   *  the copy of pages a VACUUM already rebuilt into the `-wal`, or a request the
   *  user made that found the panel too busy to run it. */
  pending(): PendingMaintenance;
  stats(): DbVacuumStats;
  /** Pay the debt now (or return undefined when nothing can be paid yet). */
  settle(): DbVacuumResult | undefined;
  /** Run it: synchronous, freezes the loop. */
  maintain(): DbVacuumResult;
  /** Queue the request for the next quiet moment: it outlives this host. */
  queue(): void;
}

export interface DbVacuumDeps {
  /** `workspace.getConfiguration("harny")`, read on EVERY use: the user can change a
   *  setting while the panel is open and the modal must not keep a stale threshold. */
  settings(): DbVacuumSettings;
  /** Would a synchronous VACUUM freeze something live (a stream, a drain)? */
  busy(): boolean;
  /** Is there a panel to ask? No webview, no modal. */
  panel(): boolean;
  /** Open the SHARED confirm modal (auto suggestion OR the All-Sessions button). */
  ask(req: { kind: "dbVacuum"; stats: DbVacuumStats; threshold: number; minFreeMB: number }): Promise<unknown>;
  post(message: unknown): void;
  store: DbVacuumStore;
  /** How long `run` waits for the sessions to go idle (defaults to VACUUM_WAIT_MS). */
  waitMs?: number;
}

export class DbVacuum {
  /** A prompt is already up: never stack a second one. */
  private promptOpen = false;
  private startupTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly deps: DbVacuumDeps) {}

  /** Suggested-compaction threshold (free-page %), from the VS Code setting. */
  thresholdPercent(): number {
    const v = this.numberSetting("dbVacuumThresholdPercent", 20);
    return Math.min(100, Math.max(1, Math.round(v)));
  }

  /** Minimum RECLAIMABLE megabytes below which we never SUGGEST compaction. */
  minFreeMB(): number {
    return Math.max(0, Math.round(this.numberSetting("dbVacuumMinFreeMB", 128)));
  }

  /**
   * A numeric setting, or the fallback when it is missing or garbage. The value is COERCED
   * and type-checked: settings.json is user-edited text, so a `"40"` is not a 40.
   */
  private numberSetting(key: string, fallback: number): number {
    const raw = this.deps.settings().get(key);
    const n = Number(raw);
    return typeof raw === "number" && Number.isFinite(n) ? n : fallback;
  }

  /** The one-shot startup check: armed once the page is up, cleared on dispose. */
  armStartup(): void {
    this.startupTimer = setTimeout(() => {
      this.startupTimer = undefined;
      void this.suggest();
    }, STARTUP_VACUUM_DELAY_MS);
    this.startupTimer.unref?.();
  }

  /**
   * After a ✂ cut / session delete / rewind (and once at startup): SUGGEST compaction when
   * the DB has too many free pages. The check is O(1) (header only); nothing is shown below
   * the threshold. Skipped while a prompt is already up.
   */
  async suggest(): Promise<void> {
    // Before deciding anything: pay what a previous compaction left owing. The request is
    // the user's, only the moment was ours to choose, so it is honoured here instead of
    // asking for a second click.
    this.settlePending();
    if (this.promptOpen || !this.deps.panel()) return;
    const stats = this.deps.store.stats();
    if (stats.pageCount === 0) return;
    if (stats.ratio * 100 < this.thresholdPercent()) return;
    // Never nag for a few hundred KB: only suggest when it reclaims REAL space.
    if (stats.bytesFree < this.minFreeMB() * 1024 * 1024) return;
    await this.open(stats);
  }

  /** Open the SHARED vacuum modal (auto suggestion OR the All-Sessions button). */
  async open(stats: DbVacuumStats): Promise<void> {
    if (this.promptOpen) return;
    this.promptOpen = true;
    try {
      await this.deps.ask({
        kind: "dbVacuum",
        stats,
        threshold: this.thresholdPercent(),
        minFreeMB: this.minFreeMB(),
      });
    } finally {
      this.promptOpen = false;
    }
  }

  /**
   * Run a compaction "a bocce ferme": it waits until no session is streaming/draining a
   * queue, then reports the before/after result to the open modal.
   */
  async run(): Promise<void> {
    if (this.deps.busy()) this.deps.post({ type: "dbVacuumRunning" });
    const deadline = Date.now() + (this.deps.waitMs ?? VACUUM_WAIT_MS);
    // Sleep no longer than what is LEFT of the wait: the last poll must land exactly on the
    // deadline, not up to a second past it.
    while (this.deps.busy()) {
      const left = deadline - Date.now();
      if (left <= 0) break;
      await new Promise((r) => setTimeout(r, Math.min(POLL_MS, left)));
    }
    // Still busy after waiting: NEVER run a synchronous VACUUM over a live turn. The request
    // is QUEUED instead of dropped: the user asked, the moment was ours to choose, so the
    // next quiet moment pays it — a save, a cut, a delete, a rewind, the panel coming up.
    if (this.deps.busy()) {
      this.deps.store.queue();
      this.deps.post({ type: "dbVacuumSkipped" });
      return;
    }
    const result = this.deps.store.maintain();
    this.deps.post({ type: "dbVacuumResult", result });
  }

  /** Persist the suggested-compaction threshold (global VS Code setting). */
  async setThreshold(percent: number): Promise<void> {
    const n = Number(percent);
    const v = Number.isFinite(n) ? Math.min(100, Math.max(1, Math.round(n))) : 20;
    await this.deps.settings().update("dbVacuumThresholdPercent", v, true);
    this.pushSettings();
  }

  /** Persist the minimum reclaimable MB (global VS Code setting). */
  async setMinFreeMB(mb: number): Promise<void> {
    const n = Number(mb);
    const v = Number.isFinite(n) ? Math.min(10240, Math.max(0, Math.round(n))) : 0;
    await this.deps.settings().update("dbVacuumMinFreeMB", v, true);
    this.pushSettings();
  }

  /** Push both settings to the webview (footer + modal inputs). */
  pushSettings(): void {
    this.deps.post({
      type: "dbVacuumSettings",
      threshold: this.thresholdPercent(),
      minFreeMB: this.minFreeMB(),
    });
  }

  /** The panel is going away: a startup check still waiting goes with it. */
  dispose(): void {
    if (this.startupTimer === undefined) return;
    clearTimeout(this.startupTimer);
    this.startupTimer = undefined;
  }

  /**
   * Discharge a compaction the store left owing. Called at the four moments the database
   * naturally goes quiet — after a ✂ cut, after a session delete, after a rewind, and once
   * when the panel comes up — never by a timer: `busy` belongs to another window's read
   * snapshot and no amount of polling can know when it lets go. Still busy? Nothing happens
   * and the debt stays. (The `copy` half of it is paid far more often than that: every write
   * path in the store calls `drainCopiedPages`, which moves bytes and cannot freeze.)
   */
  private settlePending(): void {
    if (this.deps.store.pending() === "none") return;
    // A VACUUM is SYNCHRONOUS on this thread: over a live turn it would freeze every session.
    if (this.deps.busy()) return;
    const result = this.deps.store.settle();
    if (!result) return;
    this.deps.post({ type: "dbVacuumResult", result });
  }
}
