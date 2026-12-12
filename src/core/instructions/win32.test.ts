import { describe, expect, it, vi } from "vitest";
import { join } from "node:path";

/**
 * The SAME contracts, with `node:path` swapped for `path.win32` in this file's module graph.
 *
 * Why the file exists: the rest of this suite drives a POSIX-shaped fake store and pins `node:path`
 * to POSIX so its `/repo/…` literals mean what they say on every OS — which by construction cannot
 * see a Windows separator leak. This file makes the Windows SHAPE an input instead of an accident
 * of the runner, the same way `skill-roots.win32.test.ts` does: the paths under test carry `\`, the
 * assertions are built with the SAME `join` the implementation uses (never a literal), and the
 * catalog's `rel` must still come out POSIX, because that string is prompt text rather than a path
 * this host will ever open.
 *
 * The `memFs` normalises separators on entry, so one fake serves both dialects.
 */
vi.mock("node:path", async () => {
  const actual = await vi.importActual<typeof import("node:path")>("node:path");
  return { ...actual.win32, default: actual.win32 };
});

import { resolveInstructionFile } from "./loader";
import { InstructionsRegistry } from "./registry";
import { defaultInstructionRoots } from "./roots";
import { formatInstructionsSection } from "./section";
import { memFs } from "./test-support";

const HOME = "/home/u";
const REPO = "/repo";

describe("the instructions contract under Windows path semantics", () => {
  it("the win32 mock is really in force (otherwise the file would test nothing)", () => {
    expect(join(REPO, "AGENTS.md")).toBe("\\repo\\AGENTS.md");
  });

  it("the roots carry BACKSLASHES on Windows, and Restricted Mode still drops the project one", () => {
    const roots = defaultInstructionRoots(REPO, HOME);
    expect(roots.map((r) => r.path)).toEqual([join(HOME, ".harny", "AGENTS.md"), join(REPO, "AGENTS.md")]);
    expect(roots.map((r) => r.scope)).toEqual(["user", "project"]);
    // The prefix is built with the SAME `join` the implementation uses, never the literal
    // "/home/u": that is the assertion that shipped red for twelve commits in `skill-roots`.
    const restricted = defaultInstructionRoots(undefined, HOME);
    expect(restricted.filter((r) => !r.path.startsWith(join(HOME)))).toEqual([]);
    expect(restricted).toHaveLength(1);
  });

  it("a near-miss is named in the volume's OWN dialect", () => {
    const fs = memFs();
    fs.writeText(join(REPO, "agents.md"), "use tabs");
    const found = resolveInstructionFile(fs, REPO, "AGENTS.md");
    expect(found).toEqual({ kind: "mismatch", path: join(REPO, "agents.md") });
    // …in the host's OWN dialect: a `\`-rooted path, never the POSIX literal in the fixture.
    expect(found.kind === "mismatch" && found.path.startsWith("\\")).toBe(true);
  });

  it("the catalog's `rel` stays POSIX while every absolute path is win32", () => {
    // `rel` is prompt text — "Read pkg/a/AGENTS.md" — so a backslash there is a leak of the runner
    // into the model's instructions, not a path anyone will open.
    const fs = memFs();
    fs.writeText(join(REPO, "AGENTS.md"), "root rules");
    fs.writeText(join(REPO, "pkg", "a", "AGENTS.md"), "nested rules");

    const snapshot = new InstructionsRegistry(fs, () => defaultInstructionRoots(REPO, HOME)).snapshot();

    expect(snapshot.files.map((f) => [f.scope, f.path, f.text])).toEqual([
      ["project", join(REPO, "AGENTS.md"), "root rules"],
    ]);
    expect(snapshot.nested.map((n) => n.rel)).toEqual(["pkg/a/AGENTS.md"]);
    const section = formatInstructionsSection(snapshot);
    expect(section).toContain("- pkg/a/AGENTS.md");
    // The absolute path in a `<file path=…>` attribute is the host's own — backslashes are correct
    // there. What must NOT leak is a separator inside the CATALOG lines: those `rel` strings are
    // what the model is told to Read, and a `\` in them is the runner showing through.
    expect(section.split("\n").filter((line) => /^- \S+ \(\d+ bytes\)$/.test(line))).toEqual([
      "- pkg/a/AGENTS.md (12 bytes)",
    ]);
  });
});
