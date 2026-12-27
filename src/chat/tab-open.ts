import type { SessionRuntime } from "./session-registry";

/**
 * OPENING a session: the gesture the list's row and the tab bar both send.
 *
 * Two refusals come first, and they are what makes the click feel right:
 *
 *  - a session whose FOLDER is missing cannot be opened at all (the row says so; opening it would
 *    only move the problem to the first message);
 *  - the session that is ALREADY open and on screen is not a session to open. Re-entering used to
 *    re-read the messages, rebuild the transcript and re-post the list — and the switch posted
 *    `switching` first, so the veil came up over the log the user was reading and then the log was
 *    rebuilt under it, for a click whose only effect should have been the list collapsing.
 *
 * Then the order matters: activate (paints the tab), re-send the list (opening can ADD a row — a
 * session of another folder becomes visible now that it is open), quietly refresh the manage form,
 * and LAST say that the load had to salvage a damaged session, on the session it happened to.
 *
 * Declared FACADE: the open tabs, the active one and the page all belong to the provider.
 */

export interface TabOpenDeps {
  /** Every session the store knows, for the folder check (one `.find`, nothing kept). */
  sessions: () => { id: string; folderMissing?: boolean }[];
  /** Is this session already open AND the one on screen? (see `tab-showing` in the provider) */
  showing: (id: string) => boolean;
  /** Bring the runtime into existence — an already-open session keeps the one it has. */
  open: (id: string) => SessionRuntime;
  activate: (id: string) => Promise<void>;
  /** Re-send the whole view state, including the list (it changed). */
  post: (sessionsChanged: boolean) => Promise<void>;
  /** Silent refresh of the manage form — a no-op for the main list. */
  manager: () => void;
  /** Say it once when the load salvaged a damaged session (see `session-reports`). */
  report: (rt: SessionRuntime) => Promise<void>;
}

export async function openTab(deps: TabOpenDeps, id: string): Promise<void> {
  const s = deps.sessions().find((x) => x.id === id);
  if (s?.folderMissing) return;
  if (deps.showing(id)) return;
  const rt = deps.open(id);
  await deps.activate(id);
  await deps.post(true);
  deps.manager();
  await deps.report(rt);
}
