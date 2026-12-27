import { describe, it, expect, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * `build/scripts/mutate.mjs` is the ONE door to a mutation run, and it took the place of 105
 * `mutate:<name>` scripts and two chains that had already drifted from the configs they named. A
 * dispatcher that quietly runs the WRONG config, or stops the batch without saying which config
 * stopped it, puts back exactly the failure it removed — and no other test in the tree looks at
 * it, because the suite never runs Stryker.
 *
 * So the script is driven as a process, in a TEMPORARY tree, twice removed from the real one:
 *  - the two real scripts (`mutate.mjs`, `mutation-configs.mjs`) are copied into a temp root, next
 *    to a `mutation-gate.mjs` STUB that only records the arguments;
 *  - `@stryker-mutator/core` is a stub `bin/stryker.js` under that root's `node_modules`, which is
 *    what `createRequire(import.meta.url).resolve` finds when the copy runs from there.
 *
 * What that buys is the whole dispatch contract in milliseconds instead of four minutes per config:
 * which configs a batch names, in which order, that `standalone` sits out, that `--update` reaches
 * the gate and only the gate, that a failure stops the batch and NAMES the config, and that a stale
 * config is refused before anything is measured.
 */
const ROOT = process.cwd();
const SCRIPTS = join(ROOT, "build", "scripts");
const REAL = join(SCRIPTS, "mutate.mjs");

/** The manifest the fake tree renders: two batchable configs, and one standalone. */
const FIXTURE = {
  base: {
    $schema: "../../node_modules/@stryker-mutator/core/schema/stryker-schema.json",
    tsconfigFile: "tsconfig.json",
    testRunner: "vitest",
    vitest: { configFile: "tests/vitest.config.mts" },
    tempDirName: ".cache/mutation/sandbox",
    coverageAnalysis: "perTest",
    reporters: ["json"],
    jsonReporter: { fileName: ".cache/mutation/mutation.json" },
    concurrency: 1,
    timeoutMS: 5000,
    thresholds: { high: 100, low: 100, break: 0 },
  },
  standalone: { solo: "sits out the batch in this fixture, on purpose" },
  configs: {
    beta: { mutate: ["src/beta.ts"] },
    alpha: { mutate: ["src/alpha.ts"] },
    gamma: { mutate: ["src/gamma.ts"] },
    solo: { mutate: ["src/solo.ts"] },
  },
};

/** Stryker stub: record the call, then fail or succeed per env. Real Stryker is never involved. */
const STRYKER_STUB = `
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
// Windows hands the config over with backslashes (path.join): record — and match the env — the way
// the assertions read it, so the dispatch contract is one contract on all three OSes.
const shown = args.map((arg) => arg.replaceAll("\\\\", "/"));
appendFileSync(process.env.MUTATE_TEST_LOG, \`stryker \${shown.join(" ")}\\n\`);
process.exit(process.env.MUTATE_TEST_STRYKER_FAIL === shown[1] ? 3 : 0);
`;

/** Gate stub: record the call (name, optional `--update`) and fail for the config named in env. */
const GATE_STUB = `
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(process.env.MUTATE_TEST_LOG, \`gate \${args.join(" ")}\\n\`);
process.exit(process.env.MUTATE_TEST_GATE_FAIL === args[0] ? 1 : 0);
`;

const temps: string[] = [];
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

/** A temp root that looks like the repo to `mutate.mjs`, and measures nothing real. */
function fakeTree(): { dir: string; log: string } {
  const dir = mkdtempSync(join(tmpdir(), "harny-mutate-"));
  temps.push(dir);
  const log = join(dir, "calls.log");

  mkdirSync(join(dir, "build", "scripts"), { recursive: true });
  mkdirSync(join(dir, "tests", "mutation"), { recursive: true });
  mkdirSync(join(dir, "node_modules", "@stryker-mutator", "core", "bin"), { recursive: true });

  copyFileSync(REAL, join(dir, "build", "scripts", "mutate.mjs"));
  copyFileSync(join(SCRIPTS, "mutation-configs.mjs"), join(dir, "build", "scripts", "mutation-configs.mjs"));
  writeFileSync(join(dir, "build", "scripts", "mutation-gate.mjs"), GATE_STUB);
  writeFileSync(
    join(dir, "node_modules", "@stryker-mutator", "core", "package.json"),
    JSON.stringify({ name: "@stryker-mutator/core", version: "0.0.0" }),
  );
  writeFileSync(join(dir, "node_modules", "@stryker-mutator", "core", "bin", "stryker.js"), STRYKER_STUB);
  writeFileSync(join(dir, "tests", "mutation", "configs.json"), `${JSON.stringify(FIXTURE, null, 2)}\n`);

  const emitted = spawnSync(process.execPath, ["build/scripts/mutation-configs.mjs"], { cwd: dir, encoding: "utf8" });
  expect(emitted.status, `the fixture's manifest did not render: ${emitted.stderr}`).toBe(0);
  writeFileSync(log, "");
  return { dir, log };
}

/** Run the copied dispatcher. Returns the process result AND the calls the stubs saw, in order. */
function mutate(dir: string, log: string, args: string[], env: Record<string, string> = {}) {
  const out = spawnSync(process.execPath, [join(dir, "build", "scripts", "mutate.mjs"), ...args], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, MUTATE_TEST_LOG: log, ...env },
  });
  return {
    status: out.status,
    stdout: out.stdout,
    stderr: out.stderr,
    calls: readFileSync(log, "utf8").split("\n").filter(Boolean),
  };
}

