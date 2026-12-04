import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HARNY_HOME_ENV, resolveHome } from "./home";

describe("resolveHome (config home only)", () => {
  let globalStorage: string;

  afterEach(() => {
    if (globalStorage) rmSync(globalStorage, { recursive: true, force: true });
  });

  it("defaults to the VS Code globalStorage folder", () => {
    globalStorage = mkdtempSync(join(tmpdir(), "harny-global-"));
    const { home, source } = resolveHome({ globalStorageFsPath: globalStorage, env: {} });
    expect(home).toBe(globalStorage);
    // `source` is what decides whether the folder's OWN mode may be set (`hardenHome`): ours, not theirs.
    expect(source).toBe("default");
  });

  it("honours the HARNY_HOME env override", () => {
    globalStorage = mkdtempSync(join(tmpdir(), "harny-global-"));
    const override = mkdtempSync(join(tmpdir(), "harny-override-"));
    const { home, source } = resolveHome({ globalStorageFsPath: globalStorage, env: { [HARNY_HOME_ENV]: override } });
    expect(home).toBe(override);
    expect(source).toBe("env");
    rmSync(override, { recursive: true, force: true });
  });

  it("treats a blank or whitespace-only HARNY_HOME as absent", () => {
    globalStorage = mkdtempSync(join(tmpdir(), "harny-global-"));
    for (const env of [{ [HARNY_HOME_ENV]: "" }, { [HARNY_HOME_ENV]: "   " }]) {
      expect(resolveHome({ globalStorageFsPath: globalStorage, env })).toEqual({
        home: globalStorage,
        source: "default",
      });
    }
  });
});
