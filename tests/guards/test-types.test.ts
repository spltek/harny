import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Guards the TYPE CHECK of the tests — the one gap the compiler had in this repo.
 *
 * `tsconfig.json` EXCLUDES `**\/*.test.ts` (they do not go into `dist`), so a test double that
 * silently stops satisfying an interface still compiles and fails only at runtime, if at all.
 * That is not hypothetical: `SessionSendPort.drain` went from `Promise<void>` to
 * `Promise<boolean>` and NINE fakes in the suite kept returning `Promise<void>` — the tests
 * type-checked, ran, and the two that cared about the answer went green for the wrong reason
 * (the loop stopped after one item and nobody had asserted a second).
 *
 * The suite carries real debt (see the baseline), so this cannot be `errors === 0` today and
 * never will be by accident. It is a RATCHET instead, the same shape as the mutation gate: the
 * number may only go DOWN. A new interface break shows up as +1 here, in `npm test`, before it
 * becomes a red test that looks like a logic bug.
 *
 * Measured caveat, which is why the debt itself is worth lowering: when a literal already carries a
 * property error, TypeScript reports THAT one and skips the "missing properties" diagnostic for the
 * same literal — a broken fake can therefore hide behind an existing error in the same file. A file
 * at zero is fully checked; 111 of the 162 test files are not there yet.
 */
const ROOT = process.cwd();
const BASELINE = join(ROOT, "tests", "guards", "test-types-baseline.json");
const baseline = JSON.parse(readFileSync(BASELINE, "utf8")) as {
  config: string;
  measured: string;
  errors: number;
};

/** The LOCAL compiler: `npx` would hit the network on a cold cache, and the version that runs
 *  here must be the one a developer has installed. */
const TSC = join(ROOT, "node_modules", "typescript", "bin", "tsc");

describe("test typecheck ratchet", () => {
  it("no commit may ADD type errors to the suite", () => {
    const run = spawnSync(process.execPath, [TSC, "-p", join(ROOT, baseline.config)], {
      encoding: "utf8",
      // 491 lines of diagnostics today: the buffer must not be the thing that fails.
      maxBuffer: 16 * 1024 * 1024,
      timeout: 180_000,
    });
    const output = `${run.stdout ?? ""}${run.stderr ?? ""}`;
    const errors = output.split("\n").filter((line) => /error TS\d+/.test(line));

    // A crashed compiler is not a clean run: `spawnSync` reports it in `error`, and a NON-ZERO
    // status with nothing parsed is how `tsc` fails on a broken config or a missing binary — as
    // opposed to a suite at zero diagnostics, which exits 0 and prints nothing (the end state this
    // ratchet is trying to reach, and the one case a naive "no output = broken" would invert).
    expect(run.error, "tsc did not run").toBeUndefined();
    if (run.status !== 0 && errors.length === 0) {
      throw new Error(`tsc exited ${run.status} without a single diagnostic:\n${output.slice(0, 2000)}`);
    }

    if (errors.length > baseline.errors) {
      // The first few are the actionable ones; the count says how far off this is.
      throw new Error(
        `type errors in tests: ${errors.length}, baseline ${baseline.errors} (+${errors.length - baseline.errors}).\n` +
          `A test double that no longer satisfies the interface it stands in for is the usual cause —\n` +
          `fix it rather than raising tests/guards/test-types-baseline.json.\n\n` +
          errors.slice(0, 15).join("\n"),
      );
    }
    if (errors.length < baseline.errors) {
      // The ratchet only goes down: a lower number left unrecorded is free headroom for the next
      // commit to spend without anyone deciding to.
      throw new Error(
        `type errors in tests: ${errors.length}, baseline ${baseline.errors}. You FIXED some — ` +
          `set "errors": ${errors.length} in tests/guards/test-types-baseline.json (and "measured" to today).`,
      );
    }
    expect(errors.length).toBe(baseline.errors);
  });
});
