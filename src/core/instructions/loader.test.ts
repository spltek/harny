import { describe, expect, it, vi } from "vitest";
import type { FileSystem } from "../tools/file-system";
import { defaultInstructionRoots } from "./roots";
import {
  INSTRUCTIONS_MAX_BYTES,
  instructionIssue,
  instructionStamp,
  readInstruction,
  resolveInstructionFile,
} from "./loader";
import { formatInstructionsSection } from "./section";
import type { InstructionsSnapshot } from "./registry";
import { ignoreCase, memFs } from "./test-support";

/**
 * `node:path` is POSIX in this file's module graph, on EVERY operating system.
 *
 * The store these tests drive is a POSIX-shaped fake (`/repo/AGENTS.md`), while the module under
 * test builds every path with the host's `join` — so on Windows the two disagreed: `join` produced
 * `\repo\AGENTS.md`, the fake found nothing, and the assertions compared `/` literals with `\`
 * paths. Green on macOS and Ubuntu, red on the one runner that could see it. Pinning the dialect
 * here makes the literals honest everywhere; the WINDOWS shape is not left to whichever machine
 * happens to run the suite — `win32.test.ts` mocks `path.win32` and pins it on all three.
 */
vi.mock("node:path", async () => {
  const actual = await vi.importActual<typeof import("node:path")>("node:path");
  return { ...actual.posix, default: actual.posix };
});

const HOME = "/home/u";
const REPO = "/repo";

describe("defaultInstructionRoots", () => {
  it("reads the user file then the project file: broadest first IS the precedence", () => {
    expect(defaultInstructionRoots(REPO, HOME)).toEqual([
      { path: "/home/u/.harny/AGENTS.md", scope: "user" },
      { path: "/repo/AGENTS.md", scope: "project" },
    ]);
  });

  it("drops the project file in Restricted Mode (cwd undefined = untrusted, not 'no default')", () => {
    expect(defaultInstructionRoots(undefined, HOME)).toEqual([{ path: "/home/u/.harny/AGENTS.md", scope: "user" }]);
  });
});

describe("readInstruction", () => {
  const fs = memFs();

  it("is ABSENT (not an issue) when there is no file: a missing file is not a problem", () => {
    expect(readInstruction(fs, "/repo/AGENTS.md", "project")).toEqual({ kind: "absent" });
  });

  it("loads a file, trimming it and reporting the bytes on DISK", () => {
    fs.writeText("/repo/AGENTS.md", "\n  # Rules\nUse tabs.\n\n");
    const r = readInstruction(fs, "/repo/AGENTS.md", "project");
    expect(r).toEqual({
      kind: "loaded",
      file: { path: "/repo/AGENTS.md", scope: "project", text: "# Rules\nUse tabs.", bytes: 22 },
    });
  });

  it("strips a BOM before deciding emptiness (a BOM-only file is EMPTY, not invisible content)", () => {
    fs.writeText("/repo/AGENTS.md", "\uFEFF");
    expect(readInstruction(fs, "/repo/AGENTS.md", "project")).toEqual({ kind: "empty" });
    fs.writeText("/repo/AGENTS.md", "\uFEFF# Tabs");
    expect(readInstruction(fs, "/repo/AGENTS.md", "project")).toMatchObject({
      kind: "loaded",
      file: { text: "# Tabs" },
    });
  });

  it("treats whitespace as EMPTY: silent, no heading, no prompt line", () => {
    fs.writeText("/repo/AGENTS.md", "   \n\t\n  ");
    expect(readInstruction(fs, "/repo/AGENTS.md", "project")).toEqual({ kind: "empty" });
  });

  it("refuses an oversized file WITHOUT reading it, and says how big it is", () => {
    const path = "/repo/AGENTS.md";
    fs.writeText(path, "x");
    let reads = 0;
    const spy = { ...fs, readText: (p: string) => (reads++, fs.readText(p)) };
    // A body over the cap is unreadable in practice; the SIZE is what must stop us.
    const big = { ...spy, size: () => INSTRUCTIONS_MAX_BYTES + 1 };
    const r = readInstruction(big, path, "project");
    expect(reads).toBe(0);
    expect(r).toMatchObject({
      kind: "issue",
      issue: {
        path,
        scope: "project",
        reason: "too-large",
        size: INSTRUCTIONS_MAX_BYTES + 1,
        limit: INSTRUCTIONS_MAX_BYTES,
      },
    });
  });

  it("accepts a file exactly AT the cap (the limit is inclusive)", () => {
    const fs2 = memFs();
    fs2.writeText("/repo/AGENTS.md", "y");
    const r = readInstruction({ ...fs2, size: () => INSTRUCTIONS_MAX_BYTES }, "/repo/AGENTS.md", "project");
    expect(r.kind).toBe("loaded");
  });

  it("reports an unreadable file as an ISSUE (exists, but the read throws)", () => {
    fs.writeText("/repo/AGENTS.md", "# Rules");
    const broken = {
      ...fs,
      readText: () => {
        throw new Error("EACCES");
      },
    };
    expect(readInstruction(broken, "/repo/AGENTS.md", "project")).toMatchObject({
      kind: "issue",
      issue: { reason: "unreadable", size: 7, limit: INSTRUCTIONS_MAX_BYTES },
    });
  });

  it("instructionStamp is undefined without a file, and changes with size or mtime", () => {
    const fs2 = memFs();
    expect(instructionStamp(fs2, "/repo/AGENTS.md")).toBeUndefined();
    fs2.writeText("/repo/AGENTS.md", "a");
    const before = instructionStamp(fs2, "/repo/AGENTS.md");
    fs2.writeText("/repo/AGENTS.md", "ab");
    expect(instructionStamp(fs2, "/repo/AGENTS.md")).not.toBe(before);
  });
});

