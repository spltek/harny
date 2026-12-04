/**
 * Reading git's OUTPUT: one parser per format, and the table that says which operation gets
 * which.
 *
 * Git's formats are chosen in `git-args.ts` to be parseable (`-z`, `--numstat`, `for-each-ref`
 * formats, diff metadata), so this is parsing, not guessing. The rewrites of the paths inside
 * those formats live in `git-paths.ts`, the patch surgery in `git-patch.ts` and the page
 * arithmetic in `paging.ts`: a new git field changes this file, and only this file.
 *
 * Pure: text in, text out, no process, no platform quirks.
 */

import path from "node:path";

import { DEFAULT_OBJECT_MODE, DIFF_FORMATS, SHORT_OID, type DiffFormat, type GitOperation } from "./git-args";
import type { PathMapper } from "./git-paths";
import { rebasePatch } from "./git-patch";
import { redactConfigValue, redactRemotes, redactSettings } from "./git-redact";
import { paged, pagedBlocks, textLines, unitWord, type PageBounds, type PageLabels } from "./paging";

/** Records of a `-z` stream: empty trailing record dropped. */
function nulRecords(raw: string): string[] {
  return raw.split("\0").filter((r) => r.length > 0);
}

/** The remainder of `record` after its first `n` space-separated tokens, byte for byte.
 * Slicing by position (not `split(" ")` + `join`) keeps a path that contains two spaces
 * intact — which `split`/`join` would silently collapse into one. */
function afterTokens(record: string, n: number): string {
  let at = 0;
  for (let k = 0; k < n; k++) {
    const space = record.indexOf(" ", at);
    if (space === -1) return "";
    at = space + 1;
  }
  return record.slice(at);
}

/**
 * `status --porcelain=v2 --branch -z` → a short, stable report.
 *
 * Re-rendered rather than passed through because the v2 record is 9 columns of object ids
 * that spend context to say nothing, while the XY code — the only part that says what
 * HAPPENED — is a space-separated pair that reads as a blank column.
 */
export function formatStatus(raw: string, map: PathMapper): { headers: string[]; entries: string[] } {
  const records = nulRecords(raw);
  const headers: string[] = [];
  const entries: string[] = [];
  const out = entries;

  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    const kind = record[0];

    if (kind === "#") {
      // The object ids in these records are noise — except ONE, the head commit: without it a
      // reader has no way to cite what it just described, and `log`/`object` cannot be pointed
      // at it. It is printed SHORT (7 chars, git's default abbreviation): a 40-character oid on
      // every call buys nothing that the resolved prefix does not.
      if (record.startsWith("# branch.head ")) {
        const head = record.slice("# branch.head ".length);
        headers.push(head === "(detached)" ? "HEAD: detached (no branch)" : `branch: ${head}`);
      } else if (record.startsWith("# branch.upstream ")) {
        headers.push(`upstream: ${record.slice("# branch.upstream ".length)}`);
      } else if (record.startsWith("# branch.ab ")) {
        headers.push(`with upstream: ${record.slice("# branch.ab ".length)}`);
      } else if (record === "# branch.oid (initial)") {
        headers.push("branch: (no commits yet)");
      } else if (record.startsWith("# branch.oid ")) {
        headers.push(`HEAD: ${record.slice("# branch.oid ".length, "# branch.oid ".length + SHORT_OID)}`);
      }
      continue;
    }

    if (kind === "1" || kind === "2" || kind === "u") {
      const xy = record.slice(2, 4);
      // 1: 8 fields before the path. 2 (rename/copy): 9, and the ORIGINAL path is the next
      // record (that is how `-z` splits it). u (unmerged): 10.
      const fields = kind === "1" ? 8 : kind === "2" ? 9 : 10;
      const relative = afterTokens(record, fields);
      if (kind === "2") {
        const from = map(records[i + 1] ?? "");
        i++; // consumed
        out.push(`${xy} ${from} -> ${map(relative)}`);
      } else {
        // `xy` is printed AS IS: porcelain v2 already spells "unmodified" as `.` (v1 used a
        // space), so a `replace(" ", ".")` here would be dead code that no test can tell apart
        // from its own removal — a branch that only exists to be unverifiable.
        out.push(`${xy} ${map(relative)}`);
      }
      continue;
    }

    if (kind === "?" || kind === "!") {
      const relative = afterTokens(record, 1);
      out.push(`?? ${map(relative)}`); // "!" (ignored) is never requested; unknown is close enough
    }
  }

  return { headers, entries };
}

