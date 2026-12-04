import { decodeText } from "./binary";
import type { CommandResult, CommandRunner } from "./command-runner";
import {
  ANSWER_EXIT_CODES,
  buildGitCommands,
  DIFF_FORMATS,
  GIT_OPERATIONS,
  nulDelimited,
  type GitOperation,
} from "./git-args";
import { RENDERERS } from "./git-format";
import { createPathMapper, createToRepoPath } from "./git-paths";
import { canonicalPath } from "./path-utils";
import { safeSlice, toolOutputCapChars, truncationNote } from "./output-budget";
import { DEFAULT_PAGE, pageBounds } from "./paging";
import type { Tool, ToolContext, ToolDefinition, ToolResult } from "./tool";

/** Ceiling for one result: a diff can be megabytes, and the context is measured in tokens. */
const MAX_OUTPUT = 20_000;
/** The RAW cap, and it is not the same question as `MAX_OUTPUT`: the rendered page is bounded by
 * the budget, but the raw has to hold the WHOLE answer, because that is what paging is arithmetic
 * on. 4 × MAX_OUTPUT was too tight to be true — HEAD's patch alone is 705 KB — and a cut stream
 * made the footer count the files it could still see (2 of 5), which is the one lie a footer must
 * never tell. Past 8 MB the answer is a FLOOR and says so (see `truncated`). */
const MAX_BUFFER = 8 * 1024 * 1024;
const TIMEOUT_MS = 30_000;

/** A ref filter (`--contains=`, `--points-at=`) git cannot resolve is a bad VALUE, not a broken
 * repository — and git's own "error: no such commit" leaves a reader guessing which of the two it
 * is reading. Both filters carry their value inside the argv element, so the reason is recoverable
 * without a second command: it is the parameter that was given, not the repository, that failed.
 */
/** The token git takes, and the PARAMETER the caller passed to ask for it. The two differ for
 * `points_at`: a message that names `--points-at` is naming a flag the schema does not have, and
 * the whole sentence exists to tell the model which of ITS arguments to change. */
const REF_FILTERS = [
  { flag: "--contains=", parameter: "contains" },
  { flag: "--points-at=", parameter: "points_at" },
] as const;

function refFilterError(argv: readonly string[]): string | undefined {
  // One loop over the FILTERS, not over the argv: the first filter the call carries is the one to
  // blame, and the parameter name travels with its flag instead of being looked up again.
  for (const { flag, parameter } of REF_FILTERS) {
    const token = argv.find((candidate) => candidate.startsWith(flag));
    if (token) return unresolvedMessage(parameter, token.slice(token.indexOf("=") + 1));
  }
  return undefined;
}

/** The sentence for a value git could not resolve: the parameter to fix, the VALUE as given, and
 * what to pass instead.
 *
 * git's own line is NOT appended, and that is the whole point: `fatal: Not a valid object name
 * HEAD v1.16.0` says nothing this sentence does not, in a form the reader then has to translate.
 * The model used to get two errors where there is one. stderr is still read — it is what tells the
 * two families apart and what confirms the name CAME FROM THE CALLER. */
function unresolvedMessage(parameter: string, value: string): string {
  return (
    `Git: "${parameter}" is not a revision this repository resolves: ${JSON.stringify(value)}. ` +
    "Pass a commit such as HEAD, or a sha that `log`/`branches`/`tags` printed."
  );
}

/** The parameter that carries the revision, per operation: what a resolution failure is ABOUT. */
const REV_PARAMETER: Readonly<Partial<Record<GitOperation, readonly string[]>>> = {
  object: ["rev"],
  log: ["rev"],
  show: ["rev"],
  diff: ["rev"],
  blame: ["rev"],
  mergeBase: ["a", "b"],
  reflog: ["ref"],
};

/** `fatal: Not a valid object name X` / `bad revision 'X'` / `ambiguous argument 'X'` — the
 * families where git is saying "that name is not in this repository". */
const NOT_A_REVISION =
  /^(?:fatal|error): *(?:Not a valid object name|bad revision|unknown revision|invalid object name|bad object|Invalid revision range|ambiguous argument) *['"]?([^'"\n]*?)['"]?(?::|$)/im;
