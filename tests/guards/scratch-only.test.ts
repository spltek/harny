import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Guards the ONE rule about files Harny writes outside its own home: they go through `scratch.ts`.
 *
 * The rule is not a preference. `<os.tmpdir()>` is shared between accounts and world-readable, so a
 * fixed name there is two bugs wearing one line of code: the second user on the machine inherits a
 * file (or a directory) they do not own, and every write of theirs fails — silently, as "could not
 * show/save that", forever; and whatever is written is readable by everyone else, which for a
 * request log means prompts, model names and session ids. It also means the mode cannot be left to
 * the umask (`0666 & ~umask` is `0644`): `scratch.ts` writes `0700`/`0600`.
 *
 * So a raw `join(tmpdir(), "name")` in product code (tests are free: `mkdtempSync` makes them
 * unique and disposable) is a failure here, not a code-review note that gets re-litigated.
 */
const SRC = join(process.cwd(), "src");
const ALLOWED = ["src/core/tools/scratch.ts"];

/** A path relative to the repo, spelled with `/` — one spelling on every OS. */
const rel = (path: string): string => path.slice(process.cwd().length + 1).replaceAll("\\", "/");

function files(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...files(path));
    else if (path.endsWith(".ts") && !path.endsWith(".test.ts")) out.push(path);
  }
  return out;
}

describe("scratch: the one door to the OS's temporary directory", () => {
  it("is the only production file that names a path inside tmpdir()", () => {
    const offenders = files(SRC)
      .filter((path) => !ALLOWED.some((allowed) => rel(path).endsWith(allowed)))
      .filter((path) => /join\(\s*tmpdir\(\)/.test(readFileSync(path, "utf8")))
      .map(rel);

    expect(offenders).toEqual([]);
  });

  it("is where the debug log goes: one name, one place", () => {
    // Both writers (the extension logger and the provider) must agree, or `HARNY_DEBUG` produces two
    // files and the one being read is the one that stops growing.
    for (const path of ["src/logger.ts", "src/core/llm/openai-chat-provider.ts"]) {
      const source = readFileSync(join(process.cwd(), path), "utf8");
      expect(source).toContain("appendScratch");
      expect(source).not.toContain("appendFileSync");
    }
  });
});
