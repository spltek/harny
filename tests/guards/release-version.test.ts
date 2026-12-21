import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Guards the ONE number that appears in several places and is edited by hand in all of them.
 *
 * `package.json`'s `version` is what `release.yml` stamps onto the `.vsix`, names the tag after and
 * publishes to two registries; `CHANGELOG.md` is where the release notes come from. Nothing in the
 * build compares them, so a forgotten bump ships the new code under the previous version's notes — a
 * mistake whose only symptom arrives after publishing, which cannot be taken back.
 *
 * The history behind the stricter checks: while cutting 2.3.2 the changelog had **two sections with
 * no link reference at all** (`0.9.6`, `0.7.0`), which render as literal `[0.9.6]` text in the
 * release body — invisible where it is written, obvious where it is read. And `[0.7.0]` then got a
 * compare link against `v0.6.9`, a tag that has never existed: a chain of links nobody clicks until
 * a release, so the shape is checked here rather than trusted.
 *
 * And the LOCKFILE: 2.3.3 and 2.3.4 were both cut with `package-lock.json` still saying 2.3.2, because
 * the bump was done by hand in one file. It is the same number in a third place, and a lockfile that
 * disagrees with the manifest is what makes `npm ci` print a version nobody shipped.
 */
const ROOT = process.cwd();
const changelog = readFileSync(join(ROOT, "CHANGELOG.md"), "utf8");
const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
  version: string;
};

/** `## [1.2.3] - 2026-12-04` — the released form, as opposed to `## [Unreleased]`. */
const RELEASED = /^## \[(\d+\.\d+\.\d+)\] - (\d{4}-\d{2}-\d{2})$/gm;
const SECTIONS = [...changelog.matchAll(RELEASED)].map((m) => ({
  version: m[1],
  date: m[2],
}));
const REFS = new Set([...changelog.matchAll(/^\[([^\]]+)\]:\s+\S+$/gm)].map((m) => m[1]));

describe("the version the release publishes", () => {
  it("is a section of the changelog, so the notes describe the code that ships", () => {
    expect(SECTIONS.length, "no released section parsed out of CHANGELOG.md").toBeGreaterThan(0);
    expect(
      SECTIONS.map((s) => s.version),
      `package.json says ${manifest.version} and CHANGELOG.md has no "## [${manifest.version}] - <date>" section`,
    ).toContain(manifest.version);
  });

  it("is the TOP released section, and the dates run backwards from it", () => {
    // A section copy-pasted into the wrong place is how the newest release ends up described second.
    const dated = SECTIONS.map((s) => s.date);
    expect(dated, "the changelog's dates are not in descending order").toEqual([...dated].sort().reverse());
    expect(SECTIONS[0]?.version, "the newest section is not package.json's version").toBe(manifest.version);
  });

  it("leaves [Unreleased] present and EMPTY after the cut", () => {
    const head = /^## \[Unreleased\]$/m.exec(changelog);
    expect(head, "CHANGELOG.md has no [Unreleased] section").not.toBeNull();
    const body = changelog.slice(head!.index + head![0].length);
    const next = body.search(/^## \[/m);
    const between = next < 0 ? body : body.slice(0, next);
    expect(
      between.replace(/\s/g, ""),
      "an entry is still filed under [Unreleased] in a tree whose version is already released",
    ).toBe("");
  });

  it("gives every section a link reference, and every reference a section", () => {
    expect(
      SECTIONS.filter((s) => !REFS.has(s.version)).map((s) => s.version),
      "a section with no `[x.y.z]:` definition renders as bare brackets in the release body",
    ).toEqual([]);
    const versions = new Set(SECTIONS.map((s) => s.version));
    expect(
      [...REFS].filter((r) => r !== "Unreleased" && !versions.has(r)),
      "a link reference points at a version no section describes: a dead link",
    ).toEqual([]);
  });

  it("is also the version in the lockfile — both of them", () => {
    const lock = JSON.parse(readFileSync(join(ROOT, "package-lock.json"), "utf8")) as {
      version?: string;
      packages?: Record<string, { version?: string }>;
    };
    expect(lock.version, "package-lock.json's own version drifted from package.json").toBe(manifest.version);
    expect(
      lock.packages?.[""]?.version,
      'package-lock.json\'s `packages[""]` (what `npm ci` reads) drifted from package.json',
    ).toBe(manifest.version);
  });
});
