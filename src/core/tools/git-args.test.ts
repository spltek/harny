import { describe, it, expect } from "vitest";
import {
  ANSWER_EXIT_CODES,
  acceptedParameters,
  buildGitCommands,
  GIT_OPERATIONS,
  LOG_FORMAT,
  LOG_FORMAT_PARENTS,
} from "./git-args";

/** The argv of a call that must succeed. */
function argv(args: Record<string, unknown>): string[] {
  const built = buildGitCommands(args);
  if (!built.ok) throw new Error(`expected this call to be accepted, got: ${built.error}`);
  return built.argv;
}

/** The message of a call that must be REFUSED. */
function refusal(args: Record<string, unknown>): string {
  const built = buildGitCommands(args);
  if (built.ok) throw new Error(`expected a refusal, got: ${JSON.stringify(built.argv)}`);
  return built.error;
}

/** Position of a token, so order (options before revisions before `--` paths) is assertable. */
function at(list: readonly string[], token: string): number {
  return list.indexOf(token);
}

describe("buildGitCommands — the argv is a TEMPLATE, the model only supplies values", () => {
  it("never starts a pager and never goes through a shell", () => {
    // `--no-pager` is the one option that must survive every git version, and a pager would
    // block the child until the timeout while returning nothing.
    // The operations that REQUIRE an argument get the minimum a caller could supply.
    const minimal: Record<string, Record<string, unknown>> = {
      blame: { path: "a.ts" },
      grep: { pattern: "needle" },
      mergeBase: { a: "main", b: "feature" },
      object: { rev: "HEAD" },
      config: { list: true },
    };
    for (const operation of GIT_OPERATIONS) {
      const built = buildGitCommands({ operation, ...(minimal[operation] ?? {}) });
      expect(built.ok, operation).toBe(true);
      if (!built.ok) return;
      expect(built.argv[0], operation).toBe("--no-pager");
    }
  });

  it("is deterministic: the same arguments give the same argv", () => {
    const args = { operation: "log", rev: "main..feature", limit: 10, author: "Ada" };
    expect(argv(args)).toEqual(argv({ ...args }));
  });

  it("info IS the status summary — the root is probed by the tool, not asked for twice", () => {
    // One command, and it is the `status` one: the tool resolves the root before building any
    // argv (it needs it to map paths anyway) and passes it to the renderer as context. Asking
    // `rev-parse` here would run it twice and render a second, unrelated block.
    const built = buildGitCommands({ operation: "info" });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.argv).toEqual(["--no-pager", "status", "--porcelain=v2", "--branch", "--untracked-files=all", "-z"]);
    // `info` and `status` are the SAME argv by construction: one summary, one code path.
    const status = buildGitCommands({ operation: "status" });
    if (!status.ok) throw new Error("status must build");
    expect(built.argv).toEqual(status.argv);
  });

  describe("status", () => {
    it("lists every untracked FILE and NUL-terminates the records", () => {
      // `-z` makes a path with a space or a quote readable verbatim instead of C-quoted — the
      // same bytes the file tools will be given. `-uall` keeps git from collapsing an untracked
      // directory into `?? docs/`, which is not a path anything can open.
      expect(argv({ operation: "status" })).toEqual([
        "--no-pager",
        "status",
        "--porcelain=v2",
        "--branch",
        "--untracked-files=all",
        "-z",
      ]);
    });

    it("honours untracked: false, and keeps -z in both cases", () => {
      const list = argv({ operation: "status", untracked: false });
      expect(list).toContain("--untracked-files=no");
      expect(list).not.toContain("--untracked-files=all");
      expect(list).toContain("-z");
    });

    it("narrows to a path, placed after `--`", () => {
      const list = argv({ operation: "status", path: "src/a.ts" });
      expect(list.slice(-2)).toEqual(["--", "src/a.ts"]);
    });
  });

  describe("diff", () => {
    it("defaults to the worktree patch with three lines of context", () => {
      expect(argv({ operation: "diff" })).toEqual([
        "--no-pager",
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--abbrev=7",
        "-p",
        "-U3",
      ]);
    });

    it("adds --cached for the index, and a path in the right ORDER", () => {
      const list = argv({ operation: "diff", staged: true, path: "src/a.ts" });
      expect(list).toContain("--cached");
      // `--` must come last: after it git reads PATHS, so a path can never be a revision.
      expect(list[list.length - 2]).toBe("--");
      expect(list[list.length - 1]).toBe("src/a.ts");
    });

    it("refuses `staged` with `rev` instead of letting git print 40 lines of usage", () => {
      // `git diff --cached HEAD~1` exits 129 and dumps its usage: the tool would look broken
      // instead of the question. `--cached` compares the INDEX with a tree, a range names two
      // commits — they cannot be the same command.
      expect(refusal({ operation: "diff", staged: true, rev: "HEAD~1..HEAD" })).toMatch(
        /"staged" and "rev" cannot be combined/,
      );
    });

    it("turns renames into delete+add IN THE SUMMARY (`--no-renames`)", () => {
      // git's compact `dir/{a => b}/f.ts` is not a path that exists on disk; a model told to
      // read it fails, and the tool's own path mapping cannot fix it. The patch keeps renames.
      const list = argv({ operation: "diff", stat: true });
      expect(list).toContain("--stat");
      expect(list).toContain("--no-renames");
      expect(list).not.toContain("-p");
    });

    it("asks `stat` for the BARS, not for the counts under another name", () => {
      // `format: "stat"` used to build `--numstat`, so two enum values returned the same bytes.
      // They are two answers: `--stat` draws `+/-` and closes with `N files changed`.
      const stat = argv({ operation: "diff", format: "stat" });
      expect(stat).toContain("--stat");
      expect(stat).not.toContain("--numstat");
      // The width is PINNED: unpinned, git measures a terminal it does not have, and a path that
      // does not fit is abbreviated to `.../x.cs` — a name that is not a path.
      expect(stat).toContain("--stat-width=200");
      expect(argv({ operation: "diff", format: "numstat" })).toContain("--numstat");
    });

    it("takes the context from `context`, including 0", () => {
      expect(argv({ operation: "diff", context: 0 })).toContain("-U0");
      expect(argv({ operation: "diff", context: 50 })).toContain("-U50");
      expect(refusal({ operation: "diff", context: 51 })).toMatch(/"context".*between 0 and 50/);
    });
  });

  describe("log", () => {
    it("pages in git itself, asking for ONE line more than the page", () => {
      // The extra line is the sentinel the renderer reads as "a next page exists": with exactly
      // `limit` lines it cannot tell a full page from the end of the history.
      const list = argv({ operation: "log", limit: 25, offset: 50 });
      expect(list).toContain(`--format=${LOG_FORMAT}`);
      expect(list).toContain("--max-count=26");
      expect(list).toContain("--skip=50");
    });

    it("defaults to a bounded page, never the whole history", () => {
      const list = argv({ operation: "log" });
      // `DEFAULT_PAGE + 1`: the SAME page size the renderer compares against, sentinel included.
      expect(list).toContain("--max-count=201");
      expect(list).toContain("--skip=0");
    });

    it("maps every filter to ONE argv element, so a space cannot split it", () => {
      const list = argv({
        operation: "log",
        author: "Ada Lovelace",
        since: "2 weeks ago",
        until: "yesterday",
        message: "fix: the thing",
        all: true,
      });
      expect(list).toContain("--author=Ada Lovelace");
      expect(list).toContain("--since=2 weeks ago");
      expect(list).toContain("--until=yesterday");
      expect(list).toContain("--grep=fix: the thing");
      expect(list).toContain("--all");
    });

    it("attaches the pickaxe to its flag (-S/-G), never as a separate element", () => {
      // A separate `-S` + value would let anything that reparses the argv read the value as
      // an option — the exact hole the leading "-" rule closes for the other values.
      expect(argv({ operation: "log", pickaxe: "needle" })).toContain("-Sneedle");
      expect(argv({ operation: "log", pickaxe: "nee.*le", pickaxe_regex: true })).toContain("-Gnee.*le");
    });

    it("follows a file only when it has exactly one", () => {
      // git SILENTLY IGNORES `--follow` without a path: the answer would be the whole history
      // presented as if the filter had applied.
      expect(refusal({ operation: "log", follow: true })).toMatch(/"follow" needs a single "path"/);
      const list = argv({ operation: "log", follow: true, path: "src/a.ts" });
      expect(list).toContain("--follow");
      expect(at(list, "--follow")).toBeLessThan(at(list, "--"));
    });

    it("starts from `rev` when one is given, and from HEAD when it is not", () => {
      // `git log <rev> -- path` is the whole point: a tag or a branch is the START of the history,
      // not a filter on it, and a format string cannot stand in for it.
      const fromTag = argv({ operation: "log", rev: "v1.16.0", limit: 1 });
      expect(fromTag).toContain("v1.16.0");
      expect(fromTag).not.toContain("HEAD");
      expect(argv({ operation: "log", limit: 1 })).not.toContain("HEAD");
      // The revision is an operand: it must come AFTER every option, never before one.
      expect(at(fromTag, "v1.16.0")).toBeGreaterThan(at(fromTag, `--format=${LOG_FORMAT}`));
    });

    it("adds the parents as a COLUMN when asked, and only then", () => {
      // The topology, not a drawing: the renderer needs no parser change because the column is
      // just one more field per line, and the page still counts commits.
      const withParents = argv({ operation: "log", parents: true });
      expect(withParents).toContain(`--format=${LOG_FORMAT_PARENTS}`);
      expect(withParents).not.toContain(`--format=${LOG_FORMAT}`);
      expect(argv({ operation: "log" })).toContain(`--format=${LOG_FORMAT}`);
    });
  });

  describe("show", () => {
    it("defaults to HEAD and can print only the summary", () => {
      const list = argv({ operation: "show" });
      expect(list).toContain("HEAD");
      expect(argv({ operation: "show", stat: true })).toContain("--stat");
    });

    it("reads a FILE AT A REVISION as an object (`rev:path`), which needs no `--`", () => {
      const list = argv({ operation: "show", rev: "HEAD~2", path: "src/a.ts" });
      expect(list).toContain("HEAD~2:src/a.ts");
      expect(list).not.toContain("--");
    });

    it("adds the parents to a COMMIT, and refuses the flag on a FILE", () => {
      expect(argv({ operation: "show", parents: true })).toContain(`--format=${LOG_FORMAT_PARENTS}`);
      // Silently ignoring it would leave the model reading a blob for a question about topology.
      expect(refusal({ operation: "show", path: "src/a.ts", parents: true })).toMatch(/"parents" is for a commit/);
    });
  });

  describe("mergeBase", () => {
    it("puts both revisions on the command line, and nothing from the model anywhere else", () => {
      const list = argv({ operation: "mergeBase", a: "main", b: "feature" });
      expect(list.slice(-3)).toEqual(["merge-base", "main", "feature"]);
    });

    it("maps is_ancestor to the exit-code form (`--is-ancestor`)", () => {
      // The answer is a CODE (0 yes, 1 no) and the output is empty: without this the model has to
      // infer ancestry from an empty diff, which is exactly the fragile guess it was doing.
      const list = argv({ operation: "mergeBase", a: "v1.0.0", b: "HEAD", is_ancestor: true });
      expect(list.slice(-4)).toEqual(["merge-base", "--is-ancestor", "v1.0.0", "HEAD"]);
      expect(ANSWER_EXIT_CODES.mergeBase).toEqual([1]);
    });

    it("refuses a missing revision instead of asking git about the worktree", () => {
      expect(refusal({ operation: "mergeBase", a: "main" })).toMatch(/"mergeBase" needs "a" and "b"/);
      expect(refusal({ operation: "mergeBase" })).toMatch(/"mergeBase" needs "a" and "b"/);
    });

    it("refuses a flag-shaped revision, like every other value", () => {
      expect(refusal({ operation: "mergeBase", a: "--is-ancestor", b: "HEAD" })).toMatch(/must not begin with "-"/);
      expect(refusal({ operation: "mergeBase", a: "main", b: " --version" })).toMatch(/must not begin with "-"/);
    });

    it("names WHAT a non-string revision should have been", () => {
      // The description is the only thing that tells a model which field it filled with the wrong
      // TYPE — an empty parenthesis would leave it re-sending the same number.
      expect(refusal({ operation: "mergeBase", a: 42, b: "HEAD" })).toMatch(/"a" must be a string \(a revision\)/);
      expect(refusal({ operation: "mergeBase", a: "main", b: ["HEAD"] })).toMatch(
        /"b" must be a string \(a revision\)/,
      );
    });
  });

  describe("blame", () => {
    it("requires a path and defaults to a 40-line region", () => {
      expect(refusal({ operation: "blame" })).toMatch(/"blame" needs "path"/);
      const list = argv({ operation: "blame", path: "src/a.ts", line_start: 10 });
      expect(list).toContain("-L");
      expect(list).toContain("10,50");
    });

    it("takes the whole file when no region is given", () => {
      expect(argv({ operation: "blame", path: "a.ts" })).not.toContain("-L");
    });
  });

  describe("files", () => {
    it("lists a committed tree by default, or what is on disk", () => {
      expect(argv({ operation: "files" })).toEqual(["--no-pager", "ls-tree", "-r", "-l", "--full-name", "HEAD"]);
      expect(argv({ operation: "files", source: "worktree" })).toContain("--exclude-standard");
    });

    it("refuses a source it does not know instead of guessing", () => {
      expect(refusal({ operation: "files", source: "remote" })).toMatch(/"source" must be "revision"/);
    });
  });

  describe("grep", () => {
    it("searches a REVISION, not the worktree, and NUL-terminates the path", () => {
      // `-z` matters: a path may contain ":", which makes `path:line:` ambiguous to parse.
      const list = argv({ operation: "grep", pattern: "TODO" });
      expect(list).toContain("-z");
      expect(list).toContain("-I");
      expect(list[list.length - 1]).toBe("HEAD");
    });

    it("requires a pattern and offers literal/insensitive modes", () => {
      expect(refusal({ operation: "grep" })).toMatch(/"grep" needs "pattern"/);
      expect(argv({ operation: "grep", pattern: "a", fixed: true, ignore_case: true })).toEqual(
        expect.arrayContaining(["-F", "-i"]),
      );
    });
  });

  it("refuses an unknown operation by LISTING the real ones", () => {
    // The old failure was silent: `git push` through a shell is one word away from passing.
    const message = refusal({ operation: "push" });
    for (const operation of GIT_OPERATIONS) expect(message).toContain(operation);
  });

  it("refuses a missing operation, and says which value it did not understand", () => {
    // The value is echoed back: "must be one of" without it leaves a model re-reading its own
    // call to find what was actually sent, and a non-string is exactly the case it cannot spot.
    expect(refusal({})).toMatch(/"operation" must be one of: .* \(got ""\)\./);
    expect(refusal({ operation: 42 })).toMatch(/\(got ""\)\./);
    expect(refusal({ operation: " push " })).toMatch(/\(got "push"\)\./);
  });
});

