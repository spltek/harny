import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nodeFileSystem } from "../tools/file-system";
import { defaultInstructionRoots } from "./roots";
import { InstructionsRegistry } from "./registry";
import { formatInstructionsSection } from "./section";

/**
 * The unit tests use a memfs; this one uses the REAL disk and the REAL walker, because that seam is
 * where the design can fail quietly: the discovery relies on `walkFiles` honouring `.gitignore` and
 * skipping `node_modules`, and nothing but a real tree proves it.
 */
describe("InstructionsRegistry on a real tree", () => {
  let root = "";
  const fs = nodeFileSystem;
  const write = (rel: string, text: string): void => {
    const path = join(root, rel);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, text, "utf-8");
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "harny-instructions-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("injects the repo file and LISTS sub-folder ones, skipping node_modules and .gitignored dirs", () => {
    const home = join(root, "home");
    const repo = join(root, "repo");
    write("home/.harny/AGENTS.md", "user: be brief\n");
    write("repo/AGENTS.md", "project: use tabs\n");
    write("repo/packages/app/AGENTS.md", "app rules\n");
    write("repo/.gitignore", "dist\n");
    write("repo/dist/AGENTS.md", "generated, must not be listed\n");
    write("repo/node_modules/dep/AGENTS.md", "vendored, must not be listed\n");

    const registry = new InstructionsRegistry(fs, () => defaultInstructionRoots(repo, home));
    const snapshot = registry.snapshot();
    const section = formatInstructionsSection(snapshot);

    expect(snapshot.files.map((f) => f.scope)).toEqual(["user", "project"]);
    expect(snapshot.files.map((f) => f.text)).toEqual(["user: be brief", "project: use tabs"]);
    expect(snapshot.nested.map((n) => n.rel)).toEqual(["packages/app/AGENTS.md"]);
    expect(section).toContain("- packages/app/AGENTS.md");
    expect(section).not.toContain("generated, must not be listed");
    expect(section).not.toContain("vendored, must not be listed");
    expect(snapshot.issues).toEqual([]);
  });

  it("deleting the file on disk takes its rules out of the next turn (real stats, real cache)", () => {
    const home = join(root, "home");
    const repo = join(root, "repo");
    write("repo/AGENTS.md", "project: use tabs\n");
    const registry = new InstructionsRegistry(fs, () => defaultInstructionRoots(repo, home));
    expect(formatInstructionsSection(registry.snapshot())).toContain("use tabs");

    rmSync(join(repo, "AGENTS.md"));
    const after = registry.snapshot();
    expect(after.files).toEqual([]);
    expect(formatInstructionsSection(after)).toBe("");
  });

  it("refuses an oversized file on the real disk, and says so", () => {
    const home = join(root, "home");
    const repo = join(root, "repo");
    write("repo/AGENTS.md", "x".repeat(40 * 1024));
    const registry = new InstructionsRegistry(fs, () => defaultInstructionRoots(repo, home));
    const snapshot = registry.snapshot();
    expect(snapshot.files).toEqual([]);
    expect(snapshot.issues).toMatchObject([{ reason: "too-large", scope: "project" }]);
  });

  it("reads THIS repo's own AGENTS.md, if it has one, within the cap", () => {
    const here = process.cwd();
    if (!fs.exists(join(here, "AGENTS.md"))) return;
    const registry = new InstructionsRegistry(fs, () => defaultInstructionRoots(here, join(root, "home")));
    const snapshot = registry.snapshot();
    expect(snapshot.files.map((f) => f.scope)).toEqual(["project"]);
    expect(snapshot.issues).toEqual([]);
    expect(snapshot.files[0]!.text.length).toBeGreaterThan(0);
  });
});

/**
 * The NAME of the file, decided by the volume this test actually runs on.
 *
 * The memfs can be TOLD to ignore case; only a real disk can prove the code does not care which
 * kind it is. So the verdict below is frozen and the volume's own answer is what moves: on APFS (as
 * macOS ships it) `exists("AGENTS.md")` is TRUE for a file called `agents.md`, on a Linux runner it
 * is false — and the rules still load, or still do not, in exactly the same way on both.
 */
describe("the instruction file name on a real volume", () => {
  let root = "";
  const fs = nodeFileSystem;
  const write = (rel: string, text: string): void => {
    const path = join(root, rel);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, text, "utf-8");
  };
  /** Does THIS volume tell `NOTES.MD` from `notes.md`? It decides only what the assertions expect. */
  const caseSensitive = (dir: string): boolean => {
    const probe = join(dir, "case-probe.md");
    mkdirSync(dir, { recursive: true });
    writeFileSync(probe, "x");
    try {
      return !existsSync(join(dir, "CASE-PROBE.MD"));
    } finally {
      rmSync(probe, { force: true });
    }
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "harny-instructions-case-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("`agents.md` feeds NOTHING to the prompt on any volume, and says so", () => {
    const home = join(root, "home");
    const repo = join(root, "repo");
    write("repo/agents.md", "project: use tabs\n");

    const registry = new InstructionsRegistry(fs, () => defaultInstructionRoots(repo, home));
    const snapshot = registry.snapshot();

    expect(snapshot.files).toEqual([]);
    expect(formatInstructionsSection(snapshot)).toBe("");
    expect(snapshot.issues).toMatchObject([
      { reason: "case-mismatch", scope: "project", path: join(repo, "agents.md"), size: 18 },
    ]);
    // The asymmetry itself, pinned: the LOOKUP's answer is the volume's business…
    expect(fs.exists(join(repo, "AGENTS.md"))).toBe(!caseSensitive(repo));
    // …and the verdict is not.
  });

  it("renaming it to the exact name loads it on the NEXT turn (real stats, real cache)", () => {
    const home = join(root, "home");
    const repo = join(root, "repo");
    write("repo/agents.md", "project: use tabs\n");
    const registry = new InstructionsRegistry(fs, () => defaultInstructionRoots(repo, home));
    expect(formatInstructionsSection(registry.snapshot())).toBe("");

    renameSync(join(repo, "agents.md"), join(repo, "AGENTS.md"));
    const after = registry.snapshot();
    expect(after.files.map((f) => f.text)).toEqual(["project: use tabs"]);
    expect(after.issues).toEqual([]);
    expect(formatInstructionsSection(after)).toContain("use tabs");
  });

  it("a SYMLINKED AGENTS.md still loads: the entry name is what counts, not where it points", () => {
    // The reason `realpath` was rejected as the arbiter: it resolves the link, so this perfectly
    // ordinary setup would have been reported as a case mismatch and dropped.
    const home = join(root, "home");
    const repo = join(root, "repo");
    write("repo/shared/rules.md", "project: use spaces\n");
    // An ABSOLUTE target with an explicit `"file"` type: on Windows the type is not optional (a
    // relative target is stat'ed against the process's cwd, not the link's), and the privilege to
    // create one is the runner's business, not this test's.
    symlinkSync(join(repo, "shared", "rules.md"), join(repo, "AGENTS.md"), "file");

    const snapshot = new InstructionsRegistry(fs, () => defaultInstructionRoots(repo, home)).snapshot();
    expect(snapshot.files.map((f) => [f.scope, f.text])).toEqual([["project", "project: use spaces"]]);
    expect(snapshot.issues).toEqual([]);
  });
});
