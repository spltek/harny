import { describe, it, expect } from "vitest";
import path from "node:path";
// This spec covers the three modules that turn git's stdout into text: the parsers and the
// RENDERERS table (`git-format.ts`), the path translation (`git-paths.ts`), the patch surgery
// (`git-patch.ts`). The page arithmetic has its own spec — `paging.test.ts`.
import {
  RENDERERS,
  formatBranches,
  formatFileList,
  formatGrep,
  formatNameOnly,
  formatNameStatus,
  formatNumstat,
  formatStat,
  formatStatus,
} from "./git-format";
import { IDENTITY, createPathMapper, createToRepoPath } from "./git-paths";
import { rebasePatch } from "./git-patch";

const REPO = path.resolve("/w/monorepo");
const APP = path.resolve("/w/monorepo/packages/app");

describe("path mapping — git's root-relative paths vs the file tools' workspace-relative ones", () => {
  it("is the identity when the workspace IS the repository (byte-identical paths)", () => {
    expect(createPathMapper(REPO, REPO)).toBe(IDENTITY);
    // The INPUT direction keeps the caller's spelling (nothing to translate) but still validates.
    const toRepo = createToRepoPath(REPO, REPO);
    expect(toRepo("src/a.ts")).toBe("src/a.ts");
    expect(toRepo("../../outside.ts")).toBeUndefined();
  });

  it("rebases FROM the root TO a subdirectory workspace", () => {
    const map = createPathMapper(REPO, APP);
    expect(map("packages/app/src/a.ts")).toBe("src/a.ts");
    expect(map("packages/other/b.ts")).toBe("../other/b.ts");
    expect(map("./README.md")).toBe("../../README.md");
  });

  it("rebases TO the root FROM a workspace path", () => {
    const toRepo = createToRepoPath(REPO, APP);
    expect(toRepo("src/a.ts")).toBe("packages/app/src/a.ts");
    // A file OUTSIDE the workspace but INSIDE the repository is legitimate, and this is the
    // form every file tool can already address.
    expect(toRepo("../other/b.ts")).toBe("packages/other/b.ts");
  });

  it("refuses an absolute path instead of reinterpreting it inside the workspace", () => {
    // `path.resolve(base, ..."/etc/passwd".split("/"))` drops the empty segment and lands on
    // `<workspace>/etc/passwd`: a DIFFERENT file that would pass every later check.
    const toRepo = createToRepoPath(REPO, APP);
    expect(toRepo("/etc/passwd")).toBeUndefined();
    expect(toRepo("C:\\Windows\\system.ini")).toBeUndefined();
    expect(toRepo("")).toBeUndefined();
  });

  it("refuses a path outside the repository instead of matching nothing", () => {
    // `git diff -- <outside>` exits 0 with empty output: the caller would read "no changes"
    // over a tree full of them, so the path is refused BEFORE git runs.
    const toRepo = createToRepoPath(REPO, APP);
    expect(toRepo("../../../outside.ts")).toBeUndefined();
    expect(toRepo("/etc/passwd")).toBeUndefined();
    expect(toRepo("../b.ts")).toBe("packages/b.ts");
  });

  it("keeps the path verbatim when there is nothing to rewrite", () => {
    const map = createPathMapper(REPO, APP);
    expect(map("")).toBe("");
    expect(map(".")).toBe(".");
  });
});

describe("formatStatus — `--porcelain=v2 --branch -z`", () => {
  const raw = [
    "# branch.oid 1234567890abcdef1234567890abcdef12345678",
    "# branch.head main",
    "# branch.upstream origin/main",
    "# branch.ab +1 -2",
    "1 .M N... 100644 100644 100644 1111111 2222222 src/modified.ts",
    "1 A. N... 100644 100644 100644 3333333 4444444 src/added with spaces.ts",
    "2 R. N... 100644 100644 100644 5555555 6666666 R100 src/new name.ts",
    "src/old name.ts",
    "u UU N... 100644 100644 100644 100644 7777777 8888888 9999999 src/conflict.ts",
    "? docs/untracked.md",
    "",
  ].join("\0");

  it("states the branch context and the head commit, and drops the other object ids", () => {
    const { headers } = formatStatus(raw, IDENTITY);
    expect(headers).toEqual(["HEAD: 1234567", "branch: main", "upstream: origin/main", "with upstream: +1 -2"]);
    // The head is quoted SHORT — the prefix `rev` resolves — because the full oid is 33 more
    // characters of context on every call for no answer a reader can use.
    expect(headers.join("\n")).not.toContain("1234567890abcdef");
  });

  it("renders XY codes readably and keeps spaces inside a path", () => {
    const { entries } = formatStatus(raw, IDENTITY);
    expect(entries).toContain(".M src/modified.ts"); // X=index, Y=worktree: modified there only
    expect(entries).toContain("A. src/added with spaces.ts");
    expect(entries).toContain("?? docs/untracked.md");
  });

  it("renders a rename with BOTH paths, in the order from -> to", () => {
    const { entries } = formatStatus(raw, IDENTITY);
    expect(entries).toContain("R. src/old name.ts -> src/new name.ts");
  });

  it("renders an IGNORED entry (`!`) as `??` instead of dropping the path", () => {
    // Nothing asks git for ignored files, so `!` should never appear — but a record that is
    // neither `1`/`2`/`u` nor `?` must not VANISH from the list: `??` is the closest porcelain
    // has to "git knows it is there and is not tracking it", and a silently missing path is the
    // one answer a reader cannot detect.
    expect(formatStatus("! build/out.o\0", IDENTITY).entries).toEqual(["?? build/out.o"]);
  });

  it("renders an unmerged entry instead of dropping it", () => {
    expect(formatStatus(raw, IDENTITY).entries).toContain("UU src/conflict.ts");
  });

  it("maps every path through the workspace mapper", () => {
    const { entries } = formatStatus(raw, createPathMapper(REPO, APP));
    expect(entries).toContain("?? ../../docs/untracked.md");
  });

  it("handles the initial-commit and detached states", () => {
    expect(formatStatus("# branch.oid (initial)\0# branch.head main\0", IDENTITY).headers).toContain(
      "branch: (no commits yet)",
    );
    expect(formatStatus("# branch.head (detached)\0", IDENTITY).headers).toContain("HEAD: detached (no branch)");
  });

  it("returns nothing for an empty status (a clean tree)", () => {
    expect(formatStatus("", IDENTITY)).toEqual({ headers: [], entries: [] });
  });
});

describe("formatFileList — `ls-tree -r -l` and `ls-files -z`", () => {
  it("keeps the size column and maps the path (line format)", () => {
    const raw = "100644 blob 1234567\tpackages/app/src/a.ts\n100644 blob 89\tREADME.md\n";
    const out = formatFileList(raw, IDENTITY, false);
    expect(out.text.split("\n")[0]).toMatch(/^100644 blob 1234567 {2}packages\/app\/src\/a\.ts$/);
    expect(out.total).toBe(2);
  });

  it("reads a -z stream as one path per record (spaces and quotes survive)", () => {
    const raw = 'packages/app/src/a.ts\0packages/app/src/b "quoted".ts\0';
    const out = formatFileList(raw, createPathMapper(REPO, APP), true);
    expect(out.text).toBe('src/a.ts\nsrc/b "quoted".ts');
    expect(out.total).toBe(2);
  });

  it("counts zero files as zero, not as one empty line", () => {
    expect(formatFileList("", IDENTITY, true)).toEqual({ text: "", total: 0 });
  });
});

/**
 * `git grep -z` — the layout, taken from `xxd` on a real repository, not from the manual:
 *
 *   HEAD:src/a.ts\0 12\0 const x = 1;\n HEAD:src/a.ts\0 40\0 ...
 *
 * Three NUL-separated FIELDS per match, and a NEWLINE ending each record. The earlier parser
 * walked in triples (`path\0 line\0 text\0`), which is off by one record from the second match on:
 * every third slot then holds `text\nHEAD:path`, so the revision and the path of the NEXT match
 * were glued to the end of an unrelated line and the count was wrong too.
 */