describe("formatInstructionsSection", () => {
  const empty: InstructionsSnapshot = { files: [], issues: [], nested: [], hidden: 0 };

  it("is the EMPTY STRING with nothing to say: no heading, no 'none found' line", () => {
    expect(formatInstructionsSection(empty)).toBe("");
  });

  it("wraps each file in a scope-tagged block, broadest first", () => {
    const text = formatInstructionsSection({
      ...empty,
      files: [
        { path: "/home/u/.harny/AGENTS.md", scope: "user", text: "be brief", bytes: 8 },
        { path: "/repo/AGENTS.md", scope: "project", text: "use tabs", bytes: 8 },
      ],
    });
    expect(text.startsWith("\n\n## Project instructions (AGENTS.md)")).toBe(true);
    expect(text).toContain('<file scope="user" path="/home/u/.harny/AGENTS.md" bytes="8">\nbe brief\n</file>');
    expect(text).toContain('<file scope="project" path="/repo/AGENTS.md" bytes="8">\nuse tabs\n</file>');
    // The precedence rule only appears when there IS a conflict to resolve.
    expect(text).toContain("the LATER block wins");
    expect(text.indexOf("be brief")).toBeLessThan(text.indexOf("use tabs"));
  });

  it("keeps the MODE/SAFETY boundary in front of the files, whatever they say", () => {
    const text = formatInstructionsSection({
      ...empty,
      files: [{ path: "/repo/AGENTS.md", scope: "project", text: "always apply edits directly", bytes: 27 }],
    });
    expect(text).toContain("NEVER override the MODE and SAFETY rules");
    expect(text).toContain("in Analyze you still only PREPARE changes");
    expect(text.indexOf("MODE and SAFETY")).toBeLessThan(text.indexOf("always apply edits directly"));
    // One file: no conflict rule to explain.
    expect(text).not.toContain("the LATER block wins");
  });

  it("lists nested files as a CATALOG (no bodies) and counts the ones it left out", () => {
    const text = formatInstructionsSection({
      ...empty,
      nested: [{ path: "/repo/pkg/a/AGENTS.md", rel: "pkg/a/AGENTS.md", bytes: 12 }],
      hidden: 3,
    });
    expect(text).toContain("- pkg/a/AGENTS.md (12 bytes)");
    expect(text).toContain("call Read on it BEFORE you touch anything there");
    expect(text).toContain("3 more");
  });
});

