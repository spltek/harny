/**
 * `GitTool` on the paths a REAL repository will not produce on demand.
 *
 * `git-tool.test.ts` deliberately runs everything against real git: what it proves is that the
 * argv, the decoding and the path mapping agree with the binary itself. But git cannot be made
 * to time out, to be cancelled mid-run, to exit 2 on `status`, or to emit a binary blob on
 * `show` at a chosen moment — and those are precisely the branches that decide what a reader
 * sees when the tool FAILS. Getting them wrong is silent: the model gets an empty result, or a
 * "not a repository" about a repository that is right there.
 *
 * So this file fakes the RUNNER (one seam, injected) and leaves every other part real: the argv,
 * the renderers, the NUL decision, the output budget.
 */
import { describe, it, expect } from "vitest";
import path from "node:path";
import { GitTool } from "./git-tool";
import type { CommandResult, CommandRunner, RunOptions } from "./command-runner";
import type { ToolResult } from "./tool";

const REPO = path.resolve("/repo");
const APP = path.resolve("/repo/packages/app");

/** A runner that replays a scripted answer per git subcommand, and records what it was asked. */
function fakeRunner(
  answer: (argv: readonly string[], cwd: string, opts: RunOptions) => Partial<CommandResult>,
): CommandRunner & { calls: string[][]; sent: RunOptions[] } {
  const calls: string[][] = [];
  const sent: RunOptions[] = [];
  return {
    calls,
    sent,
    async runArgv(_command: string, argv: readonly string[], opts: RunOptions): Promise<CommandResult> {
      calls.push([...argv]);
      sent.push(opts);
      const partial = answer(argv, opts.cwd ?? "", opts);
      return { stdout: "", stderr: "", code: 0, timedOut: false, ...partial };
    },
    async run(): Promise<CommandResult> {
      throw new Error("git must never go through a shell");
    },
  } as unknown as CommandRunner & { calls: string[][]; sent: RunOptions[] };
}

/** The happy probe: the workspace IS the repository. */
const rootProbe = { stdout: `${REPO}\n`, code: 0 };

function tool(runner: CommandRunner, cwd = REPO): GitTool {
  return new GitTool(runner, () => cwd);
}

const text = (result: ToolResult): string => result.content;

describe("GitTool — when the repository itself is the problem", () => {
  it("says the workspace is NOT a repository, and quotes git's own reason", async () => {
    const runner = fakeRunner(() => ({ code: 128, stderr: "fatal: not a git repository\n" }));
    const result = await tool(runner, APP).execute({ operation: "status" });
    expect(result.isError).toBe(true);
    // Both halves matter: WHERE the tool looked, and WHAT git said about it. A message with only
    // the first is unactionable; with only the second it could be about any directory.
    expect(text(result)).toBe(
      `Git: the workspace is not inside a git repository (${APP}).\nfatal: not a git repository`,
    );
    expect(runner.calls).toHaveLength(1); // the probe, and nothing else: no argv was built
  });

  it("falls back to its OWN sentence when git said nothing at all", async () => {
    // Silence would otherwise render as a trailing blank line — a failed call with no reason.
    const runner = fakeRunner(() => ({ code: 128 }));
    const result = await tool(runner).execute({ operation: "status" });
    expect(text(result)).toContain("git rev-parse failed.");
  });

  it("reports a probe that was CANCELLED as cancelled, not as a missing repository", async () => {
    const runner = fakeRunner(() => ({ aborted: true }));
    const result = await tool(runner).execute({ operation: "status" });
    expect(result.isError).toBe(true);
    expect(text(result)).toBe("Git: cancelled.");
  });

  it("reports a probe that HUNG with the timeout and the seconds it used", async () => {
    const runner = fakeRunner(() => ({ timedOut: true }));
    const result = await tool(runner).execute({ operation: "status" });
    expect(result.isError).toBe(true);
    expect(text(result)).toBe("Git: git did not answer within 30s.");
  });
});

