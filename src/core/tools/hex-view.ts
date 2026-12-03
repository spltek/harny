import { formatSize } from "./path-utils";

/**
 * The byte projection `Read` offers where Analyze has no `xxd`.
 *
 * Kept apart from the tool on purpose: this is arithmetic and formatting over a `Buffer`, with no
 * filesystem, no arguments bag and no policy — the tool decides WHETHER a call is a byte call, this
 * decides only what the bytes look like. That is also what makes it testable without a tool.
 */

/** Bytes per row. Sixteen is `xxd`/`hexdump -C`'s own width: a reader comparing this output with a
 * dump taken in Build sees the same columns. */
export const HEX_COLUMNS = 16;

/** One window's ceiling. Enough for an ELF header, a section table or a magic scan; 1 KB of hex is
 * already 64 rows, i.e. a screenful and several thousand tokens. */
export const MAX_HEX_BYTES = 1024;

/** Window used when the caller asked for bytes but not how many. */
export const DEFAULT_HEX_BYTES = 256;

/** A window, or the reason the request cannot be answered. */
export type ByteWindow = { offset: number; length: number; asked: number } | { error: string };

const asInt = (raw: unknown): number | undefined => {
  // Only `null` needs naming. `Number(undefined)` is NaN and `undefined < 0` is false, so an absent
  // argument is already handled by what follows — a guard for it would be a branch no input can tell
  // apart, i.e. a hole the mutation score would report for ever.
  if (raw === null) return undefined; // a JSON null means "no value", not "the position 0"
  const n = Number(raw);
  return Number.isFinite(n) ? Math.trunc(n) : undefined;
};

/**
 * Reads the two byte parameters — `undefined` when the caller did not ask for a byte view at all.
 *
 * The two families are mutually exclusive rather than merged: `offset`/`limit` are LINE numbers and
 * `byte_offset`/`byte_limit` are BYTES, so a call carrying both is a model confusing the two, and
 * guessing which one it meant would answer a question nobody asked. Offset is not allowed to be
 * negative (a byte position is not an index from the end, unlike `offset`) and the length is
 * clamped rather than refused, since a window smaller than requested still answers the question —
 * the footer says the cap was applied.
 */
export function byteWindow(args: Record<string, unknown>): ByteWindow | undefined {
  const offset = asInt(args.byte_offset);
  const length = asInt(args.byte_limit);
  if (offset === undefined && length === undefined) return undefined;
  if (args.offset !== undefined || args.limit !== undefined) {
    return {
      error: "`offset`/`limit` count LINES, `byte_offset`/`byte_limit` count BYTES: ask for one or the other.",
    };
  }
  if ((offset ?? 0) < 0) {
    return { error: "`byte_offset` must be 0 or more: a byte position is counted from the start of the file." };
  }
  // Named rather than inlined: `length ?? DEFAULT_HEX_BYTES` would hide the default inside the
  // comparison, where a mutation of `??` cannot be told apart (0 is the only value that differs,
  // and 0 fails `< 1` either way). Spelled out, both halves are reachable by a test.
  const asked = length === undefined ? DEFAULT_HEX_BYTES : length;
  if (asked < 1) {
    return { error: "`byte_limit` must be at least 1: a window of no bytes is not a question." };
  }
  return { offset: offset ?? 0, length: Math.min(asked, MAX_HEX_BYTES), asked };
}

/**
 * `xxd`-shaped rows: an eight-digit offset, two groups of eight bytes, then the printable bytes.
 *
 * The offset column carries `start`, so a window taken at 0x3a0 says 0x3a0 instead of renumbering
 * from zero — the number a reader compares against a header field is the file's own position. The
 * padding on the last short row keeps the gutter aligned; a non-printable byte shows as `.` and
 * never as itself, because a raw `\u0000` in a tool result is a defect no reader can see.
 */
export function hexDump(bytes: Buffer, start: number): string {
  const rows: string[] = [];
  for (let i = 0; i < bytes.length; i += HEX_COLUMNS) {
    const row = bytes.subarray(i, i + HEX_COLUMNS);
    const cells: string[] = [];
    for (let j = 0; j < HEX_COLUMNS; j++) {
      cells.push(j < row.length ? row[j].toString(16).padStart(2, "0") : "  ");
    }
    const ascii = [...row].map((b) => (b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : ".")).join("");
    rows.push(
      `${(start + i).toString(16).padStart(8, "0")}  ${cells.slice(0, 8).join(" ")}  ${cells.slice(8).join(" ")}  |${ascii}|`,
    );
  }
  return rows.join("\n");
}

/**
 * Where this window sits in the file, and whether asking again is worth it.
 *
 * A hex view of a 12 MB executable that does not say "12 MB" invites the reader to believe the dump
 * IS the file. The cap is reported too, because a silently shortened window looks like the caller's
 * own `byte_limit` was honoured — and it is reported against the CAP, not against what came back:
 * a window cut short by the end of the file was shorter than asked for a reason the reader can see
 * in the same line, and calling that a cap would name the wrong cause.
 */
export function hexFooter(window: { offset: number; shown: number; total: number; asked: number }): string {
  const at = (n: number): string => `0x${n.toString(16)}`;
  const capped = window.asked > MAX_HEX_BYTES ? `; asked ${window.asked}, capped at ${MAX_HEX_BYTES}` : "";
  const tail =
    window.offset + window.shown < window.total
      ? " — another `byte_offset` shows what follows"
      : " — this is the end of the file";
  return (
    `[bytes ${at(window.offset)}–${at(window.offset + window.shown - 1)} of ${window.total} ` +
    `(${formatSize(window.total)})${capped}${tail}]`
  );
}