describe("buildGitCommands — no VALUE can become an OPTION", () => {
  // The whole security argument in one place: a value is the only part of the argv the model
  // controls, and a leading "-" is the only way a value becomes a flag. `-c core.pager=…`,
  // `--upload-pack=…`, `--output=…` are all reachable that way, and all of them are a shell (or
  // a file write) wearing a read command's clothes.
  const hostile = [
    "-c core.pager=touch /tmp/pwned",
    "--upload-pack=touch /tmp/pwned",
    "--output=/tmp/pwned",
    "--exec-path=/tmp/pwned",
    "--config-env=x=y",
    "-c",
  ];

  for (const key of ["rev", "path", "pattern", "message", "author", "since", "until", "pickaxe"]) {
    it(`refuses a leading "-" in "${key}"`, () => {
      // Each key is exercised through an operation that actually READS it, so the check cannot
      // be bypassed by a parameter its own operation ignores.
      const operation =
        key === "pattern"
          ? "grep"
          : key === "pickaxe" || key === "message" || key === "author" || key === "since" || key === "until"
            ? "log"
            : "diff";
      for (const value of hostile) {
        const message = refusal({ operation, [key]: value });
        expect(message).toContain(`"${key}" must not begin with "-"`);
      }
    });
  }

  it("says WHAT to use instead, so the next call can succeed", () => {
    // A refusal that only says "no" costs a turn. The message names the parameters that exist.
    expect(refusal({ operation: "diff", rev: "-c x=y" })).toMatch(/rev, path, stat, staged, context/);
  });

  it("refuses control characters (a value must stay ONE argv element)", () => {
    expect(refusal({ operation: "diff", rev: "HEAD\nrm -rf /" })).toMatch(/control character/);
    expect(refusal({ operation: "grep", pattern: "a\u0000b" })).toMatch(/control character/);
  });

  it('trims BEFORE the leading-"-" check, so a space cannot hide an option', () => {
    // `" --version"` is a leading space, not a leading dash: a check on the RAW string passes it
    // and git sees an option. The trim is what makes the guard a guard.
    for (const hidden of [" --version", "\t--output=x", "  -c core.pager=sh", "\n--version"]) {
      const message = refusal({ operation: "diff", rev: hidden });
      expect(message).toMatch(/must not begin with "-"|control character/);
    }
    // The same value, trimmed, is a legitimate-looking string: what is refused is the OPTION,
    // and the refusal names it back to the model.
    expect(refusal({ operation: "blame", path: " --output=evil" })).toMatch(/must not begin with "-"/);
  });

  it("refuses over-long values rather than passing a megabyte to git", () => {
    expect(refusal({ operation: "diff", rev: "a".repeat(501) })).toMatch(/longer than 500/);
    expect(refusal({ operation: "diff", path: "a".repeat(1025) })).toMatch(/longer than 1024/);
  });

  it("refuses a non-string where a string is expected", () => {
    expect(refusal({ operation: "diff", rev: 42 })).toMatch(/"rev" must be a string/);
  });

  it("keeps a value with spaces or shell metacharacters as ONE element (nothing to quote)", () => {
    // The argv goes to the program, not to a shell: `*`, `;`, `$(...)` and `&&` are literal
    // characters of a filename or of a search pattern here, so they are neither refused nor
    // expanded — they simply arrive intact.
    const list = argv({ operation: "grep", pattern: "rm -rf $(whoami) && *" });
    expect(list).toContain("rm -rf $(whoami) && *");
    const withSpaces = argv({ operation: "diff", path: "src/my file (1).ts" });
    expect(withSpaces[withSpaces.length - 1]).toBe("src/my file (1).ts");
  });
});

