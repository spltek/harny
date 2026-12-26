import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * The DOM fixture in `src/chat/webview/view.test.ts` is written BY HAND, and `src/chat/webview/view.ts`
 * resolves its elements at module load with `getElementById(...)!` — a cast that hides the null.
 *
 * So an id that exists in the panel and not in the fixture is not a compile error and not a load
 * error: it is a `null` that surfaces as a `TypeError` in whichever unrelated test first touches
 * that element, pointing at a line with no obvious relation to the missing markup. `#attach-notice`
 * was exactly that. This guard closes the gap by reading both files instead of trusting them:
 *
 *  - the ids every production webview module resolves by NAME (the ones that can silently be null), and
 *  - the ids the fixture actually contains.
 *
 * The ids reach the page through two spellings: `getElementById("x")` at a call-site, and the
 * `byId<...>(doc, "x")` / `bySelector<...>(doc, "#x")` helpers `elements.ts` uses. Both are read
 * here: a slice that moves a lookup behind a helper must not walk out of this guard.
 *
 * It lives here and not next to the fixture for a real reason: the webview project
 * (`tsconfig.webview.json`) has no Node types, so `node:fs` does not compile inside the webview
 * sources — a check that READS files belongs to the guards, which are allowed to.
 */

const ROOT = join(__dirname, "..", "..");
const WEBVIEW = join(ROOT, "src/chat/webview");
const TEST = join(ROOT, "tests/helpers/view-harness.test-utils.ts");

/** Ids a string yields after a `needle` that opens the quote, e.g. `getElementById("x")`. */
function idsAfter(source: string, needle: string): string[] {
  return source
    .split(needle)
    .slice(1)
    .map((rest) => rest.slice(0, rest.indexOf('"')))
    .filter((id) => id.length > 0);
}

/**
 * Ids handed to the `byId` / `bySelector` helpers of `elements.ts`, e.g. `byId<HTMLDivElement>(doc,
 * "sessions")`. `byId` always names an id; a `bySelector` only does in its `#x` spelling — a class
 * selector is not a page id.
 */
function idsThroughHelper(source: string): string[] {
  const ids: string[] = [];
  for (const needle of ["byId<", "bySelector<"]) {
    for (const segment of source.split(needle).slice(1)) {
      const call = segment.slice(0, segment.indexOf(")"));
      const open = call.indexOf(', "');
      if (open < 0) continue;
      const id = call.slice(open + 3).split('"')[0];
      if (needle === "byId<") ids.push(id);
      else if (id.startsWith("#")) ids.push(id.slice(1));
    }
  }
  return ids;
}

/** The fixture markup, sliced out of the test that installs it. */
function fixtureMarkup(): string {
  const source = readFileSync(TEST, "utf-8");
  const opener = "document.body.innerHTML = `";
  const start = source.indexOf(opener);
  expect(start, "the fixture's `document.body.innerHTML` assignment is gone from the harness").toBeGreaterThan(-1);
  const body = source.slice(start + opener.length);
  const end = body.indexOf("`;");
  expect(end).toBeGreaterThan(0);
  return body.slice(0, end);
}

describe("the hand-written DOM fixture", () => {
  it("contains every id the production webview modules resolve by name", () => {
    const modules = readdirSync(WEBVIEW).filter(
      (file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && !file.endsWith(".d.ts"),
    );
    const resolved = new Set(
      modules.flatMap((file) => {
        const source = readFileSync(join(WEBVIEW, file), "utf-8");
        return [...idsAfter(source, 'getElementById("'), ...idsThroughHelper(source)];
      }),
    );
    const markup = fixtureMarkup();
    // A guard that reads nothing proves nothing: the scan has to FIND the markup and the ids.
    expect(markup.length).toBeGreaterThan(2000);
    expect(markup).toContain("<div");
    expect(resolved.size).toBeGreaterThan(150); // a refactor to querySelector("#x") must not empty this

    const present = new Set(idsAfter(markup, 'id="'));
    const missing = [...resolved].filter((id) => !present.has(id)).sort();
    expect(missing, "resolved by a webview module but absent from the fixture").toEqual([]);
  });
});
