import { describe, it, expect } from "vitest";
import { DEFAULT_PAGE, pageBounds, paged, pagedBlocks, paginate, textLines, unitWord } from "./paging";

describe("paginate — every page says how much is NOT shown", () => {
  it("states the total and the range, and points at the next page", () => {
    const page = paginate("a\nb\nc\nd\ne", 0, 2, "files");
    expect(page.text).toBe("a\nb");
    expect(page.note).toBe("5 files; showing 1-2 — use offset 2 for the next page");
  });

  it("says nothing about a next page on the last one", () => {
    expect(paginate("a\nb\nc", 2, 2, "files").note).toBe("3 files; showing 3-3");
  });

  it("distinguishes 'no data' from 'the page is empty'", () => {
    expect(paginate("", 0, 10, "files").note).toBe("no files");
  });

  it("tells the reader where the data is when the offset is past the end", () => {
    // Otherwise an offset typo reads as "the repository has nothing left".
    expect(paginate("a\nb\nc", 99, 2, "files")).toEqual({
      text: "",
      note: "3 files; offset 99 is past the end — use offset 1 for the last page",
    });
  });

  it("returns the whole list when the page is larger than it", () => {
    const page = paginate("a\nb\nc", 0, 500, "files");
    expect(page.text).toBe("a\nb\nc");
    expect(page.note).toBe("3 files; showing 1-3");
  });

  it("returns an EMPTY page as empty text, so the footer is never glued to invented content", () => {
    expect(paginate("", 0, 50, "commits")).toEqual({ text: "", note: "no commits" });
  });
});

describe("textLines — one entry per non-blank line", () => {
  it("counts LINES, not the newline git ends every output with", () => {
    expect(textLines("main\norigin/main\n")).toBe("main\norigin/main");
  });

  it("drops a line of SPACES, which is what the trim is for and length is not", () => {
    expect(textLines("main\n   \n")).toBe("main");
  });

  it("keeps the spacing INSIDE a line, since it separates the columns", () => {
    expect(textLines("main\t*\torigin/main\t\n")).toBe("main\t*\torigin/main\t");
  });
});

describe("paged — the footer always rides with the page", () => {
  const bounds = { offset: 0, limit: 2 };

  it("appends the footer in brackets, and says 'no X' without any page", () => {
    expect(paged("a\nb\nc", "refs", bounds)).toBe("a\nb\n\n[3 refs; showing 1-2 — use offset 2 for the next page]");
    expect(paged("", "refs", bounds)).toBe("no refs");
  });

  it("gives a past-the-end offset a footer with no page above it", () => {
    // The page is empty, so there is nothing to hang the note under — and "no refs" would be a
    // lie about a list whose only problem is the offset.
    expect(paged("a\nb", "refs", { offset: 9, limit: 2 })).toBe(
      "[2 refs; offset 9 is past the end — use offset 0 for the last page]",
    );
  });
});

describe("pagedBlocks — a page of FILES, and every block stays whole", () => {
  const block = (name: string) => `diff --git a/${name} b/${name}\n@@ -1,3 +1,3 @@\n-old\n+new`;
  const blocks = [block("a.ts"), block("b.ts"), block("c.ts")];

  it("says `no <unit>`, or the label the caller gave, when there is nothing to page", () => {
    // A diff with no changes has its own words (`no changes`), not `no files`: the caller names the
    // absence, the fallback only covers the caller that did not.
    expect(pagedBlocks([], "files", { offset: 0, limit: 200 })).toBe("no files");
    expect(pagedBlocks([], "files", { offset: 0, limit: 200 }, { empty: "no changes" })).toBe("no changes");
  });

  it("shrinks a block at a time, and the footer is what it shrinks TO", () => {
    // Blocks are as long as their hunks, so no division can predict how many fit: the page is
    // measured. Without the loop the answer arrives longer than the cap, and the truncation that
    // follows cuts the footer — the one line that says what is missing.
    const wide = pagedBlocks(blocks, "files", { offset: 0, limit: 200 });
    const tight = pagedBlocks(blocks, "files", { offset: 0, limit: 200, maxChars: 110 });
    expect(tight.length).toBeLessThanOrEqual(110);
    expect(tight.length).toBeLessThan(wide.length);
    expect(tight).toMatch(/\[3 files; showing 1-\d+ — use offset \d+ for the next page\]$/);
  });

  it("keeps ONE block when nothing fits, instead of a footer over an empty page", () => {
    const tiny = pagedBlocks(blocks, "files", { offset: 0, limit: 200, maxChars: 1 });
    expect(tiny.startsWith("diff --git a/a.ts b/a.ts")).toBe(true);
    expect(tiny).toContain("[3 files; showing 1-1 — use offset 1 for the next page]");
  });
});

describe("pageBounds — the page a call asks for, coerced once", () => {
  it("has a singular for every unit the footers use, and keeps the spelling it does not know", () => {
    // The footer is the line a reader trusts about lost output; `1 ` with no noun is a template
    // hole. The loop is on the TABLE, so a unit added without its singular fails here.
    const ones: [string, string][] = [
      ["commits", "commit"],
      ["files", "file"],
      ["lines", "line"],
      ["refs", "ref"],
      ["changes", "change"],
      ["matches", "match"],
      ["entries", "entry"],
      ["objects", "object"],
    ];
    for (const [unit, one] of ones) expect(unitWord(unit, 1)).toBe(one);
    expect(unitWord("widgets", 1)).toBe("widgets");
    expect(unitWord("commits", 0)).toBe("commits");
    expect(unitWord("commits", 2)).toBe("commits");
  });
  it("accepts the string a model sends, and falls back on nonsense", () => {
    expect(pageBounds({ offset: "7", limit: "3" })).toEqual({ offset: 7, limit: 3 });
    expect(pageBounds({ offset: 7, limit: 3 })).toEqual({ offset: 7, limit: 3 });
    for (const bad of [null, undefined, "", "abc", -1, 1.5, Number.NaN]) {
      expect(pageBounds({ offset: bad, limit: bad })).toEqual({ offset: 0, limit: DEFAULT_PAGE });
    }
  });

  it("refuses a page SIZE of zero, while an offset of zero is the FIRST page", () => {
    // The same `0`, two different meanings: `Number(null)` and `Number("")` are both 0, and a
    // size of 0 answers "nothing here" about a repository full of results.
    expect(pageBounds({ limit: "" })).toEqual({ offset: 0, limit: DEFAULT_PAGE });
    expect(pageBounds({ limit: 0 })).toEqual({ offset: 0, limit: DEFAULT_PAGE });
    expect(pageBounds({ offset: 0 })).toEqual({ offset: 0, limit: DEFAULT_PAGE });
    expect(pageBounds({ offset: "0", limit: "1" })).toEqual({ offset: 0, limit: 1 });
  });

  it("defaults both to the first full page", () => {
    expect(pageBounds({})).toEqual({ offset: 0, limit: DEFAULT_PAGE });
  });
});
