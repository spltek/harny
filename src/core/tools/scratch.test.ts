import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_SCRATCH_BYTES,
  appendScratch,
  extensionFor,
  notSavedLines,
  saveScratch,
  scratchLines,
  scratchName,
  scratchRoot,
} from "./scratch";

const created: string[] = [];
function dir(): string {
  const d = mkdtempSync(join(tmpdir(), "harny-scratch-test-"));
  created.push(d);
  return d;
}
afterEach(() => {
  for (const d of created.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("scratchRoot", () => {
  it("is per USER: two accounts on one machine never share the directory", () => {
    const root = scratchRoot();
    // `/tmp` is shared, so a fixed name would be created `0700` by whoever came first and every
    // write by the second would fail — silently, as "could not be saved", forever.
    const uid = typeof process.getuid === "function" ? String(process.getuid()) : undefined;
    expect(root.startsWith(tmpdir())).toBe(true);
    expect(root).toBe(join(tmpdir(), uid === undefined ? "harny" : `harny-${uid}`));
  });
});

describe("saveScratch", () => {
  it("creates the directory 0700 and writes the file 0600, and hands back the path", () => {
    const root = join(dir(), "nested");
    const path = saveScratch(root, "a.bin", Buffer.from([1, 2, 3]));

    expect(path).toBe(join(root, "a.bin"));
    expect(readFileSync(path!)).toEqual(Buffer.from([1, 2, 3]));
    if (process.platform !== "win32") {
      // A fetched page or a captured stream is this user's business: `/tmp` is world-readable.
      expect(statSync(root).mode & 0o777).toBe(0o700);
      expect(statSync(path!).mode & 0o777).toBe(0o600);
    }
  });

  it("never overwrites a name that is taken: the earlier answer may still be in use", () => {
    const root = dir();
    writeFileSync(join(root, "shot.png"), Buffer.from("first"));

    const path = saveScratch(root, "shot.png", Buffer.from("second"));

    expect(path).toBe(join(root, "shot-2.png"));
    expect(readFileSync(join(root, "shot.png"), "utf8")).toBe("first");
    expect(readFileSync(path!, "utf8")).toBe("second");
    // …and it keeps counting instead of ping-ponging on the same name.
    expect(saveScratch(root, "shot.png", Buffer.from("third"))).toBe(join(root, "shot-3.png"));
  });

  it("appends to a text file in that directory, `0700`/`0600`, one line per call", () => {
    // The debug log: it lives nowhere else, and nobody else has business reading it.
    const root = join(dir(), "nested");
    appendScratch("log.txt", "one\n", root);
    appendScratch("log.txt", "two\n", root);

    const path = join(root, "log.txt");
    expect(readFileSync(path, "utf8")).toBe("one\ntwo\n");
    if (process.platform !== "win32") {
      expect(statSync(root).mode & 0o777).toBe(0o700);
      expect(statSync(path).mode & 0o777).toBe(0o600);
    }
  });

  it("gives up instead of throwing: a scratch file is an ADDRESS, never the answer", () => {
    expect(saveScratch(undefined, "a.bin", Buffer.from([1]))).toBeUndefined();
    expect(saveScratch(dir(), "a.bin", Buffer.alloc(0))).toBeUndefined();

    // Somewhere that cannot be created: the caller must declare the bytes, not crash the tool.
    const unreadable = join(dir(), "ro");
    writeFileSync(unreadable, "not a directory");
    expect(saveScratch(join(unreadable, "sub"), "a.bin", Buffer.from([1]))).toBeUndefined();

    if (process.platform !== "win32") {
      const locked = dir();
      chmodSync(locked, 0o500);
      expect(saveScratch(locked, "a.bin", Buffer.from([1]))).toBeUndefined();
      chmodSync(locked, 0o700); // so afterEach can remove it
    }
  });

  it("keeps ONE body under the ceiling, and the caller declares the rest", () => {
    // The ceiling exists so a cache cannot fill a disk to hand the model a path it cannot afford
    // to read: the shell tool cuts at MAX_SCRATCH_BYTES before calling here.
    expect(MAX_SCRATCH_BYTES).toBe(5 * 1024 * 1024);
    const root = dir();
    const path = saveScratch(root, "big.bin", Buffer.alloc(MAX_SCRATCH_BYTES, 7));
    expect(existsSync(path!)).toBe(true);
  });
});

describe("names", () => {
  it("take the extension from the CONTENT, never from a claim", () => {
    expect(extensionFor("PNG")).toBe(".png");
    expect(extensionFor("GZIP")).toBe(".tar.gz");
    expect(extensionFor(undefined)).toBe(".bin");
    expect(extensionFor("SOMETHING NEW")).toBe(".bin");
  });

  it("are readable in a shell: timestamp, sanitised parts, and no path separator", () => {
    const at = new Date("2026-03-01T10:12:44.500Z");
    expect(scratchName(["example.com", "paper"], "PDF", at)).toBe("20260301-101244-example.com-paper.pdf");
    // A path in a name would write outside the directory; a leading dot would hide the file.
    expect(scratchName(["../../etc/passwd", ""], undefined, at)).toBe("20260301-101244-etc_passwd.bin");
  });
});

describe("notes", () => {
  it("say where the file is, that it is TEMPORARY, and that <path> is the line above", () => {
    const lines = scratchLines("/tmp/harny-501/20260301-101244-x.png", { again: "fetch the URL again" });

    expect(lines[0]).toBe("Saved to: /tmp/harny-501/20260301-101244-x.png");
    expect(lines[1]).toContain("temporary");
    expect(lines[1]).toContain("fetch the URL again");
    // A 100-character temp path repeated five times would be longer than the note it describes.
    expect(lines[2]).toContain("`<path>` is the path above");
    expect(lines[2]).toContain("xxd -l 256 <path>");
  });

  it("admit a body that was only PARTLY kept", () => {
    const lines = scratchLines("/tmp/x.bin", { again: "run the command again", truncatedBytes: 5 * 1024 * 1024 });
    expect(lines[1]).toContain("Only the first 5.0MB");
    expect(lines[1]).toContain("never captured");
  });

  it("hand over the way to GET the bytes when there is no file", () => {
    expect(notSavedLines("pipe it into a file.")).toEqual([
      "It is not on disk, so there is nothing to read here: pipe it into a file.",
    ]);
  });
});
