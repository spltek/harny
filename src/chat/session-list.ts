import type { DbVacuumStats, SessionSummary } from "../core/sessions/types";

/**
 * What the panel's two session LISTS show: the main list (rows) and the manage-sessions form
 * (payload).
 *
 * They differ on purpose. The main list is SCOPED to the current folder, because that folder is
 * what makes a name unique — but it also carries every OPEN session that lives elsewhere, since
 * the list is the only navigation surface: hiding an open session leaves a tab the user cannot get
 * back to once it is closed, and a list saying "no sessions yet" while a tab sits there is a lie.
 * The manage form is the opposite gesture — it sees ALL folders, so it is where the mismatch gets
 * repaired.
 */

/** A row of the main list: a session, flagged when it lives in ANOTHER folder. */
export type SessionRow = SessionSummary & { foreign?: boolean };

/** Sessions OF the current workspace folder. `folder` undefined = no scoping to apply. */
export function folderSessions(sessions: SessionSummary[], folder: string | undefined): SessionSummary[] {
  return sessions.filter((s) => folder === undefined || s.folder === folder);
}

/**
 * The rows of the MAIN list: this folder's sessions PLUS every OPEN session that lives elsewhere,
 * flagged `foreign` so the view can mark it. An open id whose session is gone (deleted, or a row
 * that never reached the store) is dropped rather than rendered as a hole.
 */
export function sessionRows(sessions: SessionSummary[], folder: string | undefined, openIds: string[]): SessionRow[] {
  const scoped = folderSessions(sessions, folder);
  const shown = new Set(scoped.map((s) => s.id));
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const openElsewhere = openIds
    .filter((id) => !shown.has(id))
    .map((id) => byId.get(id))
    .filter((s): s is SessionSummary => s !== undefined)
    .map((s) => ({ ...s, foreign: true }));
  return [...scoped, ...openElsewhere];
}

/** The DB compaction controls the manage form's footer shows. */
export interface ManagerVacuum {
  stats: DbVacuumStats;
  threshold: number;
  minFreeMB: number;
}

/**
 * The manage-sessions payload: ALL folders (the manager sorts them), the open tabs' working
 * flags, and the VACUUM footer. `show` never opens the form by itself — a silent refresh must
 * not pop it over a session the user just opened from the main list.
 */
export function managerPayload(input: {
  sessions: SessionSummary[];
  currentFolder: string | undefined;
  workingIds: string[];
  vacuum: ManagerVacuum;
  show: boolean;
}): Record<string, unknown> {
  return {
    type: "sessionsManager",
    sessions: input.sessions,
    currentFolder: input.currentFolder,
    workingIds: input.workingIds,
    show: input.show,
    vacuum: input.vacuum,
  };
}
