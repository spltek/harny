/**
 * The REST of what the host says: the routes that answer the panel's own surfaces rather than a
 * table of their own — the find bar the host's keybinding opens, the attachments it picked or
 * refused, the rebuild of a `refresh` and the whole state of a `switchView` (both in
 * `session-show.ts`), the `status` of a run and the veil of a switch.
 *
 * It owns NOTHING. Every handler forwards to the collaborator that already owns the reacting state;
 * the three tables that own their own message families (`stream-messages.ts`, `config-routes.ts`,
 * `session-routes.ts`) are spread in as they are. The router's listener, its null-body guard and
 * the `sessionId` filter are `host-router.ts`'s.
 */
import type { HostHandler, HostMessage } from "./host-router";
import type { SessionClock } from "./session-clock";

export interface HostRoutesDeps {
  /** The session on screen: the rows the veil names and the busy set the host replaces. */
  clock: Pick<SessionClock, "sessions" | "adoptBusy">;
  /** The three tables that own their own families of messages. */
  tables: {
    stream: Record<string, HostHandler>;
    config: Record<string, HostHandler>;
    sessions: Record<string, HostHandler>;
  };
  /** The find bar the host's keybinding opens. */
  find: { open(): void };
  /** The chips the host picked, or the path it refused. */
  attach: { refused(msg: HostMessage): void; picked(msg: HostMessage): void };
  /** Showing a session: the rebuild of a `refresh`, the whole state of a `switchView`. */
  show: { refresh(msg: HostMessage): void; switchView(msg: HostMessage): void };
  /** The panel's own chrome: the flag a status adopts, the rows it patches, the veil of a switch. */
  chrome: {
    releaseActive(): void;
    applyWorkingRows(): void;
    setStreaming(active: boolean): void;
    showVeil(name: string | undefined): void;
  };
}

export function createHostRoutes(deps: HostRoutesDeps): { routes: Record<string, HostHandler> } {
  const { clock, tables, find, attach, show, chrome } = deps;

  const routes: Record<string, HostHandler> = {
    ...tables.stream,
    ...tables.config,
    ...tables.sessions,
    openFind: () => {
      // The host's keybinding (⌘F/Ctrl+F while this view has the focus) lands here: VS Code keeps
      // the chord for itself otherwise, opening its own find and taking the focus away from us.
      find.open();
    },
    attachRefused: (msg) => {
      // The host took a path from a drag/paste and could NOT attach it: the panel gives the
      // reader's text back or says why (see `refused` in attachments.ts).
      attach.refused(msg);
    },
    attachments: (msg) => {
      // Host response to "pickFiles": APPEND the picked files, de-duplicated by path.
      attach.picked(msg);
    },
    // The rebuild of the transcript from the committed messages the host sends (a compaction, a
    // cut, a new model) — see session-show.ts.
    refresh: (msg) => show.refresh(msg),
    status: (msg) => {
      if (Array.isArray(msg.workingIds)) clock.adoptBusy(msg.workingIds as string[]);
      // …and when the host says THIS session is not streaming while sending no list at all, the list
      // we are holding is the previous one: a set that outlives the turn keeps `sessionBusy()` true
      // and the Follow lit over nothing (see `endTurn`, the same sentence from the other side). The
      // host's word about the session on screen beats a bulk answer it did not repeat.
      else if (msg.active === false) chrome.releaseActive();
      // The rows and the tab × read this set: patched in one place (applyWorkingRows), the same one
      // `setStreaming` uses when a turn ends — so no surface can be left showing the previous state.
      chrome.applyWorkingRows();
      // The streaming flag LAST and ALONE: it is the choke point the whole panel derives from, and
      // it already re-patches the locks (see applyLocks), so a second call here was a no-op — the
      // mutation run said so ("call removed: survived"). One state, one pass, in flow order.
      chrome.setStreaming(!!msg.active);
    },
    switching: (msg) => {
      // The host is loading/activating a session right now. The name is resolved from
      // the list we ALREADY have (the tab's own title): asking the host for it would
      // add a `SELECT *` to the very click we are trying to make feel fast.
      chrome.showVeil(typeof msg.id === "string" ? clock.sessions().find((s) => s.id === msg.id)?.name : undefined);
    },
    // Another session's whole state, and the live fragments of the run it may still be running —
    // see session-show.ts.
    switchView: (msg) => show.switchView(msg),
  };

  return { routes };
}
