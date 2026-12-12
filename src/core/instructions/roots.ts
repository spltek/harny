import { join } from "node:path";

/** The one file name this feature reads, at every level. */
export const INSTRUCTIONS_FILE = "AGENTS.md";

/** Which voice a file speaks for: the user's own rules, or the ones the repository ships. */
export type InstructionScope = "user" | "project";

/** One candidate file, with the scope it speaks for. */
export interface InstructionRoot {
  path: string;
  scope: InstructionScope;
}

/**
 * The instruction files Harny reads, BROADEST FIRST: the user's own file, then the repo's.
 * The order is the precedence (the prompt states that a later block wins on a conflict), and it
 * is also the order the blocks appear in, so the model reads them from general to specific.
 *
 * `cwd` is UNDEFINED when the workspace must not be consulted — Restricted Mode (an untrusted
 * folder). A repo's `AGENTS.md` is instructions the repo ships, i.e. WORKSPACE content, and
 * loading it while the folder is untrusted is exactly what Workspace Trust exists to prevent.
 * Only the user-level file is returned then: undefined is a verdict, not a default — and it also
 * switches OFF the nested discovery, because there is no project directory to walk.
 *
 * The user-level path is `~/.harny/AGENTS.md` and nothing else: one documented location beats
 * guessing which of a dozen agent dot-folders is "the" one.
 */
export function defaultInstructionRoots(cwd: string | undefined, home: string): InstructionRoot[] {
  return [
    { path: join(home, ".harny", INSTRUCTIONS_FILE), scope: "user" },
    ...(cwd === undefined ? [] : [{ path: join(cwd, INSTRUCTIONS_FILE), scope: "project" as const }]),
  ];
}
