// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createThrottledMd, releaseSelectionWithin } from "./stream-md";

/**
 * The streaming-markdown coalescer on its own: WHEN a render may happen, and the one thing that
 * can forbid it — a selection in progress.
 *
 * Three rules (short text paints at once, the next paint waits as long as the last render took, a
 * timer backs the animation frame up) and the deferred paint. Each of them exists because of a
 * panel that froze or a copy that broke, so each one has a test that fails when it is undone.
 */

/** An element whose innerHTML assignments are counted, so "how many paints?" is answerable. */
function paintCounter(): { el: HTMLDivElement; paints: () => number; last: () => string } {
  const el = document.createElement("div");
  let count = 0;
  let html = "";
  Object.defineProperty(el, "innerHTML", {
    configurable: true,
    get: () => html,
    set: (v: string) => {
      count++;
      html = v;
    },
  });
  return { el, paints: () => count, last: () => html };
}

const frame = (): Promise<void> => new Promise((r) => requestAnimationFrame(() => r()));

/** A selection that lives inside `node` (and reports a box, unless told otherwise). */
function selectInside(
  node: Node,
  { visible = true }: { visible?: boolean } = {},
): { removeAllRanges: ReturnType<typeof vi.fn> } {
  const range = document.createRange();
  range.selectNodeContents(node);
  if (!visible) range.getClientRects = () => [] as unknown as DOMRectList;
  // A real selection COLLAPSES when it is removed: the mock must too, or the paint it was holding
  // would still see a selection and defer itself again.
  const sel = {
    collapsed: false,
    get isCollapsed() {
      return sel.collapsed;
    },
    get rangeCount() {
      return sel.collapsed ? 0 : 1;
    },
    getRangeAt: () => range,
    removeAllRanges: vi.fn(() => {
      sel.collapsed = true;
    }),
  };
  vi.spyOn(window, "getSelection").mockReturnValue(sel as unknown as Selection);
  return sel;
}