describe("formatGrep — one `path:line:text` per match, fields NUL-separated and records newline-terminated", () => {
  const NUL = "\u0000";

  /** One match record, exactly as git writes it: `header\0line\0text\n`. */
  const record = (header: string, line: string, text: string): string => [header, line, `${text}\n`].join(NUL);

  it("keeps every record aligned, so a ':' in a path is not a line number", () => {
    // Without the NUL fields, `src/a:b.ts` would parse as file `src/a`, line `b.ts`. git repeats the
    // header for every match, so two hits in one file are two records — not one file, two lines.
    const raw =
      record("packages/app/src/a:b.ts", "12", "const x = 1;") + record("packages/app/src/a:b.ts", "40", "const y = 2;");
    const out = formatGrep(raw, createPathMapper(REPO, APP));
    expect(out.text).toBe("src/a:b.ts:12:const x = 1;\nsrc/a:b.ts:40:const y = 2;");
    expect(out.total).toBe(2);
  });

  it("does not glue the NEXT header to the end of a match, which is what a triple walk does", () => {
    const raw = record("HEAD:a.ts", "1", "first") + record("HEAD:b.ts", "2", "second");
    const out = formatGrep(raw, IDENTITY);
    // The whole point: two clean lines, each with its own path — no `first\nHEAD:b.ts` anywhere.
    expect(out.text).toBe("a.ts:1:first\nb.ts:2:second");
    expect(out.text).not.toContain("HEAD:");
    expect(out.total).toBe(2);
  });

  it("keeps the text verbatim, including a NUL a source file may contain", () => {
    // A match is ONE line, but nothing guarantees the bytes of that line are NUL-free: the join
    // puts the field back together instead of dropping its tail.
    const raw = ["HEAD:a.ts", "1", `x${NUL}y\n`].join(NUL);
    expect(formatGrep(raw, IDENTITY).text).toBe(`a.ts:1:x${NUL}y`);
  });

  it("skips an empty line instead of folding it into the next match", () => {
    expect(formatGrep(record("a.ts", "1", "hit"), IDENTITY).text).toBe("a.ts:1:hit");
    expect(formatGrep(`\n${record("b.ts", "2", "other")}`, IDENTITY).text).toBe("b.ts:2:other");
  });

  it("returns nothing for no match, and does not invent a hit from a lone header", () => {
    expect(formatGrep("", IDENTITY)).toEqual({ text: "", total: 0 });
    // A header with no line and no text cannot describe a match: printing it alone would claim a
    // hit at a line git never reported.
    expect(formatGrep("a.ts" + NUL, IDENTITY)).toEqual({ text: "", total: 0 });
  });
});

describe("formatNumstat", () => {
  it("keeps the counts and maps the path", () => {
    const raw = "12\t3\tpackages/app/src/a.ts\n-\t-\tpackages/app/logo.png\n";
    const out = formatNumstat(raw, createPathMapper(REPO, APP));
    expect(out.text).toBe("12\t3\tsrc/a.ts\n-\t-\tlogo.png");
    expect(out.total).toBe(2);
  });

  it("keeps a path that itself contains a TAB (tabs split only the first three fields)", () => {
    const out = formatNumstat("1\t1\tweird\tname.ts\n", IDENTITY);
    expect(out.text).toBe("1\t1\tweird\tname.ts");
  });
});

describe("rebasePatch", () => {
  const map = createPathMapper(REPO, APP);

  it("rewrites every metadata shape a patch uses", () => {
    const patch = [
      "diff --git a/packages/app/src/a.ts b/packages/app/src/a.ts",
      "similarity index 90%",
      "rename from packages/app/src/a.ts",
      "rename to packages/app/src/b.ts",
      "--- a/packages/app/src/a.ts",
      "+++ b/packages/app/src/b.ts",
      "@@ -1,3 +1,3 @@",
      " line 1",
      "--- old content that is NOT a header",
      "+++ new content that is NOT a header",
      "diff --git a/packages/app/logo.png b/packages/app/logo.png",
      "Binary files a/packages/app/logo.png and b/packages/app/logo.png differ",
    ].join("\n");

    const out = rebasePatch(patch, map);
    expect(out).toContain("diff --git a/src/a.ts b/src/a.ts");
    expect(out).toContain("rename from src/a.ts");
    expect(out).toContain("rename to src/b.ts");
    expect(out).toContain("--- a/src/a.ts");
    expect(out).toContain("+++ b/src/b.ts");
    expect(out).toContain("Binary files a/logo.png and b/logo.png differ");
  });

  it("NEVER rewrites the body of a hunk, even when a content line looks like a header", () => {
    // A REMOVED line whose text is `-- a/x` is printed as `--- a/x`, which is exactly the shape
    // of a header. Only the hunk boundary tells them apart, and rewriting content would corrupt
    // the diff the model is asked to reason about.
    const patch = [
      "diff --git a/packages/app/src/a.ts b/packages/app/src/a.ts",
      "--- a/packages/app/src/a.ts",
      "+++ b/packages/app/src/a.ts",
      "@@ -1,4 +1,4 @@",
      "--- a/packages/app/src/keep-me.ts",
      "+++ b/packages/app/src/keep-me-too.ts",
      " rename from packages/app/src/keep.ts",
    ].join("\n");

    const out = rebasePatch(patch, map);
    expect(out).toContain("--- a/packages/app/src/keep-me.ts");
    expect(out).toContain("+++ b/packages/app/src/keep-me-too.ts");
    expect(out).toContain(" rename from packages/app/src/keep.ts");
  });

  it("leaves a patch with no paths exactly as it was (identity mapper)", () => {
    const patch = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b";
    expect(rebasePatch(patch, IDENTITY)).toBe(patch);
  });
});

/**
 * The RENDERERS table — the seam the tool actually calls.
 *
 * Every parser below it is tested directly, and that is exactly why this level rots silently: a
 * renderer decides WHICH parser a raw output goes through, with how many lines of page, and with
 * which value of `rev`. Those are one-line decisions that read like plumbing and change what the
 * model sees — `log` through the numstat summary instead of the commit listing, a page that
 * claims to be the whole history, a `grep` path left prefixed with `HEAD:` and so no longer a
 * path any file tool can open.
 */
describe("formatNameOnly / formatNameStatus — the `-z` name lists", () => {
  it("reads one path per NUL record, verbatim: git does not quote a `-z` path", () => {
    const out = formatNameOnly("src/a.ts\0packages/app/src/my file.ts\0src/è.ts\0", IDENTITY);
    // The trailing NUL after the LAST path is the terminator, not an empty second path: reading
    // it as one would add a blank line that a model takes for a file.
    expect(out.text).toBe("src/a.ts\npackages/app/src/my file.ts\nsrc/è.ts");
    expect(out.total).toBe(3);
    expect(formatNameOnly("", IDENTITY)).toEqual({ text: "", total: 0 });
    // The workspace mapper still applies: these are the paths the file tools can open.
    const mapped = createPathMapper(REPO, APP);
    expect(formatNameOnly("packages/app/src/a.ts\0", mapped).text).toBe("src/a.ts");
  });

  it("reads a rename/copy as TWO paths behind its status, and a plain change as one", () => {
    // `R100\0old\0new\0`: reading one path per record here would print `old` as the next
    // file's STATUS and misalign every record after it.
    const out = formatNameStatus("M\0src/a.ts\0R100\0src/old.ts\0src/new.ts\0A\0src/b.ts\0", IDENTITY);
    expect(out.text.split("\n")).toEqual(["M\tsrc/a.ts", "R100\tsrc/old.ts -> src/new.ts", "A\tsrc/b.ts"]);
    expect(out.total).toBe(3);
    // A copy carries two paths too, and so does a rename with a score of 0.
    expect(formatNameStatus("C75\0a.ts\0b.ts\0R0\0c.ts\0d.ts\0", IDENTITY).text).toBe(
      "C75\ta.ts -> b.ts\nR0\tc.ts -> d.ts",
    );
  });

  it("a rename with NO second path prints the one it has, instead of `undefined`", () => {
    // A truncated stream: the status says "two paths" and only one arrived. Printing
    // `old -> undefined` would be a path that does not exist.
    expect(formatNameStatus("R100\0src/old.ts\0", IDENTITY).text).toBe("R100\tsrc/old.ts");
    // A trailing empty record is the terminator, not a status letter.
    expect(formatNameStatus("M\0src/a.ts\0\0", IDENTITY)).toEqual({ text: "M\tsrc/a.ts", total: 1 });
    expect(formatNameStatus("", IDENTITY)).toEqual({ text: "", total: 0 });
    // A status with no path at all describes nothing.
    expect(formatNameStatus("M\0", IDENTITY)).toEqual({ text: "", total: 0 });
    // An EMPTY record is skipped, never read as a status: treating it as one would pair it with
    // the real status as its path and drop the file.
    expect(formatNameStatus("\0A\0src/a.ts\0", IDENTITY)).toEqual({ text: "A\tsrc/a.ts", total: 1 });
  });
});

