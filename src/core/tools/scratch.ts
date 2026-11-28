import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BINARY_SAMPLE_BYTES, classifyContent } from "./binary";
import { formatSize } from "./path-utils";

/**
 * Where bytes that exist NOWHERE ELSE are materialised, and the one note that says so.
 *
 * The contract this module exists for: a byte is written to disk only when no cheaper place
 * already keeps it —
 *
 * - a message's payload lives in the MESSAGE (`sessions.db` holds the data URI), so nothing is
 *   copied beside it: a second version is free to disagree with the transcript after the first edit;
 * - a file on disk is addressed by its PATH (the bytes are the user's, and copying them would
 *   duplicate somebody else's data);
 * - what a tool FETCHED or a command PRINTED exists only in this process for a moment, so it goes
 *   here — the OS's scratch directory, which already has a janitor and a size policy. Harny does
 *   not own it, does not sweep it, and does not keep a folder for it in its own home.
 *
 * The debug log lands here too (`appendScratch`): it is a file that lives nowhere else and that
 * nobody else has any business reading.
 *
 * Everything here is best-effort: a full disk, a read-only temp dir or a file the user's other
 * account created must cost an ADDRESS, never the answer — so every failure returns `undefined`
 * and the caller declares what the bytes were instead.
 */

/** Ceiling for ONE materialised body. Past this the bytes are declared and NOT kept: a cache that
 * can hold a 50MB capture would fill a disk to hand the model a path it cannot afford to read
 * anyway (`xxd -l 256` reads 256 bytes of it). The note says to narrow the command instead. */
export const MAX_SCRATCH_BYTES = 5 * 1024 * 1024;

/** `<tmpdir>/harny-<uid>`.
 *
 * The uid is not decoration: `/tmp` is shared, so a second user on the same machine would find the
 * directory already there (owned `0700` by someone else) and every write would fail — silently, as
 * "could not be saved", forever. On Windows there is no `getuid`, and `%TEMP%` is already per-user. */
export function scratchRoot(): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  return join(tmpdir(), uid === undefined ? "harny" : `harny-${uid}`);
}

/** `20260301-101244`: sortable, unambiguous, and short enough to retype in a shell. */
export function stamp(now: Date = new Date()): string {
  return now
    .toISOString()
    .replace(/\.\d+Z$/, "")
    .replace(/[-:]/g, "")
    .replace("T", "-");
}

/** Extension for a materialised body, from the CONTENT and never from a name (a `.png` that is
 * really a Cloudflare challenge page is exactly the lie this avoids). */
const EXT_BY_FORMAT: Readonly<Record<string, string>> = {
  PNG: ".png",
  JPEG: ".jpg",
  GIF: ".gif",
  WEBP: ".webp",
  PDF: ".pdf",
  ZIP: ".zip",
  GZIP: ".tar.gz",
  BZIP2: ".bz2",
  XZ: ".xz",
  ZSTD: ".zst",
  "7Z": ".7z",
  RAR: ".rar",
  ELF: ".elf",
  MACHO: ".macho",
  WASM: ".wasm",
  SQLITE: ".sqlite",
  OLE2: ".ole2",
  TAR: ".tar",
};

export function extensionFor(format: string | undefined): string {
  return (format && EXT_BY_FORMAT[format]) || ".bin";
}

/** `20260301-101244-<parts>` + the extension of what the bytes ACTUALLY are. Every part is
 * flattened: a `/` in a name would write outside the directory, and a leading dot would hide it. */
export function scratchName(parts: string[], format: string | undefined, now: Date = new Date()): string {
  const clean = parts
    .map((p) =>
      p
        .replace(/[^a-z0-9._-]+/gi, "_")
        .replace(/^[._]+|[._]+$/g, "")
        .slice(0, 40),
    )
    .filter(Boolean);
  return [stamp(now), ...clean].join("-") + extensionFor(format);
}

/**
 * Write `bytes` into `root`, flat, and return the path — or `undefined` when there is nowhere to
 * write or the write fails.
 *
 * `0700`/`0600`: a fetched page or a captured stream is this user's business; `/tmp` is
 * world-readable by default on Linux. A name already taken is NOT overwritten — it gets `-2`,
 * `-3`… because the model may still be reading the file that has it, and silently replacing it
 * would turn an earlier answer into a lie nobody can trace.
 */
export function saveScratch(root: string | undefined, name: string, bytes: Buffer): string | undefined {
  if (!root || bytes.length === 0) return undefined;
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    let path = join(root, name);
    if (existsSync(path)) {
      const dot = name.lastIndexOf(".");
      const base = dot > 0 ? name.slice(0, dot) : name;
      const ext = dot > 0 ? name.slice(dot) : "";
      let n = 2;
      while (existsSync(path) && n < 100) path = join(root, `${base}-${n++}${ext}`);
      if (existsSync(path)) return undefined; // a hundred of them is a loop, not a cache
    }
    writeFileSync(path, bytes, { mode: 0o600 });
    return path;
  } catch {
    return undefined;
  }
}

