import type { FileSystem } from "./file-system";
import { formatSize, resolvePath } from "./path-utils";
import { detectBinary, isBinaryText } from "./binary";
import { printableRuns, matchContext, formatRunOffset, MIN_RUN } from "./printable-runs";
import { globstarToRegex } from "./glob-tool";
import { walkFiles } from "./walk";
import { matchAll, RegexTimeoutError } from "./regex-worker";
import type { Tool, ToolContext, ToolDefinition, ToolResult } from "./tool";
import { toolOutputCapChars } from "./output-budget";

/** Max file size read while grepping (perf guard). */
const MAX_FILE_BYTES = 10 * 1024 * 1024;
/** Files one directory walk may return before it stops (see the note in {@link GrepTool.execute}). */
const MAX_WALK_FILES = 20_000;
/** Ceiling for one Grep result, in characters: the cap scales DOWN with the
 * model's window from here (see output-budget.ts). */
const MAX_RESULT_CHARS = 30_000;
/** Total bytes read per call before stopping early (OOM/hang guard). */
const SCAN_BUDGET_BYTES = 64 * 1024 * 1024;
/** Bytes sniffed to decide whether a NAMED target has lines at all. The same 8 KB as Read: the two
 *  tools should not disagree about what counts as text. */
const HEAD_SNIFF_BYTES = 8192;
/** Hard cap on regex evaluation in the worker (anti-ReDoS). */
const MATCH_TIMEOUT_MS = 5000;

/** `rg --type` name → file extensions (or exact filenames). */
const TYPE_MAP: Record<string, string[]> = {
  js: [".js", ".jsx", ".mjs", ".cjs"],
  ts: [".ts", ".tsx", ".mts", ".cts"],
  py: [".py", ".pyi"],
  rust: [".rs"],
  go: [".go"],
  java: [".java"],
  c: [".c", ".h"],
  cpp: [".cpp", ".cc", ".cxx", ".hpp", ".hh", ".hxx"],
  csharp: [".cs"],
  ruby: [".rb"],
  php: [".php"],
  html: [".html", ".htm"],
  css: [".css", ".scss", ".sass", ".less"],
  json: [".json"],
  yaml: [".yaml", ".yml"],
  toml: [".toml"],
  md: [".md", ".markdown"],
  sh: [".sh", ".bash", ".zsh"],
  sql: [".sql"],
  xml: [".xml"],
  kotlin: [".kt", ".kts"],
  swift: [".swift"],
  scala: [".scala"],
  lua: [".lua"],
  vue: [".vue"],
  svelte: [".svelte"],
  dart: [".dart"],
  elixir: [".ex", ".exs"],
  clojure: [".clj", ".cljs", ".cljc"],
  haskell: [".hs"],
  r: [".r"],
  perl: [".pl", ".pm"],
  docker: ["Dockerfile"],
  make: ["Makefile"],
};

function matchesType(file: string, exts: readonly string[]): boolean {
  const base = file.replace(/\\/g, "/").split("/").pop() ?? "";
  const lower = base.toLowerCase();
  const dot = lower.lastIndexOf(".");
  const ext = dot >= 0 ? lower.slice(dot) : "";
  return exts.some((t) => (t.startsWith(".") ? ext === t.toLowerCase() : base === t));
}

/** Output paths with `/` on every OS: same result on macOS/Linux/Windows. */
const outPath = (p: string): string => p.replace(/\\/g, "/");

/** The last segment of a path, for a note that says WHAT was skipped without a wall of paths. */
const baseName = (p: string): string => outPath(p).split("/").pop() ?? p;

/** Everything one directory walk read and could NOT search. A count nobody prints is a false
 * negative with a clean conscience: `No matches found` over a `.bin` holding the string reads
 * exactly like a real answer, and in Analyze there is no `strings` to contradict it. */
interface Skipped {
  binary: string[];
  oversized: string[];
  unreadable: string[];
  /** The walk hit {@link MAX_WALK_FILES}: files past it were never even listed. */
  walkCapped: boolean;
}

/**
 * What the search did NOT see, in one line.
 *
 * Names the first three (a build folder can hold two hundred artifacts, and three is enough to
 * recognise the KIND of file that was skipped) and counts the rest. Appended to EVERY answer of a
 * directory search — a match found is still an incomplete answer when a neighbour was skipped.
 */
