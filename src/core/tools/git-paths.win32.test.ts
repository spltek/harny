/**
 * The Windows half of the path translation — runnable on any OS.
 *
 * Everything asserted here broke the Windows job while macOS and Linux stayed green, because the
 * rule that decides these paths is `path.win32`'s, not the caller's platform: a segment that
 * contains a colon (`docs/a:C/notes.ts`, legal on POSIX and reported verbatim by `git grep -z`)
 * is read by `resolve` as a DRIVE-RELATIVE path, so the root is silently replaced by drive `a:`
 * and the file the model asked about becomes one nobody named.
 *
 * Mocking `node:path` is what makes this file a real test instead of a Windows-only one: the
 * production code is imported unchanged, and only its view of the platform changes. A
 * `describe.skipIf(process.platform !== "win32")` would leave exactly the failing half untested
 * on the two machines where it is cheap to run.
 */
import { describe, it, expect, vi } from "vitest";

// `importActual` inside the factory (never an outer binding): `vi.mock` is hoisted above the
// imports, so a variable from this file would not exist yet when the factory runs.
vi.mock("node:path", async () => {
  const real = await vi.importActual<typeof import("node:path")>("node:path");
  return { ...real, default: real.win32 };
});

const { createPathMapper, createToRepoPath } = await import("./git-paths");

const REPO = "D:\\w\\monorepo";
const APP = "D:\\w\\monorepo\\packages\\app";

describe("git paths under Windows semantics — a colon inside a name is not a drive", () => {
  it("maps git's output INTO the workspace without touching a colonic segment", () => {
    const map = createPathMapper(REPO, APP);
    // The drive-relative misread, as the model would see it: `a:/b.ts` for a file that is
    // `packages/app/src/a:b.ts` in the repository.
    expect(map("packages/app/src/a:b.ts")).toBe("src/a:b.ts");
    // A colon in a DIRECTORY name, above the workspace: the "../" form is the correct answer, and
    // a drive-relative resolve answered `a:\C\notes.ts` instead.
    expect(map("docs/a:C/notes.ts")).toBe("../../docs/a:C/notes.ts");
    // The repository root itself maps to the workspace root, not to "." and not to a drive.
    expect(map("packages/app")).toBe(".");
  });

  it("maps the model's paths OUT to the repository with the colon intact", () => {
    const toRepo = createToRepoPath(REPO, APP);
    expect(toRepo("docs/a:C/notes.ts")).toBe("packages/app/docs/a:C/notes.ts");
    expect(toRepo("docs/a:/notes.ts")).toBe("packages/app/docs/a:/notes.ts");
  });

  it("still refuses what is not a workspace path, which is why the colon rule is anchored", () => {
    const toRepo = createToRepoPath(REPO, APP);
    // A rooted path, a drive-lettered one and an escape are refused — refused, not rebased.
    expect(toRepo("\\etc\\passwd")).toBeUndefined();
    expect(toRepo("C:\\Windows\\win.ini")).toBeUndefined();
    // THREE levels, because two land ON the repository root (packages/app → packages → root),
    // and a path inside the root is a legitimate answer, not an escape.
    expect(toRepo("../../outside.ts")).toBe("outside.ts");
    expect(toRepo("../../../outside.ts")).toBeUndefined();
    // …while `C:` NOT followed by a separator is a legal POSIX file name, not a drive.
    expect(toRepo("docs/C:notes")).toBe("packages/app/docs/C:notes");
  });
});
