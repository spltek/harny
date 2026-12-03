/**
 * Cutting a long list into pages, and SAYING so.
 *
 * A footer that states the total is not decoration: "here are 50 files" and "the repository has
 * 50 files" are the same text, and only the second one tells a model to stop looking. That is
 * why every page ends with the count and the range, and why an offset past the end names where
 * the data actually is instead of answering "nothing here".
 *
 * Nothing here knows about git: the same page arithmetic serves any tool whose answer is a list.
 */

/** Lines per page for the operations that produce a LIST — and the `limit` git itself is given
 * for the operations git pages (`log`, `reflog`). ONE number, because the footer compares what
 * came back against the page that was ASKED for: two defaults for the same knob would make a
 * capped page look like the end of the history. */
export const DEFAULT_PAGE = 200;

/** The page a call is asking for, plus the room it has to fit in. */
export interface PageBounds {
  readonly offset: number;
  readonly limit: number;
  /** The character budget the rendered page may spend, footer included. Absent means unlimited.
   * It is the same cap the caller would truncate at, handed down so the page can be SHRUNK
   * instead: a page that fits needs no truncation, and keeps the total in its footer. */
  readonly maxChars?: number;
  /** The output these entries were read from was CUT before it reached this render (see
   * `droppedBytes` in the command runner). The total is then a FLOOR, not a count: `5 files`
   * about a stream that stopped at 2 is exactly the silent loss this footer exists to prevent,
   * and no `offset` reaches the part that was never captured. */
  readonly truncated?: boolean;
}

/** How a footer says the set was cut: a floor instead of a total, and the way out. */
function cutNote(truncated: boolean | undefined): { floor: string; because: string } {
  return truncated
    ? {
        floor: "at least ",
        because: "; the rest is past the capture cap — narrow the request (a path, a smaller range)",
      }
    : { floor: "", because: "" };
}

/**
 * The page a call asks for, coerced once. A model sends `"7"` as often as `7`, and a missing or
 * unusable value falls back to the first page instead of failing a read over a cosmetic arg.
 */
export function pageBounds(args: Readonly<Record<string, unknown>>): PageBounds {
  const num = (raw: unknown, fallback: number, min: number): number => {
    // `null` and `""` are NOT GIVEN, and `Number()` reads both as 0 — which is the first page for
    // an OFFSET and an empty page for a SIZE. That is why the bound below is not `>= 0` for both:
    // a page of nothing is never the answer, while "start at the beginning" is the default one.
    // `undefined`, a fraction and `NaN` fail `Number.isInteger` and fall back too. A number is
    // already a number, so `Number()` is the whole coercion: a `typeof` guard would be dead code.
    const n = Number(raw);
    return Number.isInteger(n) && n >= min ? n : fallback;
  };
  // An offset may legitimately be 0 (the first page); a SIZE of 0 cannot be what anyone wanted.
  return { offset: num(args.offset, 0, 0), limit: num(args.limit, DEFAULT_PAGE, 1) };
}

/** Units that have a singular the general rule cannot derive (`changes` → `chang` is not a
 * word). A unit missing from this table keeps its spelling for one: the footer then reads
 * slightly wrong, which is better than a footer that reads wrong about the COUNT. */
const SINGULAR: Readonly<Record<string, string>> = {
  commits: "commit",
  files: "file",
  lines: "line",
  refs: "ref",
  changes: "change",
  matches: "match",
  entries: "entry",
  objects: "object",
};

/** `1 file`, not `1 files`: the footer is the line a reader trusts to know whether output was
 * lost, and a count that misagrees with its noun reads as a template, not as a fact. */
export function unitWord(unit: string, total: number): string {
  return total === 1 ? (SINGULAR[unit] ?? unit) : unit;
}

/** One page of a list, plus a footer that ALWAYS states the total — because "here are 50
 * files" cannot be told apart from "the repository has 50 files", and that difference decides
 * whether the model stops looking. */
