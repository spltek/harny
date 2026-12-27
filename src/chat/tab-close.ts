import type { ActiveSession } from "./active-session";
import type { SessionRegistry } from "./session-registry";
import type { TokenMetricFlush } from "./token-metric-flush";
import type { StreamTee } from "./stream-tee";
import type { PendingInputQueue } from "./pending-input-queue";

/**
 * What closing a tab DOES, once the panel has agreed that it may.
 *
 * The order is the whole point of this flow:
 *  1. the metric is written FIRST — its flush reads `rt.contextTokens` off the runtime, so it has
 *     to happen while that runtime still exists;
 *  2. the session is then forgotten by everything that held it: the tee stops forwarding its
 *     stream, the registry drops the runtime, the queue drops its pending input;
 *  3. only NOW may the tab move (`drop`): the session is gone from the list, so what is still
 *     open is exactly what the strip is about to paint;
 *  4. the working set is re-subscribed and the view re-posted, and the manage form is refreshed
 *     LAST — its rows name the tabs the list just lost.
 *
 * The refusal (a working session's tab is not closable) is NOT here: the × is disabled in the
 * webview and the host-side guard sits at the gesture, where `isWorking` is known.
 */
export interface TabCloseDeps {
  /** WHICH session is on screen, and the only ways the tab may move (`active-session`). */
  active: ActiveSession;
  registry: Pick<SessionRegistry, "close" | "listOpenIds">;
  /** The coalesced context-token metric: noted then flushed while the runtime is still alive. */
  metric: Pick<TokenMetricFlush, "note" | "flush">;
  /** The stream tee that forwards the session's deltas to the view. */
  tee: Pick<StreamTee, "detach">;
  /** Input queued for the session: it goes with the tab. */
  pending: Pick<PendingInputQueue, "drop">;
  /** Re-attach the tee to the sessions still open. */
  resubscribe: () => void;
  /** Re-post the whole view state (the tab strip lost a row). */
  rebuildTabs: () => Promise<void>;
  /** Re-enable the row's Open in the manage form, if it is open. */
  pushManager: () => void;
}

export async function closeTabFlow(deps: TabCloseDeps, id: string): Promise<void> {
  deps.metric.note(id);
  deps.metric.flush();
  deps.tee.detach(id);
  deps.registry.close(id);
  deps.pending.drop(id);
  // The tab falls to the newest still open, or to nothing (a background tab moves nothing).
  deps.active.drop(id, deps.registry.listOpenIds());
  deps.resubscribe();
  await deps.rebuildTabs();
  deps.pushManager();
}
