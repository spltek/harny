import { describe, it, expect, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * `tests/mutation/configs.json` is the source of truth for the 107 Stryker matrices; the
 * `<name>.conf.json` files beside it are rendered from it by `build/scripts/mutation-configs.mjs`.
 *
 * The reason this guard exists: the same fact used to be written in THREE places that could
 * disagree — the config file, an `npm run mutate:<name>` script, and a slot in a chain — and they
 * had. `set-active.conf.json` had no script and no chain (a matrix that measured nothing while
 * looking exactly like one that did), `mutate:baseline` named 77 configs where `mutate:ratchet`
 * named 105. So the files are generated now, and one test asks the generator whether the disk is
 * what the manifest says, which is the only way a generated file can be trusted to stay generated.
 *
 * What it pins, and why each one is a real failure mode:
 *  1. the disk matches the manifest (a hand-edited config is a manifest nobody can reason about);
 *  2. `--check` is not vacuous (a generator that always exits 0 would pass (1) forever);
 *  3. no config exists that no manifest entry declares, and none declared is missing;
 *  4. every `mutate` entry is a file that exists, and a range is a range that file has — a stale
 *     path or a slid range makes Stryker report 100 % of nothing, exit 0, and look green;
 *  5. every config is measured by the batch, or is standalone WITH a reason (the drift list above);
 *  6. `break` ≤ `low` ≤ `high` and above zero: a floor mistyped above the score fails every run,
 *     one at zero is a config whose result nobody will ever read;
 *  7. every config has a survivors baseline — the gate dies without one, hours after the edit;
 *  8. the package.json carries no per-config script: one door, `npm run mutate -- <name>`;
 *  9. no module under `src/` is unmeasured unless it is on the debt list —
 *     `tests/mutation/unmutated.json` — and that list can only shrink.
 */
const ROOT = process.cwd();
const DIR = join(ROOT, "tests", "mutation");
const SCRIPT = join(ROOT, "build", "scripts", "mutation-configs.mjs");

type Entry = { mutate: string[]; thresholds?: { high: number; low: number; break: number } };
type Manifest = { base: Record<string, unknown>; standalone: Record<string, string>; configs: Record<string, Entry> };

const manifest = JSON.parse(readFileSync(join(DIR, "configs.json"), "utf8")) as Manifest;
const names = Object.keys(manifest.configs).sort();

const generate = (args: string[], dir: string) =>
  spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: ROOT,
    env: { ...process.env, MUTATION_CONF_DIR: dir },
    encoding: "utf8",
  });

const temps: string[] = [];
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