/** `fatal: path 'P' does not exist in 'REV'` (cat-file, show) and `fatal: no such path 'P' in REV`
 * (blame): the revision RESOLVED, and the file inside it did not. */
const NO_PATH_AT_REVISION =
  /^(?:fatal|error): *(?:path |no such path )['"]([^'"\n]*)['"] *(?:does not exist in|in) *['"]?([^'"\n]*)['"]?\.?$/im;

/**
 * The failures that are about the NAME the caller asked for, not about the repository.
 *
 * `object rev:"HEAD v1.16.0"` used to answer `git cat-file failed (exit 128). fatal: Not a valid
 * object name…` — an exit code and a program name, on the one operation that had no wrapper of
 * its own. Every other operation says which parameter to change; this restores that, and covers
 * the two families git reports differently: a revision it cannot find, and a path that does not
 * exist INSIDE a revision it did find.
 */
function resolveFailure(
  operation: GitOperation,
  args: Readonly<Record<string, unknown>>,
  detail: string,
): string | undefined {
  const keys = REV_PARAMETER[operation] ?? [];
  const given = (key: string): string => (typeof args[key] === "string" ? (args[key] as string).trim() : "");
  const missing = NO_PATH_AT_REVISION.exec(detail);
  if (missing) {
    // `object` carries both halves in ONE parameter (`rev: "HEAD:src/a.ts"`); `blame` carries the
    // path in its own, so the parameter to fix is whichever one the operation has.
    const key = keys.find((name) => given(name).includes(":")) ?? "path";
    return (
      `Git: "${key}" names a path that does not exist at ${JSON.stringify(missing[2] || "HEAD")}: ` +
      `${JSON.stringify(missing[1])}. Pass a path that \`files\` lists for that revision.`
    );
  }
  const unresolved = NOT_A_REVISION.exec(detail);
  if (!unresolved) return undefined;
  const reported = unresolved[1].trim();
  // The name git complains about must be one the CALLER sent: an unrelated name (a corrupt ref in
  // the repository, a hook's output) says nothing about this call's parameters.
  const key = keys.find((name) => given(name) !== "" && (given(name) === reported || reported.includes(given(name))));
  if (!key) return undefined;
  return unresolvedMessage(key, given(key));
}

/**
 * Variables that REDIRECT git to another repository or index. Inheriting them is how "read the
 * workspace's git" silently becomes "read the repo the caller had exported" — in CI they are
 * set for the build, and inside a hook they point at the parent's index. This tool answers for
 * THIS workspace, so they are removed rather than trusted. `GIT_CONFIG_PARAMETERS` goes too:
 * it is the environment form of `-c`, the option this tool refuses to build.
 */
const REDIRECTS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
  "GIT_CONFIG_PARAMETERS",
];

/**
 * Settings this tool PINS OFF, in the environment spelling of `-c key=value` — which has the highest
 * precedence, above the repository's own `.git/config`.
 *
 * That precedence is the whole point. `.git/config` is not a document like `README.md`: it is
 * INSTRUCTIONS, and a repository arrives with one already written — from a clone, or from an
 * archive somebody unpacked into the workspace. Two of git's settings name a PROGRAM, and both are
 * reachable by a command this tool calls to READ:
 *
 * - `core.fsmonitor` may be a PATH rather than a boolean, and `git status` (our `status`, `info` and
 *   `files`) executes it — a read would run code from the repository it is reading.
 * - `log.showSignature` is the `--show-signature` default, and it makes `git log`/`git show` run
 *   `gpg.program`.
 *
 * `--no-ext-diff` and `--no-textconv` already close the diff side, and `-c` is the option this tool
 * refuses to build — the env form is the same setting without a command line. The list is short
 * because the command set is FIXED: it does not have to grow with an arbitrary argv, which is
 * exactly what went wrong when Analyze tried to keep a shell and a denylist of writing flags.
 * `false` also keeps the built-in monitor daemon from being started, which a tool that reads a
 * repository once per call has no use for.
 */
const PINNED_CONFIG: ReadonlyArray<readonly [string, string]> = [
  ["core.fsmonitor", "false"],
  ["log.showSignature", "false"],
];

