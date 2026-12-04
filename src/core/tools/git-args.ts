/**
 * ARGV for the Git tool: a FIXED template per operation.
 *
 * The rule this file exists for: the model NEVER composes a command line. It picks an
 * OPERATION and supplies a few VALUES; every token that decides what git does comes from
 * the templates below. Values reach argv as whole elements and never through a shell, so
 * nothing is split, quoted or expanded.
 *
 * The one character that can still turn a VALUE into an OPTION is a leading "-", and that
 * is refused for every value. It is not pedantry: `-c core.pager=<anything>` and
 * `--upload-pack=<anything>` are how a "read-only git" becomes a shell with extra steps,
 * and a value is the only part of the argv the model controls.
 *
 * Pure on purpose: no process, no filesystem, no platform. What this module decides IS the
 * security boundary, so it is the part that must be provable without spawning anything.
 */

import { DEFAULT_PAGE } from "./paging";

export type GitOperation =
  | "info"
  | "status"
  | "diff"
  | "log"
  | "show"
  | "blame"
  | "branches"
  | "tags"
  | "files"
  | "grep"
  | "mergeBase"
  | "object"
  | "remotes"
  | "config"
  | "reflog";

export const GIT_OPERATIONS: readonly GitOperation[] = [
  "info",
  "status",
  "diff",
  "log",
  "show",
  "blame",
  "branches",
  "tags",
  "files",
  "grep",
  "mergeBase",
  "object",
  "remotes",
  "config",
  "reflog",
];

/** How a diff-shaped command reports. `patch` is the default; the others answer "which files". */
export type DiffFormat = "patch" | "stat" | "numstat" | "name-only" | "name-status";

export const DIFF_FORMATS: readonly DiffFormat[] = ["patch", "stat", "numstat", "name-only", "name-status"];

/** The `mode` a `object` call means when it names none: the answer that costs one line, and the
 * one the renderer compares against. Declared ONCE here because git-args builds the argv and
 * git-format reads the mode back — two spellings of "the default" would drift. */
export const DEFAULT_OBJECT_MODE = "type";

/**
 * The parameters each operation READS, and the only ones it accepts.
 *
 * A key that is not listed here is REFUSED, not ignored — and that is the point. `format:
 * "name-status"` on `diff` used to build a patch, so a model that asked "which files changed"
 * got 20 KB of hunks and a careful reader could conclude nothing had. An ignored parameter is
 * worse than a missing one: the missing one shows up in the error, the ignored one returns a
 * plausible answer to a question nobody asked.
 *
 * `limit`/`offset` are not in the table: EVERY operation is paged, so `validateArgs` adds them.
 * An operation cannot forget them and a caller cannot smuggle them past the check.
 */
const PARAMETERS: Readonly<Record<GitOperation, readonly string[]>> = {
  info: ["untracked", "path"],
  status: ["untracked", "path"],
  diff: ["rev", "path", "staged", "format", "stat", "context"],
  log: [
    "rev",
    "path",
    "author",
    "since",
    "until",
    "message",
    "pickaxe",
    "pickaxe_regex",
    "follow",
    "all",
    "stat",
    "format",
    "count",
    "parents",
  ],
  show: ["rev", "path", "stat", "format", "context", "parents", "line_start", "line_end"],
  blame: ["path", "rev", "line_start", "line_end"],
  branches: ["contains", "points_at"],
  tags: ["contains", "points_at"],
  files: ["rev", "source"],
  grep: ["pattern", "rev", "path", "ignore_case", "fixed", "files_with_matches"],
  mergeBase: ["a", "b", "is_ancestor"],
  object: ["rev", "mode", "line_start", "line_end"],
  remotes: [],
  config: ["list", "get"],
  reflog: ["ref"],
};

/** Every key an operation takes: its own plus the page. Sorted, so the refusal reads as a list. */
export function acceptedParameters(operation: GitOperation): string[] {
  return [...PARAMETERS[operation], "limit", "offset"].sort();
}