/** `ls-tree -r -l` (one path per line, after a TAB) and `ls-files -z` (one path per record). */
export function formatFileList(raw: string, map: PathMapper, nul: boolean): { text: string; total: number } {
  const rows = nul
    ? nulRecords(raw).map(map)
    : raw
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => {
          const tab = line.indexOf("\t");
          const meta = tab === -1 ? "" : line.slice(0, tab);
          // `slice(tab + 1)` covers the no-tab case too: `indexOf` says -1, and `slice(0)` is the
          // whole line. The conditional that spelled that out was dead — no test could tell it
          // from its own removal.
          const file = line.slice(tab + 1);
          // No metadata column means no separator either: `"  src/a.ts"` is a path with two
          // spaces glued to it, which no file tool can open.
          return meta ? `${meta}  ${map(file)}` : map(file);
        });
  return { text: rows.join("\n"), total: rows.length };
}

/**
 * `grep -z`: git terminates EVERY match record with a newline and separates its three FIELDS
 * with NUL — `HEAD:a.ts\0 12\0 export ...\nHEAD:b.ts\0 ...` (verified with `xxd` against git
 * 2.4x). The record delimiter is the newline, not the NUL.
 *
 * Walking in TRIPLES assumes the opposite (`path\0 line\0 text\0`) and is wrong from the SECOND
 * match onward: the surplus NUL shifts every group, so one record swallows the next header and the
 * model reads a `HEAD:path` glued to the end of an unrelated line. Splitting on lines first keeps
 * every record aligned, and reading the fields off each line keeps a path containing ":" from
 * being mistaken for a line number — which is the only reason `-z` is requested.
 */
export function formatGrep(raw: string, map: PathMapper, rev = "HEAD"): { text: string; total: number } {
  const out: string[] = [];
  const prefix = `${rev}:`;
  for (const record of raw.split("\n")) {
    const [header, line, ...content] = record.split("\0");
    // A record with no line number describes nothing: printing `path::` would claim a hit at a
    // position git never reported (it is what a truncated stream looks like). This one check is
    // also what drops the EMPTY record a trailing newline leaves behind — a separate `length`
    // guard looked clearer and was unverifiable, because `header` is empty there anyway.
    if (!header || !line) continue;
    // The header carries the revision it searched (`HEAD:src/a.ts`): the rev is NOT part of the
    // path, and mapping it as one would rebase a workspace path onto `HEAD:packages/...`.
    const file = header.startsWith(prefix) ? header.slice(prefix.length) : header;
    // A live line may itself contain NULs (a binary-ish source file): the join puts them back
    // instead of dropping the tail of the match.
    out.push(`${map(file)}:${line}:${content.join("\0")}`);
  }
  return { text: out.join("\n"), total: out.length };
}

/** `grep -l -z`: one NUL-terminated PATH per matching file and nothing else — the "which files"
 * question, which a reader that only needs the file names was answering by reading every match. */
export function formatGrepPaths(raw: string, map: PathMapper, rev = "HEAD"): { text: string; total: number } {
  const prefix = `${rev}:`;
  const paths = nulRecords(raw).map((record) => map(record.startsWith(prefix) ? record.slice(prefix.length) : record));
  return { text: paths.join("\n"), total: paths.length };
}

/** The filters a ref list answers with a HEADER line.
 *
 * The header is part of the answer: `*` beside a branch and two empty tabs are glyphs a reader has
 * to guess at, and a guess about what is in a repository is a wrong statement. Trailing empty
 * columns are dropped for the same reason — most repositories configure no upstream, and a column
 * nobody can name is not information.
 */
