#!/usr/bin/env node
/**
 * The one door to a mutation run.
 *
 *   npm run mutate -- <name>          measure one config, then the no-NEW-survivor gate
 *   npm run mutate -- --list          the names the manifest declares
 *   npm run mutate:all                every config (each one measured, then gated)
 *   npm run mutate:all -- --shard=3/7 one night's slice of the batch, for CI (i of n, by name order)
 *   npm run mutate:baseline           the same, accepting today's holes into the baseline
 *   npm run mutate -- <name> --update accept this config's holes into the baseline, and stop there
 *
 * It replaces 105 hand-written `mutate:<name>` scripts and the two chains (`mutate:ratchet`,
 * `mutate:baseline`) that had already drifted from the configs they named: the chain listed 105 of
 * them, `mutate:baseline` 77, and `set-active.conf.json` was in neither. A list of names in a
 * package.json is a list nobody keeps in step with a directory of files — so the names now come
 * from `tests/mutation/configs.json`, the same file the configs are generated from.
 *
 * Two things it will not do:
 *  - run a STALE config. `mutation-configs.mjs --check` runs first, because a matrix whose range
 *    moved measures whatever is there now and reports a number about code it never read;
 *  - stop at the first failure of a batch and pretend the rest passed: it stops, and it says which
 *    config stopped it.
 *
 * `--shard=i/n` exists because 106 matrices do not fit in one nightly job: it takes every n-th name
 * of the batchable list, by SORTED name, so seven nights of shard 1/7 … 7/7 cover the batch exactly
 * once — the partition is a rule, not a hand-kept list that drifts.
 */
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { join } from "node:path";

const CONF_DIR = join("tests", "mutation");
const MANIFEST = join(CONF_DIR, "configs.json");

const die = (message, code = 2) => {
  console.error(`mutate: ${message}`);
  process.exit(code);
};

if (!existsSync(MANIFEST)) die(`no manifest at ${MANIFEST}`);

const manifest = JSON.parse(readFileSync(MANIFEST, "utf8"));
const configs = manifest.configs ?? {};
/** Declared by the manifest as not part of the batch, each for a reason the guard test reads. */
const standalone = manifest.standalone ?? {};
const names = Object.keys(configs).sort();

const [first, ...rest] = process.argv.slice(2);
const update = rest.includes("--update") || first === "--update";

const showList = () =>
  names.forEach((name) => console.log(standalone[name] ? `${name}  (standalone: ${standalone[name]})` : name));

if (first === "--list") {
  showList();
  process.exit(0);
}

let targets;
if (first === "--all") targets = names.filter((name) => !(name in standalone));
else if (!first || first.startsWith("--"))
  die("usage: node build/scripts/mutate.mjs <name> | --all [--shard=i/n] | --list  [--update]");
else {
  if (!(first in configs)) die(`no config named "${first}" — \`npm run mutate -- --list\` for the names`);
  targets = [first];
}

/** `--shard=3/7`: the i-th of n slices of the batch. A rule over sorted names, not a second list. */
const shardArg = rest.find((arg) => arg.startsWith("--shard"));
if (shardArg !== undefined) {
  const parsed = /^--shard=(\d+)\/(\d+)$/.exec(shardArg);
  if (!parsed) die(`--shard takes i/n (as in --shard=3/7), not "${shardArg}"`);
  const index = Number(parsed[1]);
  const count = Number(parsed[2]);
  if (count < 1 || index < 1 || index > count) die(`--shard i/n needs 1 <= i <= n, not ${index}/${count}`);
  if (first !== "--all") die("--shard slices a batch: give it with --all, not with one config");
  const whole = targets;
  targets = whole.filter((_, position) => position % count === index - 1);
  console.log(`mutate: shard ${index}/${count} — ${targets.length} of ${whole.length} config(s)`);
}

/** The Stryker CLI, resolved (not looked up on PATH: this also runs as a bare `node` invocation). */
const stryker = (() => {
  try {
    return createRequire(import.meta.url).resolve("@stryker-mutator/core/bin/stryker.js");
  } catch {
    return null;
  }
})();

const run = (cmd, args) => spawnSync(cmd, args, { stdio: "inherit", shell: process.platform === "win32" }).status;

/** A stale config is a measurement of the wrong code: refuse before spending the minutes. */
if (run(process.execPath, ["build/scripts/mutation-configs.mjs", "--check"]) !== 0)
  die("the configs on disk are not what the manifest renders — run `node build/scripts/mutation-configs.mjs`", 1);

for (const [index, name] of targets.entries()) {
  if (targets.length > 1) console.log(`\nmutate: [${index + 1}/${targets.length}] ${name}`);
  const conf = join(CONF_DIR, `${name}.conf.json`);
  const ran = stryker ? run(process.execPath, [stryker, "run", conf]) : run("stryker", ["run", conf]);
  if (ran !== 0) die(`stryker failed for "${name}" (exit ${ran}) — nothing else was measured`, 1);
  const gate = [join("build", "scripts", "mutation-gate.mjs"), name];
  if (update) gate.push("--update");
  const gated = run(process.execPath, gate);
  if (gated !== 0)
    die(`the gate failed for "${name}" (exit ${gated})${targets.length > 1 ? " — the batch stops here" : ""}`, 1);
}
