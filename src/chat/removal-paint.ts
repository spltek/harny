import type { ActiveSession } from "./active-session";
import type { SessionRegistry, SessionRuntime } from "./session-registry";
import type { RemovalOutcome } from "./session-removal";

/**
 * What the 🗑 gesture PAINTS once `session-removal` has answered.
 *
 * Three answers exist, and each repaints exactly what it changed:
 *  - `none`: the user dismissed a question, or the flow refused — nothing moved, nothing is
 *    repainted, not even the database vacuum;
 *  - `rewritten`: the session survived with a shorter transcript, so only the session ON SCREEN
 *    is rebuilt (the others are read off disk when opened) and the manage form's counts refresh;
 *  - `removed`: the tab row is gone — the tab moves (`handOver`), the working set is
 *    re-subscribed and the whole view state is re-posted.
 * Every branch that did something leaves the manage form's rows honest; the deletion branch does
 * it LAST, after the view state, because the form names the tabs the list just lost.
 */
export interface RemovalPaintDeps {
  /** WHICH session is on screen, and the only ways the tab may move (`active-session`). */
  active: ActiveSession;
  /** Ask the database to reclaim the pages the deletion freed (fire and forget). */
  vacuum: () => void;
  /** Push the config NOW: the counts in it just changed under the user. */
  pushConfig: () => void;
  /** Rebuild the transcript of the session that is on screen. */
  refreshTranscript: (rt: SessionRuntime) => void;
  registry: Pick<SessionRegistry, "get">;
  /** Re-subscribe the working set: the deleted session is no longer one of them. */
  resubscribe: () => void;
  /** Re-post the whole view state (the tab strip lost a row). */
  rebuildTabs: () => Promise<void>;
  /** Refresh the manage form's rows, if it is open. */
  pushManager: () => void;
}

export async function paintRemoval(deps: RemovalPaintDeps, id: string, outcome: RemovalOutcome): Promise<void> {
  if (outcome.action === "none") return;
  deps.vacuum();
  if (outcome.action === "rewritten") {
    const rt = deps.registry.get(id);
    // Only the session ON SCREEN is repainted: a rewritten background session is re-rendered
    // when the user opens it, off disk.
    if (rt && deps.active.is(id)) {
      deps.pushConfig();
      deps.refreshTranscript(rt);
    }
    deps.pushManager();
    return;
  }
  // A deletion elsewhere is a change to the list, not to the tab (see `handOver`).
  deps.active.handOver(id, outcome.nextActive);
  deps.resubscribe();
  await deps.rebuildTabs();
  deps.pushManager();
}
