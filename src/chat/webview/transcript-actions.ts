/**
 * THE TRANSCRIPT'S ACTION ROW — "Collapse all" and the Follow pill — with the two folds behind
 * them: closing every expanded section at once, and opening the folded ancestors of a find match.
 *
 * The pills are NEVER hidden (only `disabled` changes), so the row can never reflow under the
 * cursor; the Follow pill is the switch itself in both directions and only lights while the
 * session WORKS, because a stopped session has no live edge to follow.
 */
import { setBodyFold, setFold } from "./fold";

/** Every collapsible section of the transcript: thinking blocks, tool bubbles (Input / Output /
 *  Diff) and sub-agent bubbles. All three follow the same pattern — a body carrying `collapsed`
 *  plus an arrow in the header — which is what makes ONE action able to close all of them. */
export const TRANSCRIPT_SECTIONS = ".thinking-body, .tool-details, .subagent-body";

export interface TranscriptActionsDeps {
  /** The transcript element: the boundary a match's ancestors are opened up to. */
  transcript: HTMLElement;
  /** The "Collapse all" pill. */
  collapseAll: HTMLButtonElement;
  /** The "Follow" pill — the switch itself, in both directions. */
  followPill: HTMLButtonElement;
  follow: { following(): boolean };
  /** Is the session on screen working? */
  busy(): boolean;
}

export interface TranscriptActions {
  /** Keeps the transcript action pills in sync (disabled state, and the Follow's lit state). */
  update(): void;
  /** Collapse every expanded section and reset its arrow. Returns how many were open, so tests can
   *  assert on the effect instead of on the DOM. */
  collapseAll(): number;
  /** Open every FOLDED ancestor of `node`, so a match inside one is actually visible. */
  revealForMatch(node: Node): void;
}

export function createTranscriptActions(deps: TranscriptActionsDeps): TranscriptActions {
  const { transcript, collapseAll: collapseAllBtn, followPill, follow, busy } = deps;

  /** A folded body is `display: none`: `find` counted the hit and then scrolled to a node nobody
   *  could see (the jump did nothing at all). Opening the ancestors is what every editor does when
   *  the match is behind a fold, and the header's chevron and announced state go with it. */
  function revealForMatch(node: Node): void {
    const start = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
    for (let p: Element | null = start; p && p !== transcript; p = p.parentElement) {
      if (!p.classList.contains("collapsed")) continue;
      p.classList.remove("collapsed");
      setFold(p.previousElementSibling, true);
    }
  }

  function update(): void {
    // "Collapse all": only meaningful while at least one transcript section is expanded. The pending
    // bubbles used to fold too and are gone from this count with their fold — they are always whole
    // now, so they have nothing to close.
    const anyOpen = Array.from(document.querySelectorAll<HTMLElement>(TRANSCRIPT_SECTIONS)).some(
      (el) => !el.classList.contains("collapsed"),
    );
    collapseAllBtn.disabled = !anyOpen;
    // Lit (and breathing, see view.css) while the box follows the live edge, dark while the reader
    // has parked it mid-run, and DISABLED — by the lock table, with its reason in the card — while
    // nothing is running.
    followPill.setAttribute("aria-pressed", follow.following() && busy() ? "true" : "false");
  }

  function collapseAll(): number {
    let collapsed = 0;
    // ONE fold for the whole batch, never a re-assertion per section: the three fold changes land in
    // the same task, so the geometry net reports them in a single notification and the pin runs once
    // for all of them. Nothing has to be suppressed for that — a hold would only be a way of telling
    // the pin to stop doing what it is here to do.
    document.querySelectorAll<HTMLElement>(TRANSCRIPT_SECTIONS).forEach((body) => {
      if (body.classList.contains("collapsed")) return;
      setBodyFold(body, false);
      collapsed += 1;
    });
    return collapsed;
  }

  return { update, collapseAll, revealForMatch };
}
