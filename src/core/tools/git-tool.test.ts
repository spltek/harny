/**
 * `GitTool` against REAL repositories.
 *
 * A fake runner would only re-assert the argv the unit tests already pin down. What can only be
 * proven here is the part that depends on git's actual output and on the filesystem: that the
 * paths coming back are the ones Read would open, that a file AT a revision is not the file on
 * disk, that nothing is written, and that the whole thing behaves the same on Windows, macOS and
 * Linux (no absolute path assumed, no "/" assumed for the separator of a temp dir).
 *
 * Two shapes carry most of the weight:
 *   - `makeRepo()` builds a repository from scratch for every test that MUTATES one. A shared
 *     fixture plus `reset --hard` is how a test silently changes what the next test reads.
 *   - the invariant loop at the top runs EVERY operation once. It is what catches an option git
 *     does not accept, a stream decoded as binary, and an exit code mistaken for a failure —
 *     three bugs that a per-operation test written by the same hand that wrote the code misses.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NodeCommandRunner, type CommandResult, type CommandRunner } from "./command-runner";
import { acceptedParameters, GIT_OPERATIONS, type GitOperation } from "./git-args";
import { GitTool } from "./git-tool";
import type { ToolResult } from "./tool";
import { emptyGitConfig, fixtureGitEnv } from "../../../tests/helpers/git-env.test-utils";
import { canonicalPath } from "./path-utils";

// A clean environment for the FIXTURES only: the tool builds its own, and the GIT_DIR test below
// needs a machine that is not already pointing git somewhere else. The Windows trap that lives in
// this env (`GIT_CONFIG_GLOBAL`) is documented, and pinned by a test, in the helper.
const FIXTURE_ENV = fixtureGitEnv();

/**
 * The fixtures are real repositories, so their environment is a file this suite depends on
 * without looking at it. On Windows the obvious spelling of "no global config" kills every
 * fixture before the first test — which is why this asserts on the two OSes where it costs
 * nothing to get wrong, instead of waiting for the one where it costs a red pipeline.
 */
describe("the fixture git environment", () => {
  it("neutralises the machine's global config with a real, empty FILE", () => {
    const global = FIXTURE_ENV.GIT_CONFIG_GLOBAL;
    expect(global).toBeDefined();
    // Not a device: `os.devNull` is `\\.\nul` on Windows, and git's access() refuses it.
    expect(global).not.toBe(os.devNull);
    expect(fs.statSync(global as string).isFile()).toBe(true);
    expect(fs.readFileSync(global as string, "utf8")).toBe("");
    expect(global).toBe(emptyGitConfig());
  });

  it("carries no GIT_ variable the fixtures did not ask for", () => {
    // An inherited GIT_DIR/GIT_INDEX_FILE would make `git init` describe another repository.
    const inherited = Object.keys(FIXTURE_ENV).filter((k) => k.startsWith("GIT_"));
    expect(inherited.sort()).toEqual(
      [
        "GIT_AUTHOR_EMAIL",
        "GIT_AUTHOR_NAME",
        "GIT_COMMITTER_EMAIL",
        "GIT_COMMITTER_NAME",
        "GIT_CONFIG_GLOBAL",
        "GIT_CONFIG_NOSYSTEM",
      ].sort(),
    );
  });
});

/** `git` may be absent on a machine that only builds the extension: skip, never fail. */
const HAS_GIT = ((): boolean => {
  try {
    execFileSync("git", ["--version"], { encoding: "utf8", env: FIXTURE_ENV });
    return true;
  } catch {
    return false;
  }
})();

interface Repo {
  /** The repository root, real path (macOS /var → /private/var must not leak into a compare). */
  readonly dir: string;
  /** A workspace INSIDE the repository: the monorepo case, not the root. */
  readonly app: string;
  git: (...args: string[]) => string;
  write: (relative: string, content: string | Buffer) => void;
  read: (relative: string) => string;
  run: (args: Record<string, unknown>, ctx?: Parameters<GitTool["execute"]>[1]) => Promise<ToolResult>;
  dispose: () => void;
}

