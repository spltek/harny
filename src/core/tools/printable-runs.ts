/**
 * The printable runs of a binary: the text a binary is made of, and the offsets it lives at.
 *
 * This is `strings(1)` as a pure function — one pass, no I/O, no policy. It answers exactly one
 * question ("which stretches of this file are text, and where?") because the tools around it cannot:
 * a binary has no lines, so a line search sees nothing, and a hex window shows sixteen bytes at a
 * time, so `find` over a 10 MB image would be ten thousand calls.
 *
 * ASCII only, deliberately: a multi-byte UTF-8 character is not part of a run, exactly as
 * `strings -e s` behaves. Widening it would need a per-encoding decision that nothing has asked for.
 */

/** Shortest stretch worth calling text: below four, random bytes produce a run every few bytes. */
export const MIN_RUN = 4;

/** Characters shown before / after a match. A run is not a string — see {@link matchContext}. */
export const CONTEXT_BEFORE = 16;
export const CONTEXT_AFTER = 64;

/** One stretch of printable text and the BYTE OFFSET it starts at in the file. */
export interface Run {
  /** Byte offset of the first character, counted from the start of the file. */
  offset: number;
  /** The characters, printable ASCII only. */
  text: string;
}

const isPrintable = (byte: number): boolean => byte >= 0x20 && byte <= 0x7e;

/**
 * Every run of at least `minRun` printable ASCII characters in `bytes`, in file order.
 *
 * Runs are the unit because an offset inside a run is what makes the answer usable: `0x1a3f0` is a
 * place a hex window can open, whereas a character index into a decoded string is a place that no
 * other tool in the room accepts.
 */
export function printableRuns(bytes: Uint8Array, minRun: number = MIN_RUN): Run[] {
  const runs: Run[] = [];
  let start = -1;
  // `i < bytes.length` — and the mutant that makes it `<=` SURVIVES, deliberately: one past the end
  // `bytes[i]` is undefined, `isPrintable` says no, and the run that was open is closed by the very
  // same line that closes it after the loop. Identical output, so it is equivalent, not a hole (it
  // is in the mutation baseline with that word on it).
  for (let i = 0; i < bytes.length; i++) {
    if (isPrintable(bytes[i])) {
      if (start < 0) start = i;
      continue;
    }
    if (start >= 0 && i - start >= minRun) runs.push({ offset: start, text: latin1(bytes, start, i) });
    start = -1;
  }
  if (start >= 0 && bytes.length - start >= minRun) {
    runs.push({ offset: start, text: latin1(bytes, start, bytes.length) });
  }
  return runs;
}

/**
 * The run text as printed for a match at `index`: a window around the match, with `…` where it was
 * clipped.
 *
 * The window is around the MATCH and not around the run because a run is not a string: measured on a
 * real Go binary, 34 573 runs cover 0.96 MB of text and the longest is 7 039 characters, i.e. dozens
 * of strings with nothing between them. Printing the run would print `confusing-typescript-cast…`
 * after 60 characters of a neighbour, and the model could not tell what matched. Printing the match
 * with its own offset gives it one thing it can use: where to look.
 */
export function matchContext(
  text: string,
  index: number,
  before: number = CONTEXT_BEFORE,
  after: number = CONTEXT_AFTER,
): string {
  const from = Math.max(0, index - before);
  const to = Math.min(text.length, index + after);
  return (from > 0 ? "…" : "") + text.slice(from, to) + (to < text.length ? "…" : "");
}

/** Printable ASCII is one byte per character, so a Latin-1 slice is the text with no re-encoding. */
function latin1(bytes: Uint8Array, from: number, to: number): string {
  let out = "";
  for (let i = from; i < to; i++) out += String.fromCharCode(bytes[i]);
  return out;
}

/** `0x1a3f0`, six hex digits so a column of them lines up. */
export function formatRunOffset(offset: number): string {
  return "0x" + offset.toString(16).padStart(6, "0");
}