/**
 * A deterministic, non-interactive environment, so the same call gives the same answer:
 * no pager (it would block the child until the timeout and return nothing), no credential or
 * terminal prompt (a prompt hangs silently), and no OPTIONAL LOCKS — `git status` otherwise
 * refreshes and rewrites the index, which would make a read-only tool write.
 */
function gitEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of REDIRECTS) delete env[key];
  // The environment spelling of `-c`: a COUNT plus one key/value pair per index. The count is SET, so
  // an inherited `GIT_CONFIG_KEY_9` cannot be reached and an inherited `GIT_CONFIG_COUNT` cannot
  // raise the list above what is written here. The inherited pairs are also DELETED, not left in the
  // child env unreachable: a corporate proxy that exports `GIT_CONFIG_COUNT=3` with its own
  // `KEY_2=https://…insteadOf` is real (measured by an external review of 2.3.1, whose test then
  // failed on a machine where no code had changed), and a value that is dead but present is
  // indistinguishable from a leak when someone reads the child env later. (`GIT_CONFIG_PARAMETERS`,
  // the other spelling of `-c` and the one git puts in the environment of hooks, is already removed
  // above as a redirect — same reason, and the `^` here is what keeps a variable that merely ENDS in
  // these words, like `MY_GIT_CONFIG_KEY_0`, out of it.) `GIT_CONFIG_NOSYSTEM` / `_GLOBAL` /
  // `_SYSTEM` are NOT touched: they say WHERE config is read from, which is the user's business, not
  // a setting this tool pins.
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_(COUNT|KEY_|VALUE_)/.test(key)) delete env[key];
  }
  env.GIT_CONFIG_COUNT = String(PINNED_CONFIG.length);
  PINNED_CONFIG.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  env.GIT_PAGER = "cat";
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_OPTIONAL_LOCKS = "0";
  // Dates (`--date=short`, `--since`) depend on the locale; the tool must not answer in a
  // language that changes the format. Messages are ignored anyway.
  env.LC_ALL = "C";
  env.LANG = "C";
  return env;
}

/**
 * Read-only access to the workspace's git repository: history, state and file contents.
 *
 * It exists because the alternative — a shell in read-only mode — is a guess: deciding whether
 * `git <anything>` writes means parsing a command line, and `-c core.pager=…`, `--upload-pack=…`
 * or a plain `>` are all ways to be wrong once. Here the model picks an OPERATION and supplies
 * values; the argv comes from a fixed template (`git-args.ts`), runs through no shell at all,
 * and the output is rewritten into workspace-relative paths (`git-format.ts`).
 */
export class GitTool implements Tool {
  readonly name = "Git";
  /** Cannot change the repository: reads only, with the optional locks that could refresh the
   * index disabled. It runs in Analyze like any other inspection tool. */
  readonly analyzePolicy = "read-only" as const;

