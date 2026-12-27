#!/usr/bin/env node
/**
 * ONE manifest, N generated Stryker configs: `tests/mutation/configs.json` is the source of truth.
 *
 * A ratchet used to cost three edits that could disagree: a `tests/mutation/<name>.conf.json`
 * copied from its neighbour (107 files, 11 identical keys each), an `npm run mutate:<name>` script
 * (105 of them), and a slot in the `mutate:ratchet` chain. They had already disagreed: a
 * `set-active.conf.json` existed with no script and no chain, `mutate:baseline` named 77 configs
 * while the ratchet named 105, and every one of those was a matrix that measures nothing while
 * looking exactly like one that measures something.
 *
 * The manifest keeps the shared keys ONCE, in `base`, and per config only what differs: `mutate`
 * and `thresholds`. Everything else is rendered:
 *
 *   node build/scripts/mutation-configs.mjs           # write the files the manifest describes
 *   node build/scripts/mutation-configs.mjs --check   # exit 1 when the disk is not that
 *
 * `tests/guards/mutation-manifest.test.ts` runs `--check` with the suite, and
 * `build/scripts/mutate.mjs` refuses to run a config that is stale — a matrix measured over
 * yesterday's range is worse than no matrix, because it reports a number about code it never read.
 *
 * `mutate` is the one thing a config cannot inherit: an empty one mutates nothing and Stryker
 * would happily report 100 % of zero. `tests/mutation/configs.json` is hand-written; the
 * `<name>.conf.json` files beside it are OUTPUTS — edit the manifest, not them.
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Overridable so the guard test can prove `--check` against a temporary copy of the manifest. */
const DIR = process.env.MUTATION_CONF_DIR ?? join("tests", "mutation");
const MANIFEST = join(DIR, "configs.json");

/** The order the keys are written in. A generated file that reorders itself is a diff nobody reads. */
const ORDER = [
  "$schema",
  "tsconfigFile",
  "testRunner",
  "vitest",
  "tempDirName",
  "mutate",
  "coverageAnalysis",
  "reporters",
  "jsonReporter",
  "concurrency",
  "timeoutMS",
  "thresholds",
];

/** Per-config overrides, and nothing else: a typo in a key name would otherwise be a field Stryker
 *  ignores — a matrix silently measuring less than the manifest says. */
const OVERRIDES = new Set(["mutate", "thresholds"]);

const die = (message, code = 2) => {
  console.error(`mutation-configs: ${message}`);
  process.exit(code);
};

const check = process.argv.slice(2).includes("--check");

if (!existsSync(MANIFEST)) die(`no manifest at ${MANIFEST}`);

const manifest = JSON.parse(readFileSync(MANIFEST, "utf8"));
const base = manifest.base ?? {};
const configs = manifest.configs ?? {};

const unrendered = Object.keys(base).filter((key) => !ORDER.includes(key));
if (unrendered.length) die(`base carries field(s) no config would ever emit: ${unrendered.join(", ")}`);

/** One config, in `ORDER`, or the reason it cannot be written. */
function render(name, entry) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) die(`configs.${name}: the name must be kebab-case (it is a file name)`);
  const extra = Object.keys(entry).filter((key) => !OVERRIDES.has(key));
  if (extra.length) die(`configs.${name}: only ${[...OVERRIDES].join(" / ")} may be overridden, not ${extra.join(", ")}`);
  if (!Array.isArray(entry.mutate) || entry.mutate.length === 0)
    die(`configs.${name}: "mutate" must be a non-empty list — an empty matrix reports 100 % of nothing`);

  const conf = {};
  for (const key of ORDER) {
    if (key === "mutate") conf.mutate = entry.mutate;
    else if (key === "thresholds") conf.thresholds = entry.thresholds ?? base.thresholds;
    else if (key in base) conf[key] = base[key];
  }
  const missing = ORDER.filter((key) => !(key in conf));
  if (missing.length) die(`configs.${name}: no value for ${missing.join(", ")} (in the entry or in "base")`);
  return `${JSON.stringify(conf, null, 2)}\n`;
}

const rendered = new Map(Object.entries(configs).map(([name, entry]) => [name, render(name, entry)]));
const onDisk = readdirSync(DIR)
  .filter((file) => file.endsWith(".conf.json"))
  .map((file) => file.replace(/\.conf\.json$/, ""));

/** A file on disk with no entry in the manifest is a matrix nobody declares: nothing launches it,
 *  nothing checks it, and its survivors baseline keeps the gate quiet about code it no longer
 *  measures. It is never deleted here — deleting a name is a decision, not a side effect. */
const orphan = onDisk.filter((name) => !rendered.has(name)).sort();

const stale = [...rendered]
  .filter(([name, text]) => {
    const path = join(DIR, `${name}.conf.json`);
    return !existsSync(path) || readFileSync(path, "utf8") !== text;
  })
  .map(([name]) => name);

if (check) {
  if (!stale.length && !orphan.length) {
    console.log(`mutation-configs: ${rendered.size} config(s) match the manifest`);
    process.exit(0);
  }
  if (stale.length)
    console.error(
      `mutation-configs: ${stale.length} config(s) are not what the manifest renders:\n  ${stale.join("\n  ")}\n` +
        `run \`node build/scripts/mutation-configs.mjs\` and commit the result`,
    );
  if (orphan.length)
    console.error(`mutation-configs: ${orphan.length} file(s) no manifest entry declares:\n  ${orphan.join("\n  ")}`);
  process.exit(1);
}

for (const [name, text] of rendered) writeFileSync(join(DIR, `${name}.conf.json`), text);
console.log(`mutation-configs: wrote ${rendered.size} config(s)`);
if (orphan.length) {
  console.error(
    `mutation-configs: ${orphan.length} file(s) no manifest entry declares (left alone):\n  ${orphan.join("\n  ")}`,
  );
  process.exit(1);
}
