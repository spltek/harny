/**
 * Git's paths vs the file tools' paths — the translation, and nothing else.
 *
 * Every path git prints is relative to the REPOSITORY ROOT, while every path the file tools
 * (Read, Grep, Glob, Edit) take is relative to the WORKSPACE ROOT. They are the same directory
 * only when the workspace IS the repository. In a monorepo (`workspace = packages/app`) a raw
 * `src/index.ts` from git names a DIFFERENT file than the one Read would open, and the failure
 * is silent: the read succeeds, on the wrong content.
 *
 * Both directions live here so the two cannot drift apart: one maps git's output INTO the
 * workspace, the other maps the model's paths OUT to the repository.
 */

import path from "node:path";

/** A git path (root-relative, "/"-separated even on Windows) to the file tools' form. */
export type PathMapper = (repoPath: string) => string;

/** The identity, for the common case where the workspace IS the repository root. */
export const IDENTITY: PathMapper = (p) => p;

export function createPathMapper(toplevel: string, workspace: string): PathMapper {
  const root = path.resolve(toplevel);
  const base = path.resolve(workspace);
  // Same directory: nothing to rewrite. Worth special-casing, because this is the normal
  // case and it keeps every path byte-identical to what git printed.
  if (root === base) return IDENTITY;
  return (repoPath) => {
    if (!repoPath || repoPath === ".") return repoPath;
    const abs = path.resolve(root, ...repoPath.split("/"));
    const rel = path.relative(base, abs);
    // A path OUTSIDE the workspace is legitimate (the repo root is above us): it becomes
    // "../src/a.ts", which the file tools resolve correctly instead of silently failing.
    return rel.split(path.sep).join("/") || ".";
  };
}

/**
 * The REVERSE mapping, for the paths the model SUPPLIES: they are workspace-relative (the form
 * every file tool uses), while the git commands run at the repository root. `undefined` means
 * the path is outside the repository — refused rather than silently ignored, because
 * `git diff -- <path outside>` answers "no changes" and would look like a clean tree.
 */
export function createToRepoPath(toplevel: string, workspace: string): (workspacePath: string) => string | undefined {
  const root = path.resolve(toplevel);
  const base = path.resolve(workspace);
  const rootIsBase = root === base;
  return (workspacePath) => {
    if (!workspacePath) return undefined;
    // An ABSOLUTE path is not a workspace path. Left to `path.resolve` it would be "rebased"
    // into the workspace ("" segments dropped), so `/etc/passwd` would silently become
    // `<workspace>/etc/passwd` — a different file that happens to be allowed.
    if (path.isAbsolute(workspacePath) || /^[A-Za-z]:[\\/]/.test(workspacePath)) return undefined;
    const abs = path.resolve(base, ...workspacePath.split("/"));
    const rel = path.relative(root, abs);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
    // Nothing to translate when the workspace IS the root: hand git the path as it was given.
    return rootIsBase ? workspacePath : rel.split(path.sep).join("/");
  };
}
