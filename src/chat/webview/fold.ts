import { icon } from "../icons";
import { releaseSelectionWithin } from "./stream-md";

/**
 * How a FOLD looks, in one place.
 *
 * Every collapsible header in Harny used to write the TEXT glyph `"▶"` when closed and `"▼"` when
 * open, in six files' worth of places. That reads heavier than the chevrons the rest of the panel
 * uses (#ctl-toggle-btn, .mode-btn-chevron, .lg-collapse) and changes SHAPE and weight on every
 * open. Here the state is a class on ONE svg and the CSS turns it — right when closed, down when
 * open, the same 0.15s the other folds follow — so the box never changes and no call site holds a
 * copy of the drawing.
 */

/** The markup of a fold's toggle: `<span class="tool-toggle">[chevron]</span>`. */
export function toggleMarkup(cls: string, open = false): string {
  return `<span class="${cls}${open ? " is-open" : ""}">${icon("chevronDown", 11, 'class="toggle-chevron"')}</span>`;
}

/** Paint a toggle from a header that already exists: the CSS carries the rest. */
export function setToggle(el: Element | null | undefined, open: boolean): void {
  el?.classList.toggle("is-open", open);
}

/**
 * Sync a FOLD from its header: the chevron and the announced state together.
 *
 * The chevron alone told sighted users only: `aria-expanded` was on the control strip, the mode
 * button and the pending list, but not on a tool card, a thinking block or a sub-agent — the three
 * folds a reader meets most often.
 */
export function setFold(header: Element | null | undefined, open: boolean): void {
  setToggle(header?.querySelector(".toggle, .tool-toggle"), open);
  header?.setAttribute("aria-expanded", String(open));
}

/** Fold `body` exactly as its own header would: body class, arrow and announced state together.
 *  Closing also RELEASES a selection inside it: the text is about to be `display: none`, so it
 *  cannot be copied any more — and an invisible range left armed is a permanent freeze (see
 *  `selectionWithin`). EVERY hand-driven fold goes through here for exactly that reason. */
export function setBodyFold(body: Element, open: boolean): void {
  if (open === !body.classList.contains("collapsed")) return;
  if (!open) releaseSelectionWithin(body);
  body.classList.toggle("collapsed", !open);
  setFold(body.previousElementSibling, open);
}
