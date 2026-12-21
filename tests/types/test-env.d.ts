/**
 * Ambient declarations for what the tests touch that ships NO types of its own.
 *
 * They live here (and not in `src/`) because the main tsconfig never compiles the webview — see the
 * `//` note in `tsconfig.tests.json` — so the only program that sees these modules is the tests one.
 *
 * Each declaration is deliberately MINIMAL: it describes exactly the surface the code uses. A wide
 * `any` would silence the check we just turned on.
 */

/** `jsdom` (no @types installed): the tests build a document to check icon markup parses. */
declare module "jsdom" {
  export class JSDOM {
    constructor(html?: string, options?: { contentType?: string; url?: string });
    readonly window: Window & typeof globalThis;
  }
}

/**
 * `prismjs` (no @types installed). A grammar is an opaque nested object: Prism walks it, and the
 * only thing the chat code does with it is hand it back to `highlight`.
 */
declare module "prismjs" {
  type Grammar = Record<string, unknown>;
  interface PrismStatic {
    languages: Record<string, Grammar>;
    highlight(text: string, grammar: Grammar, language: string): string;
  }
  const Prism: PrismStatic;
  export default Prism;
}

/** A markdown-it plugin that renders `- [ ] task` items as checkboxes. */
declare module "markdown-it-task-lists" {
  import type MarkdownIt from "markdown-it";
  const taskLists: MarkdownIt.PluginWithOptions<{ enabled?: boolean; label?: boolean; labelAfter?: boolean }>;
  export default taskLists;
}

/**
 * The two hooks `tests/helpers/prism.test-setup.ts` hangs on `globalThis` so the jsdom tests can
 * drive the geometry net by hand (jsdom has no layout, so a test IS the frame).
 */
declare var __fireResize: (el?: Element) => void;
declare var __observed: () => Element[];
