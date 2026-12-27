import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * Guards the SLICE CONTRACT — the two rules the 46 archived commits broke, and the two a reviewer
 * cannot see from a diff hunk:
 *
 *   1. a `*Deps` interface carries at most 8 fields. A factory that needs a ninth dependency is not a
 *      slice, it is a bag of wiring — the archived waves produced `Deps` with 30 fields that moved
 *      code around without moving a single decision.
 *   2. no factory contract is an ACCESSOR BAG: `state: { get: () => x, set: (v) => ... }` is the
 *      shape that owns no state while claiming to. A module either holds the `let` itself, or it is
 *      declared a facade in its header comment.
 *
 * The tree carries debt (12 interfaces are above the ceiling TODAY), so this is a RATCHET like the
 * mutation gate and the test-type check: the allowlist in `slice-contract-baseline.json` may only
 * SHRINK. A new offender fails, a field added to an allowlisted interface fails, and an entry that
 * has come down to ≤ 8 must be deleted there — the ratchet leaves no headroom to spend.
 */
const ROOT = process.cwd();
const SRC = join(ROOT, "src");
const BASELINE = join(ROOT, "tests", "guards", "slice-contract-baseline.json");

const MAX_DEPS = 8;

type DepsDebt = { file: string; interface: string; fields: number };
const baseline = JSON.parse(readFileSync(BASELINE, "utf8")) as {
  measured: string;
  at: string;
  deps: DepsDebt[];
  accessorBags: string[];
};

type DepsFinding = { file: string; interface: string; fields: number };

/** Every `.ts` of `src`, tests excluded: the contract is about shipped factories. */
function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(full, out);
    else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) out.push(full);
  }
  return out;
}

/** Comments and string bodies blanked out, so a `;` or a `state:` inside prose cannot be counted
 *  as a member. Length is preserved, which keeps the offsets usable. */
function scrub(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    const next = text[i + 1];
    if (c === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") ((out += " "), i++);
    } else if (c === "/" && next === "*") {
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/"))
        ((out += text[i] === "\n" ? "\n" : " "), i++);
      ((out += "  "), (i += 2));
    } else if (c === '"' || c === "'" || c === "`") {
      const quote = c;
      ((out += quote), i++);
      while (i < text.length && text[i] !== quote) {
        if (text[i] === "\\") ((out += " "), i++);
        ((out += text[i] === "\n" ? "\n" : " "), i++);
      }
      if (i < text.length) ((out += quote), i++);
    } else ((out += c), i++);
  }
  return out;
}

/** The `{ … }` block that starts at `from`, braces matched. Blank text if there is none. */
function blockAt(text: string, from: number): { body: string; end: number } | undefined {
  const open = text.indexOf("{", from);
  if (open === -1) return undefined;
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}") {
      depth--;
      if (depth === 0) return { body: text.slice(open + 1, i), end: i };
    }
  }
  return undefined;
}

/** Members of an interface body: a `;` at bracket depth 0 closes one. Braces, parens and brackets
 *  are tracked so the `;` of an object type nested in a field cannot be counted twice — and `<>`
 *  deliberately is NOT, because a callback type is full of `=>`. */
function memberCount(body: string): number {
  let depth = 0;
  let count = 0;
  for (const ch of body) {
    if (ch === "{" || ch === "(" || ch === "[") depth++;
    else if (ch === "}" || ch === ")" || ch === "]") depth = Math.max(0, depth - 1);
    else if (ch === ";" && depth === 0) count++;
  }
  return count;
}

describe("slice contract", () => {
  const deps: DepsFinding[] = [];
  const bags: string[] = [];

  for (const file of sourceFiles(SRC)) {
    const text = scrub(readFileSync(file, "utf8"));
    const rel = file
      .slice(ROOT.length + 1)
      .split("\\")
      .join("/");
    const header = /\b(?:interface|type)\s+(\w+Deps)\b/g;
    let m: RegExpExecArray | null;
    while ((m = header.exec(text))) {
      const block = blockAt(text, header.lastIndex);
      if (!block) continue;
      deps.push({ file: rel, interface: m[1], fields: memberCount(block.body) });
      // the accessor bag: a `state` field whose literal type carries BOTH a getter and a setter.
      // One of the two alone is a plain callback pair and none of this rule's business.
      const state = /(?:^|[;{\s])state\??\s*:/.exec(block.body);
      if (!state) continue;
      const bag = blockAt(block.body, state.index + state[0].length);
      if (!bag) continue;
      if (/\bget\s*[:(]/.test(bag.body) && /\bset\s*[:(]/.test(bag.body)) bags.push(`${rel} → ${m[1]}.state`);
    }
  }

  it("the baseline says WHEN and ON WHAT it was measured, in a form something can read", () => {
    // It used to say `"2026-02-14, at 1da1491 (end of Phase 3)"` — ten months off the commit it
    // names — because a date typed inside a sentence is parsed by nobody, so nothing missed it.
    // Two fields, each with a shape, and the date is the one a machine can compare.
    expect(baseline.measured, "an ISO date, no prose").toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(baseline.measured).toBe(new Date(baseline.measured).toISOString().slice(0, 10));
    expect(baseline.at, "the commit the numbers were taken on").toMatch(/^[0-9a-f]{7,40}$/);
  });

  it("no module ADDS a `*Deps` interface above 8 fields", () => {
    const allowed = new Map(baseline.deps.map((d) => [`${d.file}#${d.interface}`, d.fields]));
    const fresh: string[] = [];
    const grew: string[] = [];
    for (const d of deps.filter((x) => x.fields > MAX_DEPS)) {
      const key = `${d.file}#${d.interface}`;
      const ceiling = allowed.get(key);
      if (ceiling === undefined) fresh.push(`${key}: ${d.fields} fields`);
      else if (d.fields > ceiling) grew.push(`${key}: ${d.fields} fields, baseline ${ceiling}`);
    }
    expect(
      fresh,
      "a NEW `*Deps` above 8 fields: a factory that needs nine things is a wiring bag, not a slice — " +
        "give the state to the module that decides about it",
    ).toEqual([]);
    expect(grew, "an allowlisted `*Deps` GREW past its recorded count").toEqual([]);
  });

  it("an allowlisted `*Deps` that came down to ≤ 8 is deleted from the baseline", () => {
    // The ratchet only goes down: an entry left in the allowlist after the fix is free headroom for
    // the next commit to spend without anyone deciding to.
    const now = new Map(deps.map((d) => [`${d.file}#${d.interface}`, d.fields]));
    const stale: string[] = [];
    for (const entry of baseline.deps) {
      const key = `${entry.file}#${entry.interface}`;
      const fields = now.get(key);
      if (fields === undefined) stale.push(`${key}: interface is gone`);
      else if (fields <= MAX_DEPS) stale.push(`${key}: now ${fields} fields`);
    }
    expect(stale, 'delete these rows from tests/guards/slice-contract-baseline.json (and update "measured")').toEqual(
      [],
    );
  });

  it("no `*Deps` carries an accessor bag (`state: { get, set }`)", () => {
    expect(bags, "the bag allowlist starts at zero and stays there").toEqual(baseline.accessorBags);
    expect(baseline.accessorBags).toEqual([]);
  });
});
