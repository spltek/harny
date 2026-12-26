/**
 * What the HOST says about the sessions LIST: a rename and a history write patched IN PLACE (no
 * rebuild, so the working rows and their buttons do not flash), the fresh list the section asks for
 * when it opens, the four vacuum answers, the three modals, the sessions manager's rows and its
 * full-text matches.
 *
 * Declared facade: it owns NOTHING. The list and its clock belong to `session-clock.ts`, the rows
 * and the tabs to `session-list.ts`/`tabs.ts`, the forms to `modals.ts`/`db-vacuum.ts` and the
 * all-sessions window to `sessions-manager.ts`; the table says which of them a message type
 * belongs to.
 */
import type { SessionClock } from "./session-clock";
import type { SessionsManager, SessionsManagerData } from "./sessions-manager";
import type { AlertModal, AlertRequest, NameModal } from "./modals";
import type { DbVacuumResult } from "./db-vacuum";
import type { HostHandler } from "./host-router";
import type { SessionInfo } from "./state";

export interface SessionRoutesDeps {
  /** The list we are holding: read for the rows on screen, replaced whole when the host sends one. */
  clock: Pick<SessionClock, "sessions" | "adoptList">;
  /** The sidebar's rows and the tabs that carry the same name. */
  lists: { renderSessions(sessions: SessionInfo[]): void };
  /** The three modals a host message can open, and the vacuum card's four answers. */
  modals: {
    alertDialog: Pick<AlertModal, "open">;
    nameDialog: Pick<NameModal, "open">;
    dbVacuum: {
      open(msg: unknown): void;
      running(): void;
      skipped(): void;
      applySettings(threshold: number | undefined, minFreeMB: number | undefined): void;
      showResult(result: DbVacuumResult | undefined): void;
    };
  };
  /** The all-sessions window: its rows, whether it is up, and its own search. */
  manager: Pick<SessionsManager, "renderData" | "show" | "isOpen" | "close" | "applySearch">;
  /** The sidebar's search box: it drops its own stale replies against the field's text. */
  search: { applySessionSearch(query: string, matches: { sessionId: string; snippet: string }[]): void };
  /** The one date format the rows and the tooltips share. */
  dates: { fmtDate(ms: number): string };
  /** The tooltip a row's dates carry. */
  tips: { setTip(el: HTMLElement, key: string, args: { created: string; updated: string }): void };
}