function validateArgs(operation: GitOperation, args: Record<string, unknown>): void {
  const allowed = new Set(["operation", ...acceptedParameters(operation)]);
  // `undefined`/`null` mean "not given" everywhere in this tool; only a real value is a mistake.
  const unknown = Object.keys(args).filter((k) => args[k] !== undefined && args[k] !== null && !allowed.has(k));
  if (unknown.length === 0) return;
  fail(
    `unknown parameter ${unknown.map((k) => `"${k}"`).join(", ")} for "${operation}": it takes ` +
      `${acceptedParameters(operation).join(", ")}.`,
  );
}

export type GitBuildResult = { ok: true; operation: GitOperation; argv: string[] } | { ok: false; error: string };

/** Never start a pager: it would block the child until the timeout, holding a process and
 * returning nothing. `git --no-pager <cmd>` is the only form that survives every version. */
const BASE = ["--no-pager"];

/** Diff-shaped output must be the DATA, never a rendering. An external diff driver or a
 * textconv filter is arbitrary code from the user's config, and a colour escape is context
 * spent on terminal decoration. */
const DIFF_SAFE = ["--no-color", "--no-ext-diff", "--no-textconv"];

/** One commit per line: hash, date, author, subject. No paths here — see `log`'s numstat. */
export const LOG_FORMAT = "%h%x09%ad%x09%an%x09%s";

/** One reflog entry per line: the commit, the SELECTOR (`HEAD@{3}`), the date and the action.
 * The selector is what makes the entry addressable — `HEAD@{3}` is a revision the tool can be
 * asked about, and it exists nowhere in `git log`. */
export const REFLOG_FORMAT = "%h%x09%gd%x09%ad%x09%gs";

/**
 * The same line with the PARENTS right after the hash (`parents: true`).
 *
 * The parents are the topology, and topology is the one thing a line-oriented listing throws
 * away: with them the model can see that `a631009` is a merge of two branches and that
 * `730d231` continues one of them, and it can answer "is this branch merged" without a graph
 * renderer, an ASCII drawing, or a `--graph` flag that would re-indent every line. It is a
 * COLUMN and not a second command, so the page still counts commits and not lines.
 */
export const LOG_FORMAT_PARENTS = "%h%x09%p%x09%ad%x09%an%x09%s";

/** `log`/`show`: the format for this call. */
function commitFormat(args: Record<string, unknown>): string {
  return flag(args, "parents") ? LOG_FORMAT_PARENTS : LOG_FORMAT;
}

/**
 * The exit codes that are an ANSWER rather than a failure, per operation.
 *
 * `git grep` exits 1 when nothing matched — a legitimate "no matches", and reporting it as an
 * error would tell the model that the search could not be performed. `git diff`/`log`/`show`
 * exit 0 for "nothing to show", so grep is the only listing here. `git merge-base` exits 1 for
 * "no common ancestor" and for `--is-ancestor` "no" — an answer both times, and the second one
 * is the whole point of the option: without it the model would have to infer ancestry from an
 * empty diff. The table is COMPLETE over the operations, so "this call failed" is always a
 * decision made here and never a fallback: a new operation has to say out loud that it has no
 * answer code, and the empty list IS that statement.
 */
export const ANSWER_EXIT_CODES: Readonly<Record<GitOperation, readonly number[]>> = {
  info: [],
  status: [],
  diff: [],
  log: [],
  show: [],
  blame: [],
  branches: [],
  tags: [],
  files: [],
  grep: [1],
  mergeBase: [1],
  object: [],
  remotes: [],
  // `git config <key>` exits 1 when the key is simply not set. That is the answer to the question
  // ("no such setting in this repository") and reporting it as a broken call would send the model
  // looking for a mistake in its own arguments.
  config: [1],
  reflog: [],
};

/**
 * Is this command's stdout a NUL-delimited TEXT stream?
 *
 * Read off the argv we built, never declared twice: the parser downstream splits on "\0", so
 * the flag that produces those separators IS the fact — asking for `-z` and decoding `-z`
 * cannot drift apart into "git sends NULs, the runner calls it binary, the tool prints a blob".
 */
