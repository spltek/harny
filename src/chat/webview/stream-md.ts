/**
 * PAINTING STREAMING MARKDOWN WITHOUT PINNING THE PANEL — the coalescer, its adaptive pacing, and
 * the one thing that must be able to stop a paint: a selection in progress.
 *
 * Re-rendering markdown on every delta janks the panel with long outputs (verbose reasoning,
 * parallel sub-agents, a fenced block Prism has to highlight). These are the three rules the
 * coalescer follows — short text paints immediately, the next paint waits as long as the previous
 * one took, and a timer backs the animation frame up — plus the deferred paint: replacing
 * `innerHTML` under a selection would drop the copy, so the render is HELD and lands as soon as
 * the selection goes away (or is released by `releaseSelectionWithin` when the body is folded).
 *
 * The instances (one per streaming surface) and what they read stay in the panel: this module only
 * knows how to pace a render and when not to make it.
 */
import { renderMarkdown } from "./markdown";

/** One coalescer: the API the panel drives, plus what the selection registry needs. */
export interface ThrottledMd {
  /** Schedule a render of `getText()` into `el` (leading edge + per-frame flush). */
  push(el: Element, getText: () => string): void;
  /** Render the final text immediately (done/error/interrupt/refresh). */
  flush(el: Element | null, getText: () => string): void;
  reset(): void;
  /** Paint a skipped one if the text is no longer being selected. Returns true when it did. */
  flushDeferred(): boolean;
}

// ── Throttled markdown rendering for LONG streaming text ──
// Re-rendering markdown on every delta janks the panel with long outputs
// (Qwen3.8-style thinking, verbose answers). Render at most once per window
// (leading edge) with a trailing flush, so a section always catches up.
/**
 * Coalesce streaming renders instead of one markdown render per delta, so text
 * appears smoothly AND the panel stays responsive.
 *
 * Three rules, in this order:
 *
 * 1. SHORT text paints immediately: under `FAST_PAINT_CHARS` a render costs a
 *    few hundred microseconds, so the leading chunks of every segment stay
 *    perfectly live (this is also what keeps the stream feeling instant). The
 *    condition is the MEASURED cost of the last render, not the count: a short
 *    render that was still slow goes through the coalescer like a long one.
 * 2. ADAPTIVE PACING: the next paint waits at least as long as the previous
 *    render took. One markdown render of a long log can cost as much as a whole
 *    frame — repeated 60×/s it pins the webview's main thread, and every layout
 *    (resize, scroll, the next paint) has to wait behind it. That is what froze
 *    the panel on Windows while a run with parallel sub-agents was streaming:
 *    the message backlog never drained.
 * 3. TIMER FALLBACK: `requestAnimationFrame` is STARVED while the window is
 *    being resized (and while the webview is occluded/hidden), so a buffered
 *    chunk could wait for a frame that never comes. A `setTimeout` on the same
 *    coalescer guarantees the text still lands within a couple of frames.
 */
export function createThrottledMd(minIntervalMs = 16): ThrottledMd {
  let raf: number | undefined;
  let timer: number | undefined;
  let last = 0;
  /** Duration of the last render: the pacing follows the REAL cost. */
  let lastCost = 0;
  let el: Element | null = null;
  let getText: (() => string) | null = null;
  /** A paint skipped because the user was selecting that very text (see `paint`). */
  let deferred: { el: Element; get: () => string } | null = null;
  /** This coalescer, once built: the registry holds only the ones with a pending paint. */
  let self: { flushDeferred(): boolean } | null = null;

  function paint(e: Element, g: () => string): void {
    // A selection INSIDE this node is a copy in progress, and replacing `innerHTML` would drop
    // it — so streaming text could not be selected at all while it arrived. The raw text keeps
    // accumulating (`g()` reads it live), so the paint is DEFERRED, not lost: `flushDeferred`
    // paints it as soon as the selection goes away (see the `selectionchange` listener).
    if (selectionWithin(e)) {
      deferred = { el: e, get: g };
      if (self) mdPainters.add(self);
      return;
    }
    deferred = null;
    if (self) mdPainters.delete(self);
    const started = performance.now();
    e.innerHTML = renderMarkdown(g());
    lastCost = performance.now() - started;
    last = performance.now();
  }

  /** Minimum gap between two paints: the nominal frame time, or what the last
   * render actually cost (never paint faster than we can afford). */
  function minGap(): number {
    return Math.max(minIntervalMs, lastCost);
  }

  function unschedule(): void {
    if (raf !== undefined) {
      window.cancelAnimationFrame(raf);
      raf = undefined;
    }
    if (timer !== undefined) {
      window.clearTimeout(timer);
      timer = undefined;
    }
  }

  /** Arm BOTH channels: the animation frame (normal path) and the timer. */
  function schedule(): void {
    if (raf === undefined) raf = window.requestAnimationFrame(tick);
    if (timer === undefined) {
      timer = window.setTimeout(
        () => {
          timer = undefined;
          tick();
        },
        Math.max(32, Math.round(minGap())),
      );
    }
  }

  function tick(): void {
    // Either channel may fire first: drop the other one.
    unschedule();
    const e = el;
    const g = getText;
    el = null;
    getText = null;
    if (!e || !g) return;
    // Too soon after the last paint: keep coalescing into the next frame.
    if (performance.now() - last < minGap()) {
      el = e;
      getText = g;
      schedule();
      return;
    }
    paint(e, g);
  }

  const api = {
    /** Schedule a render of getText() into el (leading edge + per-frame flush). */
    push(e: Element, g: () => string): void {
      // Rule 1 is justified by a MEASUREMENT, never by the character count alone: `FAST_PAINT_CHARS`
      // is a proxy, and 4 KB of log or a fenced block Prism has to highlight can cost as much as a
      // long one on a slow engine — repeated per delta, which is precisely the freeze the coalescer
      // exists to prevent. So the fast path is taken while the last render actually WAS cheap (the common
      // case by orders of magnitude: a few hundred microseconds) and given up as soon as one was
      // not; the very next render goes through the coalescer and re-measures.
      //
      // It deliberately reads no clock: wall-time pacing belongs to `tick`, and duplicating it here
      // meant that with a frozen clock (the fake timers in the tests) nothing was ever painted.
      if (g().length <= FAST_PAINT_CHARS && lastCost <= minIntervalMs) {
        unschedule();
        el = null;
        getText = null;
        paint(e, g);
        return;
      }
      el = e;
      getText = g;
      // Leading edge: the first chunk (or one after a quiet gap) paints NOW.
      if (raf === undefined && timer === undefined && performance.now() - last >= minGap()) {
        const ee = el;
        const gg = getText;
        el = null;
        getText = null;
        if (ee && gg) paint(ee, gg);
        return;
      }
      schedule();
    },
    /** Render the final text immediately (done/error/interrupt/refresh).
     *
     *  `e` is resolved by the CALLER from a live reference (`flushStreamingMd` reads
     *  `currentThinkingBlock`), and a segment boundary CLEARS that reference before the flush
     *  arrives — a reasoning block is settled by the answer's first delta, and the `toolCall`
     *  that follows then asks for a flush with no element at all. Throwing the pending render
     *  away there left the block at its last painted frame FOR EVER (one chunk, then silence).
     *  The pending target is the honest one: it is the node that asked for the paint. */
    flush(e: Element | null, g: () => string): void {
      const target = e ?? el;
      unschedule();
      el = null;
      getText = null;
      if (target && target.isConnected) paint(target, g);
    },
    reset(): void {
      unschedule();
      el = null;
      getText = null;
      deferred = null;
      mdPainters.delete(api);
      last = 0;
      lastCost = 0;
    },
    /** Paint a skipped one if the text is no longer being selected. Returns true when it did. */
    flushDeferred(): boolean {
      const d = deferred;
      if (!d) return false;
      if (selectionWithin(d.el)) return false;
      deferred = null;
      mdPainters.delete(api);
      if (!d.el.isConnected) return false; // the bubble is gone (reload, new segment)
      paint(d.el, d.get);
      return true;
    },
  };
  self = api;
  return api;
}