describe("RENDERERS — what the model actually reads", () => {
  const ctx = (args: Record<string, unknown> = {}, offset = 0, limit = 200) => ({
    map: IDENTITY,
    args: { operation: "log", ...args },
    offset,
    limit,
    toplevel: REPO,
    workspace: REPO,
    code: 0,
  });

  it("info says WHERE the repository root is, and calls out a subdirectory workspace", () => {
    const raw = "# branch.head main\0# branch.upstream origin/main\0# branch.ab +0 -0\0";
    const atRoot = RENDERERS.info(raw, ctx({ operation: "info" }));
    expect(atRoot).toBe(
      `repository root: ${REPO}\nbranch: main\nupstream: origin/main\nwith upstream: +0 -0\nno changed entries`,
    );
    // A subdirectory workspace is the case where "../src/a.ts" reads like a typo: said out loud.
    const inSubdir = RENDERERS.info(raw, { ...ctx({ operation: "info" }), workspace: APP });
    expect(inSubdir).toContain(`repository root: ${REPO}`);
    expect(inSubdir).toContain(`workspace: ${APP} — a SUBDIRECTORY of the root`);
  });

  it("status renders an UNTRACKED file (the `?` record) instead of dropping it", () => {
    // The record kind is the branch that decides the field count, so getting it wrong does not
    // misplace a column — it loses the file.
    const raw = "# branch.head main\0? docs/new.ts\0? assets/logo (1).png\0";
    expect(RENDERERS.status(raw, ctx({ operation: "status" }))).toBe(
      "branch: main\n?? docs/new.ts\n?? assets/logo (1).png\n\n[2 changed entries; showing 1-2]",
    );
  });

  it("status drops a record whose KIND it does not know, instead of guessing a field count", () => {
    // Porcelain v2 has five record kinds; anything else is a format this parser was not written
    // against, and `?? <the second token>` would report a change to a path nobody changed.
    const raw = "# branch.head main\0z mystery token\0";
    expect(RENDERERS.status(raw, ctx({ operation: "status" }))).toBe("branch: main\nno changed entries");
  });

  it("log reads the SENTINEL line: one commit more than the page means 'at least'", () => {
    const commits = ["aaa\t2024-01-01\tAda\tone", "bbb\t2024-01-02\tAda\ttwo", "ccc\t2024-01-03\tAda\tthree"];
    const page = RENDERERS.log(`${commits.join("\n")}\n`, ctx({ operation: "log" }, 0, 2));
    expect(page).toBe(
      `${commits[0]}\n${commits[1]}\n\n[at least 3 commits; showing 1-2 — use offset 2 for the next page]`,
    );
    // Exactly a page: the history ENDS here, and the footer must not suggest another one.
    const last = RENDERERS.log(`${commits.slice(0, 2).join("\n")}\n`, ctx({ operation: "log" }, 0, 2));
    expect(last).toBe(`${commits[0]}\n${commits[1]}\n\n[2 commits; showing 1-2]`);
  });

  it("log at an offset past the end says so, instead of 'no commits'", () => {
    const empty = ctx({ operation: "log" }, 0, 2);
    expect(RENDERERS.log("", empty)).toBe("no commits");
    expect(RENDERERS.log("", { ...empty, offset: 40 })).toBe("[offset 40 is past the end]");
  });

  it("log with `stat` reads the NUMSTAT, in both spellings of the flag", () => {
    const raw = "1\t2\tsrc/a.ts\n-\t-\tassets/logo.png\n";
    for (const stat of [true, "true"]) {
      // A string is what a model sends; reading only the boolean would render a diff as a list
      // of commits — a silent, plausible-looking lie about what the output is.
      // `changes`, not `files`: one row per file PER COMMIT, so the page is not a total of
      // distinct files in the repository.
      expect(RENDERERS.log(raw, ctx({ operation: "log", stat }))).toBe(
        "1\t2\tsrc/a.ts\n-\t-\tassets/logo.png\n\n[2 changes; showing 1-2]",
      );
    }
  });

  it("show with a PATH is the blob, windowed in LINES and with the count of them", () => {
    // Not a diff: a committed file has no hunks, and reading it as one would rebase paths that
    // are code. The footer is the only way to know whether the file was read whole.
    const file = Array.from({ length: 250 }, (_, i) => `line ${i + 1}`).join("\n");
    const head = RENDERERS.show(`${file}\n`, ctx({ operation: "show", path: "src/a.ts" }));
    expect(head).toContain("line 1\nline 2");
    expect(head).toContain("line 200");
    expect(head).not.toContain("line 201");
    expect(head).toContain("[lines 1-200 of 250 — ask line_end 201 for the rest]");
    // A region that ends AT the end says so instead of promising more.
    const tail = RENDERERS.show(`${file}\n`, ctx({ operation: "show", path: "src/a.ts", line_start: 249 }));
    expect(tail).toBe("line 249\nline 250\n\n[lines 249-250 of 250]");
  });

  it("show without a PATH is still the commit and its patch", () => {
    const patch = "commit abc\n\ndiff --git a/x.ts b/x.ts\n+added\n";
    expect(RENDERERS.show(patch, ctx({ operation: "show" }))).toContain("diff --git a/x.ts b/x.ts");
  });

  it("a blank path is NOT a blob request: git ignored it, so the renderer must too", () => {
    // `path: "  "` is what a model sends when it builds a string by hand: the ARGV drops it (a
    // blank value is "not given"), so the command prints the commit — and a renderer that
    // measured the raw value would window a PATCH as if it were a file.
    const patch = "commit abc\n\ndiff --git a/x.ts b/x.ts\n+added\n";
    const out = RENDERERS.show(patch, ctx({ operation: "show", path: "   " }));
    expect(out).toContain("diff --git a/x.ts b/x.ts");
    expect(out).not.toContain("[lines ");
  });

  it("ignores a window that is not a positive INTEGER instead of slicing from the end", () => {
    // `slice(-3)` is the LAST three lines: a `>= 0` guard or a lost `&&` would answer about the
    // end of a file the caller asked about the start of — plausible output, wrong answer.
    const file = Array.from({ length: 5 }, (_, i) => `line ${i + 1}`).join("\n");
    const whole = "line 1\nline 2\nline 3\nline 4\nline 5\n\n[lines 1-5 of 5]";
    for (const bad of [
      { line_start: 0 },
      { line_start: -3 },
      { line_end: 0 },
      { line_end: -2 },
      { line_start: 2.5 },
      { line_start: "two" },
    ]) {
      expect(RENDERERS.show(`${file}\n`, ctx({ operation: "show", path: "a.ts", ...bad }))).toBe(whole);
    }
  });

  it("mergeBase answers from the EXIT CODE when the question is ancestry", () => {
    // git prints nothing for `--is-ancestor`: a renderer that cannot see the code would report
    // the same empty answer for both "yes" and "no".
    const asked = ctx({ operation: "mergeBase", a: "v1.0.0", b: "HEAD", is_ancestor: true });
    expect(RENDERERS.mergeBase("", asked)).toMatch(/^true — `v1.0.0` is an ancestor of `HEAD`/);
    expect(RENDERERS.mergeBase("", { ...asked, code: 1 })).toMatch(/^false — `v1.0.0` is NOT an ancestor/);
  });

  it("mergeBase without the flag is the fork point, or a sentence when there is none", () => {
    const fork = ctx({ operation: "mergeBase", a: "main", b: "dev" });
    // One width for every id the tool prints: the fork point is a commit like the ones `log`
    // prints, so it comes back at 7 characters and not at 40.
    const sha = "a".repeat(40);
    expect(RENDERERS.mergeBase(`${sha}\n`, fork)).toBe(sha.slice(0, 7));
    expect(RENDERERS.mergeBase("", { ...fork, code: 1 })).toMatch(/no common ancestor/);
  });

  it("tags print the COMMIT a tag points at, never the annotated tag's own object", () => {
    // `%(objectname)` on an annotated tag names a ~130-byte tag body: `rev-parse` will not turn it
    // into a commit and no `log`/`blame` line carries it. The peeled id does.
    const annotated = `${"c".repeat(40)}\t${"a".repeat(40)}\t2026-07-23\n`;
    expect(RENDERERS.tags(`v1.16.0\t${annotated}`, ctx({ operation: "tags" }))).toBe(
      `name\tcommit\tdate\nv1.16.0\t${"a".repeat(7)}\t2026-07-23\n\n[1 ref; showing 1-1]`,
    );
    // A lightweight tag has nothing to peel, and its own id IS the commit.
    expect(RENDERERS.tags(`v1.0.0\t${"b".repeat(40)}\t\t2025-11-10\n`, ctx({ operation: "tags" }))).toBe(
      `name\tcommit\tdate\nv1.0.0\t${"b".repeat(7)}\t2025-11-10\n\n[1 ref; showing 1-1]`,
    );
  });

  it("branches name their columns and drop the ones nobody filled in", () => {
    const raw = `main\t*\t${"a".repeat(40)}\torigin/main\t[+1 -2]\nsupport/x\t\t${"b".repeat(40)}\t\t\n`;
    expect(RENDERERS.branches(raw, ctx({ operation: "branches" }))).toBe(
      "name (* = checked out)\tcommit\tupstream\tahead/behind\n" +
        `* main\t${"a".repeat(7)}\torigin/main\t[+1 -2]\n` +
        `support/x\t${"b".repeat(7)}\n` +
        "\n[2 refs; showing 1-2]",
    );
    // An empty repository has no table at all: a header over nothing would read as a broken page.
    expect(RENDERERS.branches("", ctx({ operation: "branches" }))).toBe("no refs");
  });

  it("grep files_with_matches is a list of PATHS, not of matches", () => {
    // `-l -z` streams `HEAD:path\0HEAD:path\0`: reading it as `path:line:text` would print a path
    // with a fabricated `::` after it and count a file as a match.
    const raw = "HEAD:a.ts\u0000HEAD:dir/b.ts\u0000";
    expect(RENDERERS.grep(raw, ctx({ operation: "grep", files_with_matches: true }))).toBe(
      "a.ts\ndir/b.ts\n\n[2 files; showing 1-2]",
    );
  });

  it("grep strips the revision git PRINTS in front of the path, and maps what is left", () => {
    // `HEAD~1:packages/app/a.ts` is `<rev>:<path>`; mapping the whole thing would hand back a
    // path that no file tool can open, under a directory named after the revision.
    const raw = "HEAD~1:a.ts\u000010\u0000\tconst x = 1;\nHEAD~1:b.ts\u00003\u0000\tconst y = 2;\n";
    expect(RENDERERS.grep(raw, ctx({ operation: "grep", rev: "HEAD~1" }))).toBe(
      "a.ts:10:\tconst x = 1;\nb.ts:3:\tconst y = 2;\n\n[2 matches; showing 1-2]",
    );
    // No revision given: the prefix is the default, which is what git searched.
    expect(RENDERERS.grep("HEAD:a.ts\u00001\u0000x\n", ctx({ operation: "grep" }))).toBe(
      "a.ts:1:x\n\n[1 match; showing 1-1]",
    );
  });

  it("files reads `-z` only for a WORKTREE listing, and a line format for a tree", () => {
    const worktree = "src/a.ts\0docs/new file.ts\0";
    expect(RENDERERS.files(worktree, ctx({ operation: "files", source: "worktree" }))).toBe(
      "src/a.ts\ndocs/new file.ts\n\n[2 paths; showing 1-2]",
    );
    const tree = "100644 blob aaa 4\tsrc/a.ts\n";
    expect(RENDERERS.files(tree, ctx({ operation: "files" }))).toBe(
      "100644 blob aaa 4  src/a.ts\n\n[1 paths; showing 1-1]",
    );
  });

  it("pages a PATCH by FILE, so a hunk is never split and the footer is never lost", () => {
    // The format with the largest output was the only one that ignored `limit`: the call that most
    // needed a page had none. The unit of a patch is a FILE — cutting it by lines leaves a hunk
    // whose `@@` header is on the previous page, which is not a patch but a transcript.
    const raw = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b";
    expect(RENDERERS.diff(raw, ctx({ operation: "diff" }))).toBe(`${raw}\n\n[1 file; showing 1-1]`);
    expect(RENDERERS.show(raw, ctx({ operation: "show" }))).toBe(`${raw}\n\n[1 file; showing 1-1]`);
    // Two files, a page of one: the SECOND block starts its own `diff --git`, whole.
    const two = `${raw}\ndiff --git a/c.ts b/c.ts\n--- a/c.ts\n+++ b/c.ts\n@@ -1 +1 @@\n-c\n+d`;
    const first = RENDERERS.diff(two, ctx({ operation: "diff" }, 0, 1));
    expect(first).toContain("a/a.ts");
    expect(first).not.toContain("c.ts");
    expect(first).toContain("[2 files; showing 1-1 — use offset 1 for the next page]");
    // The commit header of `show` is NOT a page entry: it is the identity of the change, so it
    // comes before the page and survives every page of it.
    const committed = `commit 730d231\nAuthor: Ada\n\n    fix the thing\n\n${two}`;
    const shown = RENDERERS.show(committed, ctx({ operation: "show" }, 1, 1));
    expect(shown).toContain("commit 730d231");
    expect(shown).toContain("Author: Ada");
    expect(shown).toContain("[2 files; showing 2-2]");
  });

  it("keeps a `show`'s commit header OUT of the count, so the footer is not `files + 1`", () => {
    // The header is the SUBJECT of the answer, not an entry of it. Counted as one, `show --numstat`
    // announced "2 files" for a commit that touched one — and the footer is the only thing a reader
    // is told to trust about whether output was lost, so a footer that invents a row is worse than
    // no footer at all.
    const header = "8d5e689\t2026-11-30\tSilvio Pola\tfix(view): x";
    expect(RENDERERS.show(`${header}\n\n8\t0\tCHANGELOG.md\n`, ctx({ operation: "show", format: "numstat" }))).toBe(
      `${header}\n8\t0\tCHANGELOG.md\n\n[1 file; showing 1-1]`,
    );
    const bars = " CHANGELOG.md | 8 ++++++++\n 1 file changed, 8 insertions(+)";
    expect(RENDERERS.show(`${header}\n\n${bars}\n`, ctx({ operation: "show", format: "stat" }))).toBe(
      `${header}\n CHANGELOG.md | 8 ++++++++\n1 file changed, 8 insertions(+)\n\n[1 file; showing 1-1]`,
    );
    // The header survives every page, above it — that is why it is hoisted instead of dropped.
    const two = `${header}\n\n8\t0\ta.ts\n2\t1\tb.ts\n`;
    const next = RENDERERS.show(two, ctx({ operation: "show", format: "numstat" }, 1, 1));
    expect(next).toBe(`${header}\n2\t1\tb.ts\n\n[2 files; showing 2-2]`);
    // `log` interleaves one header per commit and counts them ON PURPOSE (the unit is `changes`).
    expect(RENDERERS.log(`${header}\n8\t0\tCHANGELOG.md\n`, ctx({ operation: "log", format: "numstat" }))).toContain(
      "[2 changes; showing 1-2]",
    );
  });

  it("drops the FILE a cut stream stopped inside, and calls the rest `at least`", () => {
    // Two files, the second one truncated mid-hunk: printed whole it reads like a complete patch,
    // and the reader repairs a diff that was never finished. The block is dropped, the footer says
    // `at least`, and no offset is offered as if the remainder existed.
    const raw = [
      "8d5e689\t2026-11-30\tAda\tfeat: x",
      "diff --git a/a.ts b/a.ts",
      "@@ -1 +1 @@",
      "-a",
      "+b",
      "diff --git a/b.ts b/b.ts",
      "@@ -1 +1 @@",
      "-c",
    ].join("\n");
    const cut = { ...ctx({ operation: "show" }), truncated: true };
    const out = RENDERERS.show(raw, cut);
    expect(out).not.toContain("b/b.ts");
    expect(out).toContain("at least 1 file; showing 1-1");
    expect(out).toContain("the rest is past the capture cap");
    // The same stream, whole: both files, and a total that is a number.
    expect(RENDERERS.show(raw, ctx({ operation: "show" }))).toContain("[2 files; showing 1-2]");
  });

  it("says `no changes` for an empty diff, in every format", () => {
    // `(no output)` cannot be told from a failed call, and "the repository has no files" is a
    // different — and false — claim: nothing changed between the two revisions compared.
    for (const args of [{}, { format: "patch" }, { format: "stat" }, { format: "numstat" }]) {
      expect(RENDERERS.diff("", ctx({ operation: "diff", ...args })), JSON.stringify(args)).toBe("no changes");
    }
    expect(RENDERERS.diff("\n\n", ctx({ operation: "diff" }))).toBe("no changes");
  });

  it("blame, branches and tags say how many LINES they returned, not how many lines of text", () => {
    // A trailing newline is not an entry: counting it would inflate every page by one.
    const raw = "aaa (Ada 2024-01-01 1) x\nbbb (Ada 2024-01-02 2) y\n\n";
    expect(RENDERERS.blame(raw, ctx({ operation: "blame" }))).toBe(
      "aaa (Ada 2024-01-01 1) x\nbbb (Ada 2024-01-02 2) y\n\n[2 lines; showing 1-2]",
    );
    expect(RENDERERS.branches(raw, ctx({ operation: "branches" }))).toContain("[2 refs; showing 1-2]");
    expect(RENDERERS.tags(raw, ctx({ operation: "tags" }))).toContain("[2 refs; showing 1-2]");
  });

  it("log with `count` answers with the NUMBER, naming the revision it counted", () => {
    // The count is the only total a page of commits cannot give: a page says "at least N".
    expect(RENDERERS.log("42", ctx({ operation: "log", count: true, rev: "main..feature" }))).toBe(
      "42 commit(s) in `main..feature`",
    );
    // No revision means HEAD, and a BLANK one means the same: git walked HEAD either way, so
    // naming "  " as the revision would report a walk nobody ran.
    expect(RENDERERS.log("7\n", ctx({ operation: "log", count: true }))).toBe("7 commit(s) in `HEAD`");
    expect(RENDERERS.log("7", ctx({ operation: "log", count: true, rev: "   " }))).toBe("7 commit(s) in `HEAD`");
  });

  it("diff with a NAME format pages the NAMES, and says they are `files`", () => {
    // `changes` is for `log` (one row per file PER COMMIT); a diff names each file once.
    const status = "M\0src/a.ts\0R100\0src/old.ts\0src/new.ts\0";
    expect(RENDERERS.diff(status, ctx({ operation: "diff", format: "name-status" }))).toBe(
      "M\tsrc/a.ts\nR100\tsrc/old.ts -> src/new.ts\n\n[2 files; showing 1-2]",
    );
    expect(RENDERERS.diff("src/a.ts\0src/b.ts\0", ctx({ operation: "diff", format: "name-only" }))).toBe(
      "src/a.ts\nsrc/b.ts\n\n[2 files; showing 1-2]",
    );
    // The summary is a DIFFERENT format from the counts: `--stat` draws the bars and closes with
    // git's own total, which is the page's tail (a page entry would be counted as a file).
    const bars = " src/a.ts | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)";
    expect(RENDERERS.diff(bars, ctx({ operation: "diff", format: "stat" }))).toBe(
      " src/a.ts | 2 +-\n1 file changed, 1 insertion(+), 1 deletion(-)\n\n[1 file; showing 1-1]",
    );
    // A path git ABBREVIATED is not a path: it is passed through, never mapped into `../../.../x`.
    const long = " .../deep/a.ts | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)";
    expect(RENDERERS.diff(long, ctx({ operation: "diff", format: "stat" }))).toContain(".../deep/a.ts |");
    // The patch is the format an unknown name falls back to: the renderer mirrors what git-args
    // refused to build, it does not invent a fourth rendering.
    const patch = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b";
    expect(RENDERERS.diff(patch, ctx({ operation: "diff", format: "nope" }))).toBe(`${patch}\n\n[1 file; showing 1-1]`);
    // `stat: true` is the older spelling and still means `stat`, next to a null `format`.
    expect(RENDERERS.diff(bars, ctx({ operation: "diff", format: null, stat: true }))).toBe(
      " src/a.ts | 2 +-\n1 file changed, 1 insertion(+), 1 deletion(-)\n\n[1 file; showing 1-1]",
    );
  });

  it("object answers with the KIND, the SIZE, or the CONTENT — and says when there is none", () => {
    expect(RENDERERS.object("commit\n", ctx({ operation: "object", rev: "HEAD" }))).toBe("commit");
    expect(RENDERERS.object("1234\n", ctx({ operation: "object", rev: "HEAD:a.ts", mode: "size" }))).toBe("1234");
    // A mode is trimmed before it is compared: " pretty " is what a model sends.
    const file = Array.from({ length: 250 }, (_, i) => `line ${i + 1}`).join("\n");
    const pretty = RENDERERS.object(`${file}\n`, ctx({ operation: "object", rev: "HEAD:a.ts", mode: " pretty " }));
    expect(pretty).toContain("line 1\nline 2");
    expect(pretty).toContain("[lines 1-200 of 250 — ask line_end 201 for the rest]");
    // cat-file -p printed nothing: the object is not there, and silence would read as "empty".
    expect(RENDERERS.object("", ctx({ operation: "object", rev: "HEAD:nope.ts" }))).toBe(
      "[no object `HEAD:nope.ts` in this repository]",
    );
    // No mode at all is `type`, the question that costs one line.
    expect(RENDERERS.object("blob\n", ctx({ operation: "object", rev: "HEAD:a.ts" }))).toBe("blob");
  });

  it("remotes and config answer even when they have NOTHING to list", () => {
    // "no remotes" is a fact a model states out loud, so it must not be an empty string.
    expect(RENDERERS.remotes("", ctx({ operation: "remotes" }))).toContain("remote entries");
    expect(RENDERERS.remotes("origin\tgit@x:y.git (fetch)\n", ctx({ operation: "remotes" }))).toContain(
      "origin\tgit@x:y.git (fetch)",
    );
    expect(RENDERERS.config("user.name\nAda\0", ctx({ operation: "config", list: true }))).toContain("user.name=Ada");
    // The count and its UNIT: a `list` answer is many settings, and a footer reading "1 ;" would
    // be a page of an unnamed thing.
    expect(RENDERERS.config("user.name\nAda\0", ctx({ operation: "config", list: true }))).toContain(
      "[1 settings; showing 1-1]",
    );
    expect(RENDERERS.config("Ada\n", ctx({ operation: "config", get: "user.name" }))).toBe("Ada");
    // `git config <key>` exits 1 for an unset key: the answer, not a failure — and not "".
    expect(RENDERERS.config("", ctx({ operation: "config", get: "no.such.key" }))).toBe(
      "[not set in this repository's local config]",
    );
  });

  it("never renders a credential a repository keeps for itself", () => {
    // The renderer is the LAST place the text could be masked before it becomes the answer, and the
    // answer is what leaves the machine (provider + session store). Both halves are checked: the
    // secret is gone, and the fact around it — host, key, count — is still there to be read.
    const remotes = RENDERERS.remotes(
      "origin\thttps://ada:ghp_secret@example.com/org/repo.git (fetch)\n",
      ctx({ operation: "remotes" }),
    );
    expect(remotes).toContain("https://***@example.com/org/repo.git (fetch)");
    expect(remotes).not.toContain("ghp_secret");
    const settings = RENDERERS.config(
      "user.name\nAda\0http.https://example.com/.extraheader\nAUTHORIZATION: basic c2VjcmV0\0credential.helper\n!echo ghp_x\0",
      ctx({ operation: "config", list: true }),
    );
    expect(settings).toContain("user.name=Ada");
    expect(settings).toContain("http.https://example.com/.extraheader=[redacted]");
    expect(settings).toContain("credential.helper=[redacted]");
    // Three settings in, three counted: redacting must not change what the page says is there.
    expect(settings).toContain("[3 settings; showing 1-3]");
    expect(settings).not.toContain("c2VjcmV0");
    expect(settings).not.toContain("ghp_x");
    // A secret whose VALUE has a newline in it: the whole record is hidden, continuation included.
    // This is the case the line-shaped `--list` got wrong — the second line arrived as a bare line
    // and was published. Here the count is still 1, because it was one setting all along.
    const multiline = RENDERERS.config(
      "http.https://h/.extraheader\nauth: a\nLEAKPART\0user.name\nAda\0",
      ctx({ operation: "config", list: true }),
    );
    expect(multiline).toContain("http.https://h/.extraheader=[redacted]");
    expect(multiline).not.toContain("LEAKPART");
    expect(multiline).toContain("[2 settings; showing 1-2]");
    // A NON-secret value with a newline keeps its characters, escaped onto the record's own line: the
    // page arithmetic counts records, so a value that spilled would count as a setting it is not.
    const spilled = RENDERERS.config("harny.multi\na\nb\0", ctx({ operation: "config", list: true }));
    expect(spilled).toContain("harny.multi=a\\nb");
    expect(spilled).toContain("[1 settings; showing 1-1]");
    // A key with NO value is a setting (git means `true`): the shape is kept, and no `=` is invented.
    expect(RENDERERS.config("harny.bare\0", ctx({ operation: "config", list: true }))).toContain("harny.bare");
    expect(RENDERERS.config("harny.bare\0", ctx({ operation: "config", list: true }))).not.toContain("harny.bare=");
    // `get` on a secret key is redacted the same way, and does NOT become "not set".
    const one = RENDERERS.config("!echo ghp_x\n", ctx({ operation: "config", get: "credential.helper" }));
    expect(one).toBe("[redacted]");
    // Neither `list` nor `get`: the caller has no NAME to test, so the value is shown with its URLs
    // masked and NOT turned into a redaction — "I have no name" is not "this is a secret".
    expect(RENDERERS.config("remote.origin.url=https://a:b@h/x\n", ctx({ operation: "config" }))).toBe(
      "remote.origin.url=https://***@h/x",
    );
  });
});