export function nulDelimited(argv: readonly string[]): boolean {
  return argv.includes("-z");
}

const MAX_TAG_CHARS = 500;
/** Characters of an object id the tool PRINTS. One width everywhere (`log`, `blame`, `info`,
 * `mergeBase`, `branches`, `tags`) because two widths for the same id are two ids to a reader:
 * git's own default varies with the repository, so the templates ask for it instead. `git log`
 * prints 7 in a small repo and 8 in a larger one, `git blame` always 8 — coherence has to be
 * requested, not assumed. */
export const SHORT_OID = 7;
/** Columns `--stat` is laid out in. Wide enough that a real path is printed WHOLE (a name that
 * does not fit is abbreviated to `.../x.cs`, which is not a path), and FIXED so the same call
 * prints the same bars on every machine — the child has no terminal to measure. */
const STAT_WIDTH = 200;
const MAX_PATH_CHARS = 1024;
const MAX_LIMIT = 500;
/** The page size git itself is asked for is `DEFAULT_PAGE`, the SAME constant the renderer
 * compares against: `windowed` can only tell a full page from the end of the history by seeing
 * `limit + 1` lines come back, so a second default here would make a capped page read as the
 * whole history (that is exactly how "51 commits" was printed for a 2541-commit log). */
const MAX_OFFSET = 1_000_000;
const MAX_CONTEXT = 50;
const DEFAULT_CONTEXT = 3;

/** A refusal raised while validating: the entry point turns it into `{ ok: false }`. */
class Invalid extends Error {}

function fail(message: string): never {
  throw new Invalid(message);
}

/** One model-supplied value, checked. Absent/blank reads as "not given". */
function value(args: Record<string, unknown>, key: string, max: number, what: string): string | undefined {
  const raw = args[key];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") fail(`"${key}" must be a string (${what}).`);
  const v = raw.trim();
  if (!v) return undefined;
  if (v.length > max) fail(`"${key}" is longer than ${max} characters.`);
  // A control character (a newline above all) has no legitimate use inside ONE argv element,
  // and it is what a value would need to smuggle a second line into the output.
  if (/[\u0000-\u001f\u007f]/.test(v)) fail(`"${key}" contains a control character.`);
  if (v.startsWith("-")) {
    fail(
      `"${key}" must not begin with "-": a value that looks like an option is how a read command ` +
        `becomes a different one. Use the tool's own parameters (rev, path, stat, staged, context, …).`,
    );
  }
  return v;
}

function integer(args: Record<string, unknown>, key: string, min: number, max: number): number | undefined {
  const raw = args[key];
  if (raw === undefined || raw === null || raw === "") return undefined;
  // `Number` reads both a number and the numeric string a model sends instead of one, so there
  // is no `typeof` branch here to get wrong: the only value it would have singled out is the
  // number it already converts correctly.
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) fail(`"${key}" must be an integer between ${min} and ${max}.`);
  return n;
}

/** Models habitually send booleans as strings; accepting "true"/"false" is not laxity, it
 * saves a turn. Anything else is refused out loud instead of being read as `true`. */
function flag(args: Record<string, unknown>, key: string, fallback = false): boolean {
  const raw = args[key];
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw === "boolean") return raw;
  if (raw === "true") return true;
  if (raw === "false") return false;
  fail(`"${key}" must be true or false.`);
}

/** The filters a HISTORY walk shares: `log` and `log count` ask git the same question about the
 * same commits, so they read ONE mapping. Written twice, the day one copy gained `until` the
 * `count` would have silently reported the size of a different history. */