function refTable(
  raw: string,
  header: readonly string[],
  toRow: (cells: readonly string[]) => readonly string[],
): { header: string; text: string } {
  const lines = textLines(raw);
  return {
    header: header.join("\t"),
    text:
      lines.length === 0
        ? ""
        : lines
            .split("\n")
            .map((line) => toRow(line.split("\t")).join("\t"))
            .join("\n"),
  };
}

/**`for-each-ref refs/heads refs/remotes` → one row per ref, with the checked-out one marked the way
 * git itself marks it (`* name`), which is also what the header spells out. */
export function formatBranches(raw: string): { header: string; text: string } {
  return refTable(raw, ["name (* = checked out)", "commit", "upstream", "ahead/behind"], (cells) => {
    const [name, head, commit, upstream, track] = cells;
    const row = [head === "*" ? `* ${name}` : name, (commit ?? "").slice(0, SHORT_OID), upstream, track];
    // `cells` is shorter than the header whenever the stream carries fewer fields, and `undefined`
    // joins as an empty string but is NOT `=== ""`: the row would end in tabs that describe
    // columns git never printed. Absent and empty are the same thing here — no value to show.
    while (row.length > 1 && !row[row.length - 1]) row.pop();
    return row;
  });
}

/** `for-each-ref refs/tags` → the COMMIT each tag points at.
 *
 * `%(objectname)` is the tag's OWN object: on an annotated tag that is a ~130-byte tag body, so
 * the id it names cannot be compared with `log`/`blame`/`mergeBase` and `rev-parse` will not turn
 * it into a commit. The peeled `%(*objectname)` is the commit, and it is EMPTY on a lightweight
 * tag, where the tag id already is the commit.
 */
export function formatTags(raw: string): { header: string; text: string } {
  return refTable(raw, ["name", "commit", "date"], (cells) => {
    const [name, object, peeled, date] = cells;
    return [name, (peeled || object || "").slice(0, SHORT_OID), date];
  });
}

/** `--name-only -z`: one NUL-terminated path per changed file, verbatim (never quoted). */
export function formatNameOnly(raw: string, map: PathMapper): { text: string; total: number } {
  const paths = raw
    .split("\0")
    .filter((p) => p.length > 0)
    .map(map);
  return { text: paths.join("\n"), total: paths.length };
}

/**
 * `--name-status -z`: `A\0path\0` per file, except a rename or a copy, which carries the status
 * AND TWO paths (`R100\0old\0new\0`). Reading one path per record would misalign on the first
 * rename and print a path as if it were a status letter.
 */
export function formatNameStatus(raw: string, map: PathMapper): { text: string; total: number } {
  const records = raw.split("\0");
  const out: string[] = [];
  let i = 0;
  while (i < records.length) {
    const status = records[i++];
    if (!status) continue;
    const first = records[i++];
    // No path means the record describes nothing: a lone status (`M`) or the empty tail after the
    // last NUL is not a file, and `M\t` would print a change to a nameless path.
    if (!first) break;
    const renamed = status.startsWith("R") || status.startsWith("C");
    const second = renamed ? records[i++] : undefined;
    // A rename whose SECOND path is missing (a truncated stream, or the empty tail after the last
    // NUL) prints the one path it has: `old -> ` would name a destination that does not exist.
    out.push(second ? `${status}\t${map(first)} -> ${map(second)}` : `${status}\t${map(first)}`);
  }
  return { text: out.join("\n"), total: out.length };
}

/** `--numstat`: `<added>\t<deleted>\t<path>`. Binary files report "-", which is left as is. */
export function formatNumstat(raw: string, map: PathMapper): { text: string; total: number } {
  const rows = raw
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      const parts = line.split("\t");
      if (parts.length < 3) return line;
      const file = parts.slice(2).join("\t");
      return `${parts[0]}\t${parts[1]}\t${map(file)}`;
    });
  return { text: rows.join("\n"), total: rows.length };
}