  // Stryker disable all: this is the text the MODEL reads, and nothing else does. A changed word
  // here is not a broken behaviour, and the only test that could "kill" a mutant of it is a
  // snapshot of the schema — a change detector that fails on every wording fix and proves
  // nothing. What the schema MUST get right (an entry per operation, a description per
  // parameter, the argv each operation produces) is asserted in git-tool.test.ts and
  // git-args.test.ts, where the assertions survive a rewording.
  readonly definition: ToolDefinition = {
    name: "Git",
    description:
      "Read the workspace's git repository: history, state and file contents. READ-ONLY — it never " +
      "commits, checks out, stages, fetches or runs a hook.\n\n" +
      "Pick the operation that answers the QUESTION you have:\n" +
      "- `info` — where am I? current branch, detached HEAD, distance from upstream, and whether the " +
      "repository root is ABOVE the workspace.\n" +
      "- `status` — what changed: index, worktree and untracked, one line per path (`XY path`).\n" +
      "- `diff` — the change itself: worktree by default, `staged: true` for the index, `rev` for a " +
      "commit or an `A..B` range. `format` decides what comes back: the patch (default), `stat` " +
      "for per-file line counts, `name-status` for one `M <path>` line per file, `name-only` for " +
      "just the paths — ask for a name format FIRST to see WHICH files changed, then for the patch. " +
      "`numstat` is the bare added/deleted counts; a patch is paged BY FILE (`limit`/`offset` count " +
      "files), so a hunk is never cut in half.\n" +
      "- `log` — the history: `limit`/`offset` page it, `author`/`since`/`until`/`message` filter it, " +
      "`pickaxe` finds the commit that ADDED or REMOVED a string, `path` narrows to one file " +
      "(`follow: true` tracks a rename), `format` adds the files each commit touched, and " +
      "`count: true` returns HOW MANY commits the filters match instead of the commits.\n" +
      "- `show` — one commit and its diff (`rev`, default HEAD); with `path`, the content of that " +
      "file AT that revision (`line_start`/`line_end` pick a region — use it to compare a file " +
      "with its committed version).\n" +
      "- `blame` — who last touched each line, for a `path` and an optional `line_start`/`line_end`.\n" +
      "- `mergeBase` — where two histories part (`a`, `b`), or with `is_ancestor: true` the " +
      'answer to "is `a` contained in `b`?" (a merge check, not a diff).\n' +
      "- `branches` / `tags` — refs: a branch with its commit, upstream and ahead/behind, a tag with " +
      "the COMMIT it points at and its date. `contains: '<rev>'` lists the refs that HAVE that " +
      "commit (has it been released?), `points_at: '<rev>'` the ones that point AT it (which " +
      "release IS this commit?).\n" +
      "- `files` — a file list: `source: 'revision'` (a committed tree, default HEAD) or " +
      "`source: 'worktree'` (what is on disk, .gitignore honoured).\n" +
      "- `grep` — search the CONTENT of the files at a revision (`rev`, default HEAD) for `pattern`." +
      "\n- `object` — one object: `mode: 'type'` (commit/tree/blob), `'size'` (bytes) or `'pretty'` " +
      "(its content), for `rev` or `<rev>:<path>`." +
      '\n- `remotes` — the configured remotes and their URLs ("none" is a legitimate answer); a\n' +
      "  password inside a URL comes back as `***`.\n" +
      "- `config` — this repository's LOCAL settings: `list: true` for all, `get: 'user.name'` for one.\n" +
      "  The VALUE of a setting that holds a credential (`extraheader`, `credential.*`) is `[redacted]`: " +
      "the key is there, the secret is not sent." +
      "\n- `reflog` — what the refs DID (`HEAD@{3}` selectors included): a reset or an amend is " +
      "invisible to `log` and visible here.",
    parameters: {
      type: "object",
      properties: {
        operation: {
          type: "string",
          enum: [...GIT_OPERATIONS],
          description: "What to read. Choose by the question, not by the git command you remember.",
        },
        rev: {
          type: "string",
          description:
            "A revision: branch, tag, commit hash, `HEAD~3`, or a range `A..B` / `A...B`. Never a path. " +
            "`object` also takes `<rev>:<path>` — the blob AT that revision — and nothing else does.",
        },
        path: {
          type: "string",
          description:
            "A single path, relative to the workspace (same form as Read). For `diff`/`log` it narrows " +
            "the result; for `show` it selects the file; for `blame` it is required.",
        },
        pattern: { type: "string", description: "`grep` only: the regular expression to search for." },
        message: { type: "string", description: "`log` only: match this text in the commit message." },
        author: { type: "string", description: "`log` only: match the author name or email." },
        since: { type: "string", description: '`log` only: e.g. "2024-01-31" or "3 weeks ago".' },
        until: { type: "string", description: '`log` only: e.g. "yesterday".' },
        pickaxe: {
          type: "string",
          description: "`log` only: a string whose addition/removal reveals the commit that changed it.",
        },
        pickaxe_regex: { type: "boolean", description: "`log` only: read `pickaxe` as a regular expression." },
        follow: { type: "boolean", description: "`log` only: follow a single `path` across renames." },
        all: { type: "boolean", description: "`log` only: every ref, not just the current branch." },
        staged: {
          type: "boolean",
          description: "`diff` only: the index (what a commit would take) instead of the worktree.",
        },
        stat: {
          type: "boolean",
          description:
            "`diff`/`log`/`show`: the `+/-` bars — the older spelling of `format: 'stat'`. The bare " +
            "counts are `format: 'numstat'`.",
        },
        format: {
          type: "string",
          enum: [...DIFF_FORMATS],
          description:
            "`diff`/`show`/`log`: what to return. `patch` (default, the hunks), `stat` (the `+/-` bars " +
            "and git's total), `numstat` (bare added/deleted counts), `name-status` (`M <path>`, renames " +
            "as `R100 old -> new`), `name-only` (paths only).",
        },
        count: {
          type: "boolean",
          description: "`log` only: the NUMBER of commits the filters match, instead of the commits.",
        },
        mode: {
          type: "string",
          enum: ["type", "size", "pretty"],
          description: "`object` only: what kind it is (default), how many bytes, or its content.",
        },
        list: { type: "boolean", description: "`config` only: every local setting, `key=value` per line." },
        get: { type: "string", description: "`config` only: one key, e.g. `user.name` or `branch.main.remote`." },
        ref: { type: "string", description: "`reflog` only: which ref's log (default HEAD)." },
        context: {
          type: "integer",
          description: "`diff`/`log`/`show`: lines of context around each hunk (default 3).",
        },
        line_start: {
          type: "integer",
          description: "`blame` / `show` with a `path` / `object` with `mode: 'pretty'`: first line (1-based).",
        },
        line_end: {
          type: "integer",
          description: "`blame` / `show` with a `path` / `object` with `mode: 'pretty'`: last line.",
        },
        parents: {
          type: "boolean",
          description: "`log`/`show`: add each commit's parents. The topology without a graph: a merge has two.",
        },
        a: { type: "string", description: "`mergeBase` only: the first revision." },
        b: { type: "string", description: "`mergeBase` only: the second revision." },
        is_ancestor: {
          type: "boolean",
          description: '`mergeBase` only: answer "is `a` contained in `b`?" instead of the fork point.',
        },
        source: {
          type: "string",
          enum: ["revision", "worktree"],
          description: "`files` only: a committed tree (default) or the files on disk.",
        },
        ignore_case: { type: "boolean", description: "`grep` only: case-insensitive." },
        fixed: { type: "boolean", description: "`grep` only: treat `pattern` as a literal string, not a regex." },
        files_with_matches: {
          type: "boolean",
          description: "`grep` only: one PATH per matching file, without the matching lines.",
        },
        contains: {
          type: "string",
          description: "`branches`/`tags` only: the refs that CONTAIN this commit — one revision, not a range.",
        },
        points_at: {
          type: "string",
          description: '`branches`/`tags` only: the refs that point AT this commit — "which release is this commit".',
        },
        untracked: { type: "boolean", description: "`status` only: list untracked files (default true)." },
        limit: { type: "integer", description: `How many entries to return (default ${DEFAULT_PAGE} for lists).` },
        offset: { type: "integer", description: "Skip this many entries — the way to read the next page." },
      },
      required: ["operation"],
    },
  };
  // Stryker restore all