function historyFilters(args: Record<string, unknown>): string[] {
  const author = value(args, "author", MAX_TAG_CHARS, "an author name or pattern");
  const since = value(args, "since", MAX_TAG_CHARS, 'a date or a relative age (e.g. "2 weeks ago")');
  const until = value(args, "until", MAX_TAG_CHARS, 'a date or a relative age (e.g. "yesterday")');
  const message = value(args, "message", MAX_TAG_CHARS, "a pattern to match in the commit message");
  const pickaxe = value(args, "pickaxe", MAX_TAG_CHARS, "a string to look for in the added/removed lines");
  return [
    ...(flag(args, "all") ? ["--all"] : []),
    ...(author ? [`--author=${author}`] : []),
    ...(since ? [`--since=${since}`] : []),
    ...(until ? [`--until=${until}`] : []),
    ...(message ? [`--grep=${message}`] : []),
    // Attached, never a separate element: `-S` followed by a value lets anything that reparses
    // the argv read that value as an option.
    ...(pickaxe ? [flag(args, "pickaxe_regex") ? `-G${pickaxe}` : `-S${pickaxe}`] : []),
  ];
}

/** `--` before a path: from there on git reads PATHS, so a path can never be re-read as a
 * revision or an option — the same guarantee the leading "-" check gives, from the other side. */

/** The revision a ref list is filtered to (`contains`/`points_at`): "which refs have this commit"
 * and "which refs point AT it". Both take ONE object, so a range is refused here with the reason
 * instead of reaching git as a usage error. */
function revFilter(args: Record<string, unknown>, key: string): string | undefined {
  const rev = value(args, key, MAX_TAG_CHARS, "a revision");
  if (rev && rev.includes("..")) fail(`"${key}" takes ONE revision, not a range: pass a commit such as HEAD.`);
  return rev;
}

function pathArgs(path: string | undefined): string[] {
  return path ? ["--", path] : [];
}

/** `format` is the model's parameter; `stat: true` is the older boolean and means exactly `stat`.
 * One reading of the two, so the argv and the renderer can never disagree about the answer. */
function diffFormat(args: Record<string, unknown>): DiffFormat {
  const raw = args.format;
  if (raw === undefined || raw === null) return flag(args, "stat") ? "stat" : "patch";
  const format = typeof raw === "string" ? (raw.trim() as DiffFormat) : undefined;
  if (!format || !DIFF_FORMATS.includes(format)) fail(`"format" must be one of: ${DIFF_FORMATS.join(", ")}.`);
  return format;
}

/** What goes in a diff-shaped command: a summary, or the patch itself. IN THE SUMMARY renames
 * become delete+add (`--no-renames`), because git's compact `dir/{a => b}/f.ts` form is not a
 * path that exists on disk, and the model would try to open it. The patch keeps renames: its
 * header carries them explicitly. */
function diffBody(args: Record<string, unknown>): string[] {
  switch (diffFormat(args)) {
    // `--stat` DRAWS the `+/-` bars and closes with `N files changed, …`: it is the format a
    // reader recognises, and it used to be built as `--numstat`, which is a different answer
    // under the same name (two enum values, one behaviour). The width is FIXED rather than read
    // from a terminal the child does not have: an unpinned width makes the same call print
    // different bars on different machines, and truncating a path in the middle (`.../x.cs`)
    // hands back a name that is not a path.
    case "stat":
      return ["--stat", `--stat-width=${STAT_WIDTH}`, "--no-renames"];
    case "numstat":
      return ["--numstat", "--no-renames"];
    // `-z`: git's default quoting turns a non-ASCII path into `"src/\303\250.ts"`, which is not a
    // path any file tool can open. NUL-separated output is verbatim and unambiguous.
    case "name-only":
      return ["--name-only", "-z"];
    case "name-status":
      return ["--name-status", "-z"];
    case "patch": {
      const context = integer(args, "context", 0, MAX_CONTEXT) ?? DEFAULT_CONTEXT;
      return ["-p", `-U${context}`];
    }
  }
}

