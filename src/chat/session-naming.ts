import { nameTakenAlert } from "./session-cleanup";

/**
 * The session-NAME flows: asking for a name (in the panel when there is ONE, in the native input
 * box otherwise) and deciding whether the answer can be used.
 *
 * Both surfaces ask the SAME question and refuse the SAME names, and every naming gesture — create,
 * branch, rename — goes through one decision: a name is kept only when no other session of the
 * workspace uses it, and a collision is explained with the words of `nameTakenAlert`. Keeping the
 * prompts, the validation and that decision together is what stops the panel's modal and the native
 * box from drifting apart.
 */

/** Why a name is being asked for: it decides the prompt of the native box. */
export type NameMode = "create" | "rename" | "branch";

/** The native input box's prompt, one per mode. */
export const NAME_PROMPT: Record<NameMode, string> = {
  create: "Name for the new session",
  rename: "Rename session",
  branch: "Branch session",
};

/** What the native box opens with when the session has no name of its own to show. */
export const NAME_FALLBACK = "New Session";

/** The native box's placeholder, the same for every mode. */
export const NAME_PLACEHOLDER = "Session name";

/** The two refusals the native box can show while the user types. */
export const NAME_EMPTY = "Name cannot be empty";
export const NAME_TAKEN = "A session with this name already exists in this workspace — pick another name.";

/**
 * The native box's live validation: empty is refused first, then a name another session of this
 * workspace already uses. `excludeId` is the session being renamed — it keeps its own name, so it
 * is not a collision with itself.
 */
export function nameInputError(
  raw: string,
  taken: (name: string, excludeId?: string) => boolean,
  excludeId?: string,
): string | undefined {
  const name = raw.trim();
  if (!name) return NAME_EMPTY;
  return taken(name, excludeId) ? NAME_TAKEN : undefined;
}

/** The panel's request for the name modal: the same question, asked inside the panel. */
export function nameModalRequest(
  mode: NameMode,
  id: string | undefined,
  current: string | undefined,
): Record<string, unknown> {
  return { kind: "name", mode, id, current };
}

/**
 * The post that repaints ONE row after a rename (lightweight DOM update, NO full HTML rebuild, so
 * the streaming UI is preserved). The new timestamps ride along so the list refreshes its dates
 * without a rebuild.
 */
export function renameMessage(
  id: string,
  name: string,
  summary: { createdAt: number; updatedAt: number },
): Record<string, unknown> {
  return {
    type: "renameSession",
    id,
    name,
    createdAt: summary.createdAt,
    updatedAt: summary.updatedAt,
  };
}

/** Everything the name flows need from the panel that hosts them. */
export interface NamingDeps {
  /** Is a panel page resolved? Without one the native input box is the only surface. */
  hasPanel(): boolean;
  /** The name the session already has, for the box's initial value. */
  currentName(id: string): string | undefined;
  /** The in-panel modal; resolves with the typed name, or anything else when dismissed. */
  panelModal(request: Record<string, unknown>): Promise<unknown>;
  /** The native input box, the no-panel fallback. */
  nativeInput(options: {
    prompt: string;
    value: string;
    placeHolder: string;
    validateInput: (value: string) => string | undefined;
  }): Promise<string | undefined>;
  /** Does another session of the workspace already use this name? */
  taken(name: string, excludeId?: string): boolean;
  /** Show the refusal of a colliding name. */
  alert(alert: { kind: "error"; title: string; message: string }): Promise<unknown>;
}

/** The answer to a name question: a free name, a dismissal, or a collision to explain. */
export type NameOutcome = { kind: "accepted"; name: string } | { kind: "dismissed" } | { kind: "taken" };

/** Ask for a name — the panel's modal when there is one, the native box otherwise. */
export async function askName(deps: NamingDeps, mode: NameMode, id?: string): Promise<string | undefined> {
  const current = id === undefined ? undefined : deps.currentName(id);
  if (!deps.hasPanel()) {
    return deps.nativeInput({
      prompt: NAME_PROMPT[mode],
      value: current ?? NAME_FALLBACK,
      placeHolder: NAME_PLACEHOLDER,
      validateInput: (value) => nameInputError(value, deps.taken, id),
    });
  }
  const answer = await deps.panelModal(nameModalRequest(mode, id, current));
  return typeof answer === "string" ? answer : undefined;
}

/**
 * Ask for a name and keep it only when it is free. ONE decision for create, branch and rename: a
 * new session and a renamed one collide with the same list and say so with the same words.
 *
 * `id` is the session the gesture is ABOUT (its name fills the box). `exclude` is what the collision
 * check must ignore — the session being RENAMED, and nothing else: a branch copies a session and may
 * not end up with its name, so it excludes nobody.
 */
export async function askUniqueName(
  deps: NamingDeps,
  mode: NameMode,
  id?: string,
  exclude?: string,
): Promise<NameOutcome> {
  const name = await askName(deps, mode, id);
  if (name === undefined) return { kind: "dismissed" };
  if (deps.taken(name, exclude)) {
    await deps.alert(nameTakenAlert(name));
    return { kind: "taken" };
  }
  return { kind: "accepted", name };
}