beforeEach(() => {
  document.body.innerHTML = "";
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("pacing a paint", () => {
  it("paints short text at once: the first chunks of a stream must feel live", () => {
    const { el, paints } = paintCounter();
    document.body.appendChild(el);
    const md = createThrottledMd();

    md.push(el, () => "hello");

    expect(paints()).toBe(1);
    expect(el.innerHTML).toContain("hello");
  });

  it("coalesces the deltas of a long text into ONE paint, and that paint is the last one", async () => {
    const { el, paints } = paintCounter();
    document.body.appendChild(el);
    const md = createThrottledMd();
    let text = "x".repeat(5000);

    md.push(el, () => text);
    // The leading edge painted the first chunk…
    expect(paints()).toBe(1);
    // …then the following deltas, arriving inside the same window, must wait.
    text += " ONE";
    md.push(el, () => text);
    text += " TWO";
    md.push(el, () => text);
    expect(paints()).toBe(1);

    await frame();
    await frame();
    expect(paints()).toBe(2);
    expect(el.innerHTML).toContain("TWO");
  });

  it("leaves a single pending paint when a flush lands before the frame does", () => {
    const { el, paints } = paintCounter();
    document.body.appendChild(el);
    const md = createThrottledMd();
    let text = "y".repeat(5000);

    md.push(el, () => text);
    text += " TAIL";
    md.push(el, () => text);
    md.flush(el, () => text);

    expect(paints()).toBe(2);
    expect(el.innerHTML).toContain("TAIL");
  });

  it("drops the queued paint once reset says the segment is over", async () => {
    const { el, paints } = paintCounter();
    document.body.appendChild(el);
    const md = createThrottledMd();
    const text = "z".repeat(5000);

    md.push(el, () => text);
    md.push(el, () => text + " never");
    md.reset();

    await frame();
    await frame();
    expect(paints()).toBe(1);
  });

  it("follows the MEASURED cost of the last render, not the character count", () => {
    // A short text whose render was expensive (a fenced block Prism has to highlight) must go
    // through the coalescer like a long one — the freeze was per delta, not per kilobyte.
    const { el, paints } = paintCounter();
    document.body.appendChild(el);
    const md = createThrottledMd(0);
    let now = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => now);

    md.push(el, () => {
      now += 500; // this render costs half a second
      return "short but slow";
    });
    expect(paints()).toBe(1);

    // The next one is short, yet the LAST render was expensive: no fast path.
    md.push(el, () => "second");
    expect(paints()).toBe(1);
  });
});

describe("the paint a selection forbids", () => {
  it("holds the render instead of replacing the text under a copy in progress", () => {
    const { el, paints } = paintCounter();
    document.body.appendChild(el);
    const md = createThrottledMd();
    selectInside(el);

    md.push(el, () => "streaming");

    expect(paints()).toBe(0);
    expect(el.innerHTML).toBe("");
  });

  it("lands the held render as soon as the selection goes away", () => {
    const { el, paints } = paintCounter();
    document.body.appendChild(el);
    const md = createThrottledMd();
    selectInside(el);
    md.push(el, () => "streaming");
    expect(paints()).toBe(0);

    // The selection collapses: `selectionchange` is where the deferred paint is committed.
    vi.spyOn(window, "getSelection").mockReturnValue({
      isCollapsed: true,
      rangeCount: 0,
      removeAllRanges: vi.fn(),
    } as unknown as Selection);
    document.dispatchEvent(new Event("selectionchange"));

    expect(paints()).toBe(1);
    expect(el.innerHTML).toContain("streaming");
    // Nothing is left to commit twice.
    expect(md.flushDeferred()).toBe(false);
  });

  it("keeps deferring while the selection is still there", () => {
    const { el, paints } = paintCounter();
    document.body.appendChild(el);
    const md = createThrottledMd();
    selectInside(el);

    md.push(el, () => "a");
    expect(md.flushDeferred()).toBe(false);
    expect(paints()).toBe(0);
  });

  it("ignores a selection that paints nothing: a hidden range must not freeze the block", () => {
    // A selection inside a folded body keeps its Range alive but shows no highlight, and fires no
    // `selectionchange` ever again: honouring it froze a live reasoning block for good.
    const { el, paints } = paintCounter();
    document.body.appendChild(el);
    const md = createThrottledMd();
    selectInside(el, { visible: false });

    md.push(el, () => "still live");

    expect(paints()).toBe(1);
  });

  it("drops the held render when the bubble is gone before the selection is released", () => {
    const { el, paints } = paintCounter();
    document.body.appendChild(el);
    const md = createThrottledMd();
    selectInside(el);
    md.push(el, () => "orphan");

    vi.spyOn(window, "getSelection").mockReturnValue({
      isCollapsed: true,
      rangeCount: 0,
      removeAllRanges: vi.fn(),
    } as unknown as Selection);
    el.remove(); // a reload or a new segment replaced the bubble

    expect(md.flushDeferred()).toBe(false);
    expect(paints()).toBe(0);
  });
});

describe("releaseSelectionWithin", () => {
  it("collapses the selection and commits the held paints NOW", () => {
    // Folding the body hides the text, so the copy is over — and `selectionchange` may never come.
    const { el, paints } = paintCounter();
    document.body.appendChild(el);
    const md = createThrottledMd();
    const sel = selectInside(el);
    md.push(el, () => "held");
    expect(paints()).toBe(0);

    releaseSelectionWithin(el);

    expect(sel.removeAllRanges).toHaveBeenCalled();
    expect(paints()).toBe(1);
  });

  it("leaves a selection elsewhere alone", () => {
    const { el } = paintCounter();
    const other = document.createElement("div");
    other.textContent = "elsewhere";
    document.body.appendChild(el);
    document.body.appendChild(other);
    const sel = selectInside(other);

    releaseSelectionWithin(el);

    expect(sel.removeAllRanges).not.toHaveBeenCalled();
  });

  it("does nothing when there is no selection to release", () => {
    const { el } = paintCounter();
    document.body.appendChild(el);
    vi.spyOn(window, "getSelection").mockReturnValue(null);

    expect(() => releaseSelectionWithin(el)).not.toThrow();
  });
});

describe("flush on a segment boundary", () => {
  it("falls back to the pending target when the caller has none", () => {
    // The block was settled and its reference cleared before the flush arrived: the node that ASKED
    // for the paint is the honest target, otherwise the block stays at its last painted frame.
    const { el, paints } = paintCounter();
    document.body.appendChild(el);
    const md = createThrottledMd();
    const text = "w".repeat(5000);

    md.push(el, () => text);
    md.push(el, () => text + " FINAL");
    md.flush(null, () => text + " FINAL");

    expect(paints()).toBe(2);
    expect(el.innerHTML).toContain("FINAL");
  });

  it("paints nothing when the target is no longer in the document", () => {
    const { el, paints } = paintCounter();
    const md = createThrottledMd();

    md.flush(el, () => "gone");

    expect(paints()).toBe(0);
  });
});