/** git's own `5 files changed, 120 insertions(+), 79 deletions(-)`, which `--stat` prints LAST. */
const STAT_SUMMARY = /^\s*\d+ files? changed/;
/** What comes after the ` | ` of a stat row: a count and bars, or `Bin`. Anything else (a commit
 * subject that happens to contain ` | `) is not a file row and must not be parsed as one. */
const STAT_GRAPH = /^\s*(?:\d+ [+-]*|Bin\b.*)$/;

/**
 * `--stat`: the `+/-` bars a reader recognises, which `--numstat` does not draw.
 *
 * The name column is the one part that can lie. git abbreviates a long path to `.../name.cs`,
 * and that is not a path any file tool can open — which is why the name is MAPPED when it is
 * whole and passed through untouched when it is not (mapping `.../x` would prepend `../` to an
 * ellipsis and turn a visible abbreviation into a wrong path).
 */
export function formatStat(raw: string, map: PathMapper): { rows: string[]; summary: string } {
  const rows: string[] = [];
  let summary = "";
  for (const line of raw.split("\n")) {
    if (line.trim().length === 0) continue;
    if (STAT_SUMMARY.test(line)) {
      // In a `log` this line closes EVERY commit, and a per-commit total in the middle of a page
      // of changes reads as the total of the page. Only the last one (a `diff`, a `show`) is
      // the summary of the whole change, and it is kept as the page's tail.
      summary = line.trim();
      continue;
    }
    // The separator is the LAST ` | `: the bars are only `+` and `-`, so the only other pipe can
    // be inside the path (`a | b.cs`).
    const cut = line.lastIndexOf(" | ");
    const graph = cut < 0 ? undefined : line.slice(cut + 3);
    if (graph === undefined || !STAT_GRAPH.test(graph)) {
      rows.push(line); // a `log`'s commit header line, or a subject that contains " | "
      continue;
    }
    const name = line.slice(0, cut).trim();
    const abbreviated = name.startsWith(".../") || name.includes("/.../");
    rows.push(` ${abbreviated ? name : map(name)} | ${graph}`);
  }
  return { rows, summary };
}

/** Everything a renderer may need. Passed as one object so a new operation needs no new
 * parameter threaded through a call chain — and so a renderer cannot read anything else. */
export interface RenderContext {
  readonly map: PathMapper;
  readonly args: Readonly<Record<string, unknown>>;
  readonly offset: number;
  readonly limit: number;
  /** The character budget the render may spend, footer included. Absent means unlimited: a
   * renderer that has no budget must not invent one, and the caller truncates as a backstop. */
  readonly maxChars?: number;
  readonly toplevel: string;
  readonly workspace: string;
  /** The exit code of the command that produced `raw`. Some operations ANSWER with it —
   * `mergeBase --is-ancestor` prints nothing and exits 0 or 1 — and a renderer that cannot see
   * it would have to guess the answer from an empty string. */
  readonly code: number;
  /** The stdout that produced `raw` was CUT at the capture cap before this render, so any total
   * counted from it is a FLOOR. A renderer that prints a total must say so; one that ignores this
   * prints `2 files` about a change of 5, and the reader stops looking. */
  readonly truncated?: boolean;
}

/** One operation's stdout → the text the model reads. `raw` is the stdout of THAT operation's
 * command (for `info`, of the status command that sums up the state). */
export type Renderer = (raw: string, ctx: RenderContext) => string;

/** `stat: true` may arrive as a string from a model; both spellings mean the summary. */
function hasFlag(args: Readonly<Record<string, unknown>>, key: string): boolean {
  return args[key] === true || args[key] === "true";
}

/**
 * The page of an operation that GIT itself paged (`log`): the tool asks for ONE LINE MORE than
 * the page, and that extra line is the whole signal that a next page exists.
 *
 * Without it the footer would have to either invent a total or claim the page is the end of the
 * history — and "10 commits" out of 900 is worse than no number at all.
 */
