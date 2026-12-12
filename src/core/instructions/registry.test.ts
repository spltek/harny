import { describe, expect, it, vi } from "vitest";
import type { FileSystem } from "../tools/file-system";
import type { InstructionRoot } from "./roots";
import { InstructionsRegistry } from "./registry";
import { formatInstructionsSection } from "./section";
import { ignoreCase, memFs } from "./test-support";

/**
 * `node:path` is POSIX in this file's module graph, on EVERY operating system — see the same mock
 * and the full reasoning in `loader.test.ts`. The fake store is keyed `/repo/...`, and on Windows
 * the host's `join` hands out `\repo\...`; `win32.test.ts` pins that shape separately.
 */
vi.mock("node:path", async () => {
  const actual = await vi.importActual<typeof import("node:path")>("node:path");
  return { ...actual.posix, default: actual.posix };
});

const USER_FILE = "/home/u/.harny/AGENTS.md";
const REPO_FILE = "/repo/AGENTS.md";

/** Counts content reads: the point of the cache is that a turn costs NONE. */
function counting(fs: FileSystem): { fs: FileSystem; reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    fs: {
      ...fs,
      readText: (p: string) => {
        reads.push(p);
        return fs.readText(p);
      },
    },
  };
}

function registry(fs: FileSystem, roots: InstructionRoot[], now = () => 0) {
  return new InstructionsRegistry(fs, () => roots, { now });
}

const ROOTS: InstructionRoot[] = [
  { path: USER_FILE, scope: "user" },
  { path: REPO_FILE, scope: "project" },
];

describe("InstructionsRegistry.snapshot", () => {
  it("returns both files, broadest first, with their scopes", () => {
    const fs = memFs();
    fs.writeText(USER_FILE, "be brief");
    fs.writeText(REPO_FILE, "use tabs");
    const snap = registry(fs, ROOTS).snapshot();
    expect(snap.files.map((f) => [f.scope, f.text])).toEqual([
      ["user", "be brief"],
      ["project", "use tabs"],
    ]);
    expect(snap.issues).toEqual([]);
  });

  it("READS NOTHING on a second turn when nothing changed (this runs on every request)", () => {
    const raw = memFs();
    raw.writeText(REPO_FILE, "use tabs");
    const { fs, reads } = counting(raw);
    const reg = registry(fs, ROOTS);
    reg.snapshot();
    const afterFirst = reads.length;
    reg.snapshot();
    reg.snapshot();
    expect(reads.length).toBe(afterFirst);
    expect(afterFirst).toBe(1);
  });

  it("re-reads when the file CHANGES (size:mtime is the key)", () => {
    const raw = memFs();
    raw.writeText(REPO_FILE, "use tabs");
    const { fs, reads } = counting(raw);
    const reg = registry(fs, ROOTS);
    expect(reg.snapshot().files[0]!.text).toBe("use tabs");
    raw.writeText(REPO_FILE, "use spaces");
    expect(reg.snapshot().files[0]!.text).toBe("use spaces");
    expect(reads.length).toBe(2);
  });

  it("DROPS a deleted file: a cache that outlived the file would keep steering the model", () => {
    const fs = memFs();
    fs.writeText(USER_FILE, "be brief");
    fs.writeText(REPO_FILE, "use tabs");
    const reg = registry(fs, ROOTS);
    expect(reg.snapshot().files).toHaveLength(2);
    fs.delete(REPO_FILE);
    const snap = reg.snapshot();
    expect(snap.files.map((f) => f.path)).toEqual([USER_FILE]);
    expect(reg.snapshot().files).toHaveLength(1);
  });

  it("emptying the file removes its section too (empty is 'as if it were not there')", () => {
    const fs = memFs();
    fs.writeText(REPO_FILE, "use tabs");
    const reg = registry(fs, ROOTS);
    expect(formatInstructionsSection(reg.snapshot())).not.toBe("");
    fs.writeText(REPO_FILE, "  \n ");
    expect(formatInstructionsSection(reg.snapshot())).toBe("");
  });

  it("lists no nested catalog in Restricted Mode there is no project root to walk", () => {
    const fs = memFs();
    fs.writeText(USER_FILE, "be brief");
    fs.writeText("/repo/pkg/a/AGENTS.md", "a");
    const snap = registry(fs, [{ path: USER_FILE, scope: "user" }]).snapshot();
    expect(snap.nested).toEqual([]);
  });
});

