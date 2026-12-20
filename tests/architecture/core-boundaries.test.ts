import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const CORE_ROOT = join(process.cwd(), "src/core");

function productionTypeScriptFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return productionTypeScriptFiles(path);
    return entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : [];
  });
}

describe("core dependency boundaries", () => {
  it("keeps production core modules independent from VS Code and chat adapters", () => {
    const violations: string[] = [];

    for (const file of productionTypeScriptFiles(CORE_ROOT)) {
      const source = readFileSync(file, "utf8");
      const forbidden = [
        /(?:from\s+|import\s*)["']vscode["']/,
        /import\(["']vscode["']\)/,
        /from\s+["'][^"']*\/chat\/[^"']*["']/,
        /from\s+["']\.\.\/chat\/[^"']*["']/,
      ];
      if (forbidden.some((pattern) => pattern.test(source))) {
        violations.push(relative(process.cwd(), file));
      }
    }

    expect(violations).toEqual([]);
  });
});