/**
 * The pieces a renderer relies on, at the edges where the mutation table found nothing watching:
 * a Windows drive letter (which `path.isAbsolute` does NOT recognise on POSIX), a record with
 * fewer tokens than expected, and a patch that renames or copies instead of editing.
 */
describe("the edges of the parsers themselves", () => {
  it("refuses a WINDOWS absolute path even when the host is POSIX", () => {
    const toRepo = createToRepoPath(REPO, APP);
    // `path.isAbsolute("C:\\x")` is false on macOS/Linux, so the drive check is a separate rule
    // and not a duplicate: without it the path would be rebased INTO the workspace.
    expect(toRepo("C:\\Windows\\system32\\drivers\\etc\\hosts")).toBeUndefined();
    expect(toRepo("c:/x")).toBeUndefined();
    // The argument is WORKSPACE-relative, so the repository-relative answer is longer, never
    // shorter: `a.ts` here is `packages/app/a.ts` from the root.
    expect(toRepo("a.ts")).toBe("packages/app/a.ts");
  });

  it("a record with FEWER tokens than its kind promises contributes no path, not a crash", () => {
    // A truncated record is what a timeout mid-stream leaves behind. The XY code is still the
    // truth about the file; the path is simply not there to print.
    expect(formatStatus("1 .M N...\u0000", IDENTITY).entries).toEqual([".M "]);
  });

  it("a rename whose original record is MISSING still renders the new path", () => {
    // A `2` record has NINE fields before the path (mH, mI, mW, hH, hI, score): one short and
    // the path would be read as part of the score column.
    const raw = "2 R. N... 100644 100644 100644 aaa bbb R100 src/new.ts\u0000";
    expect(formatStatus(raw, IDENTITY).entries).toEqual(["R.  -> src/new.ts"]);
  });

  it("rewrites a rename/copy pair and a BINARY marker, and leaves their values alone", () => {
    const map = (p: string) => `pkgs/${p}`;
    const raw = [
      "diff --git a/old.ts b/new.ts",
      "similarity index 100%",
      "rename from old.ts",
      "rename to new.ts",
      "diff --git a/a.png b/b.png",
      "Binary files a/a.png and b/b.png differ",
      "diff --git a/x.ts b/y.ts",
      "copy from x.ts",
      "copy to y.ts",
    ].join("\n");
    expect(rebasePatch(raw, map)).toBe(
      [
        "diff --git a/pkgs/old.ts b/pkgs/new.ts",
        "similarity index 100%",
        "rename from pkgs/old.ts",
        "rename to pkgs/new.ts",
        "diff --git a/pkgs/a.png b/pkgs/b.png",
        "Binary files a/pkgs/a.png and b/pkgs/b.png differ",
        "diff --git a/pkgs/x.ts b/pkgs/y.ts",
        "copy from pkgs/x.ts",
        "copy to pkgs/y.ts",
      ].join("\n"),
    );
  });

  it("strips the trailing newline git appends to a grep CONTENT line", () => {
    // `-z` terminates the TEXT with a newline of its own; keeping it would split one match
    // across two lines of the rendered list, and the line count of the page would be wrong.
    const raw = "HEAD:a.ts\u00001\u0000first\nHEAD:a.ts\u00002\u0000second\n";
    const { text, total } = formatGrep(raw, IDENTITY, "HEAD");
    expect(text).toBe("a.ts:1:first\na.ts:2:second");
    expect(total).toBe(2);
  });
});