/**
 * The body of a LISTING (`log`): a per-file summary when asked, and NOTHING otherwise.
 *
 * `diffBody` must not be reused here for the patch: a patch attached to every line of a commit
 * list turns "3 commits" into "80 commits", because the renderer counts lines. The NAME formats
 * are refused instead of honoured, and not out of laziness: `git log --name-only -z` prints the
 * commit header BEFORE the NUL-separated paths, so a record parser reads that header as a
 * filename — a wrong answer dressed as a right one.
 */
function logBody(args: Record<string, unknown>): string[] {
  const format = diffFormat(args);
  if (format === "stat" || format === "numstat") return diffBody(args);
  if (args.format !== undefined && args.format !== null) {
    fail(
      `"log" cannot return format "${format}": a history listing is one line per commit. Use format "stat" ` +
        'for the files each commit touched, or "diff"/"show" for the names of ONE change.',
    );
  }
  return [];
}

/** The argv of one operation, WITHOUT the `--no-pager` prefix (added by the entry point). */
function commandsFor(operation: GitOperation, args: Record<string, unknown>): string[] {
  // `info` IS the status report, normalised ONCE here: the repository ROOT is context the tool
  // probes before building any argv (it needs it to map paths anyway), not a second command.
  // Asking `rev-parse` here would run it twice and render a second, unrelated block of text.
  const op = operation === "info" ? "status" : operation;
  switch (op) {
    case "status":
      // `-uall`, not git's default `normal`: a normal listing COLLAPSES an untracked directory
      // into `?? packages/app/docs/`, which is a path the model cannot Read and a reformatting
      // of the tree it cannot see. Every untracked FILE is what a file tool needs.
      // Untracked files are listed by default; `untracked: false` is the only difference, and it
      // changes what is LISTED, never what counts as modified.
      return [
        "status",
        "--porcelain=v2",
        "--branch",
        flag(args, "untracked", true) ? "--untracked-files=all" : "--untracked-files=no",
        "-z",
        ...pathArgs(value(args, "path", MAX_PATH_CHARS, "a path inside the repository")),
      ];

    case "diff": {
      const rev = value(args, "rev", MAX_TAG_CHARS, "a revision or an A..B range");
      const path = value(args, "path", MAX_PATH_CHARS, "a path inside the repository");
      // Refused HERE, not by git: `git diff --cached HEAD~1..HEAD` exits 129 and dumps 40 lines of
      // usage, which reads like a broken tool instead of a wrong question. The two are exclusive
      // because `--cached` compares the INDEX with a tree, while a range names two commits.
      if (flag(args, "staged") && rev) {
        fail(
          '"staged" and "rev" cannot be combined: "staged" compares the index with HEAD, "rev" compares two commits. ' +
            'Use "staged": true alone for what is about to be committed, or "rev": "HEAD~1..HEAD" for a range.',
        );
      }
      return [
        "diff",
        ...DIFF_SAFE,
        // The `index abc..def` line of a patch is an id the reader may copy: same width as every
        // other id, including the ones `log`/`show` print over the same change.
        `--abbrev=${SHORT_OID}`,
        ...(flag(args, "staged") ? ["--cached"] : []),
        ...diffBody(args),
        ...(rev ? [rev] : []),
        ...pathArgs(path),
      ];
    }

    case "log": {
      const rev = value(args, "rev", MAX_TAG_CHARS, "a revision or an A..B range");
      const path = value(args, "path", MAX_PATH_CHARS, "a path inside the repository");
      const limit = integer(args, "limit", 1, MAX_LIMIT) ?? DEFAULT_PAGE;
      const offset = integer(args, "offset", 0, MAX_OFFSET) ?? 0;
      const follow = flag(args, "follow");
      const filters = historyFilters(args);
      // `--follow` needs exactly one path: without it git IGNORES the option and would hand
      // back the whole history as if the filter had applied.
      if (follow && !path) fail('"follow" needs a single "path": git cannot follow a file it was not given.');

      // `count: true` is a DIFFERENT command, not a different rendering: `rev-list --count` walks
      // the same history and returns one number, which is the only honest total — a page of
      // commits can only ever say "at least".
      if (flag(args, "count")) {
        // `--follow` rewrites the walk around one file and has no `--count` counterpart.
        if (follow) fail('"count" cannot follow a file: drop "follow" and let the path filter the count.');
        return [
          "rev-list",
          "--count",
          ...filters,
          // `rev-list` needs SOMETHING to walk: with neither `--all` nor a revision it exits 129
          // and prints its usage, so "how many commits" means HEAD.
          ...(rev ? [rev] : flag(args, "all") ? [] : ["HEAD"]),
          ...pathArgs(path),
        ];
      }

      return [
        "log",
        ...DIFF_SAFE,
        "--date=short",
        // The ids in the format AND in any patch below it: one width, asked for, not inherited
        // from the repository's size (`%h` widens by itself once 7 characters stop being unique).
        `--abbrev=${SHORT_OID}`,
        `--format=${commitFormat(args)}`,
        // One MORE than the page: the renderer reads the extra line as "a next page exists",
        // which is the only way to say "at least 3" without counting the whole history.
        `--max-count=${limit + 1}`,
        `--skip=${offset}`,
        ...filters,
        ...(follow && path ? ["--follow"] : []),
        ...logBody(args),
        ...(rev ? [rev] : []),
        ...pathArgs(path),
      ];
    }

    case "show": {
      const rev = value(args, "rev", MAX_TAG_CHARS, "a revision or a range") ?? "HEAD";
      const path = value(args, "path", MAX_PATH_CHARS, "a path inside the repository");
      // A path turns `show` into "the blob at that revision": `<rev>:<path>` is an OBJECT, not
      // an option, which is why this form needs no `--`.
      if (path) {
        // Parents belong to a COMMIT. Accepting the flag here and dropping it would leave the
        // model reading a blob for an answer about topology, so the combination is refused.
        if (flag(args, "parents")) fail('"parents" is for a commit: drop "path" (or use "blame").');
        return ["show", ...DIFF_SAFE, `${rev}:${path}`];
      }
      // A name list from `show` would arrive AFTER the commit header, and the NUL-record parser
      // would read that header as the first path. `diff` answers the same question without it.
      const format = diffFormat(args);
      if (format === "name-only" || format === "name-status") {
        fail(
          `"show" cannot return format "${format}": its output starts with the commit header. ` +
            'Use "diff" with the same format for one change, or "files" with a "rev" for a whole tree.',
        );
      }
      return [
        "show",
        ...DIFF_SAFE,
        "--date=short",
        `--abbrev=${SHORT_OID}`,
        `--format=${commitFormat(args)}`,
        ...diffBody(args),
        rev,
      ];
    }

    case "mergeBase": {
      const a = value(args, "a", MAX_TAG_CHARS, "a revision");
      const b = value(args, "b", MAX_TAG_CHARS, "a revision");
      if (!a || !b) fail('"mergeBase" needs "a" and "b": two revisions to compare.');
      // `--is-ancestor` answers with an EXIT CODE (0 yes, 1 no) and prints nothing; both outcomes
      // are listed in ANSWER_EXIT_CODES, so "no" arrives as a result and not as a failure.
      if (flag(args, "is_ancestor")) return ["merge-base", "--is-ancestor", a, b];
      return ["merge-base", a, b];
    }

    case "blame": {
      const path = value(args, "path", MAX_PATH_CHARS, "a path inside the repository");
      if (!path) fail('"blame" needs "path".');
      const rev = value(args, "rev", MAX_TAG_CHARS, "a revision");
      const start = integer(args, "line_start", 1, 10_000_000);
      const end = integer(args, "line_end", 1, 10_000_000);
      // 40 lines by default: blaming a whole file is mostly noise, and a REGION is what is
      // actually asked for. A range that is given but empty is git's own error to report.
      const range = start ? ["-L", `${start},${end ?? start + 40}`] : [];
      // No `--no-color`: `git blame` has no such option (it exits 129 with "ambiguous option")
      // and a pipe is never a terminal, so there is nothing to switch off.
      // `--abbrev` because `git blame` abbreviates to 8 while `git log` uses 7: the same commit
      // printed at two widths is, to a reader, two commits.
      return ["blame", "--date=short", `--abbrev=${SHORT_OID}`, ...range, ...(rev ? [rev] : []), "--", path];
    }

    case "branches": {
      // `--contains` is the question "where does this commit live", `--points-at` the one that
      // answers "what is checked out at this commit": without them a reader fetches every ref and
      // compares ids itself, which is the walk a filter exists to save.
      const contains = revFilter(args, "contains");
      const pointsAt = revFilter(args, "points_at");
      // for-each-ref, not `branch -a`: it has no pager, no colour, no `*` column to parse, and
      // it reports the upstream distance in the same line.
      return [
        "for-each-ref",
        ...(contains ? [`--contains=${contains}`] : []),
        ...(pointsAt ? [`--points-at=${pointsAt}`] : []),
        // FULL ids in the stream: `for-each-ref` has no `--abbrev` option (it exits 129 with
        // "unknown option"), and `:short=<n>` needs git 2.38. The width is applied by the
        // renderer, which owns the number anyway.
        "--format=%(refname:short)%09%(HEAD)%09%(objectname)%09%(upstream:short)%09%(upstream:track)",
        "refs/heads",
        "refs/remotes",
      ];
    }

    case "tags": {
      const contains = revFilter(args, "contains");
      const pointsAt = revFilter(args, "points_at");
      return [
        "for-each-ref",
        "--sort=-creatordate",
        ...(contains ? [`--contains=${contains}`] : []),
        ...(pointsAt ? [`--points-at=${pointsAt}`] : []),
        // The COMMIT is what `log`/`blame`/`mergeBase` print, and `%(objectname)` is NOT it: an
        // annotated tag points at a ~130-byte TAG OBJECT, so its id names nothing a reader can
        // compare or resolve to a commit. `%(*objectname)` is the peeled object — the commit — and
        // is empty on a lightweight tag, where the tag id already IS the commit.
        "--format=%(refname:short)%09%(objectname)%09%(*objectname)%09%(creatordate:short)",
        "refs/tags",
      ];
    }

    case "files": {
      const rev = value(args, "rev", MAX_TAG_CHARS, "a revision");
      const source = args.source === undefined || args.source === null ? "revision" : String(args.source);
      // worktree = what is on disk (tracked + untracked, honouring .gitignore); revision = the
      // tree of a commit. Both emit one path per record, which is what `-z` guarantees.
      if (source === "worktree") return ["ls-files", "-z", "--cached", "--others", "--exclude-standard"];
      if (source !== "revision") {
        fail('"source" must be "revision" (a committed tree) or "worktree" (what is on disk).');
      }
      return ["ls-tree", "-r", "-l", "--full-name", rev ?? "HEAD"];
    }

    case "grep": {
      const pattern = value(args, "pattern", MAX_TAG_CHARS, "a search pattern");
      if (!pattern) fail('"grep" needs "pattern".');
      const rev = value(args, "rev", MAX_TAG_CHARS, "a revision") ?? "HEAD";
      const path = value(args, "path", MAX_PATH_CHARS, "a path inside the repository");
      // `-l` answers "which FILES", which is a different question from "which lines": a reader
      // that only needs the files was reading every match to find them, and the `-n` column means
      // nothing when one path is printed once.
      const onlyNames = flag(args, "files_with_matches");
      return [
        "grep",
        "--no-color",
        ...(onlyNames ? ["-l"] : ["-n"]),
        "-I", // skip binary files: a match inside one is not a line the model can read
        "-z", // NUL after the path: a path may contain ":", which would make `path:line:` ambiguous
        ...(flag(args, "ignore_case") ? ["-i"] : []),
        ...(flag(args, "fixed") ? ["-F"] : ["-E"]),
        "-e",
        pattern,
        rev,
        ...pathArgs(path),
      ];
    }

    case "object": {
      // The one object reader: `-t` (what kind), `-s` (how many bytes), `-p` (the content). Without
      // it the model has to say "a blob, presumably" about a path it cannot inspect.
      const rev = value(args, "rev", MAX_TAG_CHARS, "a revision, or <rev>:<path> for one file in it");
      if (!rev) fail('"object" needs "rev": a revision, or <rev>:<path> for one file in it.');
      const mode = args.mode === undefined || args.mode === null ? DEFAULT_OBJECT_MODE : String(args.mode).trim();
      if (mode === "type") return ["cat-file", "-t", rev];
      if (mode === "size") return ["cat-file", "-s", rev];
      if (mode !== "pretty") fail('"mode" must be "type" (what kind), "size" (in bytes) or "pretty" (the content).');
      return ["cat-file", "-p", rev];
    }

    case "remotes":
      // `-v` and nothing else: `remote show` reaches the network and would hang a tool call.
      return ["remote", "-v"];

    case "config": {
      // Local only: the global and system files belong to the machine, not to this repository, and
      // reading them would leak a user's other projects into a workspace-scoped answer.
      const get = value(args, "get", MAX_TAG_CHARS, "a config key, e.g. user.name");
      if (get) return ["config", "--local", get];
      if (!flag(args, "list")) fail('"config" needs "list": true (every setting) or "get": "user.name" (one key).');
      // `-z`: a VALUE may contain a newline, and the line-shaped output cannot say where a secret
      // ends — the second line of a multi-line `extraheader` arrives as a bare line, which no
      // line-based redactor can recognise as the same secret. NUL records make the boundary git's
      // statement instead of our guess (`git-redact.ts` reads them).
      return ["config", "--local", "--list", "-z"];
    }

    case "reflog": {
      // What the tool itself did and what the branch DID: `log` cannot see a commit that was
      // reset away, the reflog can. Same page-as-sentinel contract as `log`.
      const ref = value(args, "ref", MAX_TAG_CHARS, "a ref (default HEAD)") ?? "HEAD";
      const limit = integer(args, "limit", 1, MAX_LIMIT) ?? DEFAULT_PAGE;
      const offset = integer(args, "offset", 0, MAX_OFFSET) ?? 0;
      return [
        "reflog",
        "show",
        "--date=short",
        `--abbrev=${SHORT_OID}`,
        `--format=${REFLOG_FORMAT}`,
        `--max-count=${limit + 1}`,
        `--skip=${offset}`,
        ref,
      ];
    }
  }
}