function windowed(text: string, unit: string, ctx: RenderContext): string {
  const lines = text.length === 0 ? [] : text.split("\n");
  if (lines.length === 0) return ctx.offset === 0 ? `no ${unit}` : `[offset ${ctx.offset} is past the end]`;
  const render = (size: number): string => {
    const page = lines.slice(0, size);
    // A CUT stream has no last line to compare against, so "nothing more" cannot be read off
    // `size < lines.length`: past the cap, the absence of a next page means only that the bytes
    // were never captured.
    const more = size < lines.length || ctx.truncated === true;
    const to = ctx.offset + page.length;
    const total = to + (more ? 1 : 0);
    const next = more ? ` — use offset ${to} for the next page` : "";
    const noun = unitWord(unit, total);
    const cut = ctx.truncated ? "; the rest is past the capture cap — narrow the request" : "";
    return `${page.join("\n")}\n\n[${more ? "at least " : ""}${total} ${noun}; showing ${ctx.offset + 1}-${to}${next}${cut}]`;
  };
  // The page is the LONGEST ONE THAT FITS the budget, and any line left out for ROOM is what
  // makes it "at least": a footer sliced off by the output cap loses the only count the answer
  // has, and a count that survives a slice describes text nobody can see. Without this, a page
  // cut for size read as the whole history.
  const max = ctx.maxChars ?? Number.POSITIVE_INFINITY;
  let size = Math.min(ctx.limit, lines.length);
  let out = render(size);
  while (size > 1 && out.length > max) {
    size -= 1;
    out = render(size);
  }
  return out;
}

/** How many lines of a file-at-a-revision a call gets when it asks for ONE of them. */
const BLOB_PAGE = 200;

/**
 * `show` with a `path`: the file AT that revision, optionally one REGION of it.
 *
 * A committed file can be thousands of lines and the question is nearly always about a function,
 * so `line_start`/`line_end` slice HERE, in the tool: git has no option for it (`git show`
 * prints the blob and that is all), and a model that has to read a 20 KB prefix to find line 900
 * spends its context on the way there. The footer is not decoration — it says which lines of how
 * many, so the next call can ask for the rest instead of assuming it read the whole file.
 */
function blobRegion(raw: string, ctx: RenderContext): string {
  const lines = raw.split("\n");
  // A trailing newline ends the last line, it does not start an empty one. (No `length` guard:
  // `split` never returns an empty array, so it would be a branch no input can take.)
  if (lines[lines.length - 1] === "") lines.pop();
  const asked = (key: string): number | undefined => {
    const n = Number(ctx.args[key]);
    return Number.isInteger(n) && n > 0 ? n : undefined;
  };
  const start = asked("line_start") ?? 1;
  const end = asked("line_end") ?? start + BLOB_PAGE - 1;
  let stop = end;
  let slice = lines.slice(start - 1, stop);
  if (slice.length === 0) {
    return `[the file at this revision has ${lines.length} line(s): ${start}-${end} is past the end]`;
  }
  const render = (): string => {
    const last = start + slice.length - 1;
    const more = last < lines.length ? ` — ask line_end ${last + 1} for the rest` : "";
    return `${slice.join("\n")}\n\n[lines ${start}-${last} of ${lines.length}${more}]`;
  };
  let out = render();
  // Same contract as the paged renders: the footer is the only thing that says WHICH lines these
  // are, so the region shrinks until it fits rather than losing it to the output cap.
  const max = ctx.maxChars ?? Number.POSITIVE_INFINITY;
  while (slice.length > 1 && out.length > max) {
    stop -= 1;
    slice = lines.slice(start - 1, stop);
    out = render();
  }
  return out;
}

/** The format a call asked for, read the same way `git-args` reads it: one place decides the argv,
 * this reads back the decision — `stat: true` included, so an older caller keeps its summary. */
function formatOf(args: Readonly<Record<string, unknown>>): DiffFormat {
  const raw = args.format;
  const asked = typeof raw === "string" ? (raw.trim() as DiffFormat) : undefined;
  if (asked && DIFF_FORMATS.includes(asked)) return asked;
  return hasFlag(args, "stat") ? "stat" : "patch";
}

/**
 * A patch, split at the FILE boundaries it already has.
 *
 * Everything before the first `diff --git` is the COMMIT HEADER (`show` prints it), and it is not
 * a paged entry: it is the identity of the change, and a page that dropped it would answer about
 * a diff nobody can attribute. Every `diff --git` starts one block, and a block is NEVER cut: a
 * hunk whose `@@` header went to the previous page is not a patch, it is a transcript.
 */
