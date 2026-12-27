import type { SessionRegistry, SessionRuntime } from "./session-registry";
import { workspaceGoneRunNote } from "./workspace-gone-notes";

/**
 * The workspace root disappeared: STOP every open session, saying WHY in each transcript.
 *
 * One `abort` per session is enough — it cascades to that session's sub-agents (`agent.abort()` →
 * `onAbort` → `subAgents.abortAll()`), so nothing keeps working, or writing, against a folder that
 * is not there. The sessions are walked ONE AT A TIME and awaited in order: the note they are being
 * aborted with is the same for all of them, and an idle session answers immediately (the abort is
 * a no-op for it), so there is nothing to gain by racing them.
 *
 * A session that is listed but has no runtime any more (closed between the listing and now) is
 * skipped, not an error: the list is a snapshot and the loop is not holding the registry still.
 *
 * Declared FACADE: the registry and the abort belong to the provider; nothing here is state.
 */
export interface LostRootDeps {
  /** The open sessions, by id. */
  registry: Pick<SessionRegistry, "listOpenIds" | "get">;
  /** Abort one session with the note written into its transcript. */
  abort: (rt: SessionRuntime, note: string) => Promise<boolean>;
}

export async function stopAllForLostRoot(deps: LostRootDeps, root: string): Promise<void> {
  const note = workspaceGoneRunNote(root);
  for (const id of deps.registry.listOpenIds()) {
    const rt = deps.registry.get(id);
    if (rt) await deps.abort(rt, note);
  }
}
