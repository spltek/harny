import { describe, it, expect } from "vitest";
import { chmodSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeFileSystem } from "./file-system";

describe("nodeFileSystem", () => {
  it("writes atomically (no temp leftovers), reports dirs and realpaths", () => {
    const dir = mkdtempSync(join(tmpdir(), "harny-fs-"));
    try {
      const f = join(dir, "a.jsonl");
      nodeFileSystem.writeText(f, "hello\n");
      expect(nodeFileSystem.readText(f)).toBe("hello\n");
      // Atomic write = temp sibling + rename: no `*.tmp-*` must remain.
      expect(readdirSync(dir).filter((n) => n.includes(".tmp-"))).toEqual([]);
      expect(nodeFileSystem.isDirectory(dir)).toBe(true);
      expect(nodeFileSystem.isDirectory(f)).toBe(false);
      expect(nodeFileSystem.realpath(f)).toContain("a.jsonl");
      expect(nodeFileSystem.realpath(join(dir, "missing"))).toContain("missing"); // fallback
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("readBytes returns only the first N bytes (content sniffing)", () => {
    const dir = mkdtempSync(join(tmpdir(), "harny-fs-"));
    try {
      const f = join(dir, "bin.dat");
      writeFileSync(f, Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x01, 0x02, 0x03, 0x04, 0x05]));
      expect(nodeFileSystem.readBytes(f, 5).toString("latin1")).toBe("%PDF-");
      expect(nodeFileSystem.readBytes(f).length).toBe(10); // default cap larger than the file
      expect(nodeFileSystem.readBytes(f, 0).length).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("readBytes reads a WINDOW, clamped to what the file has past the offset", () => {
    // The offset is a byte position, so the two clamps are independent: the length must not run past
    // the end (a hex view of the last byte is one byte, not a row padded with nulls the file never
    // had), and an offset past the end is an empty window, not a crash or a wrap-around.
    const dir = mkdtempSync(join(tmpdir(), "harny-fs-"));
    try {
      const f = join(dir, "bin.dat");
      writeFileSync(f, Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x01, 0x02, 0x03]));
      expect(nodeFileSystem.readBytes(f, 3, 2).toString("latin1")).toBe("DF-");
      expect(nodeFileSystem.readBytes(f, 99, 6).length).toBe(2);
      expect(nodeFileSystem.readBytes(f, 4, 7).length).toBe(1);
      expect(nodeFileSystem.readBytes(f, 4, 8).length).toBe(0);
      expect(nodeFileSystem.readBytes(f, 4, 99).length).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "applies a requested mode — including to a file an older version left open",
    () => {
      // The config file holds the API key in plaintext: `0644` (what a fresh file gets under a usual
      // umask) hands it to every other account. Three cases, and the third is the one an upgrade
      // meets: the file already exists with the WRONG bits, and a save must repair it.
      const dir = mkdtempSync(join(tmpdir(), "harny-fs-"));
      const bits = (p: string): string => (statSync(p).mode & 0o777).toString(8);
      try {
        const fresh = join(dir, "fresh.json");
        nodeFileSystem.writeText(fresh, "{}\n", 0o600);
        expect(bits(fresh)).toBe("600");
        // No mode asked for: the platform default, untouched by this API.
        const plain = join(dir, "plain.json");
        nodeFileSystem.writeText(plain, "{}\n");
        expect(bits(plain)).toBe((0o666 & ~process.umask()).toString(8));
        // The upgrade: 0644 on disk, then a save WITH the mode asked for.
        const old = join(dir, "old.json");
        writeFileSync(old, "{}\n");
        chmodSync(old, 0o644);
        nodeFileSystem.writeText(old, '{"apiKey":"sk-x"}\n', 0o600);
        expect(bits(old)).toBe("600");
        // The content is the new one, and the atomic write left no temp behind.
        expect(nodeFileSystem.readText(old)).toContain("sk-x");
        expect(readdirSync(dir).filter((n) => n.includes(".tmp-"))).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
