/**
 * Getting INTO a session that does not live in this window's folder.
 *
 * A session belongs to a folder, and the window works in ONE: clicking a row from another bucket
 * cannot simply "open" it — the window has to become that folder first, and that costs a reload.
 * These three flows are the whole gesture, in the order that makes it one:
 *
 *   · `openSessionFolderFlow` — the click: open where the session lives, or, when the pointer is
 *     missing or dangling, REPAIR it first (which is what `changeSessionFolderFlow` is: the picker
 *     is the way out of a row the user cannot get into);
 *   · `openSessionAtFlow` — the one place that opens, used by all three callers, so the
 *     pending-open marker and the "already here" shortcut cannot drift apart;
 *   · `changeSessionFolderFlow` — ask for a folder, move the pointer, then open (the pointer is
 *     never the goal).
 *
 * What stays in the panel: the workspace ports (it owns the VS Code side), the session store, and
 * every paint. The flows RETURN nothing — they do the gesture and say what to paint through the
 * deps, which is what keeps the dep list at eight.
 */

/** The two session fields these flows read: where it points, and whether that folder is gone. */
export interface SessionFolderFacts {
  folder?: string;
  folderMissing?: boolean;
}

/** The panel's dialog, narrowed to the one alert these flows raise. */
export interface FolderAlert {
  kind: "info";
  title: string;
  message: string;
}

export interface SessionOpenDeps {
  /** The session row as the list has it now, if it is still there. */
  find(id: string): SessionFolderFacts | undefined;
  /** This window's folder: is it already there, become another, ask for one. */
  workspace: {
    isCurrent(folder: string): Promise<boolean>;
    open(folder: string): Promise<void>;
    pick(opts: { title: string; openLabel?: string; defaultFolder?: string }): Promise<string | undefined>;
  };
  /** Bring the session on screen — the panel's own open, the same one a same-folder click does. */
  resume(id: string): Promise<void>;
  /** Remember WHY the window is about to reload: the session opens by itself afterwards. */
  remember(folder: string, sessionId: string): Promise<unknown>;
  /** Put the All-sessions form away: the open it asked for is what the user is looking at. */
  closeManager(): void;
  /** The panel's dialog (a native toast when the panel is not on screen). */
  alert(opts: FolderAlert): Promise<unknown>;
  /** Move the session's pointer to a folder. */
  saveFolder(id: string, folder: string): void;
  /** Both lists, refreshed: the form the picker came from and the main one. */
  repaint(): void;
}

/**
 * The click on a session row: open it where it lives, or repair the pointer first.
 *
 * A session with no folder, or whose folder is gone, points nowhere: the picker is the way in, and
 * `changeSessionFolderFlow` FINISHES the gesture by opening the session it just re-pointed, so the
 * two entry points never disagree about what the click was for.
 */
export async function openSessionFolderFlow(deps: SessionOpenDeps, id: string): Promise<void> {
  const session = deps.find(id);
  if (!session?.folder || session.folderMissing) {
    await changeSessionFolderFlow(deps, id);
    return;
  }
  await openSessionAtFlow(deps, id, session.folder);
}

/**
 * Open `id` where it lives: HERE when `folder` is already this window's workspace, otherwise after
 * the reload that moving the window to `folder` costs.
 */
export async function openSessionAtFlow(deps: SessionOpenDeps, id: string, folder: string): Promise<void> {
  // The click that got us here was made INSIDE the All-sessions form, and this is that form's last
  // job: put it away, so the session it opened is what the user is looking at instead of a list on
  // top of it. Said HERE and not at the click, because only this point knows the open really
  // happened — a cancelled picker (`Open elsewhere…`, or a broken folder) never reaches it, and
  // closing the form under someone who just backed out of a folder dialog would take away the only
  // place to try again. The page ignores the message when the form is not up, so the home list
  // (same open, no form) is untouched.
  deps.closeManager();
  // The folder is ALREADY this window's workspace: there is nothing to open. Asking anyway costs a
  // reload — and, when the same folder is open in ANOTHER window, made that window come forward
  // instead (see WorkspaceActions.isCurrent). The click means "open that session": do that, here,
  // now. No marker is left behind either, because no reload has to be survived.
  if (await deps.workspace.isCurrent(folder)) {
    await deps.resume(id);
    return;
  }
  // Remember WHY before the window reloads: the host that would carry the click is the one that
  // goes away (see PendingOpens). The session then opens by itself.
  await deps.remember(folder, id);
  // Same window (see WorkspaceActions): the extension reloads and re-derives its root from the
  // newly opened folder, so the panel the user is looking at is the one that changes.
  await deps.workspace.open(folder);
}

/**
 * Re-point a session to another folder… and OPEN it there. Cancelling the picker changes nothing.
 */
export async function changeSessionFolderFlow(deps: SessionOpenDeps, id: string): Promise<void> {
  const session = deps.find(id);
  // A folder that is known but gone cannot be the default: warn the user first, then still open
  // the picker so they can re-point the session.
  if (session?.folder && session.folderMissing) {
    await deps.alert({
      kind: "info",
      title: "Folder no longer available",
      message: `The folder this session points to (${session.folder}) no longer exists. Pick a new one. The session opens there.`,
    });
  }
  // Default the picker to the session's folder when it is still available, so re-pointing a
  // session usually takes one click.
  const defaultFolder = session?.folder && !session.folderMissing ? session.folder : undefined;
  const folder = await deps.workspace.pick({
    title: "Choose the folder for this session",
    openLabel: "Select folder",
    ...(defaultFolder ? { defaultFolder } : {}),
  });
  if (!folder) return;
  deps.saveFolder(id, folder);
  deps.repaint();
  // …then do what the click was for. `folder` is the picked path, so this needs no re-read of the
  // list (the store write is already done and the cache may still be in flight).
  await openSessionAtFlow(deps, id, folder);
}
