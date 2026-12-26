/**
 * Installing the panel's PAGE — the one place that decides WHICH HTML ends up in the webview.
 *
 * A rebuild is not a paint: `buildHtml` awaits config, skills and MCP status (hundreds of ms), and
 * the webview is a single document that is REPLACED wholesale. Three things can go wrong in that
 * window, and each one has exactly one answer:
 *
 *   · a LATER rebuild started while this one was building — its HTML is the newer truth, so the
 *     older one must not install itself over it (`seq`);
 *   · a MODAL is on screen — replacing the page wipes the dialog's DOM, so the rebuild is DEFERRED
 *     (and a deferral that nobody answers must not freeze the panel for ever: the stall guard is
 *     armed with it), both before the build and in the window it opens;
 *   · the FIRST page is drawn WITHOUT the network — after a reload the panel used to be a blank
 *     area until every provider had answered, because the host-model fetches are part of the config
 *     build and the HTML waits for it. Every later refresh is a full one (`firstPaint`).
 *
 * The state those decisions need (`seq`, `painted`, `deferred`) lives HERE, not in the panel: it is
 * the state of the installed page.
 */

export interface PanelRefreshDeps {
  /** Is there a view to install into at all? */
  hasView(): boolean;
  /** The modal queue: is a dialog ON SCREEN, and the page it was painted on has gone. */
  modals: {
    hasShown(): boolean;
    pageReplaced(): void;
  };
  /** The stall guard: a deferral nobody answers must not leave the panel stale for ever. */
  guard: {
    arm(): void;
    disarm(): void;
  };
  /** Build the document. `firstPaint` = the skeleton, before any provider has answered. */
  buildHtml(opts: { firstPaint: boolean }): Promise<string>;
  /** Hand the document to VS Code. */
  install(html: string): void;
  /** The page is on its way: run what was waiting for it (see `runWhenReady`). */
  drained(): void;
  log(message: string, error: unknown): void;
}

export class PanelRefresh {
  /** The token of the NEWEST rebuild: a build that finishes after a newer one started must not
   * install its (older) HTML over the newer page. Identity, not a counter — there is nothing to
   * compare but "is this still the latest?". */
  private newest: object = {};
  /** A rebuild was requested while a modal was on screen: run it once the queue drains, instead
   * of rebuilding the page (which would wipe the modal). */
  private deferred = false;
  /** Has a page ever been installed? The first one is the skeleton (`firstPaint`). */
  private painted = false;

  constructor(private readonly deps: PanelRefreshDeps) {}

  /** Is a rebuild waiting behind a dialog? (the stall guard asks) */
  get isDeferred(): boolean {
    return this.deferred;
  }

  /**
   * A dialog just went away: run the rebuild that was waiting behind it, if any.
   *
   * `hasShown`, not `hasPending`: the next request in the queue has not been delivered yet, and the
   * rebuild is what brings the page that will show it.
   */
  resume(): void {
    if (!this.deferred || this.deps.modals.hasShown()) return;
    this.deferred = false;
    void this.refresh();
  }

  /**
   * Rebuild the whole view (host-side refresh after any change).
   *
   * @returns a promise for "the page HTML has been sent": a message posted before that
   * lands nowhere, and the actions a reload deferred (see `runWhenReady`) need the page.
   */
  refresh(): Promise<void> {
    if (!this.deps.hasView()) return Promise.resolve();
    // A modal is ON SCREEN: DEFER the rebuild. Replacing the page HTML wipes the modal DOM, so it
    // would flash and vanish (e.g. the "Model limits unknown" alert right after a model switch —
    // which writes config.json and triggers this refresh via the config watcher).
    if (this.deps.modals.hasShown()) {
      this.deferred = true;
      this.deps.guard.arm();
      return Promise.resolve();
    }
    this.deferred = false; // this run satisfies any deferred request
    const mine = (this.newest = {});
    return this.deps
      .buildHtml({ firstPaint: !this.painted })
      .then((html) => {
        if (!this.deps.hasView()) return;
        // A LATER refresh started while this one was building. Its HTML is the newer truth, so
        // this one must not install an older page over it; the panel would show state from before
        // the change that triggered it, and the user's next click would act on it.
        if (mine !== this.newest) return;
        // A modal can OPEN while `buildHtml()` runs — it is async (config, skills, MCP status,
        // hundreds of ms), and a timer or a click can land in the middle. Assigning the HTML now
        // would wipe the modal's DOM for good: its answer would never arrive, the queue would stay
        // non-empty, and EVERY later refresh would defer behind it — the panel freezes with a
        // dialog nobody can answer. Defer, exactly like the check above.
        if (this.deps.modals.hasShown()) {
          this.deferred = true;
          this.deps.guard.arm();
          return;
        }
        this.deps.guard.disarm();
        this.painted = true;
        // The document is loading: until it says hello (`case "ready"`) a `postMessage` sent to it
        // lands nowhere. A modal that WAS on screen went away with the page we are replacing, so it
        // is marked as not shown — and re-posted (same id, same question) by the new page's
        // `ready`, instead of waiting for an answer to a dialog that no longer exists.
        this.deps.modals.pageReplaced();
        this.deps.install(html);
        // The page has been HANDED to VS Code. Whatever was waiting for it can run — but see the
        // LAST paragraph of `runWhenReady`: this moment is not yet "the page exists".
        this.deps.drained();
      })
      .catch((e) => this.deps.log("panel refresh failed", e));
  }
}