function skippedNote(skipped: Skipped): string {
  const parts: string[] = [];
  const say = (paths: readonly string[], one: string, many: string): void => {
    if (paths.length === 0) return;
    const names = paths.length <= 3 ? ` (${paths.map(baseName).join(", ")})` : "";
    parts.push(`${paths.length} ${paths.length === 1 ? one : many}${names}`);
  };
  say(skipped.binary, "binary file", "binary files");
  const over = `over ${formatSize(MAX_FILE_BYTES)}`;
  say(skipped.oversized, `file ${over}`, `files ${over}`);
  say(skipped.unreadable, "unreadable file", "unreadable files");
  if (skipped.walkCapped) parts.push(`only the first ${MAX_WALK_FILES} files were listed`);
  if (parts.length === 0) return "";
  return `\n\n[Not searched: ${parts.join(", ")} — a match can hide there.]`;
}

/** What a run search needs from the caller: the same knobs a line search has, and nothing of its own. */
interface RunSearch {
  pattern: string;
  /** `i` / `s`, already assembled — the worker gets one string either way. */
  flags: string;
  outputMode: string;
  args: Record<string, unknown>;
  ctx?: ToolContext;
}

/**
 * Content search tool. The filesystem walk is pure Node (identical on every
 * OS) and the REGEX runs in a worker thread with a hard timeout, so a
 * catastrophic pattern can never freeze the extension host.
 */