/**
 * The branches the page-sized tests above walked PAST: a default nobody exercises, a page nobody
 * fills, a listing line without a TAB. The mutation table reported them as holes — which is what
 * a hole is for, and what makes this file a specification rather than a smoke test.
 */
describe("the defaults and edges a page-sized test never reaches", () => {
  const ctx = (args: Record<string, unknown> = {}, offset = 0, limit = 200) => ({
    map: IDENTITY,
    args: { operation: "log", ...args },
    offset,
    limit,
    toplevel: REPO,
    workspace: REPO,
    code: 0,
  });

  it("maps the workspace root ITSELF to `.`, not to an empty string", () => {
    // Only a path that lands exactly ON the base reaches this branch — and an empty string reads
    // as "no path at all" to every file tool, while `.` is the directory being talked about.
    expect(createPathMapper(REPO, APP)("packages/app")).toBe(".");
  });

  it("reads a listing line with NO tab as a bare path", () => {
    // `ls-tree -l` separates its metadata with a TAB; a line without one is the whole path, not an
    // empty metadata column followed by a path missing its first character.
    expect(formatFileList("src/a.ts\n", IDENTITY, false)).toEqual({ text: "src/a.ts", total: 1 });
  });

  it("assumes HEAD in formatGrep when no revision is named", () => {
    // The renderer always passes one; the default is the contract for any other caller, and it
    // has to be the revision git actually searched or the prefix stays glued to the path.
    expect(formatGrep("HEAD:src/a.ts\u000012\u0000x\n\u0000", IDENTITY).text).toBe("src/a.ts:12:x");
  });

  it("drops a blank line from a numstat and passes an unparseable one through unchanged", () => {
    // git's output ends with a newline (counting it would add a file that is not there), and a
    // line without three columns cannot be rebuilt: inventing `undefined` fields would hand back
    // a path no tool can open, so it is left exactly as git wrote it. A line of SPACES is not a
    // file either: `.trim()`, not `.length`, is what drops it.
    expect(formatNumstat("1\t2\tsrc/a.ts\n\n", IDENTITY)).toEqual({ text: "1\t2\tsrc/a.ts", total: 1 });
    expect(formatNumstat("1\t2\tsrc/a.ts\n   \n", IDENTITY)).toEqual({ text: "1\t2\tsrc/a.ts", total: 1 });
    expect(formatNumstat("garbage\n", IDENTITY)).toEqual({ text: "garbage", total: 1 });
  });

  it("rewrites a patch FRAGMENT that begins with `---`/`+++`, with no `diff --git` above it", () => {
    // A hand-pasted diff starts at the first `---`: the hunk state must begin OUTSIDE a hunk, or
    // the two header lines are taken for patch body and left pointing at the wrong tree.
    const map = (p: string) => `pkgs/${p}`;
    const raw = ["--- a/x.ts", "+++ b/x.ts", "@@ -1 +1 @@", "-a", "+b"].join("\n");
    expect(rebasePatch(raw, map)).toBe(["--- a/pkgs/x.ts", "+++ b/pkgs/x.ts", "@@ -1 +1 @@", "-a", "+b"].join("\n"));
  });

  it("leaves a BODY line that reads like a header alone, and resumes mapping after the hunk", () => {
    // A removed line `-- a/inner.ts` arrives as `--- a/inner.ts` — indistinguishable from a header
    // by shape alone. Only the hunk boundary tells them apart, and rewriting the body would
    // corrupt the very diff the model is invited to reason about.
    const map = (p: string) => `pkgs/${p}`;
    const raw = [
      "diff --git a/x.ts b/x.ts",
      "@@ -1,2 +1,2 @@",
      "--- a/inner.ts",
      "+++ b/inner.ts",
      "diff --git a/y.ts b/y.ts",
      "--- a/y.ts",
    ].join("\n");
    expect(rebasePatch(raw, map)).toBe(
      [
        "diff --git a/pkgs/x.ts b/pkgs/x.ts",
        "@@ -1,2 +1,2 @@",
        "--- a/inner.ts",
        "+++ b/inner.ts",
        "diff --git a/pkgs/y.ts b/pkgs/y.ts",
        "--- a/pkgs/y.ts",
      ].join("\n"),
    );
  });

  it("answers an offset past the end with a footer naming the LAST page, standing alone", () => {
    // The page is empty, so there is no text to hang the note under — and "no paths" would be a
    // lie about a list whose only problem is the offset.
    const out = RENDERERS.files("src/a.ts\nsrc/b.ts\n", ctx({ operation: "files" }, 999));
    expect(out).toBe("[2 paths; offset 999 is past the end — use offset 0 for the last page]");
  });

  it("puts each changed entry on ITS OWN line, in a `status` and in an `info` alike", () => {
    // `info` is `status` plus where the root is; a join without a separator fuses every entry
    // into one unreadable path and the footer still says "2".
    const raw = "# branch.head main\u0000? a.ts\u0000? b.ts\u0000";
    expect(RENDERERS.info(raw, ctx({ operation: "info" }))).toBe(
      `repository root: ${REPO}\nbranch: main\n?? a.ts\n?? b.ts\n\n[2 changed entries; showing 1-2]`,
    );
  });

  it("counts LINES, not the newline git ends every output with", () => {
    // A trailing newline is not a ref: counting it makes the footer disagree with the page it
    // describes ("showing 1-3" over two lines), and fusing the lines loses one. A line of SPACES
    // is not a ref either. The header line is not one: the count is about refs, and the page says
    // `showing 1-2` over a page that carries it.
    const header = "name (* = checked out)\tcommit\tupstream\tahead/behind";
    const a = "a".repeat(40);
    const b = "b".repeat(40);
    // `name\t HEAD-marker \t commit \t upstream \t track` — what `for-each-ref` prints.
    const raw = `main\t*\t${a}\torigin/main\t[+1 -2]\nsupport/x\t\t${b}\t\t\n`;
    expect(RENDERERS.branches(raw, ctx({ operation: "branches" }))).toBe(
      `${header}\n* main\t${a.slice(0, 7)}\torigin/main\t[+1 -2]\nsupport/x\t${b.slice(0, 7)}\n\n[2 refs; showing 1-2]`,
    );
    expect(RENDERERS.branches(`main\t*\t${a}\torigin/main\t\n   \n`, ctx({ operation: "branches" }))).toBe(
      `${header}\n* main\t${a.slice(0, 7)}\torigin/main\n\n[1 ref; showing 1-1]`,
    );
  });

  it("treats an EMPTY rev in grep as absent, because git searched HEAD", () => {
    // A form cleared back to "" is not a revision named "": the prefix to strip is still HEAD.
    const raw = "HEAD:a.ts\u00001\u0000x\n\u0000";
    expect(RENDERERS.grep(raw, ctx({ operation: "grep", rev: "" }))).toBe("a.ts:1:x\n\n[1 match; showing 1-1]");
  });
});

