import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Guards the ONE rule about the test config: there is one, and the root only POINTS at it.
 *
 * The rule exists because of a failure that is loud and false. The real config lives in
 * `tests/vitest.config.mts` (so `npm test` passes it explicitly), and a default invocation — a
 * stray `npx vitest`, the editor's play button, the Vitest extension — resolves
 * `vitest.config.*` from the ROOT. With no root file, Vite's stock pattern takes every test file
 * in the tree, which includes `.cache/stryker-tmp/sandbox-*`: the MUTATED COPIES of this suite,
 * whose failures are the point. A run measured 1342 failures, all of them mutants doing their job,
 * and the four real signals in it were invisible. Losing the `vscode` alias at the same time makes
 * a config-less run useless on its own terms: every file that imports the editor fails to resolve
 * before a single test runs.
 *
 * A COPY at the root would be worse than the hole: two configurations drift, and the one CI runs
 * is not the one the editor runs. So the root re-exports, and these assertions keep it a pointer.
 */
const ROOT = process.cwd();
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");

describe("vitest: one configuration, and the root as a pointer to it", () => {
  it("the root config re-exports the tests one instead of defining its own", () => {
    const shim = read("vitest.config.mts");
    expect(shim).toContain('export { default } from "./tests/vitest.config.mts"');
    // No `test:` block and no `include` of its own: either would be a second source of truth, and
    // the one that drifts is always the one nobody runs locally.
    expect(shim).not.toMatch(/(^|\n)\s*(test|include)\s*:/);
  });

  it("the real config can never match the Stryker sandboxes", () => {
    const config = read("tests/vitest.config.mts");
    // Both halves in one assertion: `src/` and `tests/` scoped paths cannot reach `.cache/`, while
    // a leading `**` or a globstar-free `include` would reach it again.
    expect(config).toContain('include: ["src/**/*.test.ts", "tests/**/*.test.ts"]');
    // ...and it stays ONE config: the alias that makes a config-less run fail must keep living here.
    expect(config).toMatch(/find: \/\^vscode\$\//);
    // `root` is spelled out, or `include` would resolve against whatever the cwd happens to be.
    expect(config).toContain('root: fileURLToPath(new URL("..", import.meta.url))');
  });

  it("npm test still passes the real config explicitly", () => {
    const scripts = JSON.parse(read("package.json")).scripts as Record<string, string>;
    expect(scripts.test).toBe("vitest run --config tests/vitest.config.mts");
  });

  it("the sandboxes are disposable: .cache/ is ignored and never shipped", () => {
    expect(read(".gitignore")).toMatch(/^\.cache\/$/m);
    expect(read(".vscodeignore")).toMatch(/^\.cache\/\*\*$/m);
  });

  it("the pointer itself never ships: `.mts` is outside the TypeScript glob", () => {
    // `.vscodeignore` excludes the tree with a TypeScript glob, and `.mts` is not `.ts`. Without
    // this line the pointer would be the one dev file riding along in every install.
    expect(read(".vscodeignore")).toMatch(/^vitest\.config\.mts$/m);
  });
});