function splitPatch(raw: string): { head: string[]; blocks: string[] } {
  const head: string[] = [];
  const blocks: string[] = [];
  let current: string[] | undefined;
  for (const line of raw.split("\n")) {
    if (line.startsWith("diff --git ")) {
      if (current) blocks.push(current.join("\n"));
      current = [line];
    } else if (current) current.push(line);
    else head.push(line);
  }
  if (current) blocks.push(current.join("\n"));
  // git ends every block with a newline; left in, the blank line before the footer would be
  // counted as an entry and the next page would start on nothing.
  return {
    head: head.filter((line) => line.trim() !== ""),
    blocks: blocks.map((block) => block.replace(/\n+$/, "")).filter((block) => block !== ""),
  };
}

/**
 * The page room left after the lines that come BEFORE it.
 *
 * `info`/`status` print headers and then a page, and the budget is for the WHOLE answer: a page
 * built to the full cap pushes its own footer past the cap, and the truncation that follows cuts
 * exactly the line that says how much there is. One budget, spent top-down.
 */
function roomAfter(ctx: RenderContext, head: readonly string[]): PageBounds {
  return {
    offset: ctx.offset,
    limit: ctx.limit,
    // A CUT stream makes every total a floor: the page can still be honest about its RANGE, and the
    // footer is what must stop claiming to know how much there is.
    ...(ctx.truncated ? { truncated: true } : {}),
    maxChars: ctx.maxChars === undefined ? undefined : Math.max(0, ctx.maxChars - head.join("\n").length - 1),
  };
}

/** A patch WITH its commit header, paged one FILE at a time. */
function patchPage(raw: string, ctx: RenderContext): string {
  const { head, blocks: all } = splitPatch(rebasePatch(raw, ctx.map));
  // A CUT stream can stop in the middle of a file, and half a diff reads like a whole one: the
  // trailing block is dropped while another one remains to be shown. With a single block nothing is
  // dropped — the file nowhere did anything wrong — and the footer's `at least` carries the warning.
  const blocks = ctx.truncated && all.length > 1 ? all.slice(0, -1) : all;
  const page = pagedBlocks(blocks, "files", roomAfter(ctx, head), { empty: "no changes" });
  return head.length === 0 ? page : [...head, page].join("\n");
}

/** The `%h\t%ad\t%an\t%s` line the CALLER asked for, in `LOG_FORMAT`. It identifies the
 * commit, so it is not a file: counted as one, `show --numstat` announced `2 files` for one and
 * an agent told to trust the footer concluded it had lost a row that never existed. */
const COMMIT_HEADER = /^[0-9a-f]{7}\t\d{4}-\d{2}-\d{2}\t/;

/**
 * The commit header hoisted out of the COUNTED rows.
 *
 * Only `show` prefixes exactly one, and it belongs above the page: it is the subject of the whole
 * answer, not an entry of it. `log` interleaves one per commit and counts them on purpose (see
 * `changes`), so it is left alone.
 */
function takeCommitHeader(text: string, ctx: RenderContext): { head: string[]; rows: string } {
  if (ctx.args.operation !== "show" || text.length === 0) return { head: [], rows: text };
  const lines = text.split("\n");
  let end = 0;
  const head: string[] = [];
  while (end < lines.length && (COMMIT_HEADER.test(lines[end]) || lines[end].trim() === "")) {
    if (COMMIT_HEADER.test(lines[end])) head.push(lines[end]);
    end += 1;
  }
  return { head, rows: lines.slice(end).join("\n") };
}

/** A non-patch format, paged: the commit header stays above the page and OUT of the count. */
function pagedRows(text: string, ctx: RenderContext, unit: string, labels: PageLabels): string {
  const { head, rows } = takeCommitHeader(text, ctx);
  const page = paged(rows, unit, roomAfter(ctx, head), labels);
  return head.length === 0 ? page : [...head, page].join("\n");
}