function layout(
  lines: readonly string[],
  offset: number,
  size: number,
  unit: string,
  truncated?: boolean,
): { text: string; note: string } {
  const total = lines.length;
  const from = Math.min(offset, total);
  const page = lines.slice(from, from + size);
  const noun = unitWord(unit, total);
  const { floor, because } = cutNote(truncated);
  if (page.length === 0) {
    // Past the end: say where the data IS, or the reader is told there is nothing left when
    // the only mistake was the offset.
    const last = Math.max(0, total - size);
    return {
      text: "",
      note: `${floor}${total} ${noun}; offset ${offset} is past the end — use offset ${last} for the last page`,
    };
  }
  const to = from + page.length;
  const more = to < total ? ` — use offset ${to} for the next page` : "";
  return { text: page.join("\n"), note: `${floor}${total} ${noun}; showing ${from + 1}-${to}${more}${because}` };
}

/** The page exactly as the model reads it, framing included — so the budget can be measured
 * against the real text instead of an estimate of it.
 *
 * `tail` is a line that belongs AFTER the page and BEFORE the footer: `stat` closes with git's
 * own `5 files changed, 120 insertions(+), 79 deletions(-)`, which is a summary of the WHOLE
 * change and therefore is not one of the paged rows and cannot be counted as one.
 */
function frame(page: { text: string; note: string }, tail?: string): string {
  const body = page.text && tail ? `${page.text}\n${tail}` : page.text;
  return body ? `${body}\n\n[${page.note}]` : `[${page.note}]`;
}

export function paginate(text: string, offset: number, limit: number, unit: string): { text: string; note: string } {
  const lines = text.length === 0 ? [] : text.split("\n");
  if (lines.length === 0) return { text: "", note: `no ${unit}` };
  return layout(lines, offset, limit, unit);
}

/** Non-blank lines, joined: git's output always ends with a newline, and a trailing blank line
 * would be counted as an entry. */
export function textLines(raw: string): string {
  return raw
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .join("\n");
}

/** How a page of nothing is SAID. `no files` is a claim about the repository; "no changes" is a
 * claim about the two revisions that were compared, and they are not the same answer. */
export interface PageLabels {
  /** Placed between the page and the footer — a summary of the whole set, never a page entry. */
  readonly tail?: string;
  /** What an EMPTY page says, when `no <unit>` would misdescribe it. */
  readonly empty?: string;
}

/**
 * One page of BLOCKS — entries that may each be several lines — with their footer.
 *
 * A patch is the case this exists for: cutting it every N LINES produces a fragment that is not
 * a patch (a hunk whose header is on the previous page), so the unit of a page is a FILE, and a
 * file's block is kept whole. Everything else (the footer, the exact total, the shrink to fit the
 * budget) is the arithmetic `paged` uses, applied to a different unit.
 */
export function pagedBlocks(
  blocks: readonly string[],
  unit: string,
  bounds: PageBounds,
  labels: PageLabels = {},
): string {
  if (blocks.length === 0) return labels.empty ?? `no ${unit}`;
  const max = bounds.maxChars ?? Number.POSITIVE_INFINITY;
  let size = bounds.limit;
  let out = frame(layout(blocks, bounds.offset, size, unit, bounds.truncated), labels.tail);
  // One block at a time, from the top: a patch block is as long as its hunks, so the only page
  // that fits is found by measuring, not by dividing.
  while (size > 1 && out.length > max) {
    size -= 1;
    out = frame(layout(blocks, bounds.offset, size, unit, bounds.truncated), labels.tail);
  }
  return out;
}

/** One page WITH its footer, because a bare list cannot say whether it is the whole list.
 *
 * The page is the LONGEST ONE THAT FITS `bounds.maxChars`: a footer sliced off by the output cap
 * takes the only count the answer has with it, and a count that survives a slice describes text
 * nobody can see. Shrinking costs LINES, never the total — which stays exact here, because
 * `paged` is handed the whole output (the operations git pages itself go through `windowed`,
 * which can only promise "at least").
 */
export function paged(text: string, unit: string, bounds: PageBounds, labels: PageLabels = {}): string {
  // Emptiness is read from the TEXT, which is the only truth the page arithmetic needs: a count
  // argued separately from the raw output could disagree with the lines that are actually paged.
  if (text.length === 0) return labels.empty ?? `no ${unit}`;
  return pagedBlocks(text.split("\n"), unit, bounds, labels);
}