  constructor(
    private runner: CommandRunner,
    private cwd: () => string,
  ) {}

  async execute(args: Record<string, unknown>, ctx?: ToolContext): Promise<ToolResult> {
    const workspace = this.cwd();
    const env = gitEnvironment();
    const run = (argv: string[], cwd: string): Promise<CommandResult> =>
      this.runner.runArgv("git", argv, { cwd, timeoutMs: TIMEOUT_MS, maxBuffer: MAX_BUFFER, env, signal: ctx?.signal });

    // The root is resolved BEFORE the call is built: it decides the coordinate system of every
    // path in both directions (the model's path has to be translated into it, and git's paths
    // have to be translated out of it).
    const probe = await run(["--no-pager", "rev-parse", "--show-toplevel"], workspace);
    if (probe.aborted) return { content: "Git: cancelled.", isError: true };
    if (probe.timedOut) return { content: `Git: git did not answer within ${TIMEOUT_MS / 1000}s.`, isError: true };
    if (probe.code !== 0) {
      const detail = (probe.stderr || probe.stdout).trim();
      return {
        content: `Git: the workspace is not inside a git repository (${workspace}).\n${detail || "git rev-parse failed."}`,
        isError: true,
      };
    }
    const toplevel = probe.stdout.trim();
    // git speaks the OS's spelling of the root; the workspace can arrive in another one (8.3 vs
    // long name, case, a symlink). Both sides are canonicalised BEFORE they are compared, or a
    // workspace that IS the root reads as a directory beside it and every path in the answer is
    // translated through `../../..`. See `canonicalPath`.
    const root = canonicalPath(toplevel);
    const base = canonicalPath(workspace);
    const map = createPathMapper(root, base);
    const toRepo = createToRepoPath(root, base);

    // A path the model gave is workspace-relative; git will run at the root. Translating it is
    // the difference between narrowing the answer and answering about a DIFFERENT file.
    const askedPath = typeof args.path === "string" ? args.path.trim() : "";
    const repoPath = askedPath ? toRepo(askedPath) : undefined;
    if (askedPath && !repoPath) {
      return {
        content: `Git: "${askedPath}" is outside the repository (root: ${root}). Pass a path inside it.`,
        isError: true,
      };
    }

    const built = buildGitCommands(repoPath ? { ...args, path: repoPath } : args);
    if (!built.ok) return { content: `Git error: ${built.error}`, isError: true };

    const { argv } = built;
    // The page is built to FIT the budget, not truncated into it: a footer cut off by the cap
    // takes the total with it, and then the reader has a list and no way to tell whether it is
    // the whole list. The cap below is left as the backstop for the renders that do not page.
    const cap = toolOutputCapChars(MAX_OUTPUT, ctx?.contextBudget);
    const bounds = { ...pageBounds(args), maxChars: cap };
    // The subcommand is the first token after the fixed prefix (`--no-pager`, see BASE): read by
    // POSITION because every built argv has that shape, so there is nothing to fall back to.
    const label = argv[1];
    const result = await run(argv, toplevel);
    if (result.aborted) return { content: "Git: cancelled.", isError: true };
    if (result.timedOut) {
      return {
        content: `Git: \`git ${label}\` did not finish within ${TIMEOUT_MS / 1000}s. Narrow the request (a path, a range, a smaller \`limit\`).`,
        isError: true,
      };
    }
    // An exit code git documents as an ANSWER ("nothing matched") is not a failure.
    const answered = ANSWER_EXIT_CODES[built.operation].includes(result.code);
    if (result.code !== 0 && !answered) {
      const detail = (result.stderr || result.stdout).trim();
      return {
        content:
          refFilterError(argv) ??
          resolveFailure(built.operation, args, detail) ??
          `Git: \`git ${label}\` failed (exit ${result.code}).\n${detail || "(no output)"}`,
        isError: true,
      };
    }
    // `-z` output is TEXT whose NULs are separators. The runner cannot know that: it sees a NUL
    // and calls the stream binary. So the decision comes from the argv we BUILT (asking for `-z`
    // and decoding `-z` are the same fact) and the bytes are recovered here instead of being
    // reported as a blob the model cannot use — which would break `status`, `files` and `grep`,
    // the three operations a NUL separator exists for in the first place.
    const nul = nulDelimited(argv);
    if (!nul && result.stdoutKind && result.stdoutKind.kind !== "text") {
      const declared =
        `(${result.stdoutKind.kind} output, ${result.stdoutBytes ?? 0} bytes — not printed. A binary blob has no ` +
        `line to read; ask for a text file, or for \`stat\` instead of the patch.)`;
      return { content: declared, isError: false };
    }
    const text = nul && result.stdoutRaw ? decodeText(result.stdoutRaw) : result.stdout;
    const rendered = RENDERERS[built.operation](text, {
      args,
      map,
      // Canonical, so the renderer's "is the workspace the root?" comparison is a comparison of
      // two spellings of the same directory rather than of two strings (see `canonicalPath`).
      toplevel: root,
      workspace: base,
      code: result.code,
      ...bounds,
      // The stream was CUT before it got here: the totals the renderer prints are floors, and it
      // must say `at least` instead of a number it cannot know.
      ...(result.droppedBytes ? { truncated: true } : {}),
    });

    let content = rendered;
    if (content.length > cap) content = safeSlice(content, cap) + truncationNote(cap);
    if (!content.trim()) content = "(no output)";
    return { content, isError: false };
  }
}
