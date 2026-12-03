import { describe, it, expect } from "vitest";
import path from "node:path";
import { createPathMapper } from "./git-paths";
import { rebasePatch } from "./git-patch";

const REPO = path.resolve("/w/monorepo");
const APP = path.resolve("/w/monorepo/packages/app");
const map = createPathMapper(REPO, APP);

/**
 * The invariant these tests defend: ONLY a line whose exact shape is a patch header may be
 * rewritten. `git show` prints the commit message verbatim, and a message may quote a diff —
 * so a line that merely CONTAINS `diff --git a/…` (or starts like a header and then keeps
 * going) is text, not metadata. Rewriting it edits the user's message and still looks fine.
 */
describe("rebasePatch — a header is matched by its WHOLE shape, never by a fragment", () => {
  it("leaves a line that merely CONTAINS a header shape exactly as it was", () => {
    const patch = [
      "    see diff --git a/packages/app/a.ts b/packages/app/a.ts for context",
      "    quoted --- a/packages/app/b.ts",
      "    quoted +++ b/packages/app/b.ts",
      "    quoted rename from packages/app/c.ts",
      "    quoted Binary files a/packages/app/d.png and b/packages/app/d.png differ",
      "--- a/packages/app/real.ts",
    ].join("\n");

    const out = rebasePatch(patch, map).split("\n");
    // Every quoted line is content: it must come back byte for byte.
    expect(out.slice(0, 5)).toEqual(patch.split("\n").slice(0, 5));
    // The one line that IS a header is still rewritten, so the test cannot pass by doing nothing.
    expect(out[5]).toBe("--- a/real.ts");
  });

  it("does not rewrite a Binary marker that continues past `differ`", () => {
    // Without the end anchor the phrase matches a longer sentence and the path in the middle of
    // someone's prose gets replaced.
    const line = "Binary files a/packages/app/e.png and b/packages/app/e.png differ (see above)";
    expect(rebasePatch(line, map)).toBe(line);
  });

  it("a line that merely ENDS with @@ does not turn the rest of the file into a hunk body", () => {
    // Only a hunk HEADER opens a hunk. Reading `@@` at the end of a commit-message line as one
    // silences every path rewrite that follows it.
    const patch = [
      "    the hunk header always ends with @@",
      "--- a/packages/app/a.ts",
      "+++ b/packages/app/b.ts",
    ].join("\n");

    const out = rebasePatch(patch, map).split("\n");
    expect(out[0]).toBe("    the hunk header always ends with @@");
    expect(out[1]).toBe("--- a/a.ts");
    expect(out[2]).toBe("+++ b/b.ts");
  });
});