/** `diff`/`show`/`log`: a patch, a per-file summary, a name list, or one line per commit. */
function diffShaped(raw: string, ctx: RenderContext): string {
  const format = formatOf(ctx.args);
  // `log` with a summary lists one row per file PER COMMIT, so the rows of the page are not a
  // total of distinct files: `files` would read as "the repository has 2 files". `changes` says
  // what the number actually counts, and the page is still only "at least" when it is full.
  const log = ctx.args.operation === "log";
  const unit = log ? "changes" : "files";
  // `no changes` rather than `no files`: the claim is about the two revisions that were
  // compared, and "the repository has no files" is a different — and false — statement.
  const empty = "no changes";
  if (format === "name-only") return pagedRows(formatNameOnly(raw, ctx.map).text, ctx, unit, { empty });
  if (format === "name-status") return pagedRows(formatNameStatus(raw, ctx.map).text, ctx, unit, { empty });
  if (format === "numstat") return pagedRows(formatNumstat(raw, ctx.map).text, ctx, unit, { empty });
  if (format === "stat") {
    const stat = formatStat(raw, ctx.map);
    // A `log`'s summary line closes each commit, so it is not the answer's total; only `diff`
    // and `show` have ONE change, and there the line is the tail of the page.
    return pagedRows(stat.rows.join("\n"), ctx, unit, { empty, tail: log ? undefined : stat.summary });
  }
  if (log) {
    // `log` is paged BY GIT (see `--max-count` in git-args): the page arrives already cut, so
    // slicing it again here would return an empty first page.
    return windowed(textLines(raw), "commits", ctx);
  }
  // `limit`/`offset` are the whole reason this op has a page: the patch is the ONE format with
  // no size of its own, so it is the one that must refuse to dump 20 KB and say nothing.
  return patchPage(raw, ctx);
}

/**
 * The rendering STRATEGY, one entry per operation.
 *
 * This is the table that keeps `GitTool` free of `switch`: the tool's job is to probe the root,
 * translate a path, run an argv and cap the result — deciding what an operation's output MEANS
 * belongs here, next to the parsers it uses. `Record<GitOperation, …>` makes the compiler
 * demand an entry for every operation, so "added the command, forgot the reader" cannot happen.
 */