/**
 * `--stat` is the one format the tool re-parses LINE BY LINE, against output that is drawn for a
 * terminal: a summary indented by git itself, bars of any length, `Bin` for a binary, and a name
 * column git abbreviates with `.../`. Every tolerance below is a decision about what counts as a
 * file row — and each one, dropped, either swallows a commit subject as a file or prints a path no
 * tool can open.
 */
describe("formatStat — one `--stat` row, column by column", () => {
  const map = (p: string) => `pkgs/${p}`;

  it("reads the summary through the indentation git puts there, at any width of count", () => {
    // ` 5 files changed` arrives with a leading space, and a repository big enough to matter
    // reaches TWO digits: a pattern that expects one digit stops recognising its own summary.
    const { rows, summary } = formatStat(" 12 files changed, 30 insertions(+), 4 deletions(-)\n", map);
    expect(rows).toEqual([]);
    expect(summary).toBe("12 files changed, 30 insertions(+), 4 deletions(-)");
  });

  it("does NOT take a file NAMED `12 files changed` for the summary", () => {
    // The pattern is anchored on purpose: a path is free to contain the words, and reading it as
    // the total drops the file from the page and reports a count that describes nothing.
    const { rows, summary } = formatStat(" docs/12 files changed.txt | 3 +++\n", map);
    expect(summary).toBe("");
    expect(rows).toEqual([" pkgs/docs/12 files changed.txt | 3 +++"]);
  });

  it("accepts bars at any length, `Bin`, and pads of TWO spaces", () => {
    // The shapes a graph really takes: signs of any count (a bar of one and a bar of twelve are
    // the same KIND), `Bin 0 -> 42 bytes` for a binary, and the extra space the renderer pads the
    // column with. A pattern tight enough to take only the common case stops rewriting the rest,
    // and an unmapped path is one no file tool can open.
    const raw = [
      "src/a.ts | 5 +++--",
      "img/logo.png | Bin 0 -> 42 bytes",
      "src/c.ts |  4 ++++",
      "src/d.ts | 12 +++++++++++-",
    ].join("\n");
    expect(formatStat(raw, map).rows).toEqual([
      " pkgs/src/a.ts | 5 +++--",
      " pkgs/img/logo.png | Bin 0 -> 42 bytes",
      " pkgs/src/c.ts |  4 ++++",
      " pkgs/src/d.ts | 12 +++++++++++-",
    ]);
  });

  it("leaves a line alone whose tail after ` | ` is NOT a graph", () => {
    // A commit subject of the shape `feat: a | b`, and a row with junk after the bars: neither
    // describes a file, and rewriting the name of one would invent a path out of a sentence.
    expect(formatStat("feat: a | b\n", map).rows).toEqual(["feat: a | b"]);
    expect(formatStat(" src/a.ts | 5 +++ oops\n", map).rows).toEqual([" src/a.ts | 5 +++ oops"]);
    expect(formatStat(" src/a.ts | 5 +++ oops\n", map).summary).toBe("");
  });

  it("splits on the LAST separator, because a path may carry one of its own", () => {
    // `a | b.ts` is a legal filename. Splitting on the FIRST ` | ` would take the rest of the name
    // for the graph and print half a path.
    expect(formatStat(" docs/a | b.ts | 2 ++\n", map).rows).toEqual([" pkgs/docs/a | b.ts | 2 ++"]);
  });

  it("passes an ABBREVIATED name through and maps a whole one", () => {
    // git shortens a long path to `.../name.cs`, which no file tool can open: mapping it would
    // prepend the workspace to an ellipsis and turn a visible abbreviation into a wrong path.
    const raw = [".../deep/name.cs | 7 +++", "docs/.../odd.ts | 2 ++", "docs/whole.ts | 1 +"].join("\n");
    expect(formatStat(raw, map).rows).toEqual([
      " .../deep/name.cs | 7 +++",
      " docs/.../odd.ts | 2 ++",
      " pkgs/docs/whole.ts | 1 +",
    ]);
  });

  it("keeps only the LAST summary, which is the one that closes the change", () => {
    // In a `log` every commit closes with its own total; the tail of the page is the total of the
    // whole answer, and a per-commit one left in its place would be read as that.
    const raw = [
      "a.ts | 1 +",
      " 1 file changed, 1 insertion(+)",
      "b.ts | 2 ++",
      " 2 files changed, 2 insertions(+)",
    ].join("\n");
    expect(formatStat(raw, map).summary).toBe("2 files changed, 2 insertions(+)");
  });

  it("reads the summary through ANY indentation git puts there", () => {
    // The column git indents by is not one space at every width: `--stat` widens its number
    // column for a big change, and a pattern that expects exactly one space stops recognising
    // the total of the page — which then reads as a line of changes that never existed.
    expect(formatStat("  3 files changed, 1 insertion(+)\n", map).summary).toBe("3 files changed, 1 insertion(+)");
  });

  it("takes the graph from its FIRST character, not from wherever a count appears", () => {
    // ` | x 5 +++` is not a graph: a row whose tail merely ENDS with a bar count is a subject or a
    // decoration, and mapping its name would rewrite a line git did not draw as a file.
    expect(formatStat(" a.ts | x 5 +++\n", map).rows).toEqual([" a.ts | x 5 +++"]);
  });

  it("drops the blank lines git leaves between sections", () => {
    expect(formatStat("\n a.ts | 1 +\n\n", map).rows).toEqual([" pkgs/a.ts | 1 +"]);
  });

  it("drops a line of SPACES, which is what the trim is for and a length check is not", () => {
    // git right-aligns its columns and a section can end in padding: a run of spaces is not a
    // line, and printing it would put an empty row in the page.
    expect(formatStat(" a.ts | 1 +\n   \n", map).rows).toEqual([" pkgs/a.ts | 1 +"]);
  });
});