export class GrepTool implements Tool {
  readonly name = "Grep";
  readonly analyzePolicy = "read-only" as const;
  readonly cacheable = true;
  readonly definition: ToolDefinition = {
    name: "Grep",
    description:
      'A fast content search tool. Results are capped for responsiveness; when truncated, the results report "at least" counts, but are otherwise accurate.\n\n' +
      "DIRECTORY searches skip hidden (dot-)files by default — pass hidden: true to include them, or target " +
      "the file path directly. A directory walk skips binary files, and every directory search SAYS how many " +
      "it could not read (binary, oversized, unreadable): a match can hide in one of those. A BINARY FILE YOU " +
      "NAME is searched anyway, through its printable ASCII runs of 4+ characters (like `strings`): the results " +
      'are BYTE OFFSETS ("0x1a3f0") to open with Read\'s byte_offset, not line numbers, so "-A"/"-B"/"-C" do ' +
      "not apply.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "The regular expression pattern to search for in file contents" },
        path: {
          type: "string",
          description:
            "File or directory to search in, absolute or relative to the working directory (defaults to workspace root).",
        },
        glob: { type: "string", description: 'Glob pattern to filter files (e.g. "*.js", "*.{ts,tsx}")' },
        output_mode: {
          type: "string",
          enum: ["content", "files_with_matches", "count"],
          description: 'Output mode: "content" (default), "files_with_matches", or "count".',
        },
        "-A": { type: "number", description: "Number of lines to show after each match." },
        "-B": { type: "number", description: "Number of lines to show before each match." },
        "-C": { type: "number", description: "Number of lines to show before and after each match." },
        "-i": { type: "boolean", description: "Case insensitive search. Defaults to false." },
        type: { type: "string", description: "File type to search (e.g. ts, py, go)." },
        head_limit: { type: "number", minimum: 0, description: "Limit output size." },
        offset: { type: "number", minimum: 0, description: "Skip first N entries." },
        hidden: {
          type: "boolean",
          description: "Include hidden (dot-)files when searching a directory. Default false.",
        },
        multiline: { type: "boolean", description: "Enable multiline mode ('.' also matches newlines)." },
      },
      required: ["pattern"],
    },
  };

  constructor(
    private fs: FileSystem,
    private cwd: () => string,
  ) {}

  async execute(args: Record<string, unknown>, ctx?: ToolContext): Promise<ToolResult> {
    const pattern = args.pattern as string | undefined;
    if (!pattern) {
      return {
        content: 'Tool Grep requires the argument "pattern" (regex string). Call again with {"pattern": "searchTerm"}.',
        isError: true,
      };
    }

    const searchPath = args.path ? resolvePath(args.path as string, this.cwd()) : this.cwd();
    if (args.path && !this.fs.exists(searchPath)) {
      return { content: `Path not found: ${searchPath}`, isError: true };
    }

    const outputMode = (args.output_mode as string) || "content";
    const multiline = !!args.multiline;
    const ignoreCase = !!args["-i"];

    const globRe = args.glob ? new RegExp(".*" + globstarToRegex(args.glob as string) + "$") : undefined;
    const typeExts = args.type ? TYPE_MAP[(args.type as string).toLowerCase()] : undefined;
    if (args.type && !typeExts) {
      return { content: `Grep: unrecognized file type "${args.type}".`, isError: true };
    }

    const targetIsDir = this.fs.isDirectory(searchPath);
    const flags = (ignoreCase ? "i" : "") + (multiline ? "s" : "");

    // A NAMED binary has no LINES to match, but it does have TEXT — the printable runs it is made of.
    // So the search happens, in the unit the file actually has, instead of being refused: `strings`
    // was never the answer in Analyze, and "find this string in this binary" is a question the model
    // asks with the one tool that means find.
    if (args.path && !targetIsDir) {
      const bytes = this.namedBinary(searchPath);
      if (bytes) {
        // `glob`/`type` filter a NAMED file too, as they do on the line path: a file excluded by the
        // caller's own filter is not a file to search, whatever it is made of.
        const norm = searchPath.replace(/\\/g, "/");
        if ((globRe && !globRe.test(norm)) || (typeExts && !matchesType(norm, typeExts))) {
          return { content: "No matches found", isError: false };
        }
        return await this.searchRuns(searchPath, bytes, { pattern, flags, outputMode, args, ctx });
      }
    }

    const allFiles = targetIsDir
      ? walkFiles(this.fs, searchPath, { skipHidden: !args.hidden, maxFiles: MAX_WALK_FILES })
      : [searchPath];
    const skipped: Skipped = { binary: [], oversized: [], unreadable: [], walkCapped: false };
    if (targetIsDir && allFiles.length >= MAX_WALK_FILES) skipped.walkCapped = true;
    const files = allFiles.filter((f) => {
      const norm = f.replace(/\\/g, "/");
      if (globRe && !globRe.test(norm)) return false;
      if (typeExts && !matchesType(norm, typeExts)) return false;
      return true;
    });

    // Read + binary-filter in the MAIN thread (bounded); the worker only does
    // the regex. `items` order is preserved by the worker's results.
    const items: { path: string; text: string }[] = [];
    let scannedBytes = 0;
    let budgetHit = false;
    for (const file of files) {
      if (scannedBytes >= SCAN_BUDGET_BYTES) {
        budgetHit = true;
        break;
      }
      let text: string;
      try {
        const sz = this.fs.exists(file) ? this.fs.size(file) : 0;
        if (sz > MAX_FILE_BYTES) {
          skipped.oversized.push(file);
          continue;
        }
        scannedBytes += sz;
        text = this.fs.readText(file);
      } catch {
        skipped.unreadable.push(file);
        continue;
      }
      if (isBinaryText(text)) {
        skipped.binary.push(file);
        continue;
      }
      items.push({ path: file, text });
    }

    let results: Array<{ path: string; hit?: number[]; at?: number }>;
    try {
      const res = await matchAll(pattern, flags, multiline ? "first" : "lines", items, MATCH_TIMEOUT_MS);
      if (res.error) return { content: `Grep error parsing regex: ${res.error}`, isError: true };
      results = res.results ?? [];
    } catch (e) {
      if (e instanceof RegexTimeoutError) {
        return {
          content:
            "Grep: the pattern took too long to evaluate (possible catastrophic backtracking). " +
            "Simplify it — avoid nested quantifiers like (a+)+ and prefer anchors/literals.",
          isError: true,
        };
      }
      throw e;
    }

    const ctxC = args["-C"] as number | undefined;
    const nBefore = ctxC ?? (args["-B"] as number | undefined) ?? 0;
    const nAfter = ctxC ?? (args["-A"] as number | undefined) ?? 0;

    const contentLines: string[] = [];
    const matchedFiles: string[] = [];
    const counts: string[] = [];

    for (let idx = 0; idx < items.length; idx++) {
      const item = items[idx];
      const r = results[idx];
      if (!r) continue;

      if (multiline) {
        if (r.at === undefined || r.at < 0) continue;
        if (outputMode === "files_with_matches") {
          matchedFiles.push(outPath(item.path));
        } else if (outputMode === "count") {
          counts.push(`${outPath(item.path)}:1`);
        } else {
          const lineNo = item.text.slice(0, r.at).split(/\r?\n/).length;
          const line = item.text.split(/\r?\n/)[lineNo - 1] ?? "";
          contentLines.push(`${outPath(item.path)}:${lineNo}:${line}`);
        }
        continue;
      }

      const hit = r.hit ?? [];
      if (hit.length === 0) continue;

      if (outputMode === "files_with_matches") {
        matchedFiles.push(outPath(item.path));
        continue;
      }
      if (outputMode === "count") {
        counts.push(`${outPath(item.path)}:${hit.length}`);
        continue;
      }

      const lines = item.text.split(/\r?\n/);
      const hitSet = new Set(hit);
      const emitted = new Set<number>();
      let lastPrinted = -2;
      for (const i of hit) {
        const start = Math.max(0, i - nBefore);
        const end = Math.min(lines.length - 1, i + nAfter);
        for (let j = start; j <= end; j++) {
          if (emitted.has(j)) continue;
          if (emitted.size > 0 && j > lastPrinted + 1) contentLines.push("--");
          emitted.add(j);
          lastPrinted = j;
          const sep = hitSet.has(j) ? ":" : "-";
          contentLines.push(`${outPath(item.path)}${sep}${j + 1}${sep}${lines[j]}`);
        }
      }
    }

    const incomplete = budgetHit ? "\n\n[Scan stopped early: size budget reached — results may be incomplete.]" : "";
    const note = skippedNote(skipped);
    const raw = outputMode === "files_with_matches" ? matchedFiles : outputMode === "count" ? counts : contentLines;

    if (raw.length === 0) {
      let hint = "";
      if (!args.hidden && args.path && targetIsDir) {
        try {
          const entries = this.fs.list(searchPath);
          const hiddenCount = entries.filter((e) => e.startsWith(".") && e !== "." && e !== "..").length;
          if (hiddenCount > 0) {
            hint =
              `\n${hiddenCount} hidden entr${hiddenCount === 1 ? "y" : "ies"} in the searched folder were skipped by default. ` +
              'Re-run with "hidden": true, or target the file path directly, to include dot-files.';
          }
        } catch {
          /* not a directory or list unsupported: no hint */
        }
      }
      return { content: "No matches found" + hint + incomplete + note, isError: false };
    }

    return this.assemble(raw, args, incomplete, note, ctx);
  }

  /**
   * A NAMED target that has no lines: its bytes, capped at {@link MAX_FILE_BYTES}.
   *
   * `undefined` means "this one has lines" — the caller's line search handles it — or "unreadable",
   * which the caller's own loop reports in the usual "Not searched" note.
   */
  private namedBinary(path: string): Buffer | undefined {
    let head: Buffer;
    try {
      head = this.fs.readBytes(path, HEAD_SNIFF_BYTES);
    } catch {
      return undefined;
    }
    // Bytes for the magic, UTF-8 for the replacement-character ratio: the same pair Read uses, so a
    // named file is classified the same way by both tools. The sniff is the HEAD and not the whole
    // file because the whole file is what this method is about to read anyway — and a decode of it
    // just to decide would cost the size of the binary.
    const binary = isBinaryText(head.toString("utf8")) || detectBinary(head).binary;
    return binary ? this.fs.readBytes(path, MAX_FILE_BYTES) : undefined;
  }

  /**
   * Search the printable runs of a binary, and answer in BYTE OFFSETS.
   *
   * The unit is the run, not the line, because a binary has no lines: `path:12:text` over a Mach-O
   * would be a line number nobody can open, while `0x1a3f0` is a place `Read` can open with
   * `byte_offset`. Same question as a line search, same tool, the unit the file actually has.
   */
  private async searchRuns(path: string, bytes: Buffer, opts: RunSearch): Promise<ToolResult> {
    const { pattern, flags, outputMode, args, ctx } = opts;

    // A line-context parameter over a file with no lines: refusing is the only answer that is not a
    // silent no-op, and the model that habitually passes -C learns the unit from the error.
    if (args["-A"] !== undefined || args["-B"] !== undefined || args["-C"] !== undefined) {
      return {
        content: 'Grep: "-A"/"-B"/"-C" count LINES, and a binary has none. Drop them, or point Grep at a text file.',
        isError: true,
      };
    }

    const size = this.fs.exists(path) ? this.fs.size(path) : bytes.length;
    const runs = printableRuns(bytes);
    // The tail of the file, when the cap cut it: not a footnote — a "no matches" over the head of a
    // 40 MB image is a false negative with a straight face, and in Analyze nothing contradicts it.
    const covered =
      bytes.length < size
        ? `\n\n[searched the first ${formatSize(bytes.length)} of ${formatSize(size)} — the rest was not searched]`
        : "";
    const unit = `\n\n[searched ${runs.length} printable run${runs.length === 1 ? "" : "s"} of ${MIN_RUN}+ ASCII characters]`;
    const noMatch = "No matches found" + covered + unit;

    if (runs.length === 0) {
      return { content: `No printable run of ${MIN_RUN}+ ASCII characters in ${path} ${covered}`, isError: false };
    }

    let results: Array<{ spans?: number[]; capped?: boolean }>;
    try {
      const res = await matchAll(
        pattern,
        flags,
        "spans",
        runs.map((r) => ({ path: String(r.offset), text: r.text })),
        MATCH_TIMEOUT_MS,
      );
      if (res.error) return { content: `Grep error parsing regex: ${res.error}`, isError: true };
      results = res.results ?? [];
    } catch (e) {
      if (e instanceof RegexTimeoutError) {
        return {
          content:
            "Grep: the pattern took too long to evaluate (possible catastrophic backtracking). " +
            "Simplify it — avoid nested quantifiers like (a+)+ and prefer anchors/literals.",
          isError: true,
        };
      }
      throw e;
    }

    const lines: string[] = [];
    let matches = 0;
    let countCapped = false;
    for (let i = 0; i < runs.length; i++) {
      const spans = results[i]?.spans ?? [];
      if (spans.length === 0) continue;
      if (results[i]?.capped) countCapped = true;
      if (outputMode === "files_with_matches") {
        lines.push(outPath(path));
        break;
      }
      for (const s of spans) {
        matches++;
        // The offset printed is the MATCH's, not the run's: a run can be seven thousand characters
        // of adjacent Go strings, so the run start would point at a neighbour.
        if (outputMode === "content") {
          lines.push(`${formatRunOffset(runs[i].offset + s)}  ${matchContext(runs[i].text, s)}`);
        }
      }
    }

    if (outputMode === "count") {
      if (matches === 0) return { content: noMatch, isError: false };
      const atLeast = countCapped ? "at least " : "";
      return this.assemble([`${outPath(path)}:${atLeast}${matches}`], args, covered, unit, ctx);
    }
    if (lines.length === 0) return { content: noMatch, isError: false };
    return this.assemble(lines, args, covered, unit, ctx);
  }

  /**
   * One place shapes every answer: slice by `offset`/`head_limit`, say what was cut, apply the
   * window-dependent cap, and append the note LAST.
   *
   * The note goes after the cap because it is the line that says the answer is partial: a cap that
   * ate it would leave a complete-looking result over files that were never read.
   */
  private assemble(
    raw: string[],
    args: Record<string, unknown>,
    incomplete: string,
    note: string,
    ctx?: ToolContext,
  ): ToolResult {
    const offset = (args.offset as number | undefined) || 0;
    const headLimit = args.head_limit as number | undefined;
    const limit = headLimit ?? raw.length;
    const sliced = raw.slice(offset, offset + limit);
    if (sliced.length === 0) {
      return {
        content: `[Showing 0 of at least ${raw.length} matches — adjust offset/head_limit]` + note,
        isError: false,
      };
    }
    const joined = sliced.join("\n");
    const truncated =
      sliced.length < raw.length
        ? `${joined}\n\n[Showing ${offset + 1}-${offset + sliced.length} of at least ${raw.length} matches]`
        : joined;

    // Same rule as Shell: a fixed 30KB is ~7.5k tokens, i.e. the whole window of a small local
    // model, and this is the NEWEST result (masking cannot touch it).
    const cap = toolOutputCapChars(MAX_RESULT_CHARS, ctx?.contextBudget);
    const body = truncated + incomplete;
    if (body.length <= cap) return { content: body + note, isError: false };
    // A cap that cuts silently is the same lie as a search that skipped files: the answer looks
    // complete and the tail is gone. So it cuts on a LINE, and it says where.
    const cut = body.slice(0, cap);
    const lastNewline = cut.lastIndexOf("\n");
    const kept = lastNewline > 0 ? cut.slice(0, lastNewline) : cut;
    return {
      content:
        `${kept}\n\n[stopped at ${formatSize(cap)} of output — narrow the search (pattern, glob, head_limit) to see the rest]` +
        note,
      isError: false,
    };
  }
}