describe("GitTool — when the OPERATION fails", () => {
  const probeThen = (answer: Partial<CommandResult>) =>
    fakeRunner((argv) => (argv.includes("rev-parse") ? rootProbe : answer));

  it("prints a FLOOR when the capture cap cut the stream, not the total it could still see", async () => {
    // The bug this pins: HEAD's patch is 705 KB, the buffer was 80 KB, and the footer counted the
    // files that survived — "2 files" about a change of five. A total that describes a PREFIX is
    // worse than no total at all: it tells the reader it has already seen everything.
    const block = ["diff --git a/a.ts b/a.ts", "@@ -1 +1 @@", "-a", "+b"];
    const runner = probeThen({ stdout: ["abc1234\t2026-01-01\tAda\tfeat: x", ...block].join("\n") });
    const whole = await tool(runner).execute({ operation: "show" });
    // Nothing dropped: one file, counted once, and the header is not it.
    expect(text(whole)).toContain("[1 file; showing 1-1]");
    const cut = probeThen({
      stdout: ["abc1234\t2026-01-01\tAda\tfeat: x", ...block].join("\n"),
      droppedBytes: 6_000_000,
    });
    const result = await tool(cut).execute({ operation: "show" });
    // `at least`, plus the way out: no offset reaches what was never captured.
    expect(text(result)).toContain("at least 1 file; showing 1-1");
    expect(text(result)).toContain("the rest is past the capture cap");
  });

  it("names the failing operation and keeps git's detail", async () => {
    const runner = probeThen({ code: 2, stderr: "error: unknown revision 'nope'" });
    const result = await tool(runner).execute({ operation: "log", rev: "nope" });
    expect(result.isError).toBe(true);
    // A revision git cannot resolve is a bad VALUE in a named parameter, not a broken program:
    // `git log failed (exit 2)` leaves the reader to work out which argument to change, and the
    // parameter IS recoverable — it is the one the caller filled in.
    // git's own line is NOT repeated: one error, one sentence.
    expect(text(result)).toBe(
      'Git: "rev" is not a revision this repository resolves: "nope". Pass a commit such as HEAD, or a sha that `log`/`branches`/`tags` printed.',
    );
  });

  it("keeps git's exit code and program name for a failure that is NOT about a name", async () => {
    // The wrapper above must not swallow a real breakage: a repository that cannot be read has
    // nothing to do with the arguments, and naming one would send the model chasing its own call.
    const result = await tool(probeThen({ code: 128, stderr: "fatal: unable to read tree 1234" })).execute({
      operation: "log",
      rev: "HEAD",
    });
    expect(text(result)).toBe("Git: `git log` failed (exit 128).\nfatal: unable to read tree 1234");
  });

  it("says '(no output)' instead of a trailing empty line when git failed silently", async () => {
    const result = await tool(probeThen({ code: 2 })).execute({ operation: "status" });
    expect(text(result)).toBe("Git: `git status` failed (exit 2).\n(no output)");
  });

  it("reads grep's exit 1 as an ANSWER (nothing matched), not as a failure", async () => {
    // `git grep` exits 1 when it found nothing. Reporting that as an error teaches the model the
    // command is unavailable, and it stops searching instead of concluding "not in this tree".
    const runner = probeThen({ code: 1 });
    const result = await tool(runner).execute({ operation: "grep", pattern: "needle" });
    expect(result.isError).toBe(false);
    expect(text(result)).toBe("no matches");
  });

  it("does NOT extend that courtesy to exit 1 from an operation that means failure", async () => {
    // The exception is per operation: a `log` that exited 1 is a broken call, not an empty one.
    const result = await tool(probeThen({ code: 1, stderr: "boom" })).execute({ operation: "log" });
    expect(result.isError).toBe(true);
    expect(text(result)).toBe("Git: `git log` failed (exit 1).\nboom");
  });

  it("reports a cancelled OPERATION as cancelled even after the probe succeeded", async () => {
    const result = await tool(probeThen({ aborted: true })).execute({ operation: "status" });
    expect(result.isError).toBe(true);
    expect(text(result)).toBe("Git: cancelled.");
  });

  it("falls back to stdout when a failure carries no stderr", async () => {
    // Some git failures explain themselves on stdout. Reporting "(no output)" there would throw
    // away the only sentence the reader could act on.
    const result = await tool(probeThen({ code: 2, stdout: "fatal: ambiguous argument 'nope'" })).execute({
      operation: "diff",
      rev: "nope",
    });
    expect(text(result)).toBe(
      'Git: "rev" is not a revision this repository resolves: "nope". Pass a commit such as HEAD, or a sha that `log`/`branches`/`tags` printed.',
    );
  });

  it("trims the path the model gave BEFORE translating it", async () => {
    // Padding is not part of a path: left in, the lookup would fail with "no such file" about a
    // name the model never meant.
    const runner = probeThen({});
    await tool(runner, APP).execute({ operation: "diff", path: "  src/a.ts  " });
    expect(runner.calls[1]).toContain("--");
    // Translated into the ROOT's coordinates on the way out (`src/a.ts` in the workspace is
    // `packages/app/src/a.ts` from the root), and never carrying the padding.
    expect(runner.calls[1].slice(-1)).toEqual(["packages/app/src/a.ts"]);
  });

  it("leaves no blank lines when an operation answered with WHITESPACE", async () => {
    // `diff` prints nothing on a clean tree, and a patch renderer keeps what it is given. An
    // UNLABELLED empty answer cannot be told from a call that failed, so it is named.
    const empty = await tool(probeThen({ stdout: "" })).execute({ operation: "diff" });
    expect(text(empty)).toBe("no changes");
    const blank = await tool(probeThen({ stdout: "\n\n" })).execute({ operation: "diff" });
    expect(text(blank)).toBe("no changes");
  });

  it("declares a binary blob ONLY for an operation that did not ask for `-z`", async () => {
    // The inverse of the test above: `show` really did produce a blob, and printing it would
    // paste megabytes of pseudo-text into the conversation.
    const raw = Buffer.from("# branch.head main\0", "utf8");
    const shown = await tool(
      probeThen({ stdoutKind: { kind: "binary" } as never, stdoutRaw: raw, stdoutBytes: 10 }),
    ).execute({ operation: "show" });
    expect(text(shown)).toContain("(binary output, 10 bytes — not printed.");
    expect(text(shown)).not.toContain("branch.head");
  });

  it("prints a stream the runner called TEXT, whatever the operation asked for", async () => {
    // The `-z` flag decides the DECODING, never the printing: a runner that classified a stream
    // as text is saying "this is readable", and answering "(text output, N bytes)" would refuse
    // what the tool itself requested.
    const patch = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b";
    const announced = await tool(probeThen({ stdoutKind: { kind: "text" } as never, stdout: `${patch}\n` })).execute({
      operation: "diff",
    });
    expect(text(announced)).toBe(`${patch}\n\n[1 file; showing 1-1]`);
  });

  it("trims git's complaint before quoting it, so the reader gets the reason and no blank line", async () => {
    // git pads nothing but ends every message with a newline; quoting it verbatim would add an
    // empty line inside an error the model may paste somewhere else.
    const result = await tool(probeThen({ code: 128, stderr: "  fatal: bad revision 'nope'\n\n" })).execute({
      operation: "diff",
      rev: "nope",
    });
    expect(text(result)).toBe(
      'Git: "rev" is not a revision this repository resolves: "nope". Pass a commit such as HEAD, or a sha that `log`/`branches`/`tags` printed.',
    );
  });

  it("runs git with an environment that cannot page, prompt, lock or localise", async () => {
    // Every entry here is a way the SAME argv answers differently: a pager waiting on a TTY, a
    // credential prompt nobody can answer, an index lock refreshed under the user's own editor,
    // an `LANG` that turns "fatal" into a sentence the parser cannot match.
    const runner = probeThen({});
    await tool(runner).execute({ operation: "status" });
    const env = runner.sent[0]?.env as Record<string, string | undefined>;
    expect(env.GIT_PAGER).toBe("cat");
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env.GIT_OPTIONAL_LOCKS).toBe("0");
    expect(env.LC_ALL).toBe("C");
    expect(env.LANG).toBe("C");
  });

  it("hands git none of the variables that REDIRECT it to another repository", async () => {
    // An inherited `GIT_DIR` makes every command answer about a different repository than the one
    // the workspace is in — the tool would look correct and read someone else's history. Every
    // name in the tool's list is SET here: deleting a variable that was never there is
    // unobservable, and that is exactly how a name survives being removed from the list.
    const redirects = [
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
    const saved = new Map(redirects.map((key) => [key, process.env[key]]));
    for (const key of redirects) process.env[key] = "/somewhere/else";
    try {
      const runner = fakeRunner(() => rootProbe);
      await tool(runner).execute({ operation: "status" });
      const env = runner.sent[0]?.env as Record<string, string | undefined>;
      for (const key of redirects) expect(env[key], key).toBeUndefined();
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("keeps the REST of the environment, because git needs PATH to exist at all", async () => {
    // The tool REPLACES the child's environment (`env`, not a merge), so anything it drops is
    // gone for good: a copy built from nothing would leave git unable to find itself.
    process.env.HARNY_GIT_PROBE = "kept";
    try {
      const runner = fakeRunner(() => rootProbe);
      await tool(runner).execute({ operation: "status" });
      const env = runner.sent[0]?.env as Record<string, string | undefined>;
      expect(env.HARNY_GIT_PROBE).toBe("kept");
      expect(env.PATH).toBe(process.env.PATH);
    } finally {
      delete process.env.HARNY_GIT_PROBE;
    }
  });

  it("does not put the DEFAULT branch of `log` off by one", async () => {
    // The page size sentinel is `limit + 1` — asked of git, so a page is one line longer than the
    // reader asked for, and the extra line is what says "there is more".
    const runner = probeThen({});
    await tool(runner).execute({ operation: "log" });
    expect(runner.calls[1]).toContain("--max-count=201");
  });

  it("tells the reader how to make the request narrower when the operation hangs", async () => {
    const result = await tool(probeThen({ timedOut: true })).execute({ operation: "diff" });
    expect(result.isError).toBe(true);
    expect(text(result)).toBe(
      "Git: `git diff` did not finish within 30s. Narrow the request (a path, a range, a smaller `limit`).",
    );
  });

  it("declares a BINARY blob instead of pasting it, on the operations without `-z`", async () => {
    const result = await tool(
      probeThen({ stdout: "", stdoutKind: { kind: "binary" } as never, stdoutBytes: 2048 }),
    ).execute({ operation: "show", path: "logo.png" });
    expect(result.isError).toBe(false);
    expect(text(result)).toContain("(binary output, 2048 bytes — not printed.");
    expect(text(result)).toContain("ask for a text file, or for `stat` instead of the patch.");
  });

  it("decodes a NUL-delimited stream the runner CALLED binary, because the argv asked for `-z`", async () => {
    // The whole reason `status`/`files`/`grep` work: the runner sees NUL and says "binary", while
    // our own `-z` says "text with NUL separators". The argv decides, not the guess.
    const raw = Buffer.from("# branch.head main\0? docs/new.ts\0", "utf8");
    const result = await tool(
      probeThen({ stdout: "", stdoutKind: { kind: "binary" } as never, stdoutRaw: raw }),
    ).execute({ operation: "status" });
    expect(result.isError).toBe(false);
    expect(text(result)).toBe("branch: main\n?? docs/new.ts\n\n[1 changed entries; showing 1-1]");
  });

  it("says '(no output)' rather than an empty string when a read simply returned nothing", async () => {
    const result = await tool(probeThen({})).execute({ operation: "status" });
    expect(result.isError).toBe(false);
    expect(text(result)).toBe("no changed entries");
    // …and a renderer that returns whitespace only is still reported as nothing to read.
    const blank = await tool(probeThen({ stdout: "\n\n" })).execute({ operation: "branches" });
    expect(text(blank)).toBe("no refs");
  });

  it("refuses a path outside the repository, quoting the root it measured", async () => {
    // Three levels up from `packages/app` leaves the repository: the check is about the ROOT,
    // not about the number of "..".
    const result = await tool(probeThen({}), APP).execute({ operation: "diff", path: "../../../etc/passwd" });
    expect(result.isError).toBe(true);
    expect(text(result)).toBe(
      `Git: "../../../etc/passwd" is outside the repository (root: ${REPO}). Pass a path inside it.`,
    );
  });

  it("passes the argv of an accepted call to the runner with the ROOT as the working directory", async () => {
    const runner = probeThen({});
    await tool(runner, APP).execute({ operation: "log", limit: 2 });
    // The second call runs AT THE ROOT: a git command started in a subdirectory would report
    // paths relative to it, and the mapping on the way back would be wrong by exactly one level.
    expect(runner.calls[1]).toEqual([
      "--no-pager",
      "log",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--date=short",
      "--abbrev=7",
      "--format=%h%x09%ad%x09%an%x09%s",
      "--max-count=3",
      "--skip=0",
    ]);
  });
});

/**
 * Every operation names the parameter to fix, and it is the parameter THAT OPERATION carries.
 *
 * `REV_PARAMETER` is a table, and a table is only right row by row: `show` and `blame` call the
 * revision `rev` like `log` does, but `mergeBase` takes TWO revisions and `reflog` calls it `ref`.
 * A row that is wrong (or missing) is silent — the model gets `git show failed (exit 128)` about a
 * name it can see in its own call, and no way to know which argument to change.
 */
describe("GitTool — the NAME the caller gave is the one reported", () => {
  const probeThen = (answer: Partial<CommandResult>) =>
    fakeRunner((argv) => (argv.includes("rev-parse") ? rootProbe : answer));
  const NOT_A_REVISION = (key: string, value: string) =>
    `Git: "${key}" is not a revision this repository resolves: ${JSON.stringify(value)}. ` +
    "Pass a commit such as HEAD, or a sha that `log`/`branches`/`tags` printed.";

  it.each([
    ["show", { operation: "show", rev: "nope" }, "rev"],
    ["blame", { operation: "blame", rev: "nope", path: "a.ts" }, "rev"],
    ["mergeBase a", { operation: "mergeBase", a: "nope", b: "HEAD" }, "a"],
    ["mergeBase b", { operation: "mergeBase", a: "HEAD", b: "nope" }, "b"],
    ["reflog", { operation: "reflog", ref: "nope" }, "ref"],
  ] as const)("names the parameter %s carries", async (_name, args, key) => {
    const result = await tool(
      probeThen({ code: 128, stderr: `fatal: bad revision '${args[key as keyof typeof args]}'` }),
    ).execute(args as never);
    expect(text(result)).toBe(NOT_A_REVISION(key, args[key as keyof typeof args] as string));
  });

  it("trims the value it quotes, because the padding is not what git was asked for", async () => {
    // git reports the TRIMMED name it resolved nothing for; comparing it with the raw argument
    // would fail to recognise the caller's own parameter and fall back to the exit code.
    const result = await tool(probeThen({ code: 128, stderr: "fatal: bad revision 'nope'" })).execute({
      operation: "show",
      rev: "  nope  ",
    });
    expect(text(result)).toBe(NOT_A_REVISION("rev", "nope"));
  });

  it("recognises the caller's name inside a longer one git complains about", async () => {
    // `rev: "HEAD"` on a repository where git resolves `HEAD~9` first: the failing name CONTAINS
    // the one that was given, and that is the parameter this call filled in.
    const result = await tool(probeThen({ code: 128, stderr: "fatal: bad revision 'HEAD~9'" })).execute({
      operation: "log",
      rev: "HEAD",
    });
    expect(text(result)).toBe(NOT_A_REVISION("rev", "HEAD"));
  });

  it("leaves a name the CALLER did not send as the failure it is", async () => {
    // A broken ref inside the repository, or a hook's message: nothing here is about this call's
    // arguments, and blaming `rev` would send the model chasing its own correct value.
    const result = await tool(probeThen({ code: 128, stderr: "fatal: bad revision 'refs/heads/broken'" })).execute({
      operation: "log",
      rev: "HEAD",
    });
    expect(text(result)).toBe("Git: `git log` failed (exit 128).\nfatal: bad revision 'refs/heads/broken'");
  });

  it("names a PATH inside a revision the object parameter carries in one string", async () => {
    const result = await tool(
      probeThen({ code: 128, stderr: "fatal: path 'src/nope.ts' does not exist in 'HEAD'" }),
    ).execute({ operation: "object", rev: "HEAD:src/nope.ts" });
    expect(text(result)).toBe(
      'Git: "rev" names a path that does not exist at "HEAD": "src/nope.ts". ' +
        "Pass a path that `files` lists for that revision.",
    );
  });

  it("names `path` — the parameter blame really carries — when the revision resolved", async () => {
    const result = await tool(probeThen({ code: 128, stderr: "fatal: no such path 'nope.ts' in HEAD" })).execute({
      operation: "blame",
      rev: "HEAD",
      path: "nope.ts",
    });
    expect(text(result)).toBe(
      'Git: "path" names a path that does not exist at "HEAD": "nope.ts". ' +
        "Pass a path that `files` lists for that revision.",
    );
  });

  it.each([
    ["contains", { operation: "branches", contains: "nope" }, "--contains=nope"],
    ["points_at", { operation: "tags", points_at: "v9" }, "--points-at=v9"],
  ] as const)("blames the %s FILTER for a ref it cannot resolve", async (key, args, token) => {
    // The filter carries its value INSIDE the argv element, so the parameter is recoverable from
    // the argv alone — and it must be, because git answers `error: no such commit` about a value
    // the reader cannot see in the call.
    const runner = fakeRunner((argv) =>
      argv.includes("--contains=nope") || argv.includes("--points-at=v9")
        ? { code: 129, stderr: "error: no such commit" }
        : rootProbe,
    );
    const result = await tool(runner).execute(args as never);
    expect(runner.calls.at(-1)).toContain(token);
    expect(text(result)).toBe(NOT_A_REVISION(key, token.split("=")[1]));
  });

  it("does not read a ref filter out of an argv that has none", async () => {
    // Same failure, no filter in the call: the exit code is all there is, and inventing a
    // parameter from it would name an argument the caller never passed.
    const result = await tool(probeThen({ code: 129, stderr: "error: no such commit" })).execute({
      operation: "branches",
    });
    expect(text(result)).toBe("Git: `git for-each-ref` failed (exit 129).\nerror: no such commit");
  });

  it("reads git's punctuation however git spaced it, and only at the START of the detail", async () => {
    // git pads after `fatal:` and the wording varies by version (`bad revision`, `unknown
    // revision`, `ambiguous argument`); a pattern pinned to one space or to no anchor would miss
    // its own family and answer with an exit code. The anchor matters from the OTHER side: a
    // wrapper that echoes `fatal: …` inside its own sentence is not git talking about this call.
    for (const stderr of [
      "fatal:  bad revision 'nope'",
      "fatal: ambiguous argument 'nope': unknown revision or path not in the working tree.",
      "error: unknown revision 'nope'",
      // git quotes the name AS IT RECEIVED IT, and a padded value is what a form sends.
      "fatal: bad revision '  nope  '",
    ]) {
      const result = await tool(probeThen({ code: 128, stderr })).execute({ operation: "show", rev: "nope" });
      expect(text(result)).toBe(NOT_A_REVISION("rev", "nope"));
    }
    const wrapped = await tool(probeThen({ code: 128, stderr: "hooks/prepare: fatal: bad revision 'nope'" })).execute({
      operation: "show",
      rev: "nope",
    });
    expect(text(wrapped)).toContain("Git: `git show` failed (exit 128).");
  });

  it("reads the path family at any spacing, and names HEAD when git omitted the revision", async () => {
    // `cat-file` says `does not exist in 'REV'` with the quoting of its own version, and a
    // revision that resolved to nothing printable leaves the capture empty: the message must
    // still say where the path was looked for.
    for (const stderr of [
      "fatal:  path 'src/nope.ts' does not exist in 'HEAD'",
      "fatal: path 'src/nope.ts' does not exist in  'HEAD'",
      "fatal: path 'src/nope.ts' does not exist in HEAD",
    ]) {
      const result = await tool(probeThen({ code: 128, stderr })).execute({
        operation: "object",
        rev: "HEAD:src/nope.ts",
      });
      expect(text(result)).toContain('names a path that does not exist at "HEAD": "src/nope.ts"');
    }
    const noRev = await tool(
      probeThen({ code: 128, stderr: "fatal: path 'src/nope.ts' does not exist in ''" }),
    ).execute({ operation: "object", rev: "HEAD:src/nope.ts" });
    expect(text(noRev)).toContain('names a path that does not exist at "HEAD"');
  });

  it("does not credit a failure to a rev the call did not send at all", async () => {
    // `show` without a `rev` reads HEAD, and git's complaint names a name nobody typed. Reading an
    // absent argument as a string would both invent the parameter AND crash on `undefined.trim()`.
    const result = await tool(probeThen({ code: 128, stderr: "fatal: bad revision 'abc1234'" })).execute({
      operation: "show",
    });
    expect(text(result)).toBe("Git: `git show` failed (exit 128).\nfatal: bad revision 'abc1234'");
  });

  it("reads the path family only as a WHOLE sentence, and only at the start of it", async () => {
    // Two things a loose pattern gets wrong. A wrapper that prefixes the line (`wrapper: fatal:
    // …`) is not git answering about this call, and a sentence with something appended after it
    // (`… in 'HEAD' (did you mean …)`) is git saying more than "the path is not there" — the
    // revision in that capture is not the last word of the line. The padding between the quoted
    // path and the words is git's own, so it must be tolerated rather than assumed.
    const wrapped = await tool(
      probeThen({ code: 128, stderr: "wrapper: fatal: path 'src/nope.ts' does not exist in 'HEAD'" }),
    ).execute({ operation: "object", rev: "HEAD:src/nope.ts" });
    expect(text(wrapped)).toContain("Git: `git cat-file` failed (exit 128).");

    const longer = await tool(
      probeThen({ code: 128, stderr: "fatal: path 'src/nope.ts' does not exist in 'HEAD' (did you mean it?)" }),
    ).execute({ operation: "object", rev: "HEAD:src/nope.ts" });
    expect(text(longer)).toContain("Git: `git cat-file` failed (exit 128).");

    const padded = await tool(
      probeThen({ code: 128, stderr: "fatal: path 'src/nope.ts'  does not exist in 'HEAD'" }),
    ).execute({ operation: "object", rev: "HEAD:src/nope.ts" });
    expect(text(padded)).toContain('names a path that does not exist at "HEAD": "src/nope.ts"');
  });
});