describe("the one door to a mutation run", () => {
  it("`--list` prints every declared name, and marks the standalone ones with their reason", () => {
    const { dir, log } = fakeTree();
    const out = mutate(dir, log, ["--list"]);
    expect(out.status).toBe(0);
    expect(out.stdout.trimEnd().split("\n")).toEqual([
      "alpha",
      "beta",
      "gamma",
      "solo  (standalone: sits out the batch in this fixture, on purpose)",
    ]);
    expect(out.calls, "--list must not measure anything").toEqual([]);
  });

  it("the real manifest lists 107 names, and only `default` sits out the batch", () => {
    const out = spawnSync(process.execPath, [REAL, "--list"], { cwd: ROOT, encoding: "utf8" });
    expect(out.status).toBe(0);
    const lines = out.stdout.trimEnd().split("\n");
    expect(lines.length, "one line per config").toBe(107);
    expect(
      lines.filter((line) => line.includes("(standalone:")).map((line) => line.split(" ")[0]),
      "a second standalone config is a decision, and the guard test says where to record it",
    ).toEqual(["default"]);
  });

  it("refuses a name the manifest does not declare, and says where the names are", () => {
    const { dir, log } = fakeTree();
    const out = mutate(dir, log, ["ghost"]);
    expect(out.status).toBe(2);
    expect(out.stderr).toContain('no config named "ghost"');
    expect(out.stderr).toContain("--list");
    expect(out.calls).toEqual([]);
  });

  it("refuses to be called with no target at all — there is no implicit default run", () => {
    const { dir, log } = fakeTree();
    for (const args of [[], ["--update"], ["--all-please"]]) {
      const out = mutate(dir, log, args);
      expect(out.status, args.join(" ") || "(no args)").toBe(2);
      expect(out.stderr).toContain("usage:");
      expect(out.calls).toEqual([]);
    }
  });

  it("`--all` measures every batchable config in name order, each one followed by its gate", () => {
    const { dir, log } = fakeTree();
    const out = mutate(dir, log, ["--all"]);
    expect(out.status).toBe(0);
    expect(out.calls).toEqual([
      "stryker run tests/mutation/alpha.conf.json",
      "gate alpha",
      "stryker run tests/mutation/beta.conf.json",
      "gate beta",
      "stryker run tests/mutation/gamma.conf.json",
      "gate gamma",
    ]);
    // `solo` is declared standalone: a batch that measures it is a decision nobody made.
    expect(out.calls.join("\n")).not.toContain("solo");
  });

  it("`--shard=i/n` partitions the batch by sorted name: every config runs in exactly one shard", () => {
    const first = fakeTree();
    const one = mutate(first.dir, first.log, ["--all", "--shard=1/2"]);
    expect(one.status).toBe(0);
    expect(one.stdout).toContain("shard 1/2 — 2 of 3 config(s)");
    expect(one.calls).toEqual([
      "stryker run tests/mutation/alpha.conf.json",
      "gate alpha",
      "stryker run tests/mutation/gamma.conf.json",
      "gate gamma",
    ]);

    const second = fakeTree();
    const two = mutate(second.dir, second.log, ["--all", "--shard=2/2"]);
    expect(two.stdout).toContain("shard 2/2 — 1 of 3 config(s)");
    expect(two.calls).toEqual(["stryker run tests/mutation/beta.conf.json", "gate beta"]);

    const covered = [...one.calls, ...two.calls].filter((call) => call.startsWith("stryker"));
    expect(covered.length, "a shard that repeats a config measures less than the batch says").toBe(3);
    expect(new Set(covered).size).toBe(3);
  });

  it("refuses a shard it cannot mean, and a shard on a single config", () => {
    const { dir, log } = fakeTree();
    for (const args of [
      ["--all", "--shard=0/2"],
      ["--all", "--shard=3/2"],
      ["--all", "--shard=1/0"],
      ["--all", "--shard=half"],
      ["alpha", "--shard=1/2"],
    ]) {
      const out = mutate(dir, log, args);
      expect(out.status, args.join(" ")).toBe(2);
      expect(out.calls, args.join(" ")).toEqual([]);
    }
  });

  it("`--update` reaches the GATE, and only the gate", () => {
    const batch = fakeTree();
    const all = mutate(batch.dir, batch.log, ["--all", "--update"]);
    expect(all.status).toBe(0);
    expect(all.calls).toEqual([
      "stryker run tests/mutation/alpha.conf.json",
      "gate alpha --update",
      "stryker run tests/mutation/beta.conf.json",
      "gate beta --update",
      "stryker run tests/mutation/gamma.conf.json",
      "gate gamma --update",
    ]);

    const one = fakeTree();
    const single = mutate(one.dir, one.log, ["alpha", "--update"]);
    expect(single.status).toBe(0);
    expect(single.calls).toEqual(["stryker run tests/mutation/alpha.conf.json", "gate alpha --update"]);
  });

  it("a gate that fails STOPS the batch and names the config that stopped it", () => {
    const { dir, log } = fakeTree();
    const out = mutate(dir, log, ["--all"], { MUTATE_TEST_GATE_FAIL: "alpha" });
    expect(out.status).toBe(1);
    expect(out.stderr).toContain('the gate failed for "alpha"');
    expect(out.stderr).toContain("the batch stops here");
    expect(out.calls, "beta is never measured after alpha's gate failed").toEqual([
      "stryker run tests/mutation/alpha.conf.json",
      "gate alpha",
    ]);
  });

  it("a Stryker failure is reported as Stryker's, and the gate never reads a report nobody wrote", () => {
    const { dir, log } = fakeTree();
    const out = mutate(dir, log, ["--all"], { MUTATE_TEST_STRYKER_FAIL: "tests/mutation/alpha.conf.json" });
    expect(out.status).toBe(1);
    expect(out.stderr).toContain('stryker failed for "alpha" (exit 3)');
    expect(out.calls).toEqual(["stryker run tests/mutation/alpha.conf.json"]);
  });

  it("refuses a STALE config before spending a minute: a hand-edited floor measures nothing", () => {
    const { dir, log } = fakeTree();
    const path = join(dir, "tests", "mutation", "alpha.conf.json");
    const conf = JSON.parse(readFileSync(path, "utf8")) as { thresholds: { break: number } };
    conf.thresholds.break = 50;
    writeFileSync(path, `${JSON.stringify(conf, null, 2)}\n`);

    const out = mutate(dir, log, ["alpha"]);
    expect(out.status).toBe(1);
    expect(out.stderr).toContain("not what the manifest renders");
    expect(out.stderr).toContain("node build/scripts/mutation-configs.mjs");
    expect(out.calls, "no Stryker run and no gate over a config the manifest does not describe").toEqual([]);
  });
});
