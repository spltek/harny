/**
 * THE READING POSITION across a rebuild.
 *
 * A transcript is rebuilt from history on every switch and on every refresh, and a rebuild destroys
 * the nodes: the box keeps its `scrollTop` across a wipe and a re-render in the same task, and THAT
 * is the defect this answers. The anchor is the ELEMENT under the top edge, not a pixel — a refresh
 * can change the height (a compaction rewrites the head) and the same offset then lands elsewhere.
 *
 * Lifted out of `view.ts` with the follow engine it serves: `follow.ts` asks the one question this
 * module answers ("where was this reader?"), and the panel asks it once per rebuild.
 */
/** "At the end", allowing for a fractional offset. A rounding guard, NOT a threshold: it decides
 * nothing, and it is what keeps the enforcement from fighting the browser's own rounding (a write
 * that changes nothing still fires a scroll event, so a sub-pixel gap would ping-pong). */
export const BOTTOM_EPS = 2;

/**
 * The READING POSITION, captured before a rebuild destroys the nodes: the ELEMENT under the top
 * edge, not a pixel — a refresh can change the height (a compaction rewrites the head) and the same
 * `scrollTop` then lands elsewhere. `scrollTop` alone fixes nothing: the browser keeps it across a
 * wipe and re-render in the same task, and THAT is the defect. Measured with `getBoundingClientRect`
 * (never `offsetTop`: `#messages` is not positioned).
 */
export interface ScrollAnchor {
  /** Which child sat under the top edge, by position among #messages' children. */
  index: number;
  /** How far ABOVE the edge it started (negative when it started below, i.e. a gap). */
  above: number;
  /** The END of the transcript was on screen: this reader was reading the end, not a line. */
  atEnd: boolean;
}

/** What the anchor needs from the box it reads. */
export interface ScrollAnchorDeps {
  /** The transcript box (`#messages`). */
  box: HTMLElement;
  /** Put the box on its end: the anchor of a reader who was AT the end is the end. */
  landOnEnd(): void;
  /** Re-read the ledger — a write of OURS is not a hand. */
  syncLedger(): void;
}

/** Capture the reading position before a rebuild, and put it back after one. */
export interface ScrollAnchors {
  /** The element under the top edge right now, or `null` when there is nothing to come back to. */
  capture(): ScrollAnchor | null;
  /** Put the box back on that element. A `null` anchor does nothing at all. */
  restore(anchor: ScrollAnchor | null): void;
}

export function createScrollAnchors(deps: ScrollAnchorDeps): ScrollAnchors {
  const root = deps.box;

  function captureScrollAnchor(): ScrollAnchor | null {
    // EVERY reader gets an anchor, following included: "following needs none, the rebuild goes to the
    // end anyway" holds only when the rebuild takes the end, and it takes a DISTANCE — 20px wrong the
    // moment a paint lands after the pin. Without the anchor that reader had nothing to come back to.
    const kids = Array.from(root.children) as HTMLElement[];
    if (kids.length === 0) return null;
    const box = root.getBoundingClientRect();
    const last = kids[kids.length - 1].getBoundingClientRect();
    // The END is a GEOMETRY, not an offset: the last block's bottom is inside the box, generous by
    // BOTTOM_EPS for sub-pixel rounding. The loop below only returns for a child that spans the edge,
    // and children stack downward, so the last one spans it too whenever any child does.
    const atEnd = last.bottom <= box.bottom + BOTTOM_EPS;
    // `>`: a child whose bottom lands exactly on the edge yields the same offset as its neighbour
    // (both put a child's top back), so the `>=` mutant is an identity — known hole, in the baseline.
    for (let i = 0; i < kids.length; i++) {
      const r = kids[i].getBoundingClientRect();
      if (r.bottom > box.top) return { index: i, above: box.top - r.top, atEnd };
    }
    return null; // nothing spans the edge (scrolled into the bottom padding): nothing to come back to
  }

  function restoreScrollAnchor(anchor: ScrollAnchor | null): void {
    if (!anchor) return;
    // The END was on screen: a rebuilt bubble is not the height of the one it replaced, so "the same
    // line" measures a list that no longer exists.
    if (anchor.atEnd) return deps.landOnEnd();
    const el = root.children[anchor.index] as HTMLElement | undefined;
    // The list changed under us (a compaction rewrites the head of the transcript): do
    // NOTHING. A wrong scroll is worse than no scroll, and falling back to the top or
    // the bottom would be exactly the jump this exists to prevent.
    if (!el) return;
    const edge = root.getBoundingClientRect().top;
    root.scrollTop = root.scrollTop + el.getBoundingClientRect().top - edge + anchor.above;
    // OUR write, so not a hand — even when it goes BACK, which it does whenever the rebuild above the
    // anchor came out shorter.
    deps.syncLedger();
  }

  return { capture: captureScrollAnchor, restore: restoreScrollAnchor };
}
