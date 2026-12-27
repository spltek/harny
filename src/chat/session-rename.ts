import type { SessionSummary } from "../core/sessions/types";
import { askUniqueName, renameMessage, type NamingDeps } from "./session-naming";

/**
 * Rename a session IN PLACE: the store takes the new name, and the panel repaints that ONE row
 * (`renameMessage`) instead of rebuilding the HTML — a rebuild would throw away the streaming UI the
 * user is reading just to change a label.
 *
 * Four decisions, in this order:
 *
 *  - a session that is WORKING is not renamed, and the refusal is silent: the ✎ button is already
 *    disabled in the webview, so a host-side answer would be a dialog nobody asked for. The guard is
 *    still here because the webview is not the only caller a message can arrive from.
 *  - the question goes through the ONE naming flow (`askUniqueName`), with the session EXCLUDED from
 *    the collision check: keeping your own name is not a collision with yourself.
 *  - a dismissal and a name already taken both leave everything as it was: nothing is written, no row
 *    is repainted.
 *  - the repaint carries the new timestamps from the store, so the row's dates refresh with the label
 *    without a rebuild.
 *
 * Declared FACADE: `isWorking` is the panel's answer (it reads the runtime) and the store, the naming
 * flow and the post belong to the provider; nothing here is state.
 */
export interface SessionRenameDeps {
  /** Is this session running? A working session is not renamed (silent). */
  isWorking: (id: string) => boolean;
  /** Everything the naming question needs — the flow itself lives in `session-naming`. */
  naming: NamingDeps;
  /** Write the new name; answers the row's fresh timestamps. */
  rename: (id: string, name: string) => SessionSummary;
  /** Repaint that ONE row. */
  post: (msg: Record<string, unknown>) => void;
}

export async function renameSessionFlow(deps: SessionRenameDeps, id: string): Promise<void> {
  // The ✎ buttons are DISABLED while the session works (silent guard).
  if (deps.isWorking(id)) return;
  // Same-name renames are allowed (the session excludes ITSELF); any OTHER collision is not.
  const outcome = await askUniqueName(deps.naming, "rename", id, id);
  if (outcome.kind !== "accepted") return;
  const summary = deps.rename(id, outcome.name);
  deps.post(renameMessage(id, outcome.name, summary));
}