describe("buildGitCommands — argument shapes", () => {
  it("accepts ranges and refrevisions but never a flag-shaped one", () => {
    expect(argv({ operation: "diff", rev: "main..feature" })).toContain("main..feature");
    expect(argv({ operation: "diff", rev: "HEAD~3^" })).toContain("HEAD~3^");
    expect(argv({ operation: "diff", rev: "v1.0.0" })).toContain("v1.0.0");
    expect(refusal({ operation: "diff", rev: "-1" })).toMatch(/must not begin with "-"/);
  });

  it("trims, and treats a blank value as absent", () => {
    const list = argv({ operation: "diff", rev: "  HEAD~1  ", path: "" });
    expect(list).toContain("HEAD~1");
    expect(list).not.toContain("--");
  });

  it("accepts numbers sent as strings (models do it constantly)", () => {
    expect(argv({ operation: "log", limit: "7" })).toContain("--max-count=8");
    expect(argv({ operation: "log", offset: "14" })).toContain("--skip=14");
  });

  it("refuses a limit outside its range, a fraction and a negative offset", () => {
    expect(refusal({ operation: "log", limit: 0 })).toMatch(/between 1 and 500/);
    expect(refusal({ operation: "log", limit: 501 })).toMatch(/between 1 and 500/);
    expect(refusal({ operation: "log", limit: 1.5 })).toMatch(/integer/);
    expect(refusal({ operation: "log", offset: -1 })).toMatch(/between 0 and 1000000/);
  });

  it("accepts booleans in both spellings and refuses anything else", () => {
    expect(argv({ operation: "diff", staged: "true" })).toContain("--cached");
    expect(argv({ operation: "diff", staged: "false" })).not.toContain("--cached");
    // Reading "yes" as true would be a guess about intent, made inside a security check.
    expect(refusal({ operation: "diff", staged: "yes" })).toMatch(/"staged" must be true or false/);
  });

  it("puts every command behind the pager-avoiding prefix", () => {
    const built = buildGitCommands({ operation: "tags" });
    expect(built.ok && built.argv.slice(0, 2)).toEqual(["--no-pager", "for-each-ref"]);
  });
});

