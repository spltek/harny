import { describe, it, expect } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { canonicalPath, formatSize, isImagePath, resolvePath } from "./path-utils";

describe("canonicalPath", () => {
  it("returns a directory's ONE spelling, and it is stable", () => {
    const dir = mkdtempSync(join(tmpdir(), "harny-canon-"));
    try {
      const once = canonicalPath(dir);
      expect(canonicalPath(once)).toBe(once);
      // Absolute and without a trailing separator: it is a NAME, not a decoration.
      expect(once).not.toMatch(/[\\/]$/);
      expect(resolve(once)).toBe(once);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves a link to its TARGET, so an aliased workspace is the workspace", (ctx) => {
    const parent = mkdtempSync(join(tmpdir(), "harny-canon-"));
    const target = join(parent, "real");
    const alias = join(parent, "alias");
    try {
      mkdirSync(target);
      // A junction needs no elevation on Windows; on POSIX the type argument is ignored.
      try {
        symlinkSync(target, alias, "junction");
      } catch {
        ctx.skip(); // this process may not create links here: nothing to assert
      }
      expect(canonicalPath(alias)).toBe(canonicalPath(target));
      expect(canonicalPath(alias)).not.toBe(alias);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it("hands back a path that does not exist instead of throwing", () => {
    // Canonicalising is an improvement, never a requirement: the caller may be asking about a file
    // it is about to create.
    const missing = join(tmpdir(), "harny-not-here", "nope", "a.ts");
    expect(canonicalPath(missing)).toBe(missing);
  });
});

describe("resolvePath", () => {
  it("returns the cwd for empty input", () => {
    expect(resolvePath(undefined, "/workspace")).toBe("/workspace");
    expect(resolvePath("", "/workspace")).toBe("/workspace");
  });

  it("keeps absolute paths", () => {
    expect(resolvePath("/tmp/a.txt", "/workspace")).toBe("/tmp/a.txt");
  });

  it("accepts Windows absolute paths (drive letter and UNC) on ANY platform", () => {
    expect(resolvePath("C:\\proj\\a.ts", "C:\\ws")).toBe("C:\\proj\\a.ts");
    expect(resolvePath("C:/proj/a.ts", "C:\\ws")).toBe("C:/proj/a.ts");
    expect(resolvePath("\\\\server\\share\\a.ts", "C:\\ws")).toBe("\\\\server\\share\\a.ts");
  });

  it("resolves relative paths against the cwd", () => {
    expect(resolvePath("src/main.ts", "/workspace")).toBe(resolve("/workspace", "src/main.ts"));
  });

  it("expands ~ to the home directory", () => {
    expect(resolvePath("~", "/workspace")).toBe(homedir());
    expect(resolvePath("~/a/b.ts", "/workspace")).toBe(join(homedir(), "a/b.ts"));
  });
});

describe("isImagePath", () => {
  it("detects common image extensions", () => {
    expect(isImagePath("a.jpg")).toBe(true);
    expect(isImagePath("a.jpeg")).toBe(true);
    expect(isImagePath("a.png")).toBe(true);
    expect(isImagePath("a.gif")).toBe(true);
    expect(isImagePath("a.webp")).toBe(true);
    expect(isImagePath("a.bmp")).toBe(true);
  });

  it("rejects non-image paths", () => {
    expect(isImagePath("a.txt")).toBe(false);
    expect(isImagePath("a.ts")).toBe(false);
  });
});

describe("formatSize", () => {
  it("formats bytes, KB and MB", () => {
    expect(formatSize(512)).toBe("512B");
    expect(formatSize(2048)).toBe("2.0KB");
    expect(formatSize(5 * 1024 * 1024)).toBe("5.0MB");
  });
});
