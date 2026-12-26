import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { FAMILIES, FONTS, PALETTES } from "../../src/chat/view-config";

/**
 * Guards the tokens the stylesheet READS — `var(--token)` — against the ones that exist.
 *
 * This is the one CSS mistake that costs nothing to make and nothing to notice: write a name
 * that is not declared and the declaration is not an error, it is DROPPED ("invalid at
 * computed-value time") and the property falls back to its default. `color` inherits,
 * `border-color` becomes `currentColor`, `background` becomes transparent, `font-size` inherits.
 * The stylesheet still LOOKS right in a diff, every rule-pinning test still passes (the text is
 * there), and what is wrong is only the picture. No compiler, no linter and no reviewer sees it.
 *
 * Hence a guard rather than a convention. It found two on its first run:
 *   · `::highlight(harny-find)` read `--find-hit` and `::highlight(harny-find-current)` read
 *     `--on-accent`, neither declared in either palette nor anywhere else — the `var(--x, …)`
 *     FALLBACK was the shipped value all along, wrapped in an indirection that said "tunable
 *     here" while the tuning point did not exist. Both are literals now.
 *   · the stylesheet's own header claimed `--fs-xs/sm/md/lg/xl` were "declared nowhere" and
 *     that every one of those 165 rules silently rendered at 1rem. False: `renderViewConfig`
 *     emits the whole scale into the page's `:root` from FAMILIES (b27e5e3), which is why
 *     grepping THIS file for a declaration finds nothing. The note is corrected.
 *
 * FOUR SOURCES feed the declared set, and a token declared by any of them is live:
 *   1. the palettes in src/chat/view-config.ts — `--role` (live) and `--dark-role` / `--light-role`;
 *   2. FONTS / FAMILIES — `--font-*` and `--fs-*`, emitted in a TEMPLATE LITERAL and therefore
 *      invisible to a grep for `--fs-xs:`: this is what makes the guard worth having;
 *   3. literal declarations in the stylesheet (`:root` and per-component locals like `--mark-h`);
 *   4. the runtime writers — `--fill` (range-fills.ts) and `--pulse-delay` (run-chrome.ts) are set
 *      on the elements at runtime.
 *
 * `--vscode-*` is the EDITOR's namespace, not ours: skipped by design.
 *
 * What this canNOT do: judge a VALUE. `--border` at 8% white, `--overlay-4` at 28% — which one
 * reads as a dashed edge at rest is a question for eyes, not for assertions (see the
 * `.is-pending` note in the stylesheet). This guard closes "the token does not exist", only that.
 */

/** Read from the repo root: vitest's `root` is the repo, and so is `npm test`'s cwd. */
function read(path: string): string {
  return readFileSync(path, "utf8");
}

/** Prose may NAME a token freely (`var(--fs-xs)` inside a comment is not a use). */
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "");
}