/**
 * The argv to run for one call, `--no-pager` included.
 *
 * ONE command per call: a call that needed two (`info` used to ask for the root and then the
 * status) has to say which answer it is giving, or the model reads two unrelated blocks of text as
 * one. The root is context, not a command.
 *
 * Every failure is a MESSAGE, never a throw: the model gets told which parameter is wrong and
 * with what, which is the only way a refusal teaches the next call.
 */
export function buildGitCommands(args: Record<string, unknown>): GitBuildResult {
  try {
    const operation = typeof args.operation === "string" ? args.operation.trim() : "";
    if (!GIT_OPERATIONS.includes(operation as GitOperation)) {
      // The value is echoed back, trimmed: it is what a model reads to notice that it sent a
      // number, a blank, or a verb git does not have — the list alone does not say that.
      fail(`"operation" must be one of: ${GIT_OPERATIONS.join(", ")} (got ${JSON.stringify(operation)}).`);
    }
    const op = operation as GitOperation;
    // Before building anything: a key this operation does not read is an ERROR, never a silent
    // no-op. `format`, `count`, `points_at`, `zsazsa` — all of them used to be ignored, and the
    // answer that came back described a different question.
    validateArgs(op, args);
    return { ok: true, operation: op, argv: [...BASE, ...commandsFor(op, args)] };
  } catch (e) {
    if (e instanceof Invalid) return { ok: false, error: e.message };
    throw e;
  }
}
