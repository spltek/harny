/**
 * Binary-content detection for the tools that present file TEXT (Read, Grep)
 * and for the attachment builder.
 *
 * Two layers, neither of which trusts the file EXTENSION:
 *  1. MAGIC BYTES — the content fingerprint (PDF, ZIP, OLE2, images, …), which
 *     also tells the caller WHAT the file is, best-effort;
 *  2. a byte HEURISTIC (NUL / control-character ratio) for everything without
 *     a known signature.
 * There is deliberately NO extension list: a generic container (e.g. ZIP) is
 * reported as such, and the MODEL combines it with the file name and its own
 * knowledge (a `.docx` is a ZIP, a `.dwg` is Autodesk, …) to decide how to
 * read/modify it. Enumerating subtypes here would always be partial.
 */

const SAMPLE_CHARS = 8000;

/**
 * Legacy helper for callers that ALREADY decoded a file to a UTF-8 string: a
 * decoded binary surfaces as NUL (\u0000) or U+FFFD replacement characters.
 * New code should prefer {@link detectBinary} on raw bytes.
 */
export function isBinaryText(text: string): boolean {
  const sample = text.slice(0, SAMPLE_CHARS);
  if (sample.includes("\u0000")) return true;
  const bad = sample.match(/\uFFFD/g)?.length ?? 0;
  if (sample.length > 0 && bad / sample.length > 0.02) return true;
  return false;
}

export interface BinaryInfo {
  /** True when the content must not be shown/inlined as text. */
  binary: boolean;
  /** Content-based format when recognized (e.g. "PDF", "PNG", "ZIP", "OLE2").
   * A generic container stays generic (ZIP, not "DOCX"): the model knows the
   * mapping from the file name. */
  format?: string;
}

/** Content signatures. Kept to >= 2 distinctive bytes so plain text cannot
 * match by accident (ambiguous 2-letter signatures like `BM`/`MZ` are omitted:
 * the byte heuristic still flags their real files as binary). */
