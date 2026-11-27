import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HARNY_HOME_ENV, resolveHome, safePathSegment } from "./home";

describe("resolveHome (config home only)", () => {
  let globalStorage: string;

  afterEach(() => {
    if (globalStorage) rmSync(globalStorage, { recursive: true, force: true });
  });

  it("defaults to the VS Code globalStorage folder", () => {
    globalStorage = mkdtempSync(join(tmpdir(), "harny-global-"));
    const { home } = resolveHome({ globalStorageFsPath: globalStorage, env: {} });
    expect(home).toBe(globalStorage);
  });

  it("honours the HARNY_HOME env override", () => {
    globalStorage = mkdtempSync(join(tmpdir(), "harny-global-"));
    const override = mkdtempSync(join(tmpdir(), "harny-override-"));
    const { home } = resolveHome({ globalStorageFsPath: globalStorage, env: { [HARNY_HOME_ENV]: override } });
    expect(home).toBe(override);
    rmSync(override, { recursive: true, force: true });
  });
});

describe("safePathSegment (the gate between an id and a folder name)", () => {
  const SESSION = "3f0a1c62-5d4b-4f27-9d3e-0b1a2c3d4e5f";

  it("accepts a session UUID verbatim, in either case", () => {
    expect(safePathSegment(SESSION)).toBe(SESSION);
    expect(safePathSegment(SESSION.toUpperCase())).toBe(SESSION.toUpperCase());
  });

  it("refuses everything that is not a UUID — refused, never sanitised", () => {
    const bad: (string | undefined)[] = [
      undefined,
      "",
      "   ",
      "..",
      "../../etc/passwd",
      "a/b",
      "s1", // a session id from someone else's scheme
      "3f0a1c62-5d4b-4f27-9d3e-0b1a2c3d4e5f/x",
      "3f0a1c62-5d4b-4f27-9d3e-0b1a2c3d4e5g", // one hex digit off
    ];
    for (const id of bad) expect(safePathSegment(id)).toBeUndefined();
  });
});