/**
 * The ADDRESS of a PASTED attachment: derived from its bytes, stored nowhere.
 *
 * This is the whole trick, and the reason a paste needs no field to keep. A pasted image has no
 * path, so the only thing that can address it is the content itself: the same bytes always
 * compute the same name, which makes "where is it" arithmetic instead of a column — and a copy the
 * OS deleted comes back by recomputing it from the message that still holds the bytes.
 */
export function contentName(bytes: Buffer, format: string | undefined): string {
  return `pasted-${createHash("sha256").update(bytes).digest("hex").slice(0, 16)}${extensionFor(format)}`;
}

/** `data:<mime>;base64,<payload>` → bytes — or `undefined` for anything else: a URI that cannot be
 * decoded is not worth a guess, and the caller says the address is missing rather than inventing
 * one. */
export function decodeDataUri(uri: string): Buffer | undefined {
  const m = /^data:[^;,]*;base64,([\s\S]+)$/.exec(uri.trim());
  if (!m) return undefined;
  try {
    const bytes = Buffer.from(m[1], "base64");
    return bytes.length > 0 ? bytes : undefined;
  } catch {
    return undefined;
  }
}

/** Write content-addressed bytes. An EXISTING file with that name already holds the same bytes —
 * the name IS the digest — so it is returned untouched instead of being given a `-2`, which is what
 * {@link saveScratch} must do for names that are only labels. */
export function saveScratchExact(root: string | undefined, name: string, bytes: Buffer): string | undefined {
  if (!root) return undefined;
  const path = join(root, name);
  return existsSync(path) ? path : saveScratch(root, name, bytes);
}

/** The file a PASTED attachment lives in, written ON DEMAND — or `undefined` when the bytes cannot
 * be decoded or there is nowhere to write.
 *
 * Called where the pixels LEAVE the context (an image withdrawn from the turn, the span a
 * summarizer is about to replace), never while they are still being sent: an image that lives its
 * own turn produces no file at all, and that is the common case. */
export function materializePasted(dataUri: string, root: string = scratchRoot()): string | undefined {
  const bytes = decodeDataUri(dataUri);
  if (!bytes) return undefined;
  const kind = classifyContent(bytes.subarray(0, BINARY_SAMPLE_BYTES));
  return saveScratchExact(root, contentName(bytes, kind.format), bytes);
}

/** The same address WITHOUT writing: `undefined` when the copy is not on disk right now.
 *
 * For a caller that only has to MENTION an address it did not create — the span a summarizer
 * reads, whose pasted images were materialised when they left their turn. A path invented for a
 * file that is not there is a lie the model pays for with a failed read. */
export function pastedAssetPath(dataUri: string, root: string = scratchRoot()): string | undefined {
  const bytes = decodeDataUri(dataUri);
  if (!bytes) return undefined;
  const kind = classifyContent(bytes.subarray(0, BINARY_SAMPLE_BYTES));
  const path = join(root, contentName(bytes, kind.format));
  return existsSync(path) ? path : undefined;
}

/**
 * Append one LINE to a text file in the scratch directory, creating the directory (`0700`) and the
 * file (`0600`) on the way.
 *
 * Both properties are the point of not just calling `appendFileSync(join(tmpdir(), name))`: `/tmp`
 * is shared between users and readable by all of them by default, and a debug log holds model
 * names, session ids and prompts — this user's business, not the machine's. The fixed name was the
 * other half of the bug: two accounts appending to the same file disagreed about who owns it and
 * with which mode.
 */
export function appendScratch(name: string, line: string, root: string = scratchRoot()): void {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  appendFileSync(join(root, name), line, { mode: 0o600 });
}

/**
 * The note for a body that WAS materialised: where it is, that it is TEMPORARY, and how to read it
 * as text. Identical in every tool that writes here, because the contract is the tool's, not the
 * tool's author's: the model must not have to learn three wordings of the same address.
 */
export function scratchLines(saved: string, opts: { again: string; truncatedBytes?: number }): string[] {
  const lines = [`Saved to: ${saved}`];
  if (opts.truncatedBytes) {
    lines.push(`Only the first ${formatSize(opts.truncatedBytes)} of it: the rest was never captured.`);
  }
  lines.push(`This is a temporary file: the OS may delete it at any time — ${opts.again} if it is gone.`);
  // `<path>` is the placeholders for the line above, spelled out: repeating a 100-character temp
  // path five times would make the note longer than the answer it describes.
  lines.push(
    "Look at it with a projection (`<path>` is the path above): `file <path>`, `xxd -l 256 <path>`, " +
      "`strings -a <path>`, `od -A x -t x1z <path>`, or `base64 <path>` for a lossless copy.",
  );
  return lines;
}

/** …and the note for a body that was NOT, which must hand over the way to get it in one step
 * instead of pretending a file exists. `<command>` is the caller's own contract. */
export function notSavedLines(projectionHint: string): string[] {
  return [`It is not on disk, so there is nothing to read here: ${projectionHint}`];
}
