import type { FolderPickOptions } from "./workspace-actions";
import type { PendingOpenAction } from "./pending-open";

/**
 * Pick a folder and make it the workspace — the answer to "Harny needs one open folder".
 *
 * Three decisions, and the ORDER between the last two is the one that matters:
 *
 *  1. the dialog says what the folder is FOR. It is not a generic "open folder": a workspace is not
 *     a document, and the title is the only place the user is told so.
 *  2. cancelling changes nothing at all — no marker, no reload. A dismissed dialog is not a request
 *     to open anything, so there is no state to clean up afterwards.
 *  3. `next` (what to do once the window has RELOADED on that folder) is written BEFORE the folder
 *     opens: `vscode.openFolder` takes the process away, so anything written after the command would
 *     be written by nobody. A gesture that carries no `next` writes nothing — a marker is not a
 *     receipt, it is a promise to keep.
 *
 * Declared FACADE: the dialog, the folder and the marker belong to the provider (`workspace-actions`
 * and `pending-open`); nothing here is state.
 */
export interface ChooseFolderDeps {
  /** Ask the user for a folder; `undefined` = the dialog was dismissed. */
  pick: (opts: FolderPickOptions) => Promise<string | undefined>;
  /** Open it as the workspace (the window reloads onto it). */
  open: (folder: string) => Promise<void>;
  /** Remember what to finish once the reload is done. */
  remember: (folder: string, action: PendingOpenAction) => Promise<void>;
}

export async function chooseFolderFlow(deps: ChooseFolderDeps, next?: PendingOpenAction): Promise<string | undefined> {
  const folder = await deps.pick({
    title: "Open a folder as the Harny workspace",
    openLabel: "Open folder",
  });
  if (!folder) return undefined;
  if (next) await deps.remember(folder, next);
  await deps.open(folder);
  return folder;
}