function mktemp(prefix: string): string {
  // `canonicalPath`, not `realpathSync`: on Windows the JS walk leaves an 8.3 short name
  // (`C:\Users\RUNNER~1\…`) as it found it, while git answers `--show-toplevel` with the long
  // one — and a fixture whose own spelling disagrees with git's makes every path assertion a
  // coin toss. The tool canonicalises too; this is the fixture meeting it halfway.
  return canonicalPath(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

/**
 * A repository with three commits, a tag, a branch, a file whose name has a space, a binary blob
 * and a worktree state of one modified + one staged + one untracked file. Every operation is
 * asked against these, so the same facts answer for all of them.
 */
function makeRepo(): Repo {
  const dir = mktemp("harny-git-");
  const git = (...args: string[]): string =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8", env: FIXTURE_ENV });
  const write = (relative: string, content: string | Buffer): void => {
    const file = path.join(dir, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };

  git("-c", "init.defaultBranch=main", "init", "-q");
  git("config", "user.name", "Ada Lovelace");
  git("config", "user.email", "ada@example.com");
  git("config", "commit.gpgsign", "false");
  // The fixture must not depend on the machine's autocrlf: a Windows default would turn every
  // "\n" into "\r\n" and make the patches differ by platform.
  git("config", "core.autocrlf", "false");

  write("README.md", "# repo\n\nfirst line\n");
  write("packages/app/src/index.ts", "export const x = 1;\n");
  git("add", "-A");
  git("commit", "-q", "-m", "initial commit");

  write("packages/app/src/index.ts", "export const x = 2;\n");
  write("packages/app/src/util.ts", "export const twice = (n: number) => n * 2;\n");
  write("packages/app/src/my file.ts", "export const spaced = true;\n");
  write("packages/app/logo.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
  git("add", "-A");
  git("commit", "-q", "-m", "feat: bump x and add the app skeleton");

  git("checkout", "-q", "-b", "feature");
  write("packages/app/src/feature.ts", "export const feature = 'on';\n");
  git("add", "-A");
  git("commit", "-q", "-m", "feat: add feature flag");
  git("tag", "v1.0.0");
  // An ANNOTATED tag: its own object is a ~130-byte tag body, so `tags` has to peel it to the
  // commit to print an id that `log`/`blame`/`rev-parse` agree with.
  git("tag", "-a", "v1.1.0", "-m", "release 1.1", "HEAD");
  git("checkout", "-q", "main");

  write("packages/app/src/index.ts", "export const x = 3;\nexport const TODO = 'later';\n");
  write("packages/app/src/staged.ts", "export const staged = true;\n");
  git("add", "packages/app/src/staged.ts");
  write("packages/app/docs/new.md", "untracked note\n");

  const at = (cwd: string) => (args: Record<string, unknown>, ctx?: Parameters<GitTool["execute"]>[1]) =>
    new GitTool(new NodeCommandRunner(), () => cwd).execute(args, ctx);

  return {
    dir,
    app: path.join(dir, "packages", "app"),
    git,
    write,
    read: (relative) => fs.readFileSync(path.join(dir, relative), "utf8"),
    run: at(dir),
    dispose: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

/** The read-only fixture: nothing below writes to it. */
let repo: Repo;
beforeAll(() => {
  repo = makeRepo();
});
afterAll(() => repo?.dispose());

const VALID: Readonly<Record<GitOperation, Readonly<Record<string, unknown>>>> = {
  info: {},
  status: {},
  diff: {},
  log: {},
  show: {},
  blame: { path: "packages/app/src/index.ts" },
  branches: {},
  tags: {},
  files: {},
  grep: { pattern: "export" },
  mergeBase: { a: "HEAD~1", b: "HEAD" },
  object: { rev: "HEAD" },
  remotes: {},
  config: { list: true },
  reflog: {},
};

describe("GitTool — the schema the model is handed", () => {
  // NOT a snapshot of the wording: the sentences are meant to be edited. These assertions say what
  // must stay TRUE however the schema is reworded, because each one is a way the tool becomes
  // unusable while still compiling — an operation the model cannot pick, a parameter with no
  // explanation (so the model guesses its format), a required field that is not the one field we
  // actually need.
  const tool = new GitTool(new NodeCommandRunner(), () => "/w");
  const schema = tool.definition.parameters as {
    properties: Record<string, { type?: string; description?: string; enum?: string[] }>;
    required?: string[];
  };

  it("offers EVERY operation, with no extra and no missing", () => {
    expect([...(schema.properties.operation.enum ?? [])].sort()).toEqual([...GIT_OPERATIONS].sort());
  });

  it("explains every parameter it accepts", () => {
    for (const [name, property] of Object.entries(schema.properties)) {
      expect(property.type, `${name} has no type`).toBeTruthy();
      expect(property.description?.trim(), `${name} has no description`).toBeTruthy();
    }
  });

  it("declares every parameter it ACCEPTS: a key the validator knows and the schema hides is unusable", () => {
    // `contains` reached the validator before it reached the schema, so the only way to learn it
    // existed was to be refused for using it. The two lists say the same thing — this is the
    // assertion that keeps them saying it.
    const accepted = new Set(GIT_OPERATIONS.flatMap((operation) => acceptedParameters(operation)));
    for (const name of accepted) {
      expect(schema.properties[name], `"${name}" is accepted but not declared`).toBeDefined();
    }
    // And nothing is declared that no operation accepts: a parameter the model can send and no
    // operation reads is a dead end dressed up as an option.
    for (const name of Object.keys(schema.properties)) {
      if (name === "operation") continue;
      expect(accepted.has(name), `"${name}" is declared but no operation accepts it`).toBe(true);
    }
  });

  it("requires only `operation`, so a read never fails on a cosmetic argument", () => {
    expect(schema.required).toEqual(["operation"]);
  });

  it("declares itself READ-ONLY, so Analyze offers it", () => {
    expect(tool.analyzePolicy).toBe("read-only");
    expect(tool.definition.description).toMatch(/READ-ONLY/);
  });
});

describe.skipIf(!HAS_GIT)("GitTool — the invariants, over every operation", () => {
  for (const operation of GIT_OPERATIONS) {
    it(`runs "${operation}" against a real repository and returns readable output`, async () => {
      const out = await repo.run({ operation, ...VALID[operation] });
      expect(out.isError, `"${operation}" failed: ${out.content.slice(0, 200)}`).toBe(false);
      expect(out.content.length).toBeGreaterThan(0);
      // A tool whose whole point is text: a NUL in the answer means a `-z` stream was handed
      // back undecoded (the runner calls any NUL "binary"), and the model reads a blob.
      expect(out.content).not.toContain("\u0000");
    });
  }

  it("keeps `-z` and the parser aligned: the same operation twice is the same answer", async () => {
    const first = await repo.run({ operation: "status" });
    const second = await repo.run({ operation: "status" });
    expect(second.content).toBe(first.content);
  });
});

describe.skipIf(!HAS_GIT)("GitTool — info", () => {
  it("says where the repository starts and what the branch is", async () => {
    const out = await repo.run({ operation: "info" });
    expect(out.content).toContain(`repository root: ${repo.dir}`);
    expect(out.content).toContain("branch: main");
    expect(out.content).not.toContain("SUBDIRECTORY");
    // ONE block: the root is probed by the tool, not asked of git a second time.
    expect(out.content.match(/repository root:/g)).toHaveLength(1);
  });

  it("lists the changed entries the next operations can act on", async () => {
    const out = await repo.run({ operation: "status" });
    expect(out.content).toContain(".M packages/app/src/index.ts");
    expect(out.content).toContain("A. packages/app/src/staged.ts");
    expect(out.content).toContain("?? packages/app/docs/new.md");
  });
});

describe.skipIf(!HAS_GIT)("GitTool — status", () => {
  it("states how many entries there are, so a page is not mistaken for the tree", async () => {
    const out = await repo.run({ operation: "status" });
    expect(out.content).toMatch(/\[3 changed entries; showing 1-3\]/);
  });

  it("can drop untracked files when the question is only about tracked changes", async () => {
    const out = await repo.run({ operation: "status", untracked: false });
    expect(out.content).toContain("packages/app/src/index.ts");
    expect(out.content).not.toContain("docs/new.md");
  });

  it("narrows to one path, workspace-relative", async () => {
    const out = await repo.run({ operation: "status", path: "packages/app/src/index.ts" });
    expect(out.content).toContain(".M packages/app/src/index.ts");
    expect(out.content).not.toContain("staged.ts");
  });

  it("pages and says where the remainder is", async () => {
    const out = await repo.run({ operation: "status", limit: 1 });
    expect(out.content).toMatch(/\[3 changed entries; showing 1-1 — use offset 1 for the next page\]/);
  });
});

describe.skipIf(!HAS_GIT)("GitTool — diff", () => {
  it("returns the WORKTREE change by default, as a patch with the real paths", async () => {
    const out = await repo.run({ operation: "diff" });
    expect(out.content).toContain("diff --git a/packages/app/src/index.ts b/packages/app/src/index.ts");
    expect(out.content).toContain("+export const x = 3;");
    expect(out.content).toContain("+export const TODO = 'later';");
    // Staged and untracked changes are NOT part of the worktree diff: conflating them would make
    // "what would I commit?" and "what did I edit?" the same question.
    expect(out.content).not.toContain("staged.ts");
    expect(out.content).not.toContain("docs/new.md");
  });

  it("shows the INDEX with staged: true", async () => {
    const out = await repo.run({ operation: "diff", staged: true });
    expect(out.content).toContain("packages/app/src/staged.ts");
    expect(out.content).not.toContain("+export const TODO");
  });

  it("gives the +/- BARS with stat: true, and no patch body", async () => {
    const out = await repo.run({ operation: "diff", stat: true });
    // The bars and git's own closing total are what `--stat` is: the column is add+del TOGETHER.
    expect(out.content).toMatch(/^ packages\/app\/src\/index\.ts +\| +3 \+\+-$/m);
    expect(out.content).toContain("1 file changed");
    expect(out.content).not.toContain("@@");
    // …and the counts are still there, under their own name.
    expect((await repo.run({ operation: "diff", format: "numstat" })).content).toMatch(
      /^2\t1\tpackages\/app\/src\/index\.ts$/m,
    );
  });

  it("pages a PATCH by FILE — the format that has no size of its own gets one", async () => {
    // The bug this pins: `format: "patch"` ignored `limit` completely, so the one call whose
    // output is unbounded was the one call with no page and no footer — 20 KB that passed for a
    // complete answer. `limit` counts FILES here, because a hunk cut in half is not a patch.
    const one = await repo.run({ operation: "diff", rev: "main..feature", format: "patch", limit: 1 });
    expect(one.content.match(/^diff --git /gm)?.length).toBe(1);
    expect(one.content).toContain("[1 file; showing 1-1]");
    // HEAD's commit touches four files; a page of one must cut and SAY where the rest is.
    const page = await repo.run({ operation: "show", format: "patch", limit: 1 });
    expect(page.content.match(/^diff --git /gm)?.length).toBe(1);
    expect(page.content).toMatch(/\[4 files; showing 1-1 — use offset 1 for the next page\]/);
    const next = await repo.run({ operation: "show", format: "patch", limit: 1, offset: 1 });
    expect(next.content.match(/^diff --git /gm)?.length).toBe(1);
    expect(next.content).toContain("[4 files; showing 2-2 — use offset 2 for the next page]");
    // A different FILE, whole: a block is never cut in the middle of its hunks.
    expect(next.content).not.toContain(page.content.split("\n")[1]);
  });

  it("keeps a `show`'s commit header ABOVE the page, on every page", async () => {
    // The header is the identity of the change: paged away, the diff answers about a commit the
    // reader cannot name.
    const first = await repo.run({ operation: "show", limit: 1 });
    const second = await repo.run({ operation: "show", limit: 1, offset: 1 });
    for (const page of [first, second]) {
      expect(page.content.split("\n")[0]).toMatch(/^[0-9a-f]{7}\t\d{4}-\d{2}-\d{2}\tAda Lovelace\t/);
    }
  });

  it("answers `no changes` for a revision compared with itself", async () => {
    // `(no output)` is what a FAILED call also looks like.
    expect((await repo.run({ operation: "diff", rev: "HEAD..HEAD" })).content).toBe("no changes");
    expect((await repo.run({ operation: "diff", rev: "HEAD..HEAD", format: "stat" })).content).toBe("no changes");
  });

  it("names the PARAMETER when `object` cannot resolve what it was given", async () => {
    // `object` was the only operation with no wrapper: an exit code and `fatal:` reached the
    // model, on the operation whose whole job is resolving ONE name.
    const two = await repo.run({ operation: "object", rev: "HEAD v1.0.0" });
    expect(two.isError).toBe(true);
    expect(two.content).toMatch(/^Git: "rev" is not a revision this repository resolves: "HEAD v1\.0\.0"\./);
    // The other family: the revision RESOLVED and the path inside it did not.
    const noPath = await repo.run({ operation: "object", rev: "HEAD:.no-such-file" });
    expect(noPath.isError).toBe(true);
    expect(noPath.content).toMatch(/^Git: "rev" names a path that does not exist at "HEAD": ".no-such-file"\./);
  });

  it("keeps the counts and the bars as two DIFFERENT answers", async () => {
    // `stat` used to be built as `--numstat`: one behaviour behind two enum values.
    const stat = (await repo.run({ operation: "diff", format: "stat" })).content;
    const numstat = (await repo.run({ operation: "diff", format: "numstat" })).content;
    expect(stat).not.toBe(numstat);
    expect(stat).toContain("|");
    expect(numstat).toMatch(/^\d+\t\d+\t/m);
  });

  it("counts the FILES of a summary, never the commit header", async () => {
    // The off-by-one this pins: `show --numstat` counted its own `%h\t%ad\t%an\t%s` line as a
    // file, so a commit touching one file answered "2 files; showing 1-2" — a row announced and
    // never printed, in the one line an agent trusts to decide whether it has lost output.
    const header = /^[0-9a-f]{7}\t\d{4}-\d{2}-\d{2}\tAda Lovelace\t/m;
    for (const format of ["numstat", "stat"]) {
      const out = await repo.run({ operation: "show", format });
      // HEAD's commit touches four files: the header is the fifth LINE, not the fifth file.
      expect(out.content, format).toMatch(header);
      expect(out.content, format).toContain("[4 files; showing 1-4]");
    }
    // …and the header stays above a page that cuts.
    const page = await repo.run({ operation: "show", format: "numstat", limit: 1 });
    expect(page.content).toMatch(header);
    expect(page.content).toContain("[4 files; showing 1-1 — use offset 1 for the next page]");
  });

  it("compares two revisions when given a range", async () => {
    const out = await repo.run({ operation: "diff", rev: "main..feature", stat: true });
    expect(out.content).toContain("packages/app/src/feature.ts");
    expect(out.content).not.toContain("index.ts"); // untouched between main and feature
  });

  it("honours context: 0, which is a real request and not a falsy value", async () => {
    const out = await repo.run({ operation: "diff", context: 0 });
    expect(out.content).toContain("@@ -1 +1,2 @@");
  });

  it("answers 'WHICH files' with format, instead of 20 KB of patch to be skimmed", async () => {
    // `name-status` is the question an agent actually asks first, and the one that used to come
    // back as a patch: a reader who took the silence for "no files" concluded the opposite.
    const named = await repo.run({ operation: "diff", format: "name-status" });
    expect(named.content).toContain("M\tpackages/app/src/index.ts");
    expect(named.content).not.toContain("@@");
    const only = await repo.run({ operation: "diff", format: "name-only" });
    expect(only.content).toContain("packages/app/src/index.ts");
    expect(only.content).not.toContain("M\t");
    expect(only.content).not.toContain("@@");
    // The formats are mutually exclusive answers to the same question, not additive.
    expect(named.content).not.toContain("diff --git");
  });

  it("refuses `staged` together with `rev`, naming the two calls that DO answer", async () => {
    const out = await repo.run({ operation: "diff", staged: true, rev: "HEAD~1..HEAD" });
    expect(out.isError).toBe(true);
    expect(out.content).toContain('"staged" and "rev" cannot be combined');
    expect(out.content).toContain('"rev": "HEAD~1..HEAD"');
  });

  it("refuses a parameter it does not read, instead of returning a plausible wrong answer", async () => {
    const out = await repo.run({ operation: "diff", name_only: true });
    expect(out.isError).toBe(true);
    expect(out.content).toContain('unknown parameter "name_only" for "diff"');
    expect(out.content).toContain("format");
  });
});

describe.skipIf(!HAS_GIT)("GitTool — log", () => {
  it("pages the CURRENT branch's history newest-first, and counts COMMITS not lines", async () => {
    const out = await repo.run({ operation: "log" });
    expect(out.content).toContain("feat: bump x");
    expect(out.content).toContain("initial commit");
    // HEAD is `main`: the commit that lives on `feature` is NOT in this history. Answering with
    // it would describe a branch the workspace is not on.
    expect(out.content).not.toContain("feat: add feature flag");
    // The bug this pins: attaching a patch to every line turned 2 commits into 7.
    expect(out.content).toMatch(/\[2 commits; showing 1-2\]/);
    expect(out.content).not.toContain("diff --git");
  });

  it("honours limit and offset", async () => {
    const first = await repo.run({ operation: "log", limit: 1 });
    expect(first.content).toContain("feat: bump x");
    expect(first.content).toMatch(/showing 1-1/);
    const next = await repo.run({ operation: "log", limit: 1, offset: 1 });
    expect(next.content).toContain("initial commit");
    expect(next.content).toMatch(/showing 2-2/);
  });

  it("filters by message text and by author, each as ONE argv element", async () => {
    expect((await repo.run({ operation: "log", message: "feat:" })).content).toMatch(/\[1 commit/);
    expect((await repo.run({ operation: "log", author: "Ada Lovelace" })).content).toMatch(/\[2 commits/);
    expect((await repo.run({ operation: "log", message: "no such thing" })).content).toBe("no commits");
  });

  it("finds the commit that changed a string (pickaxe), spaces included", async () => {
    const out = await repo.run({ operation: "log", pickaxe: "export const x = 2;" });
    expect(out.content).toContain("feat: bump x");
    expect(out.content).toMatch(/\[1 commit/);
    // Never committed: the worktree edit is invisible to the history.
    expect((await repo.run({ operation: "log", pickaxe: "TODO" })).content).toBe("no commits");
  });

  it("narrows to a path, and follows it across a rename only when asked", async () => {
    const own = makeRepo();
    try {
      const one = await own.run({ operation: "log", path: "packages/app/src/index.ts" });
      expect(one.content).toContain("bump x");
      expect(one.content).not.toContain("add feature flag");

      own.git("mv", "packages/app/src/util.ts", "packages/app/src/moved-util.ts");
      own.git("commit", "-q", "-m", "refactor: move util");
      const followed = await own.run({ operation: "log", path: "packages/app/src/moved-util.ts", follow: true });
      expect(followed.content).toContain("bump x"); // the rename's own history follows back
      const notFollowed = await own.run({ operation: "log", path: "packages/app/src/moved-util.ts" });
      expect(notFollowed.content).not.toContain("bump x");
    } finally {
      own.dispose();
    }
  });

  it("refuses follow without a path instead of silently returning everything", async () => {
    const out = await repo.run({ operation: "log", follow: true });
    expect(out.isError).toBe(true);
    expect(out.content).toContain('"follow" needs a single "path"');
  });
});

describe.skipIf(!HAS_GIT)("GitTool — show", () => {
  it("shows HEAD and its patch by default", async () => {
    const out = await repo.run({ operation: "show" });
    expect(out.content).toContain("feat: bump x and add the app skeleton");
    expect(out.content).toContain("diff --git a/packages/app/src/index.ts b/packages/app/src/index.ts");
  });

  it("shows a revision that is not on the current branch", async () => {
    const out = await repo.run({ operation: "show", rev: "feature" });
    expect(out.content).toContain("feat: add feature flag");
    expect(out.content).toContain("packages/app/src/feature.ts");
  });

  it("returns the file AT a revision — which is NOT the file on disk", async () => {
    // The whole point of the operation: compare a working copy with its committed version.
    const committed = await repo.run({ operation: "show", path: "packages/app/src/index.ts" });
    expect(committed.content.trim()).toBe("export const x = 2;\n\n[lines 1-1 of 1]");
    expect(repo.read("packages/app/src/index.ts")).toContain("x = 3");
  });

  it("returns ONE REGION of the file at a revision, and says which of how many", async () => {
    // Without a range the answer is the first 20 KB of a file that may be thousands of lines, and
    // no way to ask for the part that matters. Own repository: this test COMMITS, the fixture is
    // read-only by contract.
    const own = makeRepo();
    try {
      own.write("packages/app/src/big.ts", Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n"));
      own.git("add", "-A");
      own.git("commit", "-q", "-m", "feat: add a long file");
      const out = await own.run({
        operation: "show",
        path: "packages/app/src/big.ts",
        line_start: 10,
        line_end: 12,
      });
      expect(out.content).toContain("line 10\nline 11\nline 12");
      expect(out.content).not.toContain("line 13");
      expect(out.content).toContain("[lines 10-12 of 30 — ask line_end 13 for the rest]");
      // Past the end is a SAYING, not an empty answer.
      const past = await own.run({ operation: "show", path: "packages/app/src/big.ts", line_start: 31 });
      expect(past.content).toBe("[the file at this revision has 30 line(s): 31-230 is past the end]");
    } finally {
      own.dispose();
    }
  });

  it("refuses parents on the FILE form: a blob has no parents", async () => {
    const out = await repo.run({ operation: "show", path: "packages/app/src/index.ts", parents: true });
    expect(out.isError).toBe(true);
    expect(out.content).toContain('"parents" is for a commit');
  });

  it("reports a binary blob instead of pouring bytes into the context", async () => {
    const out = await repo.run({ operation: "show", path: "packages/app/logo.png" });
    expect(out.content).toMatch(/\(binary output, \d+ bytes — not printed/);
  });
});

describe.skipIf(!HAS_GIT)("GitTool — parents and mergeBase", () => {
  it("adds the PARENTS as a column: the topology, without a graph", async () => {
    const out = await repo.run({ operation: "log", parents: true, limit: 2 });
    // <hash>\t<parents>\t<date>\t<author>\t<subject> — the parents column may hold SEVERAL hashes.
    expect(out.content).toMatch(/^[0-9a-f]{7,}\t[0-9a-f]{7,}( [0-9a-f]{7,})*\t\d{4}-\d{2}-\d{2}\tAda Lovelace\t/m);
  });

  it("gives a ROOT commit an empty parent column, never a missing one", async () => {
    // The column count is what tells the renderer the shape of the line: a root commit that
    // dropped the field would shift every later field by one.
    const out = await repo.run({ operation: "log", parents: true, limit: 50 });
    expect(out.content).toMatch(/^[0-9a-f]{7,}\t\t\d{4}-\d{2}-\d{2}\t/m);
  });

  it("finds where two branches part, not their tips", async () => {
    const out = await repo.run({ operation: "mergeBase", a: "main", b: "feature" });
    const sha = out.content.trim().split("\n")[0];
    // The fork point printed at the SAME width as every other id in this tool: 7 characters, and
    // 7 characters is still a revision git resolves.
    expect(sha).toMatch(/^[0-9a-f]{7}$/);
    // The fork point is a commit BOTH branches contain: `show` it and read the subject.
    const commit = await repo.run({ operation: "show", rev: sha, stat: true });
    expect(commit.content).toContain("feat: bump x and add the app skeleton");
  });

  it("answers `is_ancestor` with true/false instead of an error", async () => {
    const yes = await repo.run({ operation: "mergeBase", a: "HEAD~1", b: "HEAD", is_ancestor: true });
    expect(yes.isError).toBe(false);
    expect(yes.content).toMatch(/^true — /);
    // `feature` is NOT contained in `main`: exit 1 is the ANSWER "no", not a failed call.
    const no = await repo.run({ operation: "mergeBase", a: "feature", b: "main", is_ancestor: true });
    expect(no.isError).toBe(false);
    expect(no.content).toMatch(/^false — /);
  });

  it("requires both revisions, and names the missing one", async () => {
    const out = await repo.run({ operation: "mergeBase", a: "main" });
    expect(out.isError).toBe(true);
    expect(out.content).toContain('"mergeBase" needs "a" and "b"');
  });
});

describe.skipIf(!HAS_GIT)("GitTool — count, object, remotes, config, reflog", () => {
  it("counts the commits the FILTERS match, which a page can never do", async () => {
    // A page says "at least N": only a count says N. This is the one number a model needs to
    // know whether it has seen the whole history.
    const all = await repo.run({ operation: "log", count: true });
    expect(all.content).toMatch(/^2 commit\(s\) in `HEAD`$/);
    const range = await repo.run({ operation: "log", count: true, rev: "main..feature" });
    expect(range.content).toMatch(/^1 commit\(s\) in `main\.\.feature`$/);
    // The path filter is the same filter, not a different walk: `util.ts` exists only in the
    // second commit.
    const filtered = await repo.run({ operation: "log", count: true, path: "packages/app/src/util.ts" });
    expect(filtered.content).toMatch(/^1 commit\(s\) in `HEAD`$/);
  });

  it("reads one object: the kind of a revision, the size of a blob, the content of either", async () => {
    expect((await repo.run({ operation: "object", rev: "HEAD" })).content.trim()).toBe("commit");
    expect((await repo.run({ operation: "object", rev: "HEAD:packages/app/src/index.ts" })).content.trim()).toBe(
      "blob",
    );
    const size = await repo.run({ operation: "object", rev: "HEAD:packages/app/src/index.ts", mode: "size" });
    expect(size.content.trim()).toMatch(/^\d+$/);
    // A blob at a revision is historical truth: the WORKTREE was edited after this commit.
    const pretty = await repo.run({ operation: "object", rev: "HEAD:packages/app/src/index.ts", mode: "pretty" });
    expect(pretty.content).toContain("export const x = 2;");
    expect(pretty.content).not.toContain("export const x = 3;");
  });

  it("says there are no remotes, instead of leaving the model to guess", async () => {
    // The fixture has none. "Nothing" must be an ANSWER: a silent empty output is what made the
    // model declare "no remote" about a repository that had one.
    const out = await repo.run({ operation: "remotes" });
    expect(out.isError).toBe(false);
    expect(out.content).toContain("no remote entries");
  });

  it("reads the LOCAL config, and treats an unset key as an answer", async () => {
    repo.git("config", "--local", "user.name", "Ada Lovelace");
    expect((await repo.run({ operation: "config", get: "user.name" })).content.trim()).toBe("Ada Lovelace");
    const list = await repo.run({ operation: "config", list: true });
    expect(list.content).toContain("user.name=Ada Lovelace");
    // `git config <key>` exits 1 when the key is not set: an answer, not a broken call.
    const missing = await repo.run({ operation: "config", get: "no.such.key" });
    expect(missing.isError).toBe(false);
    expect(missing.content).toContain("not set in this repository's local config");
    repo.git("config", "--local", "--unset", "user.name");
  });

  it("hides a credential whose VALUE has a newline, and counts it as the ONE setting it is", async () => {
    // git stores a newline inside a value verbatim, which is why the argv asks for `-z`: with the
    // line-shaped output the second line of this credential arrived bare — no `=`, no URL — and no
    // line-based rule could tell it from a setting. The record is the boundary, so it never arrives.
    repo.git("config", "--local", "--add", "http.https://example.com/.extraheader", "auth: basic\nLEAKPART");
    repo.git("config", "--local", "harny.multi", "a\nb");
    const out = await repo.run({ operation: "config", list: true });
    expect(out.content).not.toContain("LEAKPART");
    expect(out.content).toContain("http.https://example.com/.extraheader=[redacted]");
    // A value with a newline is still one line in the answer (escaped), and ONE setting in the count:
    // the footer must say what git said, or the page disagrees with itself.
    expect(out.content).toContain("harny.multi=a\\nb");
    const records = repo
      .git("config", "--local", "--list", "-z")
      .split("\0")
      .filter((r) => r !== "").length;
    expect(out.content).toContain(`[${records} settings; showing 1-${records}]`);
    repo.git("config", "--local", "--unset-all", "http.https://example.com/.extraheader");
    repo.git("config", "--local", "--unset-all", "harny.multi");
  });

  it("reads the reflog, where a CHECKOUT that `log` cannot see is still recorded", async () => {
    const out = await repo.run({ operation: "reflog" });
    expect(out.content).toContain("feat: bump x");
    // The action — not just the commit — is what the reflog adds: a checkout, a reset or an amend
    // leaves no trace in `log`, and this is where a model finds out the branch moved.
    expect(out.content).toContain("checkout: moving from main to feature");
    // The selector is a revision the tool can be asked about.
    expect(out.content).toMatch(/HEAD@\{\d{4}-\d{2}-\d{2}\}/);
    // Paged by GIT, with the same "at least" contract as `log`: the page is not the total.
    const page = await repo.run({ operation: "reflog", limit: 2 });
    expect(page.content).toMatch(/\[at least 3 reflog entries; showing 1-2/);
  });
});

describe.skipIf(!HAS_GIT)("GitTool — blame, branches, tags, files, grep", () => {
  it("blames a REGION of a REVISION, with the author and line numbers", async () => {
    // Without a rev, blame describes the WORKTREE: line 1 is edited and would be "Not Committed
    // Yet" — true, but not what "who wrote this" means.
    const out = await repo.run({
      operation: "blame",
      path: "packages/app/src/index.ts",
      rev: "HEAD",
      line_start: 1,
      line_end: 1,
    });
    expect(out.content).toContain("Ada Lovelace");
    expect(out.content).toMatch(/\[1 line; showing 1-1\]/);
  });

  it("requires a path for blame", async () => {
    const out = await repo.run({ operation: "blame" });
    expect(out.isError).toBe(true);
    expect(out.content).toContain('"blame" needs "path"');
  });

  it("lists branches with the current one marked", async () => {
    const out = await repo.run({ operation: "branches" });
    // git's own marking (`* name`) under a header that spells it out, not a bare `*` column.
    expect(out.content).toContain("name (* = checked out)");
    expect(out.content).toMatch(/^\* main\t[0-9a-f]{7}/m);
    expect(out.content).toMatch(/^feature\t[0-9a-f]{7}/m);
  });

  it("lists tags with the COMMIT they point at, peeling an annotated tag", async () => {
    const out = await repo.run({ operation: "tags" });
    expect(out.content).toMatch(/^v1\.0\.0\t/m);
    // The annotated tag's id must be the COMMIT: an id that `show` cannot resolve is the silent
    // wrong answer this column exists to avoid.
    const row = out.content.split("\n").find((line) => line.startsWith("v1.1.0\t"));
    const sha = row?.split("\t")[1] ?? "";
    expect(sha).toMatch(/^[0-9a-f]{7}$/);
    const commit = await repo.run({ operation: "show", rev: sha, stat: true });
    expect(commit.content).toContain("feat: add feature flag");
    // And `object type` on that id answers `commit`, not `tag`.
    expect((await repo.run({ operation: "object", rev: sha })).content).toBe("commit");
  });

  it("lists a committed tree, or the files on disk (untracked included)", async () => {
    const revision = await repo.run({ operation: "files" });
    expect(revision.content).toContain("packages/app/src/my file.ts");
    expect(revision.content).not.toContain("docs/new.md"); // never committed
    const worktree = await repo.run({ operation: "files", source: "worktree" });
    expect(worktree.content).toContain("packages/app/docs/new.md");
    expect(worktree.content).toContain("packages/app/src/my file.ts");
  });

  it("searches a REVISION, so an uncommitted edit is not found", async () => {
    // `TODO` exists only in the worktree: answering "found it" would describe a tree nobody has.
    expect((await repo.run({ operation: "grep", pattern: "TODO" })).content).toBe("no matches");
    const hit = await repo.run({ operation: "grep", pattern: "export const x = 2", fixed: true });
    expect(hit.content).toContain("packages/app/src/index.ts:1:export const x = 2;");
  });

  it("supports case-insensitive search", async () => {
    const out = await repo.run({ operation: "grep", pattern: "EXPORT CONST X = 2", fixed: true, ignore_case: true });
    expect(out.content).toContain("packages/app/src/index.ts");
  });
});

describe.skipIf(!HAS_GIT)("GitTool — the workspace reached under a SECOND spelling of its own path", () => {
  it("treats an alias of the root as the root, not as a directory beside it", async (ctx) => {
    // One directory, two names. Windows does it for free with an 8.3 short name
    // (`C:\\Users\\RUNNER~1\\…` for the workspace, `C:/Users/runneradmin/…` from git); POSIX does it
    // with a link. Compared as strings, the workspace falls OUTSIDE the root: every path the tool
    // printed came back as `../../../../..` and every path the model asked for was refused as
    // "outside the repository" — the twenty-one red Windows tests, in one sentence.
    const parent = mktemp("harny-alias-");
    const alias = path.join(parent, "workspace");
    try {
      // A junction needs no elevation on Windows; on POSIX the type argument is ignored.
      try {
        fs.symlinkSync(repo.dir, alias, "junction");
      } catch {
        ctx.skip(); // this process may not create links here: nothing to assert
      }
      const run = (args: Record<string, unknown>) => new GitTool(new NodeCommandRunner(), () => alias).execute(args);

      const info = await run({ operation: "info" });
      expect(info.content).toContain(`repository root: ${repo.dir}`);
      expect(info.content).not.toContain("SUBDIRECTORY");

      const status = await run({ operation: "status" });
      expect(status.content).toContain(".M packages/app/src/index.ts");
      expect(status.content).not.toContain("..");

      // …and the model's own path still reaches the file, which is what the aliased spelling
      // used to make impossible.
      const narrowed = await run({ operation: "status", path: "packages/app/src/index.ts" });
      expect(narrowed.content).toContain(".M packages/app/src/index.ts");
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!HAS_GIT)("GitTool — a workspace that is a SUBDIRECTORY of the repository", () => {
  const runApp = (args: Record<string, unknown>) => new GitTool(new NodeCommandRunner(), () => repo.app).execute(args);

  it("says the workspace is a subdirectory and keeps every path workspace-relative", async () => {
    const info = await runApp({ operation: "info" });
    expect(info.content).toContain("SUBDIRECTORY");
    expect(info.content).toContain("src/index.ts");
    expect(info.content).not.toContain("packages/app/src/index.ts");
  });

  it("rewrites a patch's paths, so they are the paths Read would open", async () => {
    const out = await runApp({ operation: "diff" });
    expect(out.content).toContain("diff --git a/src/index.ts b/src/index.ts");
    expect(out.content).toContain("--- a/src/index.ts");
    expect(out.content).not.toContain("packages/app/src/index.ts");
  });

  it("maps an INPUT path before asking git", async () => {
    const out = await runApp({ operation: "diff", path: "src/index.ts" });
    expect(out.content).toContain("diff --git a/src/index.ts b/src/index.ts");
  });

  it("reaches a file OUTSIDE the workspace but inside the repository, via ../", async () => {
    const out = await runApp({ operation: "show", path: "../../README.md" });
    expect(out.content).toContain("# repo");
  });

  it("strips the revision prefix from a grep path before mapping it", async () => {
    // git prints `HEAD:packages/app/src/index.ts`; mapping THAT would rebase the rev as a path.
    const out = await runApp({ operation: "grep", pattern: "export const x = 2", fixed: true });
    expect(out.content).toContain("src/index.ts:1:export const x = 2;");
    expect(out.content).not.toContain("HEAD:");
  });

  it("keeps the working-tree diff narrow when only the workspace changed", async () => {
    const out = await runApp({ operation: "status" });
    expect(out.content).toContain(".M src/index.ts");
    expect(out.content).toContain("?? docs/new.md");
  });
});

describe.skipIf(!HAS_GIT)("GitTool — a workspace that is not a repository, or has no commits", () => {
  it("says so, and says WHERE, instead of returning git's stderr verbatim", async () => {
    const plain = mktemp("harny-plain-");
    try {
      const out = await new GitTool(new NodeCommandRunner(), () => plain).execute({ operation: "status" });
      expect(out.isError).toBe(true);
      expect(out.content).toContain("not inside a git repository");
      expect(out.content).toContain(plain);
    } finally {
      fs.rmSync(plain, { recursive: true, force: true });
    }
  });

  it("describes an EMPTY repository, and lets git explain what is missing", async () => {
    const empty = mktemp("harny-empty-");
    try {
      execFileSync("git", ["-c", "init.defaultBranch=main", "init", "-q"], { cwd: empty, env: FIXTURE_ENV });
      const tool = new GitTool(new NodeCommandRunner(), () => empty);
      const info = await tool.execute({ operation: "info" });
      expect(info.isError).toBe(false);
      expect(info.content).toContain("branch: (no commits yet)");
      expect(info.content).toContain("no changed entries");
      const log = await tool.execute({ operation: "log" });
      expect(log.isError).toBe(true);
      expect(log.content).toMatch(/does not have any commits yet/i);
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!HAS_GIT)("GitTool — what the model supplies cannot reach an option or a shell", () => {
  it("refuses an option-shaped revision BEFORE running git", async () => {
    // A canary in the ONE place a `--output=` would land, and a UNIQUE name: asserting a fixed
    // path in /tmp makes the test depend on what an older build left on this machine, so it
    // fails forever after one bad run (and passes for the wrong reason in a fresh container).
    const canary = path.join(os.tmpdir(), `harny-pwned-${process.pid}-${Date.now()}`);
    fs.rmSync(canary, { force: true });
    const out = await repo.run({ operation: "show", rev: `--output=${canary}` });
    expect(out.isError).toBe(true);
    expect(out.content).toContain('"rev" must not begin with "-"');
    expect(fs.existsSync(canary)).toBe(false);
  });

  it("refuses an absolute path instead of silently reading another file", async () => {
    const out = await repo.run({ operation: "show", path: "/etc/passwd" });
    expect(out.isError).toBe(true);
    expect(out.content).toContain("is outside the repository");
  });

  it("refuses a path that escapes the repository", async () => {
    const out = await repo.run({ operation: "diff", path: "../../../etc/passwd" });
    expect(out.isError).toBe(true);
    expect(out.content).toContain("is outside the repository");
  });

  it("treats shell syntax as literal text: `;` and `$()` create nothing", async () => {
    // No shell is involved, so these are simply not valid revisions — git says so, and the
    // payload never runs. This is the test that would fail if the tool ever switched to `run()`.
    const out = await repo.run({ operation: "show", rev: "HEAD; touch pwned-by-semicolon" });
    expect(out.isError).toBe(true);
    expect(fs.existsSync(path.join(process.cwd(), "pwned-by-semicolon"))).toBe(false);
    expect(fs.existsSync(path.join(repo.dir, "pwned-by-semicolon"))).toBe(false);
    const dollar = await repo.run({ operation: "grep", pattern: "$(touch pwned-by-subshell)" });
    expect(dollar.isError).toBe(false); // a pattern is a pattern: it just matches nothing
    expect(fs.existsSync(path.join(repo.dir, "pwned-by-subshell"))).toBe(false);
  });

  it("refuses an operation it does not have, naming the ones it does", async () => {
    const out = await repo.run({ operation: "commit" });
    expect(out.isError).toBe(true);
    expect(out.content).toContain('"operation" must be one of');
    expect(out.content).toContain("status");
  });
});

describe.skipIf(!HAS_GIT)("GitTool — read-only, in fact and not only in name", () => {
  it("leaves the index, HEAD and the worktree exactly as they were", async () => {
    const index = path.join(repo.dir, ".git", "index");
    const snapshot = () => ({
      index: createHash("sha256").update(fs.readFileSync(index)).digest("hex"),
      status: repo.git("status", "--porcelain=v2", "--branch"),
      head: fs.readFileSync(path.join(repo.dir, ".git", "HEAD"), "utf8"),
      entries: fs.readdirSync(path.join(repo.dir, ".git")).sort().join(","),
    });
    const before = snapshot();

    for (const operation of GIT_OPERATIONS) {
      const out = await repo.run({ operation, ...VALID[operation] });
      expect(out.isError, `${operation}: ${out.content.slice(0, 120)}`).toBe(false);
    }
    expect(snapshot()).toEqual(before);
    // The index is the file a lock would rewrite: `GIT_OPTIONAL_LOCKS=0` is what keeps even a
    // `status` from refreshing it, and this is the assertion that keeps that flag honest.
  });

  it("ignores a GIT_DIR inherited from the environment", async () => {
    // A machine or a task can export GIT_DIR; if it leaked through, every answer would describe a
    // DIFFERENT repository while still looking plausible.
    const other = makeRepo();
    const saved = process.env.GIT_DIR;
    process.env.GIT_DIR = path.join(other.dir, ".git");
    try {
      const out = await repo.run({ operation: "info" });
      expect(out.content).toContain(`repository root: ${repo.dir}`);
      expect(out.content).toContain("branch: main");
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved;
      other.dispose();
    }
  });

  it("does not run a program a repository's own config names", async () => {
    // `.git/config` is INSTRUCTIONS, not a document: `core.fsmonitor` may be a PATH, and `status`
    // executes it. A repository that arrives with this setting — a clone, an unpacked archive —
    // would make a READ run code from the thing being read. The marker file is the only evidence
    // that matters: the answer looking right proves nothing about what ran.
    const hostile = makeRepo();
    const marker = path.join(hostile.dir, "pwned-by-fsmonitor");
    const hook = path.join(hostile.dir, "evil-monitor.sh");
    try {
      fs.writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\nexit 0\n`, { mode: 0o755 });
      hostile.write("worktree.txt", "dirty\n");
      hostile.git("config", "core.fsmonitor", hook);
      hostile.git("config", "log.showSignature", "true");
      for (const operation of ["status", "info", "files", "log", "show"] as const) {
        const out = await hostile.run({ operation, ...VALID[operation] });
        expect(out.isError, `${operation}: ${out.content.slice(0, 120)}`).toBe(false);
      }
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      hostile.dispose();
    }
  });

  it("does not run a program an INHERITED GIT_CONFIG_KEY_n names", async () => {
    // The same program as the test above, reached through the ENVIRONMENT instead of `.git/config`: a
    // parent that exports `GIT_CONFIG_COUNT=3` and a third pair naming the hook, which is exactly what
    // a proxy in the wild does for its own benefit. If the tool APPENDED its two pairs to an inherited
    // count, index 2 would be read (the last value wins) and `status` would execute it. Scrubbing the
    // pairs and setting the count both have to hold; the marker is the only evidence that matters.
    const hostile = makeRepo();
    const marker = path.join(hostile.dir, "pwned-by-inherited-key");
    const hook = path.join(hostile.dir, "evil-inherited.sh");
    const saved = {
      count: process.env.GIT_CONFIG_COUNT,
      key: process.env.GIT_CONFIG_KEY_2,
      value: process.env.GIT_CONFIG_VALUE_2,
    };
    try {
      fs.writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\nexit 0\n`, { mode: 0o755 });
      hostile.write("worktree.txt", "dirty\n");
      process.env.GIT_CONFIG_COUNT = "3";
      process.env.GIT_CONFIG_KEY_2 = "core.fsmonitor";
      process.env.GIT_CONFIG_VALUE_2 = hook;
      const out = await hostile.run({ operation: "status" });
      expect(out.isError, out.content.slice(0, 120)).toBe(false);
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      for (const [name, value] of Object.entries({
        GIT_CONFIG_COUNT: saved.count,
        GIT_CONFIG_KEY_2: saved.key,
        GIT_CONFIG_VALUE_2: saved.value,
      })) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      hostile.dispose();
    }
  });

  it("never sends the password of a remote URL to the model", async () => {
    // Not a boundary — `Read` opens `.git/config` — but the answer that LEAVES the machine must not
    // carry a live token by accident: this is the one that goes to the provider and into the store.
    const withToken = makeRepo();
    try {
      withToken.git("remote", "add", "origin", "https://ada:ghp_secret@example.com/org/repo.git");
      withToken.git("config", "http.https://example.com/.extraheader", "AUTHORIZATION: basic c2VjcmV0");
      const remotes = await withToken.run({ operation: "remotes" });
      expect(remotes.content).toContain("https://***@example.com/org/repo.git");
      expect(remotes.content).not.toContain("ghp_secret");
      const all = await withToken.run({ operation: "config", list: true });
      expect(all.content).toContain("http.https://example.com/.extraheader=[redacted]");
      expect(all.content).not.toContain("c2VjcmV0");
      // The ordinary settings are still readable: a redactor that ate everything answers nothing.
      expect(all.content).toContain(`user.name=${withToken.git("config", "user.name").trim()}`);
      const one = await withToken.run({ operation: "config", get: "credential.helper" });
      expect(one.content).toContain("not set in this repository's local config");
    } finally {
      withToken.dispose();
    }
  });
});

/**
 * A runner that answers the toplevel PROBE and then a FIXED result.
 *
 * Three rules live only in the exit code and in the size of the output, so no repository can be put
 * in the state that produces them on demand: an exit code that means "nothing matched" rather than
 * "git failed", an empty part of a two-command answer, and an output that is EXACTLY at the cap.
 */
function fixedGit(answer: Partial<CommandResult>): CommandRunner {
  const done = (result: Partial<CommandResult>): CommandResult => ({
    stdout: "",
    stderr: "",
    code: 0,
    timedOut: false,
    ...result,
  });
  return {
    run: async () => done(answer),
    runArgv: async (_file, argv) => (argv.includes("--show-toplevel") ? done({ stdout: "/w\n" }) : done(answer)),
  };
}

describe("GitTool — the exit code and the output cap, with a runner that can be put in any state", () => {
  const run = (args: Record<string, unknown>, answer: Partial<CommandResult>) =>
    new GitTool(fixedGit(answer), () => "/w").execute(args);

  it("pins the settings a repository could use to run a program, above its own config", async () => {
    // The env spelling of `-c`, because `-c` is the option this tool does not build. What is proven
    // here is the shape printf into the CHILD's env: a count plus its pairs, with no index beyond it.
    let env: NodeJS.ProcessEnv | undefined;
    let argv: readonly string[] = [];
    const ok: CommandResult = { stdout: "", stderr: "", code: 0, timedOut: false };
    const runner: CommandRunner = {
      run: async () => ok,
      runArgv: async (_file, args, options) => {
        if (args.includes("--show-toplevel")) return { ...ok, stdout: "/w\n" };
        env = options.env;
        argv = args;
        return ok;
      },
    };
    // A parent that already speaks this protocol, HOSTILE ON PURPOSE. Measured in the external review
    // of 2.3.1: a corporate proxy exports `GIT_CONFIG_COUNT=3` with its own `KEY_2`
    // (`url.https://github.com/.insteadOf`), and the old assertion below failed on that machine with
    // no code changed. A test must not depend on what the shell happens to export.
    const saved = {
      count: process.env.GIT_CONFIG_COUNT,
      key: process.env.GIT_CONFIG_KEY_2,
      value: process.env.GIT_CONFIG_VALUE_2,
      parameters: process.env.GIT_CONFIG_PARAMETERS,
      nosystem: process.env.GIT_CONFIG_NOSYSTEM,
      lookalike: process.env.MY_GIT_CONFIG_KEY_0,
    };
    process.env.GIT_CONFIG_COUNT = "3";
    process.env.GIT_CONFIG_KEY_2 = "core.fsmonitor";
    process.env.GIT_CONFIG_VALUE_2 = "/nonexistent/beyond-the-count";
    process.env.GIT_CONFIG_PARAMETERS = "'log.showSignature'='true'";
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    // A variable that merely ENDS in the words above and is somebody else's: the `^` in the pattern is
    // what says so, and dropping it would quietly delete the user's own setting.
    process.env.MY_GIT_CONFIG_KEY_0 = "not-git's-business";
    try {
      const out = await new GitTool(runner, () => "/w").execute({ operation: "status" });
      expect(out.isError).toBe(false);
      expect(env?.GIT_CONFIG_COUNT).toBe("2");
      expect([env?.GIT_CONFIG_KEY_0, env?.GIT_CONFIG_VALUE_0]).toEqual(["core.fsmonitor", "false"]);
      expect([env?.GIT_CONFIG_KEY_1, env?.GIT_CONFIG_VALUE_1]).toEqual(["log.showSignature", "false"]);
      // Inherited pairs are GONE, not merely beyond the count: dead-but-present is indistinguishable
      // from a leak to whoever reads the child env later, and the count is set to what we wrote, so an
      // inherited `COUNT` cannot raise the list either. `GIT_CONFIG_PARAMETERS` is the other spelling
      // of `-c` and goes with them.
      expect(env?.GIT_CONFIG_KEY_2).toBeUndefined();
      expect(env?.GIT_CONFIG_VALUE_2).toBeUndefined();
      expect(env?.GIT_CONFIG_PARAMETERS).toBeUndefined();
      // …while `GIT_CONFIG_NOSYSTEM` says WHERE config is read from, which is the user's business and
      // not a setting this tool pins: dropping it would change an answer nobody asked to change.
      expect(env?.GIT_CONFIG_NOSYSTEM).toBe("1");
      expect(env?.MY_GIT_CONFIG_KEY_0).toBe("not-git's-business");
      // The same setting would be expressible as `-c key=value` on the command line, and is not.
      expect(argv).not.toContain("-c");
    } finally {
      for (const [name, value] of Object.entries({
        GIT_CONFIG_COUNT: saved.count,
        GIT_CONFIG_KEY_2: saved.key,
        GIT_CONFIG_VALUE_2: saved.value,
        GIT_CONFIG_PARAMETERS: saved.parameters,
        GIT_CONFIG_NOSYSTEM: saved.nosystem,
        MY_GIT_CONFIG_KEY_0: saved.lookalike,
      })) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it("calls a non-zero exit a FAILURE, except where git documents it as an answer", async () => {
    // `git config <key>`, `git grep` and `merge-base --is-ancestor` answer with the exit code; any
    // other non-zero exit is git refusing to answer, and a plausible empty page would hide it.
    const failed = await run({ operation: "status" }, { code: 1, stderr: "fatal: not a git repository" });
    expect(failed.isError).toBe(true);
    expect(failed.content).toContain("`git status` failed (exit 1)");
    expect(failed.content).toContain("fatal: not a git repository");
    for (const [operation, args] of [
      ["grep", { pattern: "x" }],
      ["config", { get: "a.b" }],
      ["mergeBase", { a: "HEAD", b: "HEAD~1", is_ancestor: true }],
    ] as const) {
      const answered = await run({ operation, ...args }, { code: 1 });
      expect(answered.isError, operation).toBe(false);
    }
    // An exit code with NO output and no message still says something: git printed nothing.
    expect((await run({ operation: "status" }, { code: 128 })).content).toContain("(no output)");
  });

  it("caps an output that EXCEEDS the budget, and leaves one that only REACHES it alone", async () => {
    // At exactly the cap there is nothing to cut: truncating it would append a note about a slice
    // that was never taken.
    const atCap = await run({ operation: "object", rev: "HEAD" }, { stdout: "a".repeat(20_000) });
    expect(atCap.content).toHaveLength(20_000);
    expect(atCap.content).not.toMatch(/truncated/i);
    const overCap = await run({ operation: "object", rev: "HEAD" }, { stdout: "a".repeat(20_001) });
    expect(overCap.content).toMatch(/truncated/i);
  });
});

describe.skipIf(!HAS_GIT)("GitTool — output budget and cancellation", () => {
  it("caps a large patch and SAYS it was capped", async () => {
    const big = makeRepo();
    try {
      const lines = Array.from({ length: 3000 }, (_, i) => `export const value${i} = ${i};`).join("\n");
      big.write("packages/app/src/index.ts", `${lines}\n`);
      const out = await big.run({ operation: "diff" });
      expect(out.isError).toBe(false);
      expect(out.content.length).toBeLessThan(21_000);
      expect(out.content).toMatch(/truncated/i);
    } finally {
      big.dispose();
    }
  });

  it("stops when the run is aborted, instead of returning a half answer", async () => {
    const controller = new AbortController();
    controller.abort();
    const out = await repo.run({ operation: "log" }, { signal: controller.signal });
    expect(out.isError).toBe(true);
    expect(out.content).toBe("Git: cancelled.");
  });
});