export const RENDERERS: Readonly<Record<GitOperation, Renderer>> = {
  info: (raw, ctx) => {
    const status = formatStatus(raw, ctx.map);
    const where = [`repository root: ${ctx.toplevel}`];
    if (path.resolve(ctx.toplevel) !== path.resolve(ctx.workspace)) {
      // Said explicitly, because the alternative is a model that reads "../src/a.ts" as a
      // typo: the workspace is a subdirectory, and paths are still workspace-relative.
      where.push(`workspace: ${ctx.workspace} — a SUBDIRECTORY of the root (paths below are workspace-relative)`);
    }
    const head = [...where, ...status.headers];
    return [...head, paged(status.entries.join("\n"), "changed entries", roomAfter(ctx, head))].join("\n");
  },

  status: (raw, ctx) => {
    const status = formatStatus(raw, ctx.map);
    const head = status.headers;
    return [...head, paged(status.entries.join("\n"), "changed entries", roomAfter(ctx, head))].join("\n");
  },

  diff: (raw, ctx) => diffShaped(raw, ctx),
  show: (raw, ctx) => {
    // With a `path`, `show` is "the blob at that revision" — not a diff, so neither the patch
    // rebase nor the numstat summary applies, and the line window does.
    const isBlob = typeof ctx.args.path === "string" && ctx.args.path.trim() !== "";
    return isBlob ? blobRegion(raw, ctx) : diffShaped(raw, ctx);
  },
  log: (raw, ctx) => {
    // `count: true` ran `rev-list --count`: the answer is ONE number, and it is the only total a
    // page of commits cannot give (a page can only ever say "at least N").
    if (hasFlag(ctx.args, "count")) {
      const total = raw.trim();
      const what = typeof ctx.args.rev === "string" && ctx.args.rev.trim() !== "" ? ctx.args.rev : "HEAD";
      return `${total} commit(s) in \`${what}\``;
    }
    return diffShaped(raw, ctx);
  },

  mergeBase: (raw, ctx) => {
    if (hasFlag(ctx.args, "is_ancestor")) {
      // The answer IS the exit code: git prints nothing either way.
      return ctx.code === 0
        ? `true — \`${String(ctx.args.a)}\` is an ancestor of \`${String(ctx.args.b)}\``
        : `false — \`${String(ctx.args.a)}\` is NOT an ancestor of \`${String(ctx.args.b)}\``;
    }
    const sha = raw.trim();
    if (!sha) return "no common ancestor: the two histories are unrelated (or a revision does not exist)";
    // The common ancestor is a COMMIT like any other: printed at the one width, so the id can be
    // copied into `log`/`blame` and compared with what those print.
    return sha.slice(0, SHORT_OID);
  },

  blame: (raw, ctx) => paged(textLines(raw), "lines", ctx),
  branches: (raw, ctx) => {
    const table = formatBranches(raw);
    if (!table.text) return "no refs";
    return [table.header, paged(table.text, "refs", roomAfter(ctx, [table.header]))].join("\n");
  },
  tags: (raw, ctx) => {
    const table = formatTags(raw);
    if (!table.text) return "no refs";
    return [table.header, paged(table.text, "refs", roomAfter(ctx, [table.header]))].join("\n");
  },

  files: (raw, ctx) => {
    const list = formatFileList(raw, ctx.map, ctx.args.source === "worktree");
    return paged(list.text, "paths", ctx);
  },

  grep: (raw, ctx) => {
    // The revision we searched is the prefix git prints in front of every path.
    const rev = typeof ctx.args.rev === "string" && ctx.args.rev.length > 0 ? ctx.args.rev : "HEAD";
    // `-l` streams PATHS, not matches: parsing them as `path:line:text` would print a path with a
    // fabricated `::` after it, and it is a different unit to count.
    if (hasFlag(ctx.args, "files_with_matches")) return paged(formatGrepPaths(raw, ctx.map, rev).text, "files", ctx);
    const matches = formatGrep(raw, ctx.map, rev);
    return paged(matches.text, "matches", ctx);
  },

  object: (raw, ctx) => {
    const mode = typeof ctx.args.mode === "string" ? ctx.args.mode.trim() : DEFAULT_OBJECT_MODE;
    // `pretty` is the object's CONTENT: windowed in lines like a blob at a revision, so a 5 MB
    // file is a readable page with a `line_end` to continue from instead of a 20 KB prefix.
    if (mode === "pretty") return blobRegion(raw, ctx);
    return raw.trim() || `[no object \`${String(ctx.args.rev)}\` in this repository]`;
  },

  // A line per remote and per fetch/push URL. Empty output is an ANSWER here: "no remotes" is
  // exactly what a model must not have to guess, because the wrong guess is a false statement.
  // The URL is masked on the way out: a remote may carry `user:token@`, and a token is not part of
  // this answer (`git-redact.ts` says which shapes, and why the shape and not the host).
  remotes: (raw, ctx) => paged(textLines(redactRemotes(raw)), "remote entries", ctx),

  // Same rule for the settings: `extraheader` holds an `Authorization:` line and `credential.*` can
  // hold a token inside a helper command, so their VALUES never reach the transcript. Redacted per
  // RECORD (the argv asks git for `-z`, so a value with a newline in it cannot split a secret in two
  // and get half of it published), and one record is one line, which is what `paged` counts: the
  // join below is the WHOLE of the page's line arithmetic — one record in, one line counted.
  config: (raw, ctx) =>
    hasFlag(ctx.args, "list")
      ? paged(redactSettings(raw).join("\n"), "settings", ctx)
      : redactConfigValue(ctx.args.get, raw).trim() || "[not set in this repository's local config]",

  // `reflog` is paged by GIT (max-count + offset in git-args), exactly like `log`.
  reflog: (raw, ctx) => windowed(textLines(raw), "reflog entries", ctx),
};
