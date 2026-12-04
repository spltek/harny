import { afterEach, describe, expect, it } from "vitest";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_SCRATCH_BYTES,
  appendScratch,
  contentName,
  decodeDataUri,
  extensionFor,
  materializePasted,
  notSavedLines,
  pastedAssetPath,
  saveScratch,
  saveScratchExact,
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

/**
 * Whether a MODE can refuse anything here.
 *
 * It cannot for uid 0, which bypasses the permission bits (CAP_DAC_OVERRIDE), and it cannot on
 * Windows, where the bits are advisory and the ACL decides. A test that expects `0500` to stop a
 * write therefore holds only on an account the mode can stop — the verdict belongs to this predicate
 * and not to whichever machine runs the suite. A root container, which is how a good part of the
 * world runs a test suite, was the environment that found it: the write succeeded, the assertion
 * failed, and no code had changed.
 */
const MODE_CANNOT_DENY = process.platform === "win32" || process.getuid?.() === 0;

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

    // Somewhere that cannot be created — a FILE where a directory would have to be (ENOTDIR, and
    // portable to every account): the caller must declare the bytes, not crash the tool.
    const unreadable = join(dir(), "ro");
    writeFileSync(unreadable, "not a directory");
    expect(saveScratch(join(unreadable, "sub"), "a.bin", Buffer.from([1]))).toBeUndefined();
  });

  // The same `catch` as the case above, entered through EACCES instead of ENOTDIR: worth a test where
  // a mode can refuse, and not a reason to paint the suite red where it cannot. The cleanup is in
  // `finally` because the restore used to sit AFTER the assertion — a failure there left the folder
  // `0500`, the `afterEach` could not remove it either, and the log reported the cleanup error on top
  // of the one that mattered.
  it.skipIf(MODE_CANNOT_DENY)("gives up on a directory the process cannot write to", () => {
    const locked = dir();
    try {
      chmodSync(locked, 0o500);
      expect(saveScratch(locked, "a.bin", Buffer.from([1]))).toBeUndefined();
    } finally {
      chmodSync(locked, 0o700);
    }
  });

  it("numbers a collision AFTER the extension, never inside the name", () => {
    // `shot-2.png` opens in a viewer; `shot.png-2` does not, and the model retypes these by hand.
    const root = dir();
    writeFileSync(join(root, "shot.png"), "1");
    expect(saveScratch(root, "shot.png", Buffer.from("2"))).toBe(join(root, "shot-2.png"));
  });

  it("numbers a name with no extension, and one that STARTS with a dot", () => {
    const root = dir();
    writeFileSync(join(root, "data"), "1");
    expect(saveScratch(root, "data", Buffer.from("2"))).toBe(join(root, "data-2"));
    // `.env` has a dot at index 0 and no extension: splitting there would produce `-2.env`.
    writeFileSync(join(root, ".env"), "1");
    expect(saveScratch(root, ".env", Buffer.from("2"))).toBe(join(root, ".env-2"));
  });

  it("stops at a hundred copies: past that it is a loop, not a cache", () => {
    const root = dir();
    writeFileSync(join(root, "x.bin"), "0");
    for (let n = 2; n <= 100; n++) writeFileSync(join(root, `x-${n}.bin`), String(n));
    expect(saveScratch(root, "x.bin", Buffer.from("new"))).toBeUndefined();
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

  it("answer for EVERY format they claim to know — a hole here is a `.bin` nobody notices", () => {
    const table: Array<[string, string]> = [
      ["JPEG", ".jpg"],
      ["GIF", ".gif"],
      ["WEBP", ".webp"],
      ["PDF", ".pdf"],
      ["ZIP", ".zip"],
      ["BZIP2", ".bz2"],
      ["XZ", ".xz"],
      ["ZSTD", ".zst"],
      ["7Z", ".7z"],
      ["RAR", ".rar"],
      ["ELF", ".elf"],
      ["MACHO", ".macho"],
      ["WASM", ".wasm"],
      ["SQLITE", ".sqlite"],
      ["OLE2", ".ole2"],
      ["TAR", ".tar"],
    ];
    for (const [format, ext] of table) expect(extensionFor(format), format).toBe(ext);
  });

  it("are readable in a shell: timestamp, sanitised parts, and no path separator", () => {
    const at = new Date("2026-03-01T10:12:44.500Z");
    expect(scratchName(["example.com", "paper"], "PDF", at)).toBe("20260301-101244-example.com-paper.pdf");
    // A path in a name would write outside the directory; a leading dot would hide the file.
    expect(scratchName(["../../etc/passwd", ""], undefined, at)).toBe("20260301-101244-etc_passwd.bin");
    // Uppercase SURVIVES (the class is case-insensitive): lowercasing it would rename a document.
    expect(scratchName(["ABC def"], undefined, at)).toBe("20260301-101244-ABC_def.bin");
    expect(scratchName(["a/b c"], undefined, at)).toBe("20260301-101244-a_b_c.bin");
    // A RUN of unusable characters collapses into ONE underscore: `a__b` is a name nobody typed.
    expect(scratchName(["a  b"], undefined, at)).toBe("20260301-101244-a_b.bin");
    expect(scratchName(["a///b"], undefined, at)).toBe("20260301-101244-a_b.bin");
    // Every leading and trailing dot, not just the last one.
    expect(scratchName(["x.."], undefined, at)).toBe("20260301-101244-x.bin");
    expect(scratchName(["..."], undefined, at)).toBe("20260301-101244.bin");
    // A part long enough to be a paragraph is one nobody retypes: 40 characters, then it stops.
    expect(scratchName(["z".repeat(80)], undefined, at)).toBe(`20260301-101244-${"z".repeat(40)}.bin`);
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

describe("a PASTED attachment: an address derived from the bytes", () => {
  // A real PNG signature: `classifyContent` must recognize it, or the extension is a guess.
  const png = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from([0, 0, 0, 13])]);
  const uri = (bytes: Buffer) => `data:image/png;base64,${bytes.toString("base64")}`;

  it("computes the SAME name for the same bytes, so nothing has to be stored", () => {
    // This is what replaces a path in the transcript: "where is it" is arithmetic over the bytes
    // the message still holds, not a column somebody has to keep in sync.
    expect(contentName(png, "PNG")).toBe(contentName(png, "PNG"));
    expect(contentName(png, "PNG")).not.toBe(contentName(Buffer.from("other"), "PNG"));
  });

  it("takes the extension from what the bytes ARE, not from the URI that carried them", () => {
    expect(contentName(png, "PNG")).toMatch(/^pasted-[0-9a-f]{16}\.png$/);
    expect(contentName(Buffer.from("%PDF-1.7\n"), "PDF")).toMatch(/\.pdf$/);
    expect(contentName(png, undefined)).toMatch(/\.bin$/);
  });

  it("writes the copy ONCE and reuses it: the name IS the digest", () => {
    const root = dir();
    const first = materializePasted(uri(png), root);
    const second = materializePasted(uri(png), root);

    expect(first).toBe(join(root, contentName(png, "PNG")));
    // Not `-2`: a second file with the same name could only hold the same bytes.
    expect(second).toBe(first);
    expect(readFileSync(first!)).toEqual(png);
    if (process.platform !== "win32") expect(statSync(first!).mode & 0o777).toBe(0o600);
  });

  it("reports the address WITHOUT writing, and admits when there is nothing there", () => {
    const root = dir();
    expect(pastedAssetPath(uri(png), root)).toBeUndefined();
    // Not a path invented for a file that is not there: that is a lie the model pays for with a
    // failed read.
    expect(readdirSync(root)).toEqual([]);

    const path = materializePasted(uri(png), root);
    expect(pastedAssetPath(uri(png), root)).toBe(path);
  });

  it("re-materialises a copy the OS deleted: the transcript still holds the bytes", () => {
    const root = dir();
    const path = materializePasted(uri(png), root)!;
    rmSync(path);
    expect(pastedAssetPath(uri(png), root)).toBeUndefined();
    // Nothing was recorded anywhere, so the same call still knows exactly where to put it.
    expect(materializePasted(uri(png), root)).toBe(path);
  });

  it("falls back to a plain `harny` where there is no uid (Windows), and does not crash", () => {
    // `%TEMP%` is already per-user there; inventing a suffix would create a second directory.
    const original = Object.getOwnPropertyDescriptor(process, "getuid");
    Object.defineProperty(process, "getuid", { value: undefined, configurable: true });
    try {
      expect(scratchRoot()).toBe(join(tmpdir(), "harny"));
    } finally {
      if (original) Object.defineProperty(process, "getuid", original);
    }
  });

  it("gives no address for bytes it cannot decode", () => {
    const root = dir();
    expect(decodeDataUri("https://example.com/a.png")).toBeUndefined();
    // A URI is the WHOLE string: a `data:` buried inside a sentence is not an attachment.
    expect(decodeDataUri("junk data:image/png;base64,AAAA")).toBeUndefined();
    expect(decodeDataUri("data:image/png;base64,")).toBeUndefined();
    expect(decodeDataUri("data:image/png;base64,====")).toBeUndefined();
    expect(materializePasted("data:image/png;base64,", root)).toBeUndefined();
    expect(pastedAssetPath("not a uri", root)).toBeUndefined();
  });

  it("reads the bytes the URI actually carries, not the type it CLAIMS", () => {
    // A `data:text/plain` holding a PNG signature is still a PNG: the extension comes from the
    // content, exactly as for a fetched body.
    const lying = `data:text/plain;base64,${png.toString("base64")}`;
    expect(materializePasted(lying, dir())).toMatch(/\.png$/);
  });

  it("tolerates the whitespace a copied data URI picks up", () => {
    const root = dir();
    expect(decodeDataUri(`  ${uri(png)}\n`)).toEqual(png);
    expect(materializePasted(`\n${uri(png)}  `, root)).toBe(materializePasted(uri(png), root));
  });

  it("has nowhere to put the copy when there is no root, and says so instead of guessing", () => {
    expect(saveScratchExact(undefined, "x.png", png)).toBeUndefined();
    expect(materializePasted(uri(png), "")).toBeUndefined();
  });

  it("creates the directory on the FIRST paste, with the same 0700/0600 as any other write", () => {
    const root = join(dir(), "nested");
    const path = saveScratchExact(root, contentName(png, "PNG"), png)!;
    expect(readFileSync(path)).toEqual(png);
    if (process.platform !== "win32") {
      expect(statSync(root).mode & 0o777).toBe(0o700);
      expect(statSync(path).mode & 0o777).toBe(0o600);
    }
  });
});
