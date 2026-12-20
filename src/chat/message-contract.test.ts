import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * THE MESSAGE CONTRACT between the panel and the host.
 *
 * `onMessage` routes a string `type` to feature handlers, whose switches have no `default`: an
 * unhandled type is DROPPED IN SILENCE. Nothing links the two sides at compile time — a `type` is just a string on a
 * structural `any` — so a test can send a misspelled one and still pass, because "no tab was opened"
 * is trivially true when no handler ran. That is not hypothetical: the new-session test sent
 * `{ type: "createNew" }`, no case matched, and it stayed green while asserting nothing.
 *
 * Both directions are pinned here:
 *   · every type a TEST sends must be handled (a typo can no longer hide behind a passing test);
 *   · every type the host handles must be driven by a test, or be one of the known gaps below
 *     (knowingly untested is a decision; unknowingly untested is how a dispatcher rots).
 */

const root = fileURLToPath(new URL("../..", import.meta.url));

/**
 * The `type` labels owned by every production message handler. Scanning the handler directory rather
 * than one facade method keeps the inventory exact after an extraction and makes a new, unscanned
 * handler impossible to sneak in.
 */
function handledTypes(): string[] {
  const directory = join(root, "src/chat/message-handlers");
  const files = readdirSync(directory).filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"));
  if (files.length === 0) throw new Error("no production message handlers found");
  return files.flatMap((file) =>
    [...readFileSync(join(directory, file), "utf8").matchAll(/\bcase "([^"]+)":/g)].map((match) => match[1]),
  );
}

/** Every test file in the tree. */
function testFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) files.push(...testFiles(path));
    else if (entry.endsWith(".test.ts")) files.push(path);
  }
  return files;
}

/** Types a TEST posts into the host, with the file that sends each (the first one, for reporting).
 *  `handler({` is the seam the chat suite drives; a new inbound seam must be added here, or the
 *  contract silently covers less than it claims. */
function sentTypes(): Map<string, string> {
  const sent = new Map<string, string>();
  for (const file of testFiles(join(root, "src"))) {
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(/handler\(\s*\{\s*type:\s*"([^"]+)"/g)) {
      if (!sent.has(m[1])) sent.set(m[1], relative(root, file));
    }
  }
  return sent;
}

/** Handlers no test drives today. An entry here is a decision, not a rubber stamp: the assertion
 *  below fails if one gets a test (the list went stale) or disappears (the handler moved away). */
const KNOWN_GAPS = [
  "dragDebug", // diagnostics only (logging), nothing to assert
];

describe("webview → host message contract", () => {
  const handled = new Set(handledTypes());
  const sent = sentTypes();

  it("parses both sides (a guard that reads nothing proves nothing)", () => {
    expect(handled.size).toBeGreaterThan(40);
    expect(sent.size).toBeGreaterThan(40);
  });

  it("no test sends a type the host does not handle", () => {
    const orphans = [...sent]
      .filter(([type]) => !handled.has(type))
      .map(([type, file]) => `${type} — sent from ${file}`);
    expect(orphans).toEqual([]);
  });

  it("every handled type is driven by a test, or is a known gap", () => {
    const undriven = [...handled].filter((type) => !sent.has(type) && !KNOWN_GAPS.includes(type));
    expect(undriven).toEqual([]);
    // Stale entries: a known gap that is now driven, or that no longer exists.
    const stale = KNOWN_GAPS.filter((type) => sent.has(type) || !handled.has(type));
    expect(stale).toEqual([]);
  });
});
