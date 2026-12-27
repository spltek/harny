import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * `documentation/README.md` is the index of the reference folder, and the index is EXACT.
 *
 * A folder of reference files with no index is a folder where two of them get found and the rest get
 * re-derived from scratch. This one had the opposite problem too: it once carried a 574-line
 * `SLICING-PLAN.md` whose Phase 0 was still unticked months after the code had moved past it, and
 * nothing in the tree could say the plan and the code disagreed. So the index is checked both ways:
 * a file with no row is invisible, and a row whose file is gone is a link to nothing.
 */
const ROOT = process.cwd();
const DIR = join(ROOT, "documentation");
const INDEX = join(DIR, "README.md");

/** Relative targets of the index's markdown links (anchors and URLs are not files). */
function linkedFiles(): string[] {
  const index = readFileSync(INDEX, "utf8");
  return [...index.matchAll(/\]\(([^)\s]+)\)/g)]
    .map((match) => match[1])
    .filter((target) => !target.startsWith("#") && !target.includes("://"))
    .map((target) => target.replace(/^\.\//, "").replace(/#.*$/, ""));
}

describe("the reference folder has an index, and the index is the folder", () => {
  it("every file beside the index has a row in it", () => {
    const onDisk = readdirSync(DIR)
      .filter((name) => name !== "README.md")
      .sort();
    expect(onDisk.length, "documentation/ is empty: this test would pass over nothing").toBeGreaterThan(3);
    expect(
      onDisk.filter((name) => !linkedFiles().includes(name)),
      "file(s) in documentation/ with no row in documentation/README.md — a reference nobody finds is one that gets re-derived wrongly",
    ).toEqual([]);
  });

  it("every row points at a file that is there", () => {
    expect(
      linkedFiles().filter((name) => !readdirSync(DIR).includes(name)),
      "documentation/README.md links a file that does not exist",
    ).toEqual([]);
  });
});
