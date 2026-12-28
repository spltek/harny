import type { ChatMessage } from "../history/types";
import type { LoopGuardOptions, LoopGuardSensitivity } from "../agent/loop-guard";
import type { ToolScope } from "../tools/tool-scope";

/** Lightweight metadata shown in the session picker UI. */
export interface SessionSummary {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  /**
   * Optimistic-concurrency token for the TRANSCRIPT: bumped by every `saveMessages` inside the
   * transaction that writes it, and handed back to the next save (see
   * {@link SessionConflictError}). 0 on a session written before this existed, which is correct —
   * it had no competing writer by definition.
   */
  revision?: number;
  /**
   * Absolute path of the folder (workspace) this session points to, persisted
   * in the session file. Absent in legacy sessions; the listing layer falls
   * back to the bucket's folder when it can be inferred.
   */
  folder?: string;
  /**
   * Whether the session's folder is not available (missing path). Computed at
   * list time, NOT persisted: drives the red rows + disabled open.
   */
  folderMissing?: boolean;
  /** Last model selected in this session (persisted; undefined = default). */
  model?: string;
  /** Named provider of the last selected model (for switching back). */
  modelProvider?: string;
  /** Thinking level chosen in this session (persisted; undefined = provider default). */
  thinkingLevel?: import("../config/types").ThinkingLevel;
  /** Context window (tokens) for this session; the compaction ceiling. */
  contextWindow?: number;
  /** Context fill % (of the window) that triggers auto-compaction; undefined = default 80. */
  compactionThresholdPercent?: number;
  /** Where the compaction LANDS, as % of the usable context; undefined = AUTO (a quarter
   * of the trigger, see autoTargetPercent). */
  compactionTargetPercent?: number;
  /**
   * Keep the WHOLE transcript across compactions.
   *
   * Absent/false — the DEFAULT — drops whatever precedes the newest summary checkpoint when a
   * compaction lands: that part is never sent to the model and never summarized again (see
   * `checkpointStart`), so keeping it only makes the session's stored size grow with its AGE.
   * True preserves it: readable, searchable, and bounded by nothing but the session's own length.
   */
  keepTranscript?: boolean;
  /** Current context tokens in use (latest input_tokens), for the fill %. */
  contextTokens?: number;
  /** Max output tokens per response for this session (persisted; undefined = default). */
  outputTokens?: number;
  /** Sampling temperature for this session (persisted; undefined = Auto, not sent). */
  temperature?: number;
  /** Presence penalty for this session (persisted; undefined = Auto, not sent). */
  presencePenalty?: number;
  /** Frequency penalty for this session (persisted; undefined = Auto, not sent). */
  frequencyPenalty?: number;
  /** Nucleus threshold for this session (persisted; undefined = Auto). */
  topP?: number;
  /** Active sampler ("temperature" | "topP"); only its value is sent. */
  sampler?: "temperature" | "topP";
  /** Per-session cap on concurrently-running sub-agents. Positive = cap; 0 =
   * explicitly NO cap; undefined = inherit the config default (then 4). */
  maxParallelSubAgents?: number;
  /** Per-session Loop Guard sensitivity; undefined = "medium". */
  loopGuard?: LoopGuardSensitivity;
  /** Also guard the visible final answer for repetition (opt-in; undefined = off). */
  loopGuardResponse?: boolean;
  /** Per-session Loop Guard PARAMETER overrides (the editable fields), saved
   * on the session. Absent keys fall back to the sensitivity preset. */
  loopGuardParams?: Partial<LoopGuardOptions>;
  /** Per-session chat mode (Analyze/Build). Persisted; absent = "analyze". */
  mode?: "analyze" | "agent";
  /** Per-session Parallel (sub-agents) switch. Persisted; absent = OFF. */
  parallel?: boolean;
  /**
   * Which MCP servers this conversation uses, and which built-in tools it turned OFF.
   *
   * ABSENT is not the same as empty: absent = a session written before this existed, so nothing is
   * restricted; empty = the user decided the session uses no MCP server at all.
   */
  toolScope?: ToolScope;
}

/** One stored row of a session: the message, and the `seq` it lives under.
 *
 * The PAIR is what a reader of the past needs (`pastMessages`): a page of rows is a window of
 * the session, not the session itself, so an index into the page would address something else.
 * The `seq` travels WITH the message and is never re-derived from a position. */
export interface StoredMessage {
  seq: number;
  message: ChatMessage;
}

/** A session file plus its loaded messages. */
export interface LoadedSession {
  summary: SessionSummary;
  messages: ChatMessage[];
  /**
   * Present ONLY when the stored rows were DAMAGED and the load salvaged a head of them
   * (see `session-recovery.ts`): how many rows were left out, and why. The panel turns it
   * into a notice — a shortened transcript must never look like it was always that short.
   * The rows are still on disk; the next ordinary save is what rewrites them.
   */
  repaired?: { dropped: number; reason: "unreadable" | "invalid_tail" };
}

