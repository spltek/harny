import { describe, it, expect } from "vitest";
import path from "node:path";
import { createToRepoPath } from "./git-paths";

const REPO = path.resolve("/w/monorepo");
const APP = path.resolve("/w/monorepo/packages/app");

describe("createToRepoPath — what is a workspace path and what is not", () => {
  it("a COLON inside a path is not a Windows drive letter", () => {
    // `:` is a legal character in a POSIX filename and `git grep` happily reports such paths.
    // The drive-letter rule is anchored at the START: a colon anywhere else is part of the name,
    // and matching it mid-path refuses a real, openable file.
    const toRepo = createToRepoPath(REPO, APP);
    expect(toRepo("docs/a:C/notes.ts")).toBe("packages/app/docs/a:C/notes.ts");
    // A segment that ENDS with the colon is the case that tells the anchored rule from an
    // unanchored one: `docs/a:/notes.ts` is a directory named `a:` and then a file.
    expect(toRepo("docs/a:/notes.ts")).toBe("packages/app/docs/a:/notes.ts");
  });

  it("at the repository ROOT the caller's spelling is handed to git unchanged", () => {
    // Nothing to translate, so nothing is normalised either: `./a.ts` and `a.ts` name the same
    // file, and silently rewriting one into the other makes the argv disagree with the log line
    // that reported it.
    const toRepo = createToRepoPath(REPO, REPO);
    expect(toRepo("./a.ts")).toBe("./a.ts");
    expect(toRepo("a.ts")).toBe("a.ts");
  });
});
