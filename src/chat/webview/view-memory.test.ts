// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import { createViewMemory, type ViewMemoryDeps } from "./view-memory";

/**
 * WHAT YOU HAD OPEN, per session. The rule worth pinning is the one that protects the reader from a
 * coincidence: the open sections are keyed by DOCUMENT ORDER, which a rewritten head (a compaction,
 * a ✂ cut, a branch) silently renumbers — so a SHRUNK transcript drops the memory, and a live
 * section is never folded by it.
 */

let sections: HTMLElement[];
let live: HTMLElement | null;
let folds: ReturnType<typeof vi.fn<(body: HTMLElement, open: boolean) => void>>;
let mem: ReturnType<typeof createViewMemory>;

function section(open: boolean): HTMLElement {
  const el = document.createElement("div");
  if (!open) el.className = "collapsed";
  return el;
}

beforeEach(() => {
  sections = [];
  live = null;
  folds = vi.fn<(body: HTMLElement, open: boolean) => void>();
  const deps: ViewMemoryDeps = { sections: () => sections, live: () => live, setFold: folds };
  mem = createViewMemory(deps);
});

describe("stash and restore", () => {
  it("a session opened for the first time restores nothing at all", () => {
    sections = [section(true), section(false)];
    mem.restore("s1");
    expect(folds).not.toHaveBeenCalled();
  });

  it("the sections left open come back open, the others folded", () => {
    sections = [section(true), section(false), section(true)];
    mem.stash("s1");
    sections = [section(false), section(false), section(false)];
    mem.restore("s1");
    expect(folds.mock.calls).toEqual([
      [sections[0], true],
      [sections[1], false],
      [sections[2], true],
    ]);
  });

  it("the memory is per SESSION: another one does not see it", () => {
    sections = [section(true)];
    mem.stash("s1");
    sections = [section(false)];
    mem.restore("s2");
    expect(folds).not.toHaveBeenCalled();
  });

  it("the LIVE section is never folded: it follows the stream, not the saved state", () => {
    sections = [section(true), section(true)];
    mem.stash("s1");
    live = sections[1];
    mem.restore("s1");
    expect(folds.mock.calls).toEqual([[sections[0], true]]);
  });
});

describe("the shrinking transcript", () => {
  it("a transcript that GREW keeps the memory", () => {
    sections = [section(true)];
    mem.stash("s1");
    mem.noteSize("s1", 3);
    mem.noteSize("s1", 5);
    mem.restore("s1");
    expect(folds).toHaveBeenCalledWith(sections[0], true);
  });

  it("the FIRST size is not a shrink", () => {
    sections = [section(true)];
    mem.stash("s1");
    mem.noteSize("s1", 2);
    mem.restore("s1");
    expect(folds).toHaveBeenCalledWith(sections[0], true);
  });

  it("a head rewrite (it SHRANK) drops the open set: the sections come back closed", () => {
    sections = [section(true), section(false)];
    mem.stash("s1");
    mem.noteSize("s1", 6);
    mem.noteSize("s1", 2); // compaction folded the head away
    sections = [section(false), section(false)];
    mem.restore("s1");
    expect(folds.mock.calls).toEqual([
      [sections[0], false],
      [sections[1], false],
    ]);
  });

  it("a shrink for a session with NO saved memory is not an error", () => {
    expect(() => mem.noteSize("s1", 4)).not.toThrow();
    expect(() => mem.noteSize("s1", 1)).not.toThrow();
  });
});

describe("prune", () => {
  it("a closed tab's memory goes with it, an open one's stays", () => {
    sections = [section(true)];
    mem.stash("s1");
    mem.stash("s2");
    mem.prune(["s2"]);
    mem.restore("s1");
    expect(folds).not.toHaveBeenCalled();
    mem.restore("s2");
    expect(folds).toHaveBeenCalledTimes(1);
  });

  it("the no-session draft is never pruned", () => {
    sections = [section(true)];
    mem.stash(undefined);
    mem.prune(["s2"]);
    mem.restore(undefined);
    expect(folds).toHaveBeenCalledWith(sections[0], true);
  });

  it("the remembered SIZES go too", () => {
    mem.noteSize("s1", 3);
    mem.prune([]);
    // The first size after a prune is a first visit again, not a shrink.
    sections = [section(true)];
    mem.stash("s1");
    mem.noteSize("s1", 1);
    mem.restore("s1");
    expect(folds).toHaveBeenCalledWith(sections[0], true);
  });
});
