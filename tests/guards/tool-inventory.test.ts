import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Guards the TOOL INVENTORY — the one number the docs, the site, the README and the reference
 * file all state, and the one place they can silently disagree with the code.
 *
 * It found the defect it was written for: `documentation/REFERENCE_TOOLS.json` listed thirteen
 * tools while `createDefaultTools` registered fourteen. `Git` was missing — the tool that makes
 * "there is no Shell in Analyze" true, so the list was not merely short, it was short of the
 * README's own argument. Nothing could have caught it: prose is not compiled, and the file's own
 * comment ("the two lists below are the only part to keep in sync") is a promise no tool checks.
 *
 * So the CODE is the source of truth here, and every prose enumeration is compared against it.
 * The extractions are deliberately strict — a list that has been reformatted fails loudly instead
 * of yielding an empty set that agrees with everything.
 */
const root = process.cwd();
const read = (path: string) => readFileSync(join(root, path), "utf8");

/** Every tool the runtime actually registers, read off the one function that builds them. */
function registeredTools(): string[] {
  const source = read("src/core/tools/create-default-tools.ts");
  // `new ReadTool(deps.fs, deps.cwd)` → `Read`. Every tool class is named `<Tool>Tool`, and a
  // class that broke that rule would come out here as a name no document has, which is the
  // failure this guard wants to show — not a crash.
  const names = [...source.matchAll(/new\s+(\w+?)Tool\s*\(/g)].map((m) => m[1]);
  return names.sort();
}

/** `Read, Write, …, Delegate` → the names, in the order the sentence gives them. */
function namesIn(list: string): string[] {
  return list
    .replace(/[`*]/g, "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => /^[A-Z][A-Za-z]*$/.test(name));
}

const sorted = (names: string[]) => [...names].sort();

describe("the tool inventory", () => {
  const registered = registeredTools();

  it("registering the tools is what it thinks it is (14, Git among them)", () => {
    // A vacuous walk would make every assert below pass against an empty list.
    expect(registered.length, "create-default-tools.ts is the source of truth and it came out empty").toBeGreaterThan(
      10,
    );
    expect(registered).toContain("Git");
    expect(registered).toContain("Delegate");
  });

  it("REFERENCE_TOOLS.json's `implemented` names every registered tool, and nothing else", () => {
    const reference = JSON.parse(read("documentation/REFERENCE_TOOLS.json")) as { implemented: string[] };
    const listed = reference.implemented;
    expect(listed.length, "the reference list must not be empty").toBeGreaterThan(10);
    // Sets, not sequences: the file groups by family (Shell first) and order is not a claim.
    expect(sorted(listed), "a tool registered in code and missing here (or invented here)").toEqual(sorted(registered));
  });

  it("the README states the count and the list the code has", () => {
    const readme = read("README.md");
    // `- **14 tools**: Read, Write, … Delegate — plus dynamic mcp__…`
    const line = /\*\*(\d+) tools\*\*: (.+?) —/.exec(readme);
    expect(line, "the README's `**N tools**` line was reformatted out of reach").toBeTruthy();
    const [, count, list] = line!;
    expect(namesIn(list)).toEqual(expect.arrayContaining(registered));
    expect(sorted(namesIn(list))).toEqual(sorted(registered));
    expect(Number(count), "the number and the list disagree").toBe(registered.length);

    // The Feature index states the count alone, so it is the one that can drift without a list
    // next to it to contradict — and it is the first place a reader sees the number.
    const row = /^\| (\d+) tools, MCP servers, Agent Skills/m.exec(readme);
    expect(row, "the Feature index lost its `N tools` row").toBeTruthy();
    expect(Number(row![1])).toBe(registered.length);
  });

  it("the site's JSON-LD, its tool chips and llms.txt all say the same thing", () => {
    const site = read("docs/index.html");

    const ld = /"(\d+) built-in tools: (.+?)"/.exec(site);
    expect(ld, "the SoftwareApplication featureList lost its tool line").toBeTruthy();
    expect(Number(ld![1])).toBe(registered.length);
    expect(sorted(namesIn(ld![2]))).toEqual(sorted(registered));

    // The chips are what a reader SEES: a missing mark is the same defect one layer down, and the
    // accent chip (Delegate) wears a different class, so the extraction cannot be `class="tool"`.
    const grid = /<div class="tools">([\s\S]*?)<\/div>/.exec(site);
    expect(grid, "the tools grid is gone from the site").toBeTruthy();
    const chips = [...grid![1].matchAll(/class="tool(?: tool--accent)?"[^>]*><b>([^<]+)<\/b>/g)].map((m) => m[1]);
    expect(sorted(chips), "the site renders a different set of tools than the code registers").toEqual(
      sorted(registered),
    );

    const llms = /- (\d+) built-in tools: ([\s\S]+?)\./.exec(read("docs/llms.txt"));
    expect(llms, "llms.txt lost its tool line").toBeTruthy();
    expect(Number(llms![1])).toBe(registered.length);
    expect(sorted(namesIn(llms![2]))).toEqual(sorted(registered));
  });
});