/**
 * The budget is the contract of the last line of every answer.
 *
 * A page built to the full cap pushes its own footer past the cap, and the truncation that follows
 * cuts exactly the line that says how much there is — so the page shrinks until the footer fits,
 * and it never shrinks below ONE row (an empty page with a footer is not a page).
 */
describe("the output budget — a page shrinks, the footer never does", () => {
  const ctx = (maxChars: number, args: Record<string, unknown> = {}) => ({
    map: IDENTITY,
    args: { operation: "log", ...args },
    offset: 0,
    limit: 200,
    toplevel: REPO,
    workspace: REPO,
    code: 0,
    maxChars,
  });
  const commits = Array.from({ length: 30 }, (_, i) => `aaaaaa${i}\t2026-01-01\tAda\tfeat: ${i}`).join("\n");

  it("gives up rows, not the footer, when the page does not fit", () => {
    const wide = RENDERERS.log(commits, ctx(Number.POSITIVE_INFINITY));
    const tight = RENDERERS.log(commits, ctx(300));
    expect(tight.length).toBeLessThan(wide.length);
    // A page that IS the history neither says `at least` nor invites a next page: a hint appended
    // to the end of the list sends the reader to look for a file that does not exist.
    expect(wide.endsWith("[30 commits; showing 1-30]")).toBe(true);
    // The footer survived, and it still says the history continues: a page cut for ROOM must not
    // claim to be the end of it.
    expect(tight).toMatch(/\[at least \d+ commits; showing 1-\d+ — use offset \d+ for the next page\]$/);
  });

  it("stops shrinking at ONE row, and says so even when nothing fits", () => {
    // Two failure modes sit on either side: `>= 1` runs the loop one row further and prints an
    // empty page; a loop that never runs prints a page longer than the cap with no warning.
    const tiny = RENDERERS.log(commits, ctx(1));
    const [first] = tiny.split("\n");
    expect(first).toBe("aaaaaa0\t2026-01-01\tAda\tfeat: 0");
    expect(tiny).toContain("[at least 2 commits; showing 1-1 — use offset 1 for the next page]");
  });

  it("shrinks a blob REGION the same way, keeping the lines it kept", () => {
    const blob = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join("\n");
    const tight = RENDERERS.show(blob, ctx(60, { operation: "show", path: "a.ts" }));
    expect(tight).toContain("[lines 1-");
    // The footer names the range it really printed, not the one it meant to print.
    const printed = tight.split("\n\n[")[0].split("\n");
    expect(tight).toContain(`[lines 1-${printed.length} of 40`);
    expect(printed[0]).toBe("line 1");
  });

  it("reads a format back with the same tolerance the argv builder uses", () => {
    // `format: "  stat  "` is the same request as `"stat"`: the value is trimmed where the argv is
    // built, so a renderer that reads it raw would build a stat page and render a patch.
    const stat = [" a.ts | 1 +", " 1 file changed, 1 insertion(+)"].join("\n");
    expect(RENDERERS.diff(stat, ctx(Number.POSITIVE_INFINITY, { operation: "diff", format: "  stat  " }))).toBe(
      " a.ts | 1 +\n1 file changed, 1 insertion(+)\n\n[1 file; showing 1-1]",
    );
  });
});