/** Coalescers with a paint DEFERRED by a selection: emptied as soon as each one is released. */
const mdPainters = new Set<{ flushDeferred(): boolean }>();

/**
 * Is the user's selection inside `node`? That is a COPY in progress, and the two things that
 * would break it are replacing `innerHTML` under the cursor and scrolling the panel away.
 *
 * A selection that merely passes THROUGH the node counts too: editing either end rewrites the
 * text node the range points into.
 */
function selectionWithin(node: Element): boolean {
  const sel = window.getSelection?.();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return false;
  for (let i = 0; i < sel.rangeCount; i++) {
    const r = sel.getRangeAt(i);
    // A range that PAINTS NOTHING is not a copy in progress. A selection whose text sits in a
    // folded body (`display: none`) stays alive for the DOM — Chromium keeps the Range — but
    // shows no highlight and fires no `selectionchange` ever again. Honouring it deferred every
    // repaint of these nodes FOR EVER: a live reasoning block froze on its first chunk while the
    // stream kept growing behind it (and the answer bubble born meanwhile stayed empty).
    if (paintsNothing(r)) continue;
    if (node.contains(r.startContainer) || node.contains(r.endContainer)) return true;
    // A range that WRAPS the node (select-all, or a drag from above) also covers it.
    if (r.intersectsNode?.(node)) return true;
  }
  return false;
}

/** Does this range put anything on screen? Read through a guard: an engine without
 *  `Range.getClientRects` (jsdom) has no information, and the caller keeps the conservative
 *  behaviour instead of treating every selection as invisible. */
function paintsNothing(range: Range): boolean {
  if (typeof range.getClientRects !== "function") return false;
  try {
    return range.getClientRects().length === 0;
  } catch {
    return false;
  }
}

/** Release the selection if it lives inside `node`, and commit what it was holding back.
 *
 *  Used when a body is about to be HIDDEN: its text cannot be copied any more (nothing of it is
 *  on screen), so keeping the range armed only buys the freeze described in `selectionWithin`. */
export function releaseSelectionWithin(node: Element): void {
  const sel = window.getSelection?.();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
  let inside = false;
  for (let i = 0; i < sel.rangeCount && !inside; i++) {
    const r = sel.getRangeAt(i);
    inside = node.contains(r.startContainer) || node.contains(r.endContainer) || r.intersectsNode?.(node) === true;
  }
  if (!inside) return;
  sel.removeAllRanges();
  // `selectionchange` is dispatched asynchronously — and not at all in every engine: commit the
  // deferred paints NOW, so the text that arrived while the selection was held lands with the fold.
  for (const p of [...mdPainters]) p.flushDeferred();
}

/** Above this many characters a markdown render stops being "cheap": the
 * coalescer takes over and the pacing follows the measured render cost. */
const FAST_PAINT_CHARS = 4096;

// The selection ENDS before the next delta arrives, so this is where a deferred paint lands.
// (`selectionchange` fires on the document; `mouseup`/`click` collapse are covered by it.)
document.addEventListener("selectionchange", () => {
  for (const p of [...mdPainters]) p.flushDeferred();
});