describe("the Stryker manifest", () => {
  it("renders exactly the configs on disk", () => {
    const out = generate(["--check"], DIR);
    expect(out.stderr, "the disk is not what tests/mutation/configs.json renders").toBe("");
    expect(out.status).toBe(0);
    expect(out.stdout).toContain(`${names.length} config(s) match the manifest`);
  });

  it("`--check` is a real check: it fails on a tampered config and emit repairs it", () => {
    const dir = mkdtempSync(join(tmpdir(), "harny-mutconf-"));
    temps.push(dir);
    copyFileSync(join(DIR, "configs.json"), join(dir, "configs.json"));

    expect(generate(["--check"], dir).status, "an empty directory cannot match a manifest").toBe(1);
    expect(generate([], dir).status, "emit").toBe(0);
    expect(generate(["--check"], dir).status, "after emit").toBe(0);

    // the smallest possible tamper: a hand-edited floor on ONE config
    const path = join(dir, "git.conf.json");
    const conf = JSON.parse(readFileSync(path, "utf8")) as { thresholds: { break: number } };
    conf.thresholds.break = 50;
    writeFileSync(path, `${JSON.stringify(conf, null, 2)}\n`);
    const stale = generate(["--check"], dir);
    expect(stale.status).toBe(1);
    expect(stale.stderr).toContain("git");
    expect(generate([], dir).status).toBe(0);
    expect(generate(["--check"], dir).status).toBe(0);

    // a file no entry declares is a matrix nobody launches: named, and never silently deleted
    writeFileSync(join(dir, "ghost.conf.json"), "{}\n");
    const orphan = generate(["--check"], dir);
    expect(orphan.status).toBe(1);
    expect(orphan.stderr).toContain("ghost");
    expect(existsSync(join(dir, "ghost.conf.json"))).toBe(true);
  });

  it("has one file per declared config and no other", () => {
    const onDisk = readdirSync(DIR)
      .filter((file) => file.endsWith(".conf.json"))
      .map((file) => file.replace(/\.conf\.json$/, ""))
      .sort();
    expect(names.length).toBeGreaterThan(0);
    expect(onDisk).toEqual(names);
  });

  it("every `mutate` entry is a file that exists, and a range that file has", () => {
    const bad: string[] = [];
    for (const name of names) {
      for (const entry of manifest.configs[name].mutate) {
        const m = /^(.+?)(?::(\d+)-(\d+))?$/.exec(entry);
        if (!m) {
          bad.push(`${name}: ${entry} is not a path or a path:start-end`);
          continue;
        }
        const [, file, start, end] = m;
        const path = join(ROOT, file);
        if (!existsSync(path)) {
          bad.push(`${name}: ${file} does not exist`);
          continue;
        }
        if (start !== undefined) {
          const lines = readFileSync(path, "utf8").split("\n").length;
          if (Number(start) < 1 || Number(start) > Number(end) || Number(end) > lines)
            bad.push(`${name}: ${file}:${start}-${end} is outside a ${lines}-line file`);
        }
      }
    }
    expect(bad, "a stale path or a slid range measures nothing and reports 100 % of it").toEqual([]);
  });

  it("every config is measured by the batch, or standalone with a reason on record", () => {
    // `default` is the umbrella — it mutates the agent loop's five modules as one window — and it
    // is the only config allowed to sit out `npm run mutate:all`. A second one is a decision, and
    // the way to make it is to come here and say so.
    expect(Object.keys(manifest.standalone).sort()).toEqual(["default"]);
    for (const [name, reason] of Object.entries(manifest.standalone)) {
      expect(name in manifest.configs, `${name} is standalone but not a config`).toBe(true);
      expect(typeof reason, `${name} must say WHY it sits out the batch`).toBe("string");
      expect(reason.trim().length).toBeGreaterThan(0);
    }
  });

  it("every config's thresholds are ordered and above zero", () => {
    const bad: string[] = [];
    for (const name of names) {
      const t = manifest.configs[name].thresholds ?? (manifest.base.thresholds as Entry["thresholds"]);
      if (!t) {
        bad.push(`${name}: no thresholds at all`);
        continue;
      }
      if (!(t.break > 0)) bad.push(`${name}: break ${t.break} — a floor at zero gates nothing`);
      if (!(t.break <= t.low && t.low <= t.high))
        bad.push(`${name}: ${t.high}/${t.low}/${t.break} is not high ≥ low ≥ break`);
    }
    expect(bad).toEqual([]);
  });

  it("every config has a survivors baseline — the gate dies without one, minutes into a run", () => {
    const baseline = JSON.parse(readFileSync(join(DIR, "survivors-baseline.json"), "utf8")) as {
      configs: Record<string, unknown>;
    };
    expect(Object.keys(baseline.configs).sort()).toEqual(names);
  });

  it("the package.json keeps ONE door: no per-config `mutate:<name>` script can drift again", () => {
    const scripts = (
      JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> }
    ).scripts;
    expect(
      Object.keys(scripts)
        .filter((key) => key.startsWith("mutate:"))
        .sort(),
    ).toEqual(["mutate:all", "mutate:baseline"]);
    expect(scripts.mutate).toBe("node build/scripts/mutate.mjs");
    expect(scripts["mutate:all"]).toBe("node build/scripts/mutate.mjs --all");
    expect(scripts["mutate:baseline"]).toBe("node build/scripts/mutate.mjs --all --update");
  });

  it("the unmeasured modules are a written-down debt: the list pins them, and it only shrinks", () => {
    // A matrix that measures nothing reports 100 % of it, and the suite cannot see that. The
    // opposite hole is the silent one: a NEW module under src/ that no config names — nothing
    // fails, nothing is reported, and the measured surface quietly stops covering the tree. So the
    // debt is written down in `tests/mutation/unmutated.json` and pinned by EQUALITY: a module
    // that is measured-and-unlisted fails, and so does a listed module that got a matrix (its line
    // has to go). There is no path that grows the list without an edit someone made on purpose.
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((entry) => {
        const path = join(dir, entry);
        return statSync(path).isDirectory() ? walk(path) : [path];
      });
    const modules = walk(join(ROOT, "src"))
      .map((path) => path.slice(ROOT.length + 1).replaceAll("\\", "/"))
      .filter((path) => /\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path) && !/\.d\.ts$/.test(path))
      .sort();
    expect(modules.length, "the walk found no modules: this test would pass over nothing").toBeGreaterThan(200);

    const measured = new Set<string>();
    for (const name of names)
      for (const entry of manifest.configs[name].mutate) measured.add(entry.replace(/:\d+-\d+$/, ""));

    const listed = (JSON.parse(readFileSync(join(DIR, "unmutated.json"), "utf8")) as { files: string[]; note: string })
      .files;
    expect(new Set(listed).size, "a module is listed twice").toBe(listed.length);
    expect([...listed].sort(), "unmutated.json must stay sorted").toEqual(listed);

    const computed = modules.filter((path) => !measured.has(path));
    expect(
      computed.filter((path) => !listed.includes(path)),
      "module(s) under src/ that no matrix measures and unmutated.json does not declare — add a matrix to tests/mutation/configs.json, or add the path to unmutated.json on purpose",
    ).toEqual([]);
    expect(
      listed.filter((path) => !computed.includes(path)),
      "unmutated.json names a module that is measured now (or gone): delete its line — the debt only shrinks",
    ).toEqual([]);
  });
});