describe("InstructionsRegistry nested catalog", () => {
  it("lists sub-folder files as paths (never bodies), root file excluded", () => {
    const fs = memFs();
    fs.writeText(REPO_FILE, "root rules");
    fs.writeText("/repo/pkg/a/AGENTS.md", "A RULES THAT MUST NOT BE INLINED");
    fs.writeText("/repo/docs/AGENTS.md", "docs rules");
    const snap = registry(fs, ROOTS).snapshot();
    expect(snap.nested.map((n) => n.rel)).toEqual(["docs/AGENTS.md", "pkg/a/AGENTS.md"]);
    // The whole point: a nested body is NOT copied into the prompt.
    expect(JSON.stringify(snap)).not.toContain("A RULES THAT MUST NOT BE INLINED");
  });

  it("does not list a nested file that says nothing, nor a refused one (but reports the refusal)", () => {
    const fs = memFs();
    fs.writeText("/repo/empty/AGENTS.md", "\n\n");
    fs.writeText("/repo/huge/AGENTS.md", "x");
    const big = {
      ...fs,
      size: (p: string) => (p === "/repo/huge/AGENTS.md" ? 40 * 1024 : fs.size(p)),
    };
    const snap = registry(big, ROOTS).snapshot();
    expect(snap.nested).toEqual([]);
    expect(snap.issues).toMatchObject([{ path: "/repo/huge/AGENTS.md", reason: "too-large" }]);
  });

  it("caps the catalog and counts the rest instead of silently truncating", () => {
    const fs = memFs();
    for (let i = 0; i < 5; i++) fs.writeText(`/repo/p${i}/AGENTS.md`, `# ${i}`);
    const reg = new InstructionsRegistry(fs, () => ROOTS, { maxNested: 2, now: () => 0 });
    const snap = reg.snapshot();
    expect(snap.nested).toHaveLength(2);
    expect(snap.hidden).toBe(3);
    expect(formatInstructionsSection(snap)).toContain("…and 3 more");
  });

  it("caches the WALK: a turn does not re-scan the tree", () => {
    const raw = memFs();
    for (let i = 0; i < 3; i++) raw.writeText(`/repo/p${i}/AGENTS.md`, "# r");
    let now = 0;
    const reg = new InstructionsRegistry(raw, () => ROOTS, { now: () => now, discoverTtlMs: 1000 });
    expect(reg.snapshot().nested).toHaveLength(3);
    raw.writeText("/repo/p9/AGENTS.md", "# new");
    now = 500;
    expect(reg.snapshot().nested).toHaveLength(3); // still cached
    now = 1500;
    expect(reg.snapshot().nested).toHaveLength(4); // TTL expired
  });
});

describe("InstructionsRegistry — the file NAME is part of the contract", () => {
  const NEAR = "/repo/agents.md";

  it("a repo whose rules file is `agents.md` feeds NOTHING to the prompt, and says so", () => {
    // On APFS (as macOS ships it) and NTFS the lookup finds it, on Linux it does not: the listing is
    // what makes the verdict identical everywhere. Silence is the failure this pins — the reader
    // would believe their rules are in the prompt.
    const fs = ignoreCase(memFs());
    fs.writeText(NEAR, "use tabs");
    const snapshot = registry(fs, ROOTS).snapshot();

    expect(snapshot.files).toEqual([]);
    expect(snapshot.issues).toEqual([
      expect.objectContaining({ reason: "case-mismatch", scope: "project", path: NEAR, size: 8 }),
    ]);
    // A refusal is not content: no heading, not one line about it in the system prompt.
    expect(formatInstructionsSection(snapshot)).toBe("");
  });

  it("renaming it to AGENTS.md loads it on the NEXT turn: the mismatch is not cached", () => {
    const fs = ignoreCase(memFs());
    fs.writeText(NEAR, "use tabs");
    const reg = registry(fs, ROOTS);
    expect(reg.snapshot().files).toEqual([]);

    fs.writeText(REPO_FILE, "use tabs");
    fs.delete(NEAR);
    const after = reg.snapshot();
    expect(after.files.map((f) => f.text)).toEqual(["use tabs"]);
    expect(after.issues).toEqual([]);
  });

  it("the warning repeats once per VERSION, not once per turn", () => {
    // Same `path:size:mtime` contract as "too large": a file edited into a new size must warn again,
    // an untouched file must not nag on every single turn.
    const fs = ignoreCase(memFs());
    fs.writeText(NEAR, "short");
    const reg = registry(fs, ROOTS);
    const key = () => reg.snapshot().issues[0]?.key;
    expect(key()).toBe("/repo/agents.md:5:1000");
    expect(key()).toBe("/repo/agents.md:5:1000");
    fs.writeText(NEAR, "longer");
    expect(key()).toBe("/repo/agents.md:6:1001");
  });

  it("a near-miss in the USER directory is refused too, and the repo file still loads", () => {
    // The user-level root is a directory of its own (`~/.harny`): one mismatch must not take the
    // other root down with it.
    const fs = ignoreCase(memFs());
    fs.writeText("/home/u/.harny/agents.md", "be brief");
    fs.writeText(REPO_FILE, "use tabs");
    const snapshot = registry(fs, ROOTS).snapshot();
    expect(snapshot.files.map((f) => [f.scope, f.text])).toEqual([["project", "use tabs"]]);
    expect(snapshot.issues).toEqual([
      expect.objectContaining({ reason: "case-mismatch", scope: "user", path: "/home/u/.harny/agents.md" }),
    ]);
  });
});

describe("InstructionsRegistry — the near-miss race", () => {
  it("a near-miss that VANISHES between the listing and the stat is absent, not an empty issue", () => {
    // readdir said `agents.md`, then a save-with-rename swapped it away: there is nothing left to
    // report (and nothing to point the reader at), so the snapshot must stay clean rather than
    // carry an issue with no file.
    const fs = memFs();
    const ghost: FileSystem = { ...fs, list: (dir: string) => (dir === "/repo" ? ["agents.md"] : fs.list(dir)) };
    const snapshot = registry(ghost, ROOTS).snapshot();
    expect(snapshot.issues).toEqual([]);
    expect(snapshot.files).toEqual([]);
  });
});