/**
 * EVERY persistable per-session setting, as VALUES.
 *
 * The type below is DERIVED from this list, so a reader that has to copy a session wholesale (a
 * branch) can iterate it instead of retyping it: the hand-written subset it used to carry is how a
 * branch came back with the defaults for whatever the list had forgotten (the compaction policy,
 * the Loop Guard values, the samplers, the mode, the MCP scope).
 */
export const SESSION_SETTING_KEYS = [
  "model",
  "modelProvider",
  "thinkingLevel",
  "contextWindow",
  "compactionThresholdPercent",
  "compactionTargetPercent",
  "keepTranscript",
  "contextTokens",
  "outputTokens",
  "temperature",
  "presencePenalty",
  "frequencyPenalty",
  "topP",
  "sampler",
  "maxParallelSubAgents",
  "loopGuard",
  "loopGuardResponse",
  "loopGuardParams",
  "mode",
  "parallel",
  "toolScope",
  "folder",
] as const satisfies readonly (keyof SessionSummary)[];

/** The persistable per-session settings (patched via saveSettings). */
type SessionSettings = Pick<SessionSummary, (typeof SESSION_SETTING_KEYS)[number]>;

/**
 * Partial patch for session settings. A key present in the patch — even with
 * value `undefined` — SETS or CLEARS that stored field (the "Auto" semantics
 * for temperature/penalties/topP/sampler); an absent key is left untouched.
 */
export type SessionSettingsPatch = Partial<SessionSettings>;

/** Cheap DB-size stats (free vs total pages) for the vacuum UI. */
export interface DbVacuumStats {
  pageCount: number;
  freePages: number;
  pageSize: number;
  /** Reclaimable bytes (freePages × pageSize). */
  bytesFree: number;
  /** Total DB bytes (pageCount × pageSize). */
  bytesTotal: number;
  /** freePages / pageCount (0..1). */
  ratio: number;
  /**
   * The REAL size of `sessions.db` when the store knows where the file is.
   *
   * The page counters answer "how much is reclaimable"; only this one answers "did it
   * empty", which is the number a user reads in Finder. They DIVERGE in WAL mode, where
   * a VACUUM's rebuilt pages live in the `-wal` file until a checkpoint copies them back.
   */
  bytesOnDisk?: number;
  /** Size of `sessions.db-wal` (0 when there is none). */
  walBytes?: number;
}

/**
 * What is still owed to the file after a compaction attempt.
 *
 *  · `none`    — nothing outstanding.
 *  · `compact` — the request could not even start (another connection was reading, so a VACUUM
 *                would only have piled rebuilt pages into a `-wal` nobody could truncate).
 *                The whole pass is still to do.
 *  · `copy`    — the VACUUM DID run: the compacted image is sitting in the `-wal` waiting for a
 *                checkpoint. Nothing is left to compact, only to COPY — microseconds, no new
 *                pages, and repeating the VACUUM instead is what used to grow the file.
 *
 * The point of naming the debt is that it is discharged by the first OBSERVATION of a free WAL
 * (a save, a settle at a quiet moment, the panel coming up), never by a stopwatch: `busy` is a
 * fact another process owns, and polling it N times would be guessing at an event we cannot see.
 *
 * It is PERSISTED (`<sessions.db>.maintenance`): a debt that dies with the extension host is a
 * debt nobody pays — a `copy` whose free-page ratio has since fallen back under the threshold
 * would never even be suggested again, and the file would stay fat for good.
 */
export type PendingMaintenance = "none" | "compact" | "copy";

/** Result of a compaction attempt (before/after for the result message). */
export interface DbVacuumResult {
  vacuumed: boolean;
  before: DbVacuumStats;
  after: DbVacuumStats;
  durationMs: number;
  /**
   * Why the VACUUM did NOT take effect (another window holding the lock, a full disk…).
   *
   * It used to be swallowed, and the UI reported a failed compaction as "nothing to
   * reclaim" — which sent the user to click again on a database nobody had touched.
   */
  error?: string;
  /**
   * The WAL checkpoint could not run: another connection is reading this file, so nothing the
   * call did could reach `sessions.db`. `busy` is REPORTED, never thrown.
   *
   * With `vacuumed: false` it means the run REFUSED to compact on purpose — a VACUUM there only
   * piles rebuilt pages into a `-wal` nobody can truncate, growing the file with every click.
   * With `vacuumed: true` it means the pages ARE compacted but a reader appeared before the
   * trailing checkpoint: the file keeps its old size until the next connection stops reading it.
   */
  walCheckpointBusy?: boolean;
  /**
   * What is still owed to the file: `none`, a whole `compact`, or just the `copy` of pages the
   * VACUUM already rebuilt into the `-wal`. The store keeps it as its own state and reports it
   * here, so the panel can say "it will finish by itself" instead of "click again".
   */
  pendingMaintenance?: PendingMaintenance;
  /**
   * Pages a PREVIOUS VACUUM had rebuilt were copied back into the file by this call. `vacuumed`
   * stays false — not one page was rewritten — but the file DID shrink, and answering "nothing to
   * reclaim" would be a lie in the other direction.
   */
  copied?: boolean;
}

