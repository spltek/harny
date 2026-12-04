/**
 * This file is a POINTER, not a second configuration.
 *
 * The real config lives in `tests/vitest.config.mts`, and `npm test` passes it explicitly
 * (`vitest run --config tests/vitest.config.mts`) — that is why it lives outside the root at all.
 * The DEFAULT invocation has no `--config`: a stray `npx vitest`, the play button in the editor,
 * the Vitest extension. All of them resolve `vitest.config.*` from the repo root, find nothing, and
 * fall back to Vite's stock pattern (every test file in the tree), which sweeps
 * `.cache/stryker-tmp/sandbox-*` — the MUTATED COPIES of this very suite. The run then reports
 * thousands of failures that belong to code nobody is editing, and not one of them is real: a
 * sandbox is a mutant, and it fails on purpose. Losing the `vscode` alias makes it worse, since
 * every file importing the editor fails to resolve before a single test runs.
 *
 * So the root re-exports the one config: the `include` stays `src/*(star)` and `tests/*(star)`,
 * `.cache` can never be matched, and the alias, the plugins and the setup files are the same bytes
 * as `npm test`. There is still exactly ONE configuration to keep correct — `tests/guards/
 * vitest-config.test.ts` fails if this file ever grows an `include` of its own.
 *
 * The extension is `.mts`, not `.ts`, for two reasons: this package is CommonJS (no `"type":
 * "module"`), so ESM syntax in a `.ts` file makes Vite print "loaded as CommonJS" on every run; and
 * it keeps the file visible as ESM to the reader, which is what `export { default }` is. It is
 * excluded from the `.vsix` by name — `.vscodeignore`'s `**` + `.ts` glob does not match `.mts`.
 */
export { default } from "./tests/vitest.config.mts";