/**
 * The argv of every operation, element by element.
 *
 * `toContain` would pass with the flag under a DIFFERENT name, half the options missing and the
 * order shuffled — and each of those is a real break: `--untracked-files=no` vs `all` changes
 * what a listing says, `--numstat` vs `-p` changes how many commits a listing appears to have,
 * and `--` before a path is what keeps a file called `-p` from being read as an option. So the
 * expectation is the WHOLE array: it is the only shape of test that notices a program that
 * builds the same *set* of tokens in a shape git will not accept.
 */
describe("buildGitCommands — the exact argv of every operation", () => {
  const cases: Array<[string, Record<string, unknown>, string[]]> = [
    [
      "status — untracked OFF and a path",
      { operation: "status", path: "src", untracked: false },
      ["status", "--porcelain=v2", "--branch", "--untracked-files=no", "-z", "--", "src"],
    ],
    [
      "status — the default lists every untracked FILE, not a collapsed directory",
      { operation: "status" },
      ["status", "--porcelain=v2", "--branch", "--untracked-files=all", "-z"],
    ],
    [
      "diff — stat + range + path",
      { operation: "diff", stat: true, rev: "main..dev", path: "src" },
      [
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--abbrev=7",
        "--stat",
        "--stat-width=200",
        "--no-renames",
        "main..dev",
        "--",
        "src",
      ],
    ],
    [
      "diff — the NAME formats ask git for verbatim NUL-separated paths",
      { operation: "diff", format: "name-status", rev: "main..dev" },
      ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--abbrev=7", "--name-status", "-z", "main..dev"],
    ],
    [
      "log — count is `rev-list --count`, and defaults to HEAD",
      { operation: "log", count: true },
      ["rev-list", "--count", "HEAD"],
    ],
    [
      "object — the buffered reader, defaulting to the object's TYPE",
      { operation: "object", rev: "HEAD:src/a.ts" },
      ["cat-file", "-t", "HEAD:src/a.ts"],
    ],
    [
      "reflog — paged by GIT, one page plus the sentinel line, selectors included",
      { operation: "reflog", limit: 10, offset: 20, ref: "main" },
      [
        "reflog",
        "show",
        "--date=short",
        "--abbrev=7",
        "--format=%h%x09%gd%x09%ad%x09%gs",
        "--max-count=11",
        "--skip=20",
        "main",
      ],
    ],
    [
      "diff — a patch at 3 lines of context by default",
      { operation: "diff" },
      ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--abbrev=7", "-p", "-U3"],
    ],
    [
      "log — every filter at once, one page plus the sentinel line",
      {
        operation: "log",
        rev: "main..dev",
        path: "src",
        author: "Ada",
        since: "2 weeks ago",
        until: "yesterday",
        message: "fix",
        pickaxe: "needle",
        pickaxe_regex: true,
        follow: true,
        stat: true,
        all: true,
        limit: 5,
        offset: 10,
      },
      [
        "log",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--date=short",
        "--abbrev=7",
        `--format=${LOG_FORMAT}`,
        "--max-count=6",
        "--skip=10",
        "--all",
        "--author=Ada",
        "--since=2 weeks ago",
        "--until=yesterday",
        "--grep=fix",
        "-Gneedle",
        "--follow",
        "--stat",
        "--stat-width=200",
        "--no-renames",
        "main..dev",
        "--",
        "src",
      ],
    ],
    [
      "log — pickaxe is LITERAL unless asked otherwise, and carries no patch",
      { operation: "log", pickaxe: "a b" },
      [
        "log",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--date=short",
        "--abbrev=7",
        `--format=${LOG_FORMAT}`,
        "--max-count=201",
        "--skip=0",
        "-Sa b",
      ],
    ],
    [
      "show — a path turns it into the blob, not an option",
      { operation: "show", rev: "HEAD~1", path: "src/a.ts" },
      ["show", "--no-color", "--no-ext-diff", "--no-textconv", "HEAD~1:src/a.ts"],
    ],
    [
      "show — the default revision is HEAD, with the patch",
      { operation: "show" },
      [
        "show",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--date=short",
        "--abbrev=7",
        `--format=${LOG_FORMAT}`,
        "-p",
        "-U3",
        "HEAD",
      ],
    ],
    [
      "blame — an explicit region and revision",
      { operation: "blame", path: "a.ts", rev: "v1.0", line_start: 10, line_end: 20 },
      ["blame", "--date=short", "--abbrev=7", "-L", "10,20", "v1.0", "--", "a.ts"],
    ],
    [
      "blame — 40 lines from the start by default, and no `--no-color` (git has no such option)",
      { operation: "blame", path: "a.ts", line_start: 100 },
      ["blame", "--date=short", "--abbrev=7", "-L", "100,140", "--", "a.ts"],
    ],
    [
      "branches — for-each-ref with the commit, and a filter per question",
      { operation: "branches", contains: "HEAD", points_at: "v1.0" },
      [
        "for-each-ref",
        "--contains=HEAD",
        "--points-at=v1.0",
        "--format=%(refname:short)%09%(HEAD)%09%(objectname)%09%(upstream:short)%09%(upstream:track)",
        "refs/heads",
        "refs/remotes",
      ],
    ],
    [
      "tags — newest first, and BOTH ids: the tag's own and the commit it points at",
      { operation: "tags" },
      [
        "for-each-ref",
        "--sort=-creatordate",
        "--format=%(refname:short)%09%(objectname)%09%(*objectname)%09%(creatordate:short)",
        "refs/tags",
      ],
    ],
    [
      "files — the worktree, tracked and untracked, .gitignore honoured",
      { operation: "files", source: "worktree" },
      ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    ],
    [
      "files — a committed tree at HEAD by default",
      { operation: "files" },
      ["ls-tree", "-r", "-l", "--full-name", "HEAD"],
    ],
    [
      "grep — literal + case-insensitive, at a revision, under a path",
      { operation: "grep", pattern: "needle", rev: "HEAD~1", path: "src", ignore_case: true, fixed: true },
      ["grep", "--no-color", "-n", "-I", "-z", "-i", "-F", "-e", "needle", "HEAD~1", "--", "src"],
    ],
    [
      "grep — a REGEX by default, at HEAD",
      { operation: "grep", pattern: "foo|bar" },
      ["grep", "--no-color", "-n", "-I", "-z", "-E", "-e", "foo|bar", "HEAD"],
    ],
  ];

  for (const [name, args, expected] of cases) {
    it(name, () => {
      expect(argv(args)).toEqual(["--no-pager", ...expected]);
    });
  }

  it("tags — a filter narrows the list, one option per question", () => {
    // The two filters live on `tags` and on `branches` alike, and both are options of the SAME
    // `for-each-ref`: losing one silently answers a different question (`all tags` instead of
    // `tags that have this commit`).
    expect(argv({ operation: "tags", contains: "HEAD" })).toEqual([
      "--no-pager",
      "for-each-ref",
      "--sort=-creatordate",
      "--contains=HEAD",
      "--format=%(refname:short)%09%(objectname)%09%(*objectname)%09%(creatordate:short)",
      "refs/tags",
    ]);
    expect(argv({ operation: "tags", points_at: "v1.0" })).toContain("--points-at=v1.0");
  });

  it("refuses a RANGE where a filter takes one commit, and names the parameter", () => {
    // `--contains=a..b` is not a slow answer, it is a different question (`git` would read it as a
    // revision range and print nothing): the refusal says which parameter and what to pass.
    expect(refusal({ operation: "branches", contains: "main..feature" })).toContain(
      '"contains" takes ONE revision, not a range: pass a commit such as HEAD.',
    );
    expect(refusal({ operation: "tags", points_at: "a..b" })).toContain('"points_at" takes ONE revision');
  });

  it("branches — no filter means no option at all, not an empty one", () => {
    // `--contains=` with nothing after it is a usage error in git, and an empty string is what an
    // untouched form field sends: the option must be ABSENT, not empty.
    const expected = [
      "--no-pager",
      "for-each-ref",
      "--format=%(refname:short)%09%(HEAD)%09%(objectname)%09%(upstream:short)%09%(upstream:track)",
      "refs/heads",
      "refs/remotes",
    ];
    expect(argv({ operation: "branches" })).toEqual(expected);
    expect(argv({ operation: "branches", contains: "", points_at: "" })).toEqual(expected);
    expect(argv({ operation: "tags", contains: "" })).toEqual([
      "--no-pager",
      "for-each-ref",
      "--sort=-creatordate",
      "--format=%(refname:short)%09%(objectname)%09%(*objectname)%09%(creatordate:short)",
      "refs/tags",
    ]);
  });

  it("grep — `files_with_matches` replaces the line numbers instead of adding to them", () => {
    // `-l` prints a path once; `-n` beside it would print `path:line:` for the first match and the
    // caller asked for the FILES. The two are alternatives, so either both or neither leaks.
    expect(argv({ operation: "grep", pattern: "needle", files_with_matches: true })).toEqual([
      "--no-pager",
      "grep",
      "--no-color",
      "-l",
      "-I",
      "-z",
      "-E",
      "-e",
      "needle",
      "HEAD",
    ]);
  });

  it("reads `null` and `undefined` as 'not given', and only a real value as a mistake", () => {
    // The model sends every field of its schema, most of them empty. Refusing a `null` would make
    // a form unusable; accepting a STRING where a boolean belongs would make git answer the wrong
    // question. The check is on the value, not on the key.
    expect(argv({ operation: "log", rev: null, qwerty: undefined })).toEqual(argv({ operation: "log" }));
    // Both spellings of "empty", on a key that does NOT exist: refusing them would fail a form
    // that sends every field of its schema, including the ones this operation does not take.
    expect(argv({ operation: "log", qwerty: null })).toEqual(argv({ operation: "log" }));
    expect(refusal({ operation: "log", qwerty: true })).toContain('unknown parameter "qwerty" for "log"');
  });
});

