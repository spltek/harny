import { isShowing, type ActiveSession } from "./active-session";
import type { ModelLimitsResolver } from "./model-limits-resolver";
import type { SessionRegistry, SessionRuntime } from "./session-registry";

/**
 * Switching the ACTIVE tab — an INCREMENTAL update, not a full HTML reload: the webview keeps its
 * streaming state, so a session that is still working relocks and keeps streaming when you return
 * to it.
 *
 *  - Already the tab on screen (see `isShowing`): there is nothing to switch TO. Everything below
 *    is news for the view — the veil, the re-subscription, a rebuilt config — and none of it is
 *    news the second time.
 *  - Otherwise the view is told AT ONCE that a switch is in flight (`switching`): the state
 *    itself cannot follow before `buildConfig` answers, and a host busy with a running turn can
 *    take a while. Until it does, the OLD transcript sits there looking final — the click reads
 *    as lost, which is how a user ends up clicking three more times.
 *  - The session then becomes the one on screen, its tool scope is seeded if it never had one
 *    (dropping that would silently re-expose tools the user switched off), and the tee re-attaches
 *    to what is working.
 *  - A session may PREDATE the model-limits feature: when it has no explicit override yet, the
 *    model's DETECTED context/output are adopted silently — no alert on open.
 */
export interface SetActiveDeps {
  /** WHICH session is on screen, and the only ways the tab may move (`active-session`). */
  active: ActiveSession;
  registry: Pick<SessionRegistry, "get">;
  /** Tell the view a switch is in flight, so the click is not read as lost. */
  switching: (id: string) => void;
  /** Adopt a model's detected limits for a session that has no override yet (silent). */
  modelLimits: Pick<ModelLimitsResolver, "ensure">;
  /** Seed the tool scope of a session that never had one. */
  ensureToolScope: (rt: SessionRuntime) => void;
  /** Re-attach the tee to the sessions still working. */
  resubscribe: () => void;
  /** Re-post the whole view state of the switch. */
  rebuildTabs: (sessionsChanged: boolean) => Promise<void>;
}

export async function setActiveFlow(deps: SetActiveDeps, id: string, sessionsChanged: boolean): Promise<void> {
  if (isShowing(deps.active, deps.registry, id)) return;
  deps.switching(id);
  deps.active.show(id);
  const rt = deps.registry.get(id);
  if (rt) deps.ensureToolScope(rt);
  deps.resubscribe();
  // Only a session with NO explicit override adopts the detected limits: whatever the user set
  // by hand stands, and the adoption must not raise an alert on open.
  if (rt?.model && (rt.contextWindow === undefined || rt.outputTokens === undefined)) {
    void deps.modelLimits.ensure(rt, rt.model, rt.modelProvider, false);
  }
  await deps.rebuildTabs(sessionsChanged);
}
