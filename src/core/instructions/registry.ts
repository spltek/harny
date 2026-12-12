import { basename, dirname, relative, sep } from "node:path";
import type { FileSystem } from "../tools/file-system";
import { walkFiles, DEFAULT_SKIP_DIRS } from "../tools/walk";
import {
  INSTRUCTIONS_MAX_BYTES,
  instructionIssue,
  instructionStamp,
  readInstruction,
  resolveInstructionFile,
  type InstructionIssue,
  type LoadedInstruction,
  type LoadResult,
} from "./loader";
import { INSTRUCTIONS_FILE, type InstructionRoot } from "./roots";

/** A sub-folder that ships its own AGENTS.md: LISTED in the prompt, loaded only on demand. */
export interface NestedInstruction {
  path: string;
  /** Project-relative, POSIX separators: stable across platforms, short in the prompt. */
  rel: string;
  bytes: number;
}

export interface InstructionsSnapshot {
  /** The files that go INTO the prompt, broadest first (user, then project). */
  files: LoadedInstruction[];
  /** Files that exist and were refused: the UI says so, the prompt says nothing. */
  issues: InstructionIssue[];
  /** Sub-folder files: catalog only, never bodies. Read with the Read tool when needed. */
  nested: NestedInstruction[];
  /** How many nested files exist beyond the listed (capped) ones. */
  hidden: number;
}

export interface InstructionsRegistryOptions {
  maxBytes?: number;
  /** How many sub-folder files to LIST. Beyond this the prompt just carries a count. */
  maxNested?: number;
  /** Perf guard on the discovery walk (files collected, and tree depth). */
  maxScan?: number;
  maxDepth?: number;
  /** The discovery walk is cached this long: a turn is not allowed to re-walk the tree. */
  discoverTtlMs?: number;
  now?: () => number;
}

const toPosix = (p: string): string => p.split(sep).join("/");

/**
 * Owns WHAT goes into the `## Project instructions` section: the two root files, plus a CATALOG of
 * the sub-folder ones.
 *
 * Two rules give it its shape:
 *
 * - **Bodies are never preloaded.** Pre-concatenating every nested AGENTS.md is what makes the
 *   feature unaffordable in a monorepo (the Codex design hit 88 files and had to truncate — the
 *   worst outcome, since the model then obeys HALF an instruction and cannot tell). Here the root
 *   files are injected whole and the nested ones are one line each: the model calls Read on the
 *   one it needs.
 * - **Empty and deleted must clear the cache.** The cache key is `size:mtime`, and an absent file
 *   has NO stamp — so the absence can never equal a cached one, and emptying or deleting a file
 *   removes its section at the next turn instead of leaving stale rules in the prompt for the rest
 *   of the session.
 */
export class InstructionsRegistry {
  /** `stamp` is undefined while the file is ABSENT: that is a cached verdict too (no re-stat). */
  private cache = new Map<string, { stamp: string | undefined; result: LoadResult }>();
  private discovered?: {
    dir: string;
    at: number;
    nested: NestedInstruction[];
    hidden: number;
    issues: InstructionIssue[];
  };
  private readonly maxBytes: number;
  private readonly maxNested: number;
  private readonly maxScan: number;
  private readonly maxDepth: number;
  private readonly discoverTtlMs: number;
  private readonly now: () => number;

  constructor(
    private fs: FileSystem,
    /** A THUNK: Workspace Trust and the workspace root can change without a reload. */
    private roots: () => readonly InstructionRoot[],
    options: InstructionsRegistryOptions = {},
  ) {
    this.maxBytes = options.maxBytes ?? INSTRUCTIONS_MAX_BYTES;
    this.maxNested = options.maxNested ?? 20;
    this.maxScan = options.maxScan ?? 2000;
    this.maxDepth = options.maxDepth ?? 6;
    this.discoverTtlMs = options.discoverTtlMs ?? 3000;
    this.now = options.now ?? Date.now;
  }

  /** Everything the prompt needs for ONE turn. Cheap: one directory listing and two stats per root. */
  snapshot(): InstructionsSnapshot {
    const files: LoadedInstruction[] = [];
    const issues: InstructionIssue[] = [];
    for (const root of this.roots()) {
      const result = this.load(root);
      if (result.kind === "loaded") files.push(result.file);
      else if (result.kind === "issue") issues.push(result.issue);
    }
    // Restricted Mode: no project root means there is no tree to walk and nothing to list. An early
    // return, not a ternary building an empty catalog by hand: the "no project" state must never
    // reach `dirname`, and a branch whose false side is a TypeError cannot rot into a silent one.
    const project = this.roots().find((r) => r.scope === "project");
    if (project === undefined) return { files, issues, nested: [], hidden: 0 };
    const nested = this.discover(dirname(project.path));
    return { files, issues: [...issues, ...nested.issues], nested: nested.nested, hidden: nested.hidden };
  }