/**
 * The `null` half of every "absent" check, and the exact boundary of the length limit.
 *
 * These read like trivia and are not: a model that sends `"rev": null` (JSON does it, and so
 * does every enum that was cleared) must be read as "not given". A check that only knows
 * `undefined` turns the null into the STRING "null" — a revision that does not exist, reported
 * as git's own error, which tells the reader nothing about the call being wrong.
 */
describe("buildGitCommands — absent means absent, in every spelling", () => {
  it('reads a null value as NOT GIVEN, not as the string "null"', () => {
    const list = argv({ operation: "diff", rev: null, path: null });
    expect(list).toEqual([
      "--no-pager",
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--abbrev=7",
      "-p",
      "-U3",
    ]);
    expect(list.join(" ")).not.toMatch(/null/);
  });

  it("reads a null (or empty) NUMBER as the default, never as 0", () => {
    expect(argv({ operation: "log", limit: null })).toContain("--max-count=201");
    expect(argv({ operation: "log", offset: null })).toContain("--skip=0");
    expect(argv({ operation: "log", offset: "" })).toContain("--skip=0");
    // `blame` without a start line is the whole file, not "from line 0".
    expect(argv({ operation: "blame", path: "a.ts", line_start: null })).toEqual([
      "--no-pager",
      "blame",
      "--date=short",
      "--abbrev=7",
      "--",
      "a.ts",
    ]);
  });

  it("reads a null FLAG as its default instead of refusing", () => {
    expect(argv({ operation: "status", untracked: null })).toContain("--untracked-files=all");
    expect(argv({ operation: "diff", staged: null })).not.toContain("--cached");
  });

  it("reads a whitespace-only value as absent (a value must survive `.trim()`, or not exist)", () => {
    expect(argv({ operation: "diff", rev: "   " })).toEqual(argv({ operation: "diff" }));
    // `show` is where a blank would SURVIVE as a value: `?? "HEAD"` replaces null and undefined
    // only, so an empty string reaches the object as `:src/a.ts` — a revision that cannot exist.
    // Every other operation swallows a blank through `rev ? [rev] : []`, which is why this one
    // case is the whole difference between "absent" and "empty".
    expect(argv({ operation: "show", path: "src/a.ts", rev: "   " })).toEqual(
      argv({ operation: "show", path: "src/a.ts" }),
    );
  });

  it("accepts a value EXACTLY at the length limit and refuses one character more", () => {
    // The boundary is the mutation-prone part: `>` vs `>=` is invisible in every other test.
    const max = "a".repeat(500);
    expect(argv({ operation: "diff", rev: max })).toContain(max);
    expect(refusal({ operation: "diff", rev: `${max}a` })).toMatch(/longer than 500/);
    const longPath = "a".repeat(1024);
    expect(argv({ operation: "diff", path: longPath })).toEqual([
      "--no-pager",
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--abbrev=7",
      "-p",
      "-U3",
      "--",
      longPath,
    ]);
    expect(refusal({ operation: "diff", path: `${longPath}a` })).toMatch(/longer than 1024/);
  });

  it("refuses an unknown `files.source` with the two real ones, but accepts an ABSENT one", () => {
    expect(refusal({ operation: "files", source: "index" })).toMatch(/"revision".*"worktree"/);
    expect(argv({ operation: "files", source: null })).toContain("ls-tree");
  });

  it("names EVERY operation when it refuses an unknown one", () => {
    for (const operation of GIT_OPERATIONS) {
      expect(refusal({ operation: "nope" })).toContain(operation);
    }
  });

  it("lists them READABLY, so the refusal can be pasted back as a value", () => {
    expect(refusal({ operation: "nope" })).toContain(GIT_OPERATIONS.join(", "));
  });

  it("trims the OPERATION too, so a padded name is not an unknown one", () => {
    // Every other value is trimmed; the one that selects the command was not, and `" log "` is
    // exactly what arrives when a model copies a name out of a sentence.
    expect(argv({ operation: " log " })).toEqual(argv({ operation: "log" }));
  });

  it("reads `files.rev`, so the listing is of the tree that was ASKED for", () => {
    expect(argv({ operation: "files", rev: "v1.0.0" })).toEqual([
      "--no-pager",
      "ls-tree",
      "-r",
      "-l",
      "--full-name",
      "v1.0.0",
    ]);
  });

  it('reads an empty LIMIT as the default page, never as "page of zero"', () => {
    // `Number("") === 0` and `--max-count=1` is the sentinel for an EMPTY page: the answer would
    // be "nothing here" about a repository full of commits.
    expect(argv({ operation: "log", limit: "" })).toEqual(argv({ operation: "log" }));
    expect(argv({ operation: "log", offset: "" })).toEqual(argv({ operation: "log" }));
  });
});