const MAGIC: readonly { format: string; bytes: readonly number[]; offset?: number }[] = [
  { format: "PDF", bytes: [0x25, 0x50, 0x44, 0x46, 0x2d] }, // %PDF-
  { format: "PNG", bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  { format: "JPEG", bytes: [0xff, 0xd8, 0xff] },
  { format: "GIF", bytes: [0x47, 0x49, 0x46, 0x38] }, // GIF8
  { format: "ZIP", bytes: [0x50, 0x4b, 0x03, 0x04] }, // local file
  { format: "ZIP", bytes: [0x50, 0x4b, 0x05, 0x06] }, // empty archive
  { format: "ZIP", bytes: [0x50, 0x4b, 0x07, 0x08] }, // spanned
  { format: "GZIP", bytes: [0x1f, 0x8b] },
  { format: "BZIP2", bytes: [0x42, 0x5a, 0x68] }, // BZh
  { format: "XZ", bytes: [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00] },
  { format: "7Z", bytes: [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c] },
  { format: "RAR", bytes: [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07] },
  { format: "ZSTD", bytes: [0x28, 0xb5, 0x2f, 0xfd] },
  { format: "OLE2", bytes: [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1] }, // legacy .doc/.xls/.ppt
  { format: "ELF", bytes: [0x7f, 0x45, 0x4c, 0x46] },
  { format: "MACHO", bytes: [0xfe, 0xed, 0xfa, 0xce] },
  { format: "MACHO", bytes: [0xfe, 0xed, 0xfa, 0xcf] },
  { format: "MACHO", bytes: [0xce, 0xfa, 0xed, 0xfe] },
  { format: "MACHO", bytes: [0xcf, 0xfa, 0xed, 0xfe] },
  { format: "WASM", bytes: [0x00, 0x61, 0x73, 0x6d] },
  {
    format: "SQLITE",
    bytes: [0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33, 0x00],
  },
  { format: "TAR", bytes: [0x75, 0x73, 0x74, 0x61, 0x72], offset: 257 }, // "ustar"
];

function matches(head: Buffer, bytes: readonly number[], offset: number): boolean {
  return head.length >= offset + bytes.length && bytes.every((b, i) => head[offset + i] === b);
}

/** Byte heuristic for content WITHOUT a known signature: NUL is decisive, a
 * high ratio of control characters is not text. UTF-8 multibyte and Latin-1
 * bytes (>= 0x80) are treated as TEXT, so non-ASCII text is not misclassified. */
function looksBinary(bytes: Buffer): boolean {
  if (bytes.length === 0) return false;
  let control = 0;
  for (const b of bytes) {
    if (b === 0) return true;
    if ((b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0c && b !== 0x0d) || b === 0x7f) control++;
  }
  return control / bytes.length > 0.3;
}

/**
 * Detect whether the first bytes of a file are BINARY and, when possible, WHAT
 * the file is (content-based only). A generic container is reported as such
 * (ZIP), never guessed from the extension.
 */
export function detectBinary(head: Buffer): BinaryInfo {
  for (const m of MAGIC) {
    if (!matches(head, m.bytes, m.offset ?? 0)) continue;
    return { binary: true, format: m.format };
  }
  // WEBP is a RIFF container: "RIFF" at 0 and "WEBP" at 8.
  if (head.length >= 12 && head.toString("latin1", 0, 4) === "RIFF" && head.toString("latin1", 8, 12) === "WEBP") {
    return { binary: true, format: "WEBP" };
  }
  if (looksBinary(head)) return { binary: true };
  return { binary: false };
}

/** Human label for a detection result: "PDF", "ZIP", "Binary". */
export function describeBinary(info: BinaryInfo): string {
  return info.format ?? "Binary";
}

/** How much of a stream is examined to decide WHAT it is. A bounded head: a signature lives in the
 * first bytes, and scanning 50MB of output on every command would cost more than the answer is
 * worth. A NUL in this window is overwhelming evidence. */
export const BINARY_SAMPLE_BYTES = 64 * 1024;

const REPLACEMENT = "\uFFFD";

/** Decode bytes as text WITHOUT losing any of them: UTF-8 when the bytes ARE UTF-8, Latin-1
 * otherwise.
 *
 * Latin-1 maps every byte to exactly one code point: lossless AND reversible, where
 * `toString("utf8")` collapses many different bytes onto the same U+FFFD. That is the difference
 * between "the strings of this firmware show up as mojibake" and "the strings of this firmware are
 * gone" — and it matters exactly where an RE job lives (a CP1252 or Shift-JIS tool output). A stray
 * byte or two is not worth mojibaking pages of correct UTF-8, so the fallback needs a SYSTEMATIC
 * failure. */
export function decodeText(bytes: Buffer): string {
  const text = bytes.toString("utf8");
  let bad = 0;
  for (let i = text.indexOf(REPLACEMENT); i !== -1; i = text.indexOf(REPLACEMENT, i + 1)) bad++;
  if (bad === 0) return text;
  return bad * 1000 > text.length ? bytes.toString("latin1") : text;
}

/** The three representations the chat pipeline understands: inline text, an inline
 * image part, or a note saying WHAT the file is. */
export type ContentKind = "text" | "image" | "binary";

export interface ContentType {
  kind: ContentKind;
  /** Content-based format label ("PNG", "PDF", "ZIP", …) when recognized. */
  format?: string;
  /** MIME to declare on a `data:` URI. Present ONLY for `kind === "image"`, and only
   * for the formats the chat APIs accept: there is no guessed value. */
  mime?: string;
}

/** Image formats that `detectBinary` recognises AND that the providers accept as an
 * `image_url` / `data:` part. Deliberately closed: BMP has no unambiguous signature
 * (`BM` is two letters) and no provider takes it, so it stays `binary`. */
const IMAGE_MIME_BY_FORMAT: Readonly<Record<string, string>> = {
  PNG: "image/png",
  JPEG: "image/jpeg",
  GIF: "image/gif",
  WEBP: "image/webp",
};

/**
 * Classify the first bytes of a file into the representation to use: text to inline,
 * an image part to attach, or a binary to describe.
 *
 * The answer comes from the CONTENT, and that is the whole point. Every caller used to
 * decide from the extension, which lies in both directions:
 *  · a file with no extension (`Screenshot 2024-03-01 at 10.12.44`) was refused as
 *    "binary" even when it is a PNG;
 *  · a `.png` that is really the HTML of a FAILED download (a Cloudflare interstitial,
 *    a login page) was declared `image/png` and shipped to the provider as an invalid
 *    image — an error that reads like a model fault, and sent the reader hunting for
 *    the wrong bug.
 */
export function classifyContent(head: Buffer): ContentType {
  const info = detectBinary(head);
  if (!info.binary) return { kind: "text" };
  const mime = info.format ? IMAGE_MIME_BY_FORMAT[info.format] : undefined;
  if (mime && info.format) return { kind: "image", format: info.format, mime };
  return { kind: "binary", ...(info.format ? { format: info.format } : {}) };
}
