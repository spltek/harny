import { describe, it, expect } from "vitest";
import { printableRuns, matchContext, formatRunOffset, MIN_RUN } from "./printable-runs";

const bytes = (...n: number[]): Buffer => Buffer.from(n);
const ascii = (s: string): Buffer => Buffer.from(s, "latin1");

describe("printableRuns (strings as a function)", () => {
  it("splits on non-printable bytes and keeps the BYTE OFFSET of each run", () => {
    // Offsets are what makes a run usable: `0x6` is a place a hex window can open.
    expect(printableRuns(ascii("abcd\u0000\u0001\u0002efgh"))).toEqual([
      { offset: 0, text: "abcd" },
      { offset: 7, text: "efgh" },
    ]);
  });

  it("keeps a run that ends at EOF (no trailing separator to close it)", () => {
    expect(printableRuns(ascii("\u0000tail"))).toEqual([{ offset: 1, text: "tail" }]);
  });

  it("does not turn a short tail into a run just because it is at EOF", () => {
    // The tail is the one run no separator closes, so it is judged by the same minimum: `hi` at the
    // end of this file is two characters, and two characters are not text. (Kills the mutant that
    // adds the offset to the length instead of subtracting it, which would make every tail pass.)
    expect(printableRuns(ascii("abcdefg\u0000hi"))).toEqual([{ offset: 0, text: "abcdefg" }]);
  });

  it("drops runs shorter than the minimum, on both sides of the boundary", () => {
    // Three printable characters in random bytes is noise: a run every few bytes, nothing to match.
    const three = ascii("abc\u0000\u0000\u0000");
    expect(printableRuns(three)).toEqual([]);
    expect(printableRuns(ascii("abcd"))).toHaveLength(1);
    expect(MIN_RUN).toBe(4);
  });

  it("measures a run by its LENGTH, not by where it starts", () => {
    // The same two characters are too short wherever they sit: an offset added to the end instead of
    // subtracted would make every late, short run pass the minimum. (Kills that mutant.)
    expect(printableRuns(ascii("\u0000\u0000\u0000ab\u0000"))).toEqual([]);
    expect(printableRuns(ascii("\u0000\u0000\u0000abcd\u0000"))).toEqual([{ offset: 3, text: "abcd" }]);
  });

  it("honours a caller's minimum, so a caller can ask for longer runs", () => {
    const five = ascii("abcde\u0000");
    expect(printableRuns(five)).toHaveLength(1);
    expect(printableRuns(five, 6)).toEqual([]);
  });

  it("treats space as printable and TAB as a separator", () => {
    // `strings` prints spaces inside a run, and a tab in the middle of a binary is not text anyone
    // searches for: it would put a control character in the result.
    expect(printableRuns(ascii("a b\u0000"))).toHaveLength(0);
    expect(printableRuns(ascii("a b c\u0000"))).toEqual([{ offset: 0, text: "a b c" }]);
    expect(printableRuns(ascii("ab\tcd"))).toEqual([]);
  });

  it("stops a run at a non-ASCII byte (ASCII only, like `strings -e s`)", () => {
    // A multi-byte UTF-8 character is not a run, so `aßcd` is two short runs and neither survives.
    expect(printableRuns(Buffer.from("abcd\u00dfefgh", "utf8"))).toEqual([
      { offset: 0, text: "abcd" },
      { offset: 6, text: "efgh" },
    ]);
  });

  it("returns nothing for an empty file or one with no text at all", () => {
    expect(printableRuns(bytes())).toEqual([]);
    expect(printableRuns(bytes(0, 1, 2, 0xff, 0xfe))).toEqual([]);
  });

  it("reads printable bytes only where 0x20..0x7e says so", () => {
    expect(printableRuns(bytes(0x1f, 0x20, 0x20, 0x20, 0x20, 0x7e, 0x7f))).toEqual([{ offset: 1, text: "    ~" }]);
  });
});

describe("matchContext (a run is not a string)", () => {
  const long = "0123456789abcdefghij" + "MATCH" + "klmnopqrstuvwxyz0123";

  it("windows around the MATCH, with an ellipsis on the side that lost characters", () => {
    const index = long.indexOf("MATCH");
    const out = matchContext(long, index, 4, 9);
    // Four characters before the match (`ghij`) and nine from it: the run is clipped on BOTH sides.
    expect(out).toBe("…ghijMATCHklmn…");
  });

  it("adds no ellipsis when the window reaches the end of the run", () => {
    expect(matchContext("MATCHtail", 0, 4, 100)).toBe("MATCHtail");
  });

  it("adds no leading ellipsis when the match is near the start", () => {
    expect(matchContext("abMATCHcd", 2, 16, 100)).toBe("abMATCHcd");
  });

  it("keeps the full run when it fits in the window", () => {
    // The measured case: 34 573 runs, longest 7 039 characters — every string of a Go binary glued to
    // its neighbours. Printing the run would print a neighbour; printing the match prints the match.
    expect(matchContext("esbuild: error: %s", 9)).toBe("esbuild: error: %s");
  });
});

describe("formatRunOffset", () => {
  it("pads to six hex digits so a column lines up", () => {
    expect(formatRunOffset(0)).toBe("0x000000");
    expect(formatRunOffset(0x1a3f0)).toBe("0x01a3f0");
    expect(formatRunOffset(0x4b9e2f)).toBe("0x4b9e2f");
  });

  it("does not truncate an offset past six digits (a huge file keeps its own number)", () => {
    expect(formatRunOffset(0x1234567)).toBe("0x1234567");
  });
});