export function createSessionRoutes(deps: SessionRoutesDeps): { handlers: Record<string, HostHandler> } {
  const { clock, lists, modals, manager, search, dates, tips } = deps;
  const { alertDialog, nameDialog, dbVacuum } = modals;
  const { fmtDate } = dates;

  const handlers: Record<string, HostHandler> = {
    renameSession(msg) {
      // In-place label update (manual rename). NO rebuild, so the streaming UI
      // (working bubble, partial output) is preserved.
      const rid = msg.id as string;
      if (typeof rid !== "string") return;
      const name = (msg.name as string) || "Session";
      for (const el of document.querySelectorAll(`.srow[data-id="${rid}"] .name`)) el.textContent = name;
      const tabLabel = document.querySelector(`.tab[data-id="${rid}"] span:first-child`);
      if (tabLabel) tabLabel.textContent = name;
      const tab = document.querySelector<HTMLElement>(`.tab[data-id="${rid}"]`);
      if (tab) tab.title = name;
      // The rename bumped updatedAt: refresh the meta dates too (when provided).
      if (typeof msg.createdAt === "number" && typeof msg.updatedAt === "number") {
        for (const el of document.querySelectorAll(`.srow[data-id="${rid}"] .smeta`)) {
          el.textContent = "created " + fmtDate(msg.createdAt) + " · updated " + fmtDate(msg.updatedAt);
        }
      }
    },
    sessionMeta(msg) {
      // The host's history write moved a session's `updatedAt`: patch the dates of
      // that row IN PLACE, exactly like a rename does. No rebuild, so the working
      // rows and their buttons do not flash, and the order is left alone (re-sorting
      // rows under the pointer is worse than a stale order — the next real render
      // sorts, and opening the section IS that render: see `refreshSessions`). The
      // All-sessions form is NOT patched on purpose: it reads the whole list from the
      // store when it opens.
      // A payload with no list at all has nothing to patch. A row exists only for a session this
      // list knows by a REAL id: another folder's session, a stale or malformed entry (even a null
      // one, whose `m?.id` is undefined and matches no session) has nothing to patch either.
      if (!Array.isArray(msg.meta)) return;
      for (const m of msg.meta as { id: string; createdAt: number; updatedAt: number }[]) {
        const id = m?.id;
        if (typeof id !== "string") continue;
        const known = clock.sessions().find((s) => s.id === id);
        if (!known) continue;
        known.updatedAt = m.updatedAt;
        known.createdAt = m.createdAt;
        const text = "created " + fmtDate(known.createdAt) + " · updated " + fmtDate(known.updatedAt);
        const args = {
          created: new Date(known.createdAt).toLocaleString(),
          updated: new Date(known.updatedAt).toLocaleString(),
        };
        for (const el of document.querySelectorAll<HTMLElement>(`.srow[data-id="${known.id}"] .smeta`)) {
          el.textContent = text;
          tips.setTip(el, "sessions.dates", args);
        }
      }
    },
    sessions(msg) {
      // A fresh list because the section was just opened (see setSessionsExpanded):
      // the ranks are the HOST's (`SessionManager.list()` sorts most recent first,
      // `sessionsForView()` keeps this folder ahead of sessions open elsewhere), so the
      // view only has to draw it. Nothing else is touched — this is not a switchView.
      clock.adoptList(Array.isArray(msg.sessions) ? (msg.sessions as SessionInfo[]) : []);
      lists.renderSessions(clock.sessions());
    },
    modal(msg) {
      if (msg.kind === "alert") {
        alertDialog.open(msg as AlertRequest);
      } else if (msg.kind === "name") {
        nameDialog.open({ mode: msg.mode, id: msg.id, current: msg.current, modalId: msg.modalId });
      } else if (msg.kind === "dbVacuum") {
        dbVacuum.open(msg);
      }
    },
    dbVacuumRunning() {
      dbVacuum.running();
    },
    dbVacuumSkipped() {
      dbVacuum.skipped();
    },
    dbVacuumSettings(msg) {
      dbVacuum.applySettings(msg.threshold as number | undefined, msg.minFreeMB as number | undefined);
    },
    dbVacuumResult(msg) {
      dbVacuum.showResult(msg.result as DbVacuumResult | undefined);
    },
    sessionsManager(msg) {
      // Re-render the rows. The modal only OPENS when the host says so (gear
      // click); silent refreshes after open/close/delete never pop the form.
      manager.renderData({
        sessions: msg.sessions || [],
        currentFolder: msg.currentFolder,
        vacuum: msg.vacuum,
      } as SessionsManagerData);
      if (msg.show) manager.show();
    },
    sessionsManagerClose() {
      // The open was LAUNCHED (the host says this only once the gesture really went through — a
      // cancelled picker never gets here), so the list has done its job and steps aside. It must
      // never POP the form: the home list opens sessions with the same host path and has no form
      // to close, so silence when it is not up is the whole contract.
      if (manager.isOpen()) manager.close();
    },
    sessionsSearchResult(msg) {
      // Full-text matches from the host (SQLite FTS5). The `scope` says which field asked: the
      // MAIN list answers for itself (a STALE reply is dropped there, against the field's text),
      // the all-sessions window for its own.
      const matches = (msg.matches as { sessionId: string; snippet: string }[] | undefined) ?? [];
      if (msg.scope === "main") {
        search.applySessionSearch(String(msg.query ?? ""), matches);
        return;
      }
      manager.applySearch(String(msg.query ?? ""), matches);
    },
  };

  return { handlers };
}