/**
 * A refusal has two jobs: say WHAT is wrong, and say what the argument was supposed to be. The
 * second half is a label at each call site — the only thing that tells a model which of `log`'s
 * seven arguments it got wrong — so the table below walks every site once, through the one path
 * that prints the label at all (a number where a string belongs).
 */
describe("buildGitCommands — a refusal names the argument for WHAT IT SHOULD HAVE BEEN", () => {
  const rows: [string, Record<string, unknown>, string][] = [
    ["status", { path: 42 }, "a path inside the repository"],
    ["diff", { rev: 42 }, "a revision or an A..B range"],
    ["diff", { path: 42 }, "a path inside the repository"],
    ["log", { rev: 42 }, "a revision or an A..B range"],
    ["log", { path: 42 }, "a path inside the repository"],
    ["log", { author: 42 }, "an author name or pattern"],
    ["log", { since: 42 }, 'a date or a relative age (e.g. "2 weeks ago")'],
    ["log", { until: 42 }, 'a date or a relative age (e.g. "yesterday")'],
    ["log", { message: 42 }, "a pattern to match in the commit message"],
    ["log", { pickaxe: 42 }, "a string to look for in the added/removed lines"],
    ["show", { rev: 42 }, "a revision or a range"],
    ["show", { path: 42 }, "a path inside the repository"],
    ["blame", { path: "a.ts", rev: 42 }, "a revision"],
    ["blame", { path: 42 }, "a path inside the repository"],
    ["files", { rev: 42 }, "a revision"],
    ["grep", { pattern: "x", rev: 42 }, "a revision"],
    ["grep", { pattern: "x", path: 42 }, "a path inside the repository"],
    ["grep", { pattern: 42 }, "a search pattern"],
    ["object", { rev: 42 }, "a revision, or <rev>:<path> for one file in it"],
    ["config", { get: 42 }, "a config key, e.g. user.name"],
    ["reflog", { ref: 42 }, "a ref (default HEAD)"],
  ];

  it("names the label of every call site, in the message the model reads", () => {
    for (const [operation, args, label] of rows) {
      const key = Object.keys(args).find((k) => args[k] === 42);
      expect(refusal({ operation, ...args }), `${operation}.${key}`).toContain(`"${key}" must be a string (${label})`);
    }
  });
});

/**
 * A parameter the operation does not read is an ERROR, not a no-op.
 *
 * Every case below used to return a perfectly plausible answer to a question nobody asked:
 * `format: "name-status"` on `diff` gave a patch, `count: true` on `log` gave the commits,
 * `zsazsa: true` on `status` was simply dropped. A model that receives the wrong ANSWER has no
 * way to notice — which is why silence is the one thing a tool must never do with an argument.
 */