/** Every `var(--x` the given stylesheet text reads, minus the editor's namespace. */
function usedTokens(css: string): Set<string> {
  const used = new Set<string>();
  for (const match of withoutComments(css).matchAll(/var\(\s*(--[a-z0-9-]+)/gi)) {
    if (!match[1].startsWith("--vscode-")) used.add(match[1]);
  }
  return used;
}

/** `--x: …` declarations in a stylesheet or in the page's inline `<style>` block. */
function declaredIn(source: string, into: Set<string>): Set<string> {
  for (const match of withoutComments(source).matchAll(/(--[a-z0-9-]+)\s*:/g)) into.add(match[1]);
  return into;
}

const CONFIG = read("src/chat/view-config.ts");
const PAGE = read("src/chat/view-html.ts");
const RANGE_FILLS_TS = read("src/chat/webview/range-fills.ts");
const RUN_CHROME_TS = read("src/chat/webview/run-chrome.ts");
const SHEET = read("media/view.css");

/** Sources 1–2: the config module, by import — a renamed role cannot drift past TypeScript. */
function fromConfig(): string[] {
  const out: string[] = [];
  for (const theme of Object.keys(PALETTES) as (keyof typeof PALETTES)[]) {
    for (const role of Object.keys(PALETTES[theme])) out.push(`--${role}`, `--${theme}-${role}`);
  }
  for (const name of Object.keys(FONTS)) out.push(`--font-${name}`);
  for (const name of Object.keys(FAMILIES)) out.push(`--fs-${name}`);
  return out;
}

/** Sources 3–4: literal declarations (sheet + inline `<style>`) and the runtime writers. */
function fromText(): Set<string> {
  const declared = new Set<string>(fromConfig());
  declaredIn(SHEET, declared);
  declaredIn(PAGE, declared);
  // `el.style.setProperty("--fill", …)` in range-fills.ts and `"--pulse-delay"` in the run chrome's
  // beat: the panel's own runtime tokens.
  for (const source of [RANGE_FILLS_TS, RUN_CHROME_TS]) {
    for (const match of source.matchAll(/setProperty\(\s*"(--[a-z0-9-]+)"/g)) declared.add(match[1]);
  }
  return declared;
}

describe("css tokens", () => {
  const declared = fromText();
  const used = usedTokens(SHEET);

  it("declares every token the stylesheet reads", () => {
    const missing = [...used].filter((token) => !declared.has(token)).sort();
    expect(missing, `undeclared: ${missing.join(", ")}`).toEqual([]);
  });

  // A regex that silently matches nothing would make the assertion above pass for ever — the
  // same failure mode as a mutation range that no longer finds its mutants. So the extractor
  // is checked against tokens whose fate we already know.
  it("keeps the extractor honest", () => {
    expect(used.size).toBeGreaterThan(50);
    for (const token of ["--overlay-4", "--fs-lg", "--font-mono", "--fill", "--knob-sphere"]) {
      expect(used, `${token} should be read by the stylesheet`).toContain(token);
    }
    for (const token of ["--bg", "--dark-bg", "--light-bg", "--panel-min-width", "--fs-xs"]) {
      expect([...declared], `${token} should be declared by one of the sources`).toContain(token);
    }
  });

  // The two sources a grep CANNOT see are the ones that go stale unnoticed: the template
  // literal in view-html.ts and the setProperty calls in the runtime writers. Named here so
  // deleting either fails with a reason, not with a mysterious missing-token list.
  it("still emits the scale and the runtime writers", () => {
    expect(PAGE).toContain("--fs-${name}");
    expect(PAGE).toContain("--${theme}-${role}");
    // The fill moved to its own module (range-fills.ts): the writer is there, and the view only
    // installs it — the token's source travels with the code that writes it.
    expect(RANGE_FILLS_TS).toContain('setProperty("--fill"');
    expect(RUN_CHROME_TS).toContain('setProperty("--pulse-delay"');
    // The scale is emitted from FAMILIES, so its names ARE the config's keys: a family renamed
    // there is a token renamed in the page, with nothing to edit in the stylesheet.
    expect(Object.keys(FAMILIES)).toContain("xs");
    expect(CONFIG).toContain("export const PALETTES");
  });

  /** Every selector whose rule starts the panel's ONE beat (see "THE ONE BEAT" in view.css). */
  function pulsingSelectors(css: string): string[] {
    const out = new Set<string>();
    for (const rule of withoutComments(css).matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (!/animation(-name)?\s*:[^;]*harny-pulse/.test(rule[2])) continue;
      for (const selector of rule[1].split(",")) out.add(selector.trim().replace(/\s+/g, " "));
    }
    return [...out].sort();
  }

  describe("the one beat", () => {
    // The panel beats on ONE clock: `harny-pulse` and the origin in view.ts (`pulseClockStart`, a
    // const). A surface can only join it where its animation is CREATED — `phaseLockPulse` writes
    // the offset there, and writing it later SEEKS a running animation instead of re-phasing it.
    //
    // Which makes this list a checklist, not trivia: every selector here is a promise that
    // SOMETHING in view.ts phase-locks the element it matches. A new pulsing surface added to the
    // stylesheet alone is a surface that beats on its own phase — the defect that came back three
    // times (the Follow pill, the Compacting label, the Working bar). Making the addition fail
    // here is the only way that decision cannot be taken by accident.
    it("has exactly the consumers we have phase-locked, and no others", () => {
      expect(pulsingSelectors(SHEET)).toEqual([
        "#send-btn.blinking",
        '#transcript-actions > #autoscroll[aria-pressed="true"]',
        "#working-bar",
        ".msg.assistant.streaming::after",
        ".msg.tool.subagent.subagent-running::after",
        ".thinking-block.streaming::after",
        ".working",
      ]);
    });

    // The extractor above is only worth the green it reports if it FINDS the rules: a beat that
    // stopped being visible to it would list nothing and pin nothing.
    it("sees the beat it pins", () => {
      const selectors = pulsingSelectors(SHEET);
      expect(selectors).toContain(".working"); // the Compacting label
      expect(selectors).toContain("#send-btn.blinking"); // the play key
      expect(selectors).toContain(".msg.assistant.streaming::after"); // the answer halo
      // One beat means one set of keyframes: a second `@keyframes` with a different dip is how the
      // pill once looked out of step with the key at the same clock and the same duration.
      expect(withoutComments(SHEET).match(/@keyframes\s+harny-pulse/g)?.length).toBe(1);
    });

    // The beat has to be something a surface is ATTACHED to, not something polled. Two properties
    // make that true, and both are cheap to lose by accident:
    //   · the clock is READ in exactly one place (`rebasePulse`), because `getAnimations()` updates
    //     style — a read per pulsing surface would be a forced recalculation per bubble, on the
    //     path that renders every streamed chunk;
    //   · it is read ONCE per turn start, not from a timer, a frame loop or an observer — each of
    //     which would turn the cheapest thing in the panel into a per-delta cost.
    // Three ways to check this by eye and none of them visible in a diff; one assertion is.
    it("reads the clock in ONE place, once per turn — never on a timer or a frame", () => {
      const view = read("src/chat/webview/view.ts");
      // The beat moved to its own module (run-chrome.ts): the sweep, the phase lock and the ONE
      // caller of the sweep. The view only CALLS the phase lock, at the moment a surface is born.
      const beatFile = read("src/chat/webview/run-chrome.ts");
      // The read site: the sweep's loop header, and no other call anywhere in the panel.
      expect(beatFile.match(/for \(const anim of document\.getAnimations\(\)\)/g)?.length).toBe(1);
      expect(view.match(/document\.getAnimations\(\)/g), "the beat is the only reader of the clock").toBeNull();
      // …and one caller: the turn start.
      expect(beatFile.match(/rebasePulse\(\);/g)?.length).toBe(1);
      // The beat's own machinery, from its comment block to the end of `phaseLockPulse`: nothing in
      // it may schedule work. (The panel DOES use rAF elsewhere, for paint scheduling, which is why
      // this is scoped to the block and not to the file.)
      const start = beatFile.indexOf("// THE ONE CLOCK.");
      const end = beatFile.indexOf("export function createRunChrome(");
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      const beat = beatFile.slice(start, end);
      for (const scheduling of ["setTimeout", "setInterval", "requestAnimationFrame", "MutationObserver"]) {
        expect(beat, `${scheduling} would make the beat a poller`).not.toContain(scheduling);
      }
      // …and it does still hold the two halves it is supposed to: the origin, and the write that
      // places a surface born mid-cycle.
      expect(beat).toContain("const pulseClockStart");
      expect(beat).toContain("function phaseLockPulse");
    });
  });
});