/** The bordo of the ref and status tables: cells that are not there. */
describe("a table row whose LAST cells are missing", () => {
  it("prints a ref with no commit column as a name, not as a truncated id", () => {
    // `for-each-ref` prints empty fields rather than dropping them, but a name-only line is what a
    // hand-fed stream looks like: the fallback cell decides whether the row reads `lonely` or
    // `lonely\tStryker`.
    expect(formatBranches("lonely\n")).toEqual({
      header: "name (* = checked out)\tcommit\tupstream\tahead/behind",
      text: "lonely",
    });
  });

  it("reads the oid header at the one width the rest of the tool prints", () => {
    // `HEAD: <7 chars>` is what a reader compares with `log`; the full 40 would not match anything
    // the tool prints, and a detached head is NAMED rather than shown as the word `(detached)`.
    const raw = "# branch.oid 0123456789abcdef0123\u0000# branch.head (detached)\u0000? a.ts\u0000";
    expect(formatStatus(raw, IDENTITY)).toEqual({
      headers: ["HEAD: 0123456", "HEAD: detached (no branch)"],
      entries: ["?? a.ts"],
    });
  });
});

/** The tails a page has to survive: blank lines, an empty answer, a nameless row. */
describe("the edges of a page", () => {
  const ctx = (args: Record<string, unknown> = {}, maxChars?: number) => ({
    map: IDENTITY,
    args: { operation: "diff", ...args },
    offset: 0,
    limit: 200,
    toplevel: REPO,
    workspace: REPO,
    code: 0,
    maxChars,
  });

  it("drops the blank lines at the end of a patch instead of hanging the footer under them", () => {
    // git ends a patch with `\n`, and a `--stat` block with one, and the renderer pads: the footer
    // must sit under the last line of the content, not under a run of empty ones.
    const raw = "diff --git a/a.ts b/a.ts\n@@ -1 +1 @@\n-a\n+b\n\n\n";
    expect(RENDERERS.diff(raw, ctx())).toBe("diff --git a/a.ts b/a.ts\n@@ -1 +1 @@\n-a\n+b\n\n[1 file; showing 1-1]");
  });

  it("keeps no line of SPACES in the commit header above a patch", () => {
    // The header block is everything before the first `diff --git`, and git pads there too. A line
    // of spaces is not a header: printed, it is an empty line between the commit and its diff.
    const raw = "abc1234\t2026-01-01\tAda\tfeat: x\n   \ndiff --git a/a.ts b/a.ts\n@@ -1 +1 @@\n-a\n+b\n";
    expect(RENDERERS.show(raw, ctx({ operation: "show" }, Number.POSITIVE_INFINITY))).toBe(
      "abc1234\t2026-01-01\tAda\tfeat: x\ndiff --git a/a.ts b/a.ts\n@@ -1 +1 @@\n-a\n+b\n\n[1 file; showing 1-1]",
    );
  });

  it("says `no changes` in every format, not an empty page with a footer", () => {
    // A clean tree answers `git diff` with nothing at all. `no changes` is the answer; a footer
    // over an empty page (`[0 files; showing 1-0]`) describes a page that does not exist.
    for (const format of ["patch", "stat", "numstat", "name-only", "name-status", "file-list"]) {
      expect(RENDERERS.diff("", ctx({ format }))).toBe("no changes");
    }
    expect(RENDERERS.show("", ctx({ operation: "show" }))).toBe("no changes");
  });

  it("keeps a `--stat` row whose name column is where the separator is", () => {
    // ` | 5 +++` is a malformed row (`cut` is 0, the name is empty). Rewriting it would produce a
    // path out of nothing, so it is left exactly as git drew it.
    expect(formatStat(" | 5 +++\n", (p) => `pkgs/${p}`).rows).toEqual([" pkgs/ | 5 +++"]);
    expect(formatStat("| 5 +++\n", (p) => `pkgs/${p}`).rows).toEqual(["| 5 +++"]);
  });

  it("keeps a page inside the budget the header has already spent", () => {
    // The head lines (`HEAD: abc1234`) are printed above the page and are part of the answer: a
    // budget computed as if they were free overshoots by exactly their length.
    const raw = `# branch.oid 0123456789abcdef\u0000${Array.from({ length: 30 }, (_, i) => `? src/file${i}.ts\u0000`).join("")}`;
    const out = RENDERERS.status(raw, ctx({ operation: "status" }, 100));
    expect(out).toBe(
      "HEAD: 0123456\n?? src/file0.ts\n\n[30 changed entries; showing 1-1 — use offset 1 for the next page]",
    );
    for (const maxChars of [100, 113, 140]) {
      expect(RENDERERS.status(raw, ctx({ operation: "status" }, maxChars)).length).toBeLessThanOrEqual(maxChars);
    }
  });
});
