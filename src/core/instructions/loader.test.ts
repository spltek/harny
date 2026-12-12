import { describe, expect, it } from "vitest";
import { defaultInstructionRoots } from "./roots";
import { INSTRUCTIONS_MAX_BYTES, instructionStamp, readInstruction } from "./loader";
import { formatInstructionsSection } from "./section";
import type { InstructionsSnapshot } from "./registry";
import { memFs } from "./test-support";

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
