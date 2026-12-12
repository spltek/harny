import type { FileSystem } from "../tools/file-system";
import type { InstructionScope } from "./roots";

/**
 * The per-file cap. A real instruction file is a page or two (this repo's is ~6 KB); 32 KiB is
 * generous and still small enough that two of them plus the system prompt fit any context.
 */
export const INSTRUCTIONS_MAX_BYTES = 32 * 1024;

/** A file that made it into the prompt. */
export interface LoadedInstruction {
  /** Absolute path, exactly as it will appear in the prompt block. */
  path: string;
  scope: InstructionScope;
  /** TRIMMED: never empty, and never a whitespace-only body. */
  text: string;
  /** Bytes on disk (not the trimmed length): what the prompt block reports. */
  bytes: number;
}

export type InstructionIssueReason = "too-large" | "unreadable";

/** A file that EXISTS and was deliberately NOT loaded. Never silent: the UI says so. */
export interface InstructionIssue {
  path: string;
  scope: InstructionScope;
  reason: InstructionIssueReason;
  size: number;
  limit: number;
  /**
   * `path:size:mtime` — the dedupe key for the UI notice, so a warning fires once per VERSION of
   * the file instead of once per turn, and fires again if the file changes.
   */
  key: string;
}

export type LoadResult =
  | { kind: "absent" }
  | { kind: "empty" }
  | { kind: "loaded"; file: LoadedInstruction }
  | { kind: "issue"; issue: InstructionIssue };

/**
 * `size:mtime` of an existing file, or undefined when it is not there. This is the cache key AND
 * the deletion probe: a stamp that changes means the body must be re-read, and a stamp that
 * DISAPPEARS means a cached body has to be dropped — otherwise a deleted `AGENTS.md` keeps
 * steering the model forever, which is the worst kind of stale state (it looks like a decision).
 *
 * Safe to call every turn: `exists` + `stat` cost microseconds and read no content.
 */
export function instructionStamp(fs: FileSystem, path: string): string | undefined {
  try {
    if (!fs.exists(path)) return undefined;
    return `${fs.size(path)}:${fs.mtimeMs(path)}`;
  } catch {
    return undefined;
  }
}

/**
 * Read ONE instruction file, in this ORDER (the order is the contract):
 *
 * 1. exists          → absent (a missing file is not an issue)
 * 2. size > maxBytes → ISSUE, and the file is NEVER read (that is what `stat` is for)
 * 3. read            → unreadable is an ISSUE
 * 4. trim            → empty means "as if it were not there": SILENT, no issue, no prompt line
 * 5. loaded
 *
 * "Empty" is decided on the TRIMMED text, and there is no BOM to strip first: `trim()` removes
 * U+FEFF, which the spec puts in its WhiteSpace set. A `raw.startsWith(BOM)` branch is code no
 * test could tell from its own absence — an unkillable mutant, carried in the baseline forever —
 * so the guarantee is the language's, stated here rather than re-implemented.
 */
export function readInstruction(
  fs: FileSystem,
  path: string,
  scope: InstructionScope,
  maxBytes: number = INSTRUCTIONS_MAX_BYTES,
): LoadResult {
  const stamp = instructionStamp(fs, path);
  if (stamp === undefined) return { kind: "absent" };
  const colon = stamp.indexOf(":");
  const size = Number(stamp.slice(0, colon));
  const key = `${path}:${size}:${stamp.slice(colon + 1)}`;
  const issue = (reason: InstructionIssueReason): LoadResult => ({
    kind: "issue",
    issue: { path, scope, reason, size, limit: maxBytes, key },
  });
  // SIZE before the read: a 40 KB file of blank lines is refused, not read just to be found empty.
  if (size > maxBytes) return issue("too-large");
  let raw: string;
  try {
    raw = fs.readText(path);
  } catch {
    return issue("unreadable");
  }
  const text = raw.trim();
  if (text.length === 0) return { kind: "empty" };
  return { kind: "loaded", file: { path, scope, text, bytes: size } };
}