/** Empty stats (store without the optional maintenance support). */
export const EMPTY_DB_VACUUM_STATS: DbVacuumStats = {
  pageCount: 0,
  freePages: 0,
  pageSize: 0,
  bytesFree: 0,
  bytesTotal: 0,
  ratio: 0,
};

/** Options of {@link SessionStore.saveMessages}. */
export interface SaveMessagesOptions {
  /** The history was REBUILT: rewrite the table even if the length did not shrink. */
  replace?: boolean;
  /** The optimistic token of the last read/write; a mismatch REFUSES the save. */
  revision?: number;
}

/**
 * Persistence for chat sessions. Implementations own the serialization format
 * and storage location; the SessionManager owns the "current session" state.
 *
 * Production settings writes go through the single `saveSettings(id, patch)`
 * primitive (atomic single-write).
 */
export interface SessionStore {
  list(): SessionSummary[];
  create(name?: string): SessionSummary;
  /**
   * One session's METADATA, without its messages.
   *
   * `load()` returns the whole history, which is the wrong price for a caller that only needs a
   * setting — the tool scope is read once per TURN (the model must see the decision quickly), and
   * paying for a full transcript there would make a toggle cost a message scan.
   */
  summary(id: string): SessionSummary | undefined;
  load(id: string): LoadedSession;
  /**
   * OPTIONAL: ONE PAGE of a session's PAST — the newest rows whose `seq` is below `beforeSeq`,
   * returned in ascending `seq` order, at most `limit` of them.
   *
   * The boundary is NOT re-derived here: `beforeSeq` is the `seq` where the context window opens
   * (see `transcriptWindow`), so the rows this returns are exactly the ones the model can no
   * longer see. A page rather than the whole past, because the caller walks a long session's
   * transcript without ever holding it all — and because the read is synchronous.
   *
   * Absent = the store cannot read a past (a test double, a format without rows): a caller then
   * has nothing to search and says so, instead of pretending the past is empty.
   */
  pastMessages?(id: string, beforeSeq: number, limit: number): StoredMessage[];
  /**
   * Persist the session's messages. By default this APPENDS the new tail when
   * the stored rows are still a prefix of `messages` (the common per-turn
   * case); pass `{ replace: true }` when the history was REBUILT (a ✂ cut or a
   * compaction) so the whole table is rewritten even if the length did not
   * shrink.
   *
   * `revision` is the token the last read or write returned. When it no longer matches
   * the stored one the write is REFUSED with a `SessionConflictError` instead of
   * replacing rows this caller has never seen (two windows, one database). Omitting it
   * keeps the old last-writer-wins behaviour, for callers that own the session.
   */
  saveMessages(id: string, messages: ChatMessage[], options?: SaveMessagesOptions): SessionSummary;
  rename(id: string, name: string): SessionSummary;
  remove(id: string): boolean;
  /** Atomically persist any subset of the per-session settings (single write). */
  saveSettings(id: string, patch: SessionSettingsPatch): SessionSummary;
  /**
   * OPTIONAL: cheap (O(1), header-only) DB-size stats for the vacuum UI.
   */
  dbVacuumStats?(): DbVacuumStats;
  /**
   * OPTIONAL best-effort maintenance: VACUUM when free pages dominate (a
   * `freeRatioThreshold` of 0 FORCES it), then truncate the WAL. Never throws — a
   * failure comes back in `error`, and a compact refused because another connection is
   * reading the file comes back in `walCheckpointBusy` (with `vacuumed: false`).
   */
  maintain?(options?: { freeRatioThreshold?: number }): DbVacuumResult;
  /**
   * OPTIONAL: discharge whatever `maintain()` left owed — a refused compaction (`compact`) or the
   * copy of pages already rebuilt (`copy`). Returns `undefined` when nothing was owed, so a caller
   * can poll it on every write path for free. A `compact` branch runs a full synchronous VACUUM:
   * callers that are not idle-gated must use `pendingMaintenance()` first.
   */
  settlePending?(): DbVacuumResult | undefined;
  /** OPTIONAL: the debt alone (`none` when the store does not track one). */
  pendingMaintenance?(): PendingMaintenance;
  /**
   * OPTIONAL: record a compaction the CALLER asked for and could not run — the panel's button,
   * when its idle wait expired with a turn still streaming. Without it the click was answered and
   * then forgotten; with it, the next quiet moment pays it (a save, a cut, a delete, the panel
   * coming up) and the request survives the extension host restarting. `compact` outranks `copy`.
   */
  queueMaintenance?(debt: Exclude<PendingMaintenance, "none">): void;
}
