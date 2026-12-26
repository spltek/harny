/**
 * THE SESSIONS SECTION'S OWN CHROME: what it shows, what opens it, and the busy lock its rows
 * share with the tab strip.
 *
 * `setExpanded` is the ONE path that changes the visibility, so the header arrow can never
 * contradict the list (the header click, the empty hero and picking a session all come through
 * here). Opening is also when the ORDER is re-evaluated — through the host, which owns it
 * (`SessionManager.list()` sorts, `sessionsForView()` puts this folder's sessions first). Live
 * patches move a row's DATES but never its rank, on purpose (re-sorting under a pointer that is
 * about to click a row is worse than a stale order), so the order on screen is only as fresh as
 * the last list the host sent. Asking for it when the section opens makes that opening its "next
 * real render": one `SELECT *`, no transcript rebuild, and the rows come back sorted by the dates
 * you are about to read.
 *
 * `applyWorkingRows` paints the busy state of BOTH lists that read it — the session rows and, by
 * one call, the tab strip — in ONE place, so the `status` handler and the release inside
 * `setStreaming` cannot leave a surface (or one of its buttons) showing the turn that just ended.
 * Patching in place is deliberate: rebuilding the rows re-creates their buttons, and they visibly
 * flash on every status message while a session works.
 */
import { setFold } from "./fold";

export interface SessionsChromeDeps {
  /** The list itself: the rows are its children. */
  list: HTMLElement;
  /** The search field's row: it must not linger when the section is collapsed. */
  searchRow: HTMLElement;
  /** The section head: its arrow is the other half of "expanded". */
  head: HTMLElement;
  /** Ask the host for a fresh, sorted list. */
  post: (message: { type: "refreshSessions" }) => void;
  /** Who is working right now: their row is locked, and so is their tab's ×. */
  workingIds: () => ReadonlySet<string>;
  /** The same lock on the tab strip (read lazily: the strip is built after this). */
  applyTabLocks: () => void;
}

export interface SessionsChrome {
  /** Show/hide the list AND its search field together, and keep the arrow in sync. */
  setExpanded(expanded: boolean): void;
  /** Lock the rows (and the tabs) of the sessions that are working. */
  applyWorkingRows(): void;
}

export function createSessionsChrome(deps: SessionsChromeDeps): SessionsChrome {
  function setVisible(visible: boolean): void {
    deps.list.classList.toggle("hidden", !visible);
    deps.searchRow.classList.toggle("hidden", !visible);
  }

  return {
    setExpanded(expanded) {
      setVisible(expanded);
      setFold(deps.head, expanded);
      if (expanded) deps.post({ type: "refreshSessions" });
    },
    applyWorkingRows() {
      for (const row of deps.list.querySelectorAll<HTMLElement>(".srow")) {
        const working = deps.workingIds().has(row.dataset.id ?? "");
        row.classList.toggle("is-working", working);
        for (const button of row.querySelectorAll("button")) button.disabled = working;
      }
      // Same lock for the tab × (a working session cannot be closed).
      deps.applyTabLocks();
    },
  };
}