describe("buildGitCommands — an unknown parameter is refused, and the refusal lists the real ones", () => {
  it("names the parameter, the operation, and what that operation takes", () => {
    const error = refusal({ operation: "status", zsazsa: true });
    expect(error).toContain('unknown parameter "zsazsa" for "status"');
    // Sorted, so the list is stable and the page is visibly part of it.
    expect(error).toContain("it takes limit, offset, path, untracked.");
  });

  it("reports EVERY unknown key in one message, so two typos are one round trip", () => {
    // A refusal that named only the first key would hide the second until the next call.
    expect(refusal({ operation: "status", zsazsa: 1, qwerty: 2 })).toContain(
      'unknown parameter "zsazsa", "qwerty" for "status"',
    );
  });

  it("refuses a parameter that belongs to a DIFFERENT operation, and says so", () => {
    // `points_at` is a ref-list question (it filters `branches`/`tags`), never a `log` one.
    expect(refusal({ operation: "log", points_at: "HEAD" })).toContain('unknown parameter "points_at" for "log"');
    expect(argv({ operation: "tags", points_at: "HEAD" })).toContain("--points-at=HEAD");
    expect(refusal({ operation: "branches", author: "Ada" })).toContain('unknown parameter "author" for "branches"');
    expect(refusal({ operation: "grep", count: true })).toContain('unknown parameter "count" for "grep"');
    expect(refusal({ operation: "show", files_with_matches: true })).toContain(
      'unknown parameter "files_with_matches" for "show"',
    );
  });

  it("refuses on the FIRST bad key, before building anything: an operation alone still passes", () => {
    // The check is about keys, not values: a valid call with an extra key fails, a valid call
    // without it does not.
    expect(buildGitCommands({ operation: "diff" }).ok).toBe(true);
    const built = buildGitCommands({ operation: "diff", format: "name-status", name_only: true });
    expect(built.ok).toBe(false);
    if (built.ok) return;
    expect(built.error).toContain('"name_only"');
  });

  it("reads null and undefined as NOT GIVEN, so a cleared field is not an unknown key", () => {
    expect(buildGitCommands({ operation: "tags", points_at: null }).ok).toBe(true);
    expect(buildGitCommands({ operation: "tags", points_at: undefined }).ok).toBe(true);
  });

  it("pins the parameter list of EVERY operation: that list IS the API the model is handed", () => {
    // The table is what `validateArgs` reads and what the refusal prints, so a key added to the
    // wrong operation (or dropped from it) changes the answer without changing any argv.
    const takes: Record<string, string[]> = {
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
    // `limit`/`offset` are not in the table: they are added by `validateArgs`, so no operation can
    // forget them and no caller can smuggle them past the check.
    expect(Object.keys(takes).sort()).toEqual([...GIT_OPERATIONS].sort());
    for (const operation of GIT_OPERATIONS) {
      expect(acceptedParameters(operation)).toEqual([...takes[operation], "limit", "offset"].sort());
    }
  });

  it("accepts `operation` itself, which is the key that names the call", () => {
    // `operation` is never "an unknown parameter": every call has it, and a table that forgot it
    // would refuse the whole tool.
    expect(buildGitCommands({ operation: "branches" }).ok).toBe(true);
  });
});

/** `format` is the answer to "which files changed", and the only way to avoid reading a patch. */
describe("buildGitCommands — `format` decides WHAT comes back, and where it is allowed", () => {
  it("maps each format to the git option that produces it, and rejects a name it does not have", () => {
    expect(argv({ operation: "diff", format: "patch" })).toEqual([
      "--no-pager",
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--abbrev=7",
      "-p",
      "-U3",
    ]);
    for (const [format, option] of [
      ["stat", "--stat"],
      ["numstat", "--numstat"],
    ]) {
      expect(argv({ operation: "diff", format }), format).toContain(option);
    }
    // …and the two are DISTINCT: one enum value per git option, never two names for one answer.
    expect(argv({ operation: "diff", format: "stat" })).not.toEqual(argv({ operation: "diff", format: "numstat" }));
    expect(argv({ operation: "diff", format: "name-only" })).toContain("--name-only");
    expect(refusal({ operation: "diff", format: "summary" })).toMatch(/"format" must be one of/);
    // A non-string cannot become an option by being coerced.
    expect(refusal({ operation: "diff", format: 42 })).toMatch(/"format" must be one of/);
  });

  it("keeps `stat: true` working: the older spelling of `format: 'stat'`", () => {
    expect(argv({ operation: "diff", stat: true })).toEqual(argv({ operation: "diff", format: "stat" }));
    // And the explicit format wins over the boolean, so a stale flag cannot override the question.
    expect(argv({ operation: "diff", stat: true, format: "name-only" })).toContain("--name-only");
  });

  it("refuses a patch on `log` and a name list on `log`/`show`, naming the call that answers", () => {
    // Both would be answered with a lie: the listing instead of the patch, and a commit header
    // parsed as the first path.
    expect(refusal({ operation: "log", format: "patch" })).toMatch(/cannot return format "patch"/);
    expect(refusal({ operation: "log", format: "name-only" })).toMatch(/Use format "stat"/);
    expect(refusal({ operation: "show", format: "name-status" })).toMatch(/output starts with the commit header/);
    // What is allowed keeps working.
    for (const [format, option] of [
      ["stat", "--stat"],
      ["numstat", "--numstat"],
    ]) {
      // Each spelling must reach its OWN branch: a table that lost `stat` would answer a question
      // about the bars with counts, and one that lost `numstat` would return the commit listing.
      expect(argv({ operation: "log", format }), format).toContain(option);
      expect(argv({ operation: "show", format }), format).toContain(option);
    }
    expect(argv({ operation: "show" })).toContain("-p");
    // The whole sentence matters: it names the two calls that DO answer, which is the difference
    // between a refusal a model can act on and a dead end.
    expect(refusal({ operation: "log", format: "name-only" })).toContain(
      'a history listing is one line per commit. Use format "stat" for the files each commit touched, or "diff"/"show" for the names of ONE change.',
    );
    expect(refusal({ operation: "show", format: "name-only" })).toContain(
      'its output starts with the commit header. Use "diff" with the same format for one change, or "files" with a "rev" for a whole tree.',
    );
  });

  it("reads a NULL or BLANK format as absent, so a cleared field means the default", () => {
    // The model sends `null` to clear a field; treating it as a format name would refuse a call
    // that never asked for one.
    expect(argv({ operation: "diff", format: null })).toContain("-p");
    // ...and `stat: true` still decides when there is no format to decide it.
    expect(argv({ operation: "diff", format: null, stat: true })).toContain("--stat");
    // On a listing, a null format must NOT be reported as an unsupported one.
    expect(argv({ operation: "log", format: null })).not.toContain("--numstat");
    expect(argv({ operation: "log", format: null })).not.toContain("--stat");
    expect(argv({ operation: "log", format: null })).toContain("log");
    // The refusal names every format the operation does have, so the next call can pick one.
    expect(refusal({ operation: "diff", format: "summary" })).toMatch(
      /"format" must be one of: patch, stat, numstat, name-only, name-status\./,
    );
  });
});

/** `count`, `object`, `remotes`, `config`, `reflog`: the questions that had no operation. */
describe("buildGitCommands — the operations that answer without a listing", () => {
  it("counts the commits the FILTERS match, by the same filters as the listing", () => {
    // EVERY filter, in the listing's order: the two commands read one mapping, so a filter that
    // worked for `log` and not for `log count` would report the size of a different history.
    const every = { operation: "log", count: true, author: "Ada", since: "2 weeks ago", path: "src" } as const;
    const all = { ...every, until: "yesterday", message: "fix", pickaxe: "TODO", pickaxe_regex: true };
    expect(argv(all)).toEqual([
      "--no-pager",
      "rev-list",
      "--count",
      "--author=Ada",
      "--since=2 weeks ago",
      "--until=yesterday",
      "--grep=fix",
      "-GTODO",
      "HEAD",
      "--",
      "src",
    ]);
    // The listing builds the same block, in the same order, from the same helper.
    const listing = argv({ ...all, count: false });
    const positions = ["--author=Ada", "--since=2 weeks ago", "--until=yesterday", "--grep=fix", "-GTODO"].map((f) =>
      at(listing, f),
    );
    expect(positions).not.toContain(-1);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    // `--all` is a walk of its own: no positional revision is added next to it.
    expect(argv({ operation: "log", count: true, all: true })).toEqual(["--no-pager", "rev-list", "--count", "--all"]);
    // `--follow` rewrites the walk and has no `--count` counterpart.
    expect(refusal({ operation: "log", count: true, follow: true, path: "src/a.ts" })).toMatch(/cannot follow/);
  });

  it("reads ONE object: its kind (default), its size, or its content", () => {
    expect(argv({ operation: "object", rev: "HEAD" })).toEqual(["--no-pager", "cat-file", "-t", "HEAD"]);
    expect(argv({ operation: "object", rev: "HEAD", mode: "size" })).toEqual(["--no-pager", "cat-file", "-s", "HEAD"]);
    expect(argv({ operation: "object", rev: "HEAD:a.ts", mode: "pretty" })).toEqual([
      "--no-pager",
      "cat-file",
      "-p",
      "HEAD:a.ts",
    ]);
    // `null` is "not given" like everywhere in this tool: the default mode answers a real call
    // instead of asking git for the object in a mode called "null".
    expect(argv({ operation: "object", rev: "HEAD", mode: null })).toEqual(argv({ operation: "object", rev: "HEAD" }));
    // A mode is trimmed before it is compared: `" size "` is what a model sends, and something
    // else again is a mode that does not exist and has to be refused as one.
    expect(argv({ operation: "object", rev: "HEAD", mode: " size " })).toEqual([
      "--no-pager",
      "cat-file",
      "-s",
      "HEAD",
    ]);
    expect(refusal({ operation: "object", rev: "HEAD", mode: " blob " })).toMatch(/"mode" must be "type"/);
    expect(refusal({ operation: "object" })).toMatch(/needs "rev"/);
    expect(refusal({ operation: "object", rev: "HEAD", mode: "tree" })).toMatch(/"mode" must be/);
  });

  it("lists the remotes, and the LOCAL config only", () => {
    expect(argv({ operation: "remotes" })).toEqual(["--no-pager", "remote", "-v"]);
    expect(argv({ operation: "config", list: true })).toEqual(["--no-pager", "config", "--local", "--list", "-z"]);
    expect(argv({ operation: "config", get: "user.name" })).toEqual(["--no-pager", "config", "--local", "user.name"]);
    expect(refusal({ operation: "config" })).toMatch(/needs "list": true/);
    // A key that looks like an option is refused before git reads it as one.
    expect(refusal({ operation: "config", get: "--global" })).toMatch(/must not begin with/);
  });

  it("reads the reflog of a ref, paged like a listing", () => {
    expect(argv({ operation: "reflog" })).toContain("--max-count=201");
    expect(argv({ operation: "reflog", limit: 5 })).toContain("--max-count=6");
    expect(refusal({ operation: "reflog", ref: "--all" })).toMatch(/must not begin with/);
  });

  it("treats a missing key in the LOCAL config as an ANSWER", () => {
    // `git config <key>` exits 1 when the key is not set; that is the answer, not a failure.
    expect(ANSWER_EXIT_CODES.config).toEqual([1]);
  });

  it("states the answer code of EVERY operation, including the ones that have none", () => {
    // Complete on purpose: "not zero, therefore broken" must never be the fallback, because the
    // three operations above answer with an exit code and the other ones must not be forgotten
    // when a fourth learns to do the same.
    for (const operation of GIT_OPERATIONS) expect(ANSWER_EXIT_CODES[operation], operation).toBeDefined();
    expect(GIT_OPERATIONS.filter((operation) => ANSWER_EXIT_CODES[operation].length > 0)).toEqual([
      "grep",
      "mergeBase",
      "config",
    ]);
  });
});

describe("buildGitCommands — only OUR refusal becomes a message, anything else is a bug", () => {
  it("lets an error that is not a refusal through, instead of calling it a bad parameter", () => {
    // The catch exists for `fail()`; swallowing everything would report "bad parameter" for a
    // crash in the harness, and the model would retry the same call forever.
    const hostile = {
      operation: "status",
      get path(): string {
        throw new RangeError("the harness is broken");
      },
    };
    expect(() => buildGitCommands(hostile)).toThrow(RangeError);
  });
});