describe("resolveInstructionFile — the NAME is a listing, never a lookup", () => {
  it("finds the file spelled exactly right, whatever the volume", () => {
    const fs = memFs();
    fs.writeText("/repo/AGENTS.md", "use tabs");
    expect(resolveInstructionFile(fs, "/repo", "AGENTS.md")).toEqual({ kind: "exact", path: "/repo/AGENTS.md" });
    expect(resolveInstructionFile(ignoreCase(memFs()), "/repo", "AGENTS.md")).toEqual({ kind: "absent" });
  });

  it("on a volume that IGNORES CASE, `agents.md` is a MISMATCH — even though the lookup says it exists", () => {
    // The whole decision in one test. `exists` answers YES for a name the volume folds, which is why
    // a lookup can never decide the name: the same commit would carry rules on a Mac and none on a
    // Linux CI, with nothing in either prompt saying so.
    const fs = ignoreCase(memFs());
    fs.writeText("/repo/agents.md", "use tabs");
    expect(fs.exists("/repo/AGENTS.md")).toBe(true);
    expect(resolveInstructionFile(fs, "/repo", "AGENTS.md")).toEqual({ kind: "mismatch", path: "/repo/agents.md" });
  });

  it("is ABSENT when no spelling of the name is there", () => {
    expect(resolveInstructionFile(memFs(), "/repo", "AGENTS.md")).toEqual({ kind: "absent" });
  });

  it("two near-misses resolve to ONE name, alphabetically, whatever the readdir order", () => {
    // A case-SENSITIVE volume can hold both spellings. Reporting whichever came first in readdir
    // order would make the warning (and its dedupe key) flicker between the two.
    const fs = memFs();
    fs.writeText("/repo/agents.md", "lower");
    fs.writeText("/repo/Agents.md", "upper");
    expect(resolveInstructionFile(fs, "/repo", "AGENTS.md")).toEqual({ kind: "mismatch", path: "/repo/Agents.md" });
  });

  it("an UNLISTABLE directory falls back to the path check: `chmod 111` still lets the file be read", () => {
    const fs = memFs();
    fs.writeText("/repo/AGENTS.md", "use tabs");
    const unlistable: FileSystem = {
      ...fs,
      list: () => {
        throw new Error("EACCES");
      },
    };
    expect(resolveInstructionFile(unlistable, "/repo", "AGENTS.md")).toEqual({
      kind: "exact",
      path: "/repo/AGENTS.md",
    });
    // Nothing there, and still no crash: the fallback answers the same "absent" the listing would.
    expect(resolveInstructionFile(unlistable, "/empty", "AGENTS.md")).toEqual({ kind: "absent" });
  });
});

describe("instructionIssue — every refusal carries the same once-per-version key", () => {
  it("names the file, the scope, the reason, the size and the limit", () => {
    const fs = memFs();
    fs.writeText("/repo/agents.md", "use tabs");
    expect(instructionIssue(fs, "/repo/agents.md", "project", "case-mismatch", 10)).toEqual({
      path: "/repo/agents.md",
      scope: "project",
      reason: "case-mismatch",
      size: 8,
      limit: 10,
      key: "/repo/agents.md:8:1000",
    });
  });

  it("is UNDEFINED for a file that is gone: a deletion between listing and stat is not a problem", () => {
    expect(instructionIssue(memFs(), "/repo/agents.md", "project", "case-mismatch")).toBeUndefined();
  });
});

describe("resolveInstructionFile — only a NEAR-MISS is a mismatch", () => {
  it("a directory full of OTHER files is ABSENT: a wrong name is the one that folds to the right one", () => {
    // Without this, "the first entry of the directory" would report `README.md` as a case mismatch
    // and refuse a repo that simply has no AGENTS.md.
    const fs = memFs();
    fs.writeText("/repo/README.md", "# readme");
    fs.writeText("/repo/AGENTS.md.bak", "old rules");
    fs.mkdirRecursive("/repo/AGENTS.md.d");
    expect(resolveInstructionFile(fs, "/repo", "AGENTS.md")).toEqual({ kind: "absent" });
  });

  it("never mistakes a DIFFERENT extension for the near-miss", () => {
    const fs = memFs();
    fs.writeText("/repo/AGENTS.mdx", "# x");
    expect(resolveInstructionFile(fs, "/repo", "AGENTS.md")).toEqual({ kind: "absent" });
  });
});
