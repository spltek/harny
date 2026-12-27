import type { SessionRuntime } from "./session-registry";
import { askUniqueName, type NamingDeps } from "./session-naming";

/**
 * The "New session" gesture, from the click to the session on screen.
 *
 * Three refusals and one order:
 *
 *  - no single workspace folder: the FIRST thing a session needs is a workspace, so the gesture asks
 *    for one instead of refusing — and it REMEMBERS that a new session was the point, so the naming
 *    modal is waiting when the window comes back, instead of a home screen that forgot the click.
 *  - a dismissed naming modal creates nothing; a name already taken is reported and creates nothing.
 *  - a NEW session always starts with delegation OFF (orchestration is opt-in). The mode and the
 *    MCP scope are NOT settled here: the session is opened next, and opening is what asserts both
 *    (see `ensureToolScope`, and the mode read at every send).
 *
 * Declared FACADE: the registry, the naming flow and the activation belong to the provider; no
 * state of the new session lives here.
 */

export interface NewSessionDeps {
  /** Exactly one workspace folder open? Without it the gesture asks for one first. */
  workspaceReady: () => boolean;
  /** Ask for the folder, remembering what the folder is FOR. */
  chooseFolder: () => Promise<unknown>;
  /** Everything the naming question needs — the flow itself lives in `session-naming`. */
  naming: NamingDeps;
  /** Create the session under the accepted name. */
  create: (name: string) => SessionRuntime;
  /** Put it on screen (and re-send the list, since this row is new). */
  activate: (id: string) => Promise<void>;
}

export async function createSession(deps: NewSessionDeps): Promise<void> {
  if (!deps.workspaceReady()) {
    await deps.chooseFolder();
    return;
  }
  const outcome = await askUniqueName(deps.naming, "create");
  if (outcome.kind !== "accepted") return;
  const rt = deps.create(outcome.name);
  rt.agent.setDelegation(false);
  await deps.activate(rt.sessionId);
}