  /** Drop every cached verdict (a watcher or a "reload instructions" command can call this). */
  invalidate(): void {
    this.cache.clear();
    this.discovered = undefined;
  }

  private load(root: InstructionRoot): LoadResult {
    // WHICH file is decided by a LISTING, not by a lookup on the constructed path: on a volume that
    // ignores case (APFS, NTFS) the lookup says yes to `agents.md`, and the same repo would then
    // carry rules on a Mac and none on Linux. `resolveInstructionFile` is also what lets the
    // near-miss below be REPORTED instead of vanishing.
    const found = resolveInstructionFile(this.fs, dirname(root.path), INSTRUCTIONS_FILE);
    if (found.kind === "absent") {
      // DROP the entry, do not just skip it: a stale one serves the OLD body when the same file comes
      // back with the same size+mtime (a `git checkout`, a revert).
      this.cache.delete(root.path);
      return { kind: "absent" };
    }
    if (found.kind === "mismatch") {
      const issue = instructionIssue(this.fs, found.path, root.scope, "case-mismatch", this.maxBytes);
      return issue === undefined ? { kind: "absent" } : { kind: "issue", issue };
    }
    // ONE lookup decides everything. A vanished file has no stamp, so it cannot match a cached entry
    // (stamps are strings) and the entry was already dropped when the listing came back empty;
    // a file that comes BACK with the same size+mtime as before its deletion therefore cannot be
    // served stale. Change, disappearance and resurrection are the same comparison.
    const stamp = instructionStamp(this.fs, found.path);
    const hit = this.cache.get(found.path);
    if (hit !== undefined && hit.stamp === stamp) return hit.result;
    const result = readInstruction(this.fs, found.path, root.scope, this.maxBytes);
    this.cache.set(found.path, { stamp, result });
    return result;
  }

  /**
   * The candidate nested files, already in prompt order: shortest path first (the shallow folders,
   * which are the ones that govern the most code), then alphabetical for a stable prompt.
   *
   * The guarded call is `walkFiles`: its own `list` failures are handled inside, but `realpath` on a
   * root that vanished (deleted folder, dangling symlink) throws — and a missing catalog is worth
   * far more than a stack trace in the middle of a system prompt.
   */
  private candidatePaths(dir: string): string[] {
    try {
      // The SHARED walker: it already honours .gitignore/.ignore and skips node_modules/dist/target/
      // .venv/__pycache__ and friends, and caps itself — the economics this feature depends on.
      // `alwaysSkipDirs` matters here: its default skip list is only a FALLBACK for a tree with no
      // ignore file, so a repo whose `.gitignore` does not mention `node_modules` would otherwise be
      // walked INSIDE it — vendored AGENTS.md files listed as if they were project rules, and the
      // file budget spent there instead of on the real tree.
      return walkFiles(this.fs, dir, {
        maxDepth: this.maxDepth,
        maxFiles: this.maxScan,
        alwaysSkipDirs: DEFAULT_SKIP_DIRS,
      })
        .filter((p) => basename(p) === INSTRUCTIONS_FILE && dirname(p) !== dir)
        .sort((a, b) => a.length - b.length || a.localeCompare(b));
    } catch {
      return [];
    }
  }

  private discover(dir: string): { nested: NestedInstruction[]; hidden: number; issues: InstructionIssue[] } {
    const now = this.now();
    if (this.discovered !== undefined && this.discovered.dir === dir && now - this.discovered.at < this.discoverTtlMs) {
      return this.discovered;
    }
    const nested: NestedInstruction[] = [];
    const issues: InstructionIssue[] = [];
    for (const path of this.candidatePaths(dir)) {
      const result = readInstruction(this.fs, path, "project", this.maxBytes);
      // A nested file that says NOTHING is not listed (a line for an empty file is pure noise),
      // and one that is refused is an issue: it is invisible otherwise, since its body never ships.
      if (result.kind === "loaded") nested.push({ path, rel: toPosix(relative(dir, path)), bytes: result.file.bytes });
      else if (result.kind === "issue") issues.push(result.issue);
    }
    const listed = nested.slice(0, this.maxNested);
    this.discovered = { dir, at: now, nested: listed, hidden: nested.length - listed.length, issues };
    return this.discovered;
  }
}
