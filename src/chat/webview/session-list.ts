/**
 * THE SESSIONS LIST — the rows under the panel's header, and the search field above them.
 *
 * Two shapes of row, chosen per render by `homeMode`: with a workspace folder a row OPENS a
 * session, with none it CHOOSES the folder the next session will live in (see `renderHomeRow`).
 *
 * What this module owns is only what the host never sees: the ids the search kept, and the
 * debounce of the field. The ORDER is the host's (`SessionManager.list()` sorts most recent
 * first, `sessionsForView()` keeps this folder's sessions ahead of ones open elsewhere), so a
 * render draws the list it is given and nothing else. Everything the rows READ — the session on
 * screen, the open tabs, the sessions with a turn in flight, home mode — is asked to the panel
 * through `deps`, because every one of those moves without this list being touched (a tab opens,
 * a turn starts, a workspace is picked).
 */
import { icon } from "../icons";
import { fmtDate } from "./sessions-manager";
import { folderAction, folderActionLabel } from "./session-folder";
import { setTip } from "./tips";
import type { SessionInfo } from "./state";

/** How long the field waits before asking the host: one query per pause, not one per key. */
const SEARCH_DEBOUNCE_MS = 180;

export interface SessionListElements {
  /** Where the rows go (`#sessions`). */
  list: HTMLElement;
  /** The full-text query field of THIS list (`#session-search`). The reply is routed by `scope`. */
  search: HTMLInputElement;
}

export interface SessionListDeps {
  /** The panel's single way out (a `vscode.postMessage`). */
  post(message: unknown): void;
  /** The session ON SCREEN: its own row must not reload anything. */
  activeId(): string | undefined;
  /** The open tabs: their rows are marked `open`. */
  openIds(): string[];
  /** Sessions with a turn in flight: their row actions are inert. */
  workingIds(): ReadonlySet<string>;
  /** No workspace folder: a row picks a folder instead of opening a session. */
  homeMode(): boolean;
  /** The list on screen: filtering re-renders from it, without asking the host. */
  sessions(): SessionInfo[];
  /** Say that a session is opening, before the host answers (see `showSwitchVeil`). */
  veil(name?: string): void;
  /** Collapse the section: the gesture of PICKING a session. */
  collapse(): void;
}

export interface SessionList {
  render(sessions: SessionInfo[]): void;
  /** Apply a full-text reply for this list. A STALE one (the field moved on) is dropped. */
  applySearch(query: string, matches: { sessionId: string }[]): void;
}

export function createSessionList(els: SessionListElements, deps: SessionListDeps): SessionList {
  const { list, search } = els;
  /** Matching ids for the main-list search (null = no filter). Scoped to the sessions
   *  already shown (the current workspace folder). */
  let searchIds: Set<string> | null = null;

  function render(sessions: SessionInfo[]): void {
    // The main list only ever holds the CURRENT folder's sessions, so the search
    // filter acts on that subset (a match in another folder never shows here).
    const visible = searchIds ? sessions.filter((s) => searchIds!.has(s.id)) : sessions;
    const home = deps.homeMode();
    const working = deps.workingIds();
    const active = deps.activeId();
    list.innerHTML = "";
    if (visible.length === 0) {
      const p = document.createElement("div");
      p.className = "empty" + (searchIds ? " no-match" : "");
      p.textContent = searchIds
        ? "No session matches the search."
        : home
          ? "No sessions yet. Open a folder to start one."
          : "No sessions in this folder. Create a new session.";
      list.appendChild(p);
      return;
    }
    const openSet = new Set(deps.openIds());
    for (const s of visible) {
      // Home: the row is a WORKSPACE choice, not a session — a different control.
      if (home) {
        list.appendChild(renderHomeRow(s, working));
        continue;
      }
      const row = document.createElement("div");
      row.className = "srow" + (openSet.has(s.id) ? " open" : "") + (working.has(s.id) ? " is-working" : "");
      row.dataset.id = s.id;
      // An OPEN session of another folder is listed here on purpose (navigation must not
      // hide what is open): say where it lives instead of pretending it is local.
      if (s.foreign) {
        row.classList.add("foreign");
        if (s.folder) setTip(row, "sessions.foreignFolder", { folder: s.folder });
        else setTip(row, "sessions.foreignNoFolder");
      } else if (s.folderMissing) {
        // The workspace itself was deleted on disk (or this session's folder was): opening it
        // is refused by the host, so the click must SAY so instead of doing nothing.
        setTip(row, "sessions.folderGone");
      }
      // Creation + last-modified dates, shown before the name.
      const meta = document.createElement("span");
      meta.className = "smeta";
      meta.textContent = "created " + fmtDate(s.createdAt) + " · updated " + fmtDate(s.updatedAt);
      // The visible line is SHORT on purpose (it must not wrap): the exact timestamps live in the card.
      setTip(meta, "sessions.dates", {
        created: new Date(s.createdAt).toLocaleString(),
        updated: new Date(s.updatedAt).toLocaleString(),
      });
      const name = document.createElement("span");
      name.className = "name";
      name.textContent = s.name || "Session";
      name.addEventListener("click", () => {
        // A session whose folder is GONE cannot be opened (the host refuses it: its tools
        // would run in a directory that no longer exists). Asking for `openSession` here
        // showed an "opening…" veil for something that would never arrive and then nothing
        // at all; the folder route instead explains and opens the picker, exactly like a
        // home row.
        if (s.folderMissing) {
          deps.post({ type: "openSessionFolder", id: s.id });
          return;
        }
        // The row of the session ALREADY on screen: choosing it again must not reload anything.
        // This used to veil the transcript and ask the host to open it again — a spinner over the
        // log, and a full rebuild of it, for a click that only meant "get out of the way". A row
        // for a session that is open but NOT showing still has to switch to it.
        if (s.id !== active) {
          // Same veil as a tab click — opening can take longer still (the messages come
          // off disk) and the list collapses right after, so the transcript is what
          // stays on screen: it must say that something is happening.
          deps.veil(s.name);
          deps.post({ type: "openSession", id: s.id });
        }
        // Picking a session ENDS the gesture: the list collapses so the transcript
        // gets the space back. The header is one click away to reopen it, and an
        // EMPTY session expands it again on its own (the hero points at the list).
        // Deliberately here and NOT on the row: branch/rename/delete act ON a row
        // without choosing it, so they must leave the list open.
        deps.collapse();
      });
      const actions = document.createElement("span");
      actions.className = "srow-actions";
      actions.innerHTML =
        '<button class="branch" data-tip="sessions.branch" aria-label="Branch this session">' +
        icon("branch", 13) +
        "</button>" +
        '<button class="rename" data-tip="sessions.rename" aria-label="Rename this session">' +
        icon("pencil", 13) +
        "</button>" +
        '<button class="del" data-tip="sessions.delete" aria-label="Delete this session">' +
        icon("trash", 13, 'stroke-width="2"') +
        "</button>";
      const branchBtn = actions.querySelector(".branch") as HTMLButtonElement;
      (actions.querySelector(".rename") as HTMLButtonElement).addEventListener("click", (e) => {
        e.stopPropagation();
        deps.post({ type: "renameSession", id: s.id });
      });
      const del = actions.querySelector(".del") as HTMLButtonElement;
      const renameBtn = actions.querySelector(".rename") as HTMLButtonElement;
      // A working session cannot be branched/deleted/renamed: the card says WHY it is inert.
      if (working.has(s.id)) {
        del.disabled = true;
        setTip(del, "sessions.locked.delete");
        renameBtn.disabled = true;
        setTip(renameBtn, "sessions.locked.rename");
        branchBtn.disabled = true;
        setTip(branchBtn, "sessions.locked.branch");
      }
      branchBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        deps.post({ type: "branchSession", id: s.id });
      });
      del.addEventListener("click", (e) => {
        e.stopPropagation();
        deps.post({ type: "deleteSession", id: s.id });
      });
      row.appendChild(meta);
      row.appendChild(name);
      row.appendChild(actions);
      if (s.folderMissing) {
        // Say it IN the row, not only in a tooltip: a row that looks like every other one is
        // how you end up clicking a session that cannot open. Same wording as the manage form.
        const gone = document.createElement("span");
        gone.className = "srow-folder missing";
        gone.textContent = (s.folder ?? "(folder not set)") + " — missing";
        row.appendChild(gone);
      }
      list.appendChild(row);
    }
  }

  /**
   * A row of the HOME list: it does not OPEN a session, it chooses the folder that session
   * lives in — with no root there is nothing to open one in.
   *
   * So the WHOLE row is the control (pointer, focus ring, Enter/Space), the identifying
   * fact is the folder path on its own line, and the trailing label says what the click
   * does.
   *
   * The per-session keys are here for the two that need NO working directory — rename and
   * delete act BY ID on the stored row, so they are exactly what you want when you land in a
   * window with no folder and notice a session you would rather not keep. BRANCH is absent on
   * purpose: a branch is a NEW session and every session belongs to a folder, while home mode
   * is the state "there is no folder" — the store stamps the CURRENT root on `create`, so a
   * copy made here would be born outside every workspace and live nowhere. It keeps its one
   * click away in All sessions, where a folder can be chosen first.
   *
   * The label and the open-vs-pick decision come from `session-folder.ts`, the SAME rule
   * the All-sessions form uses: two surfaces, one answer.
   */
  function renderHomeRow(s: SessionInfo, working: ReadonlySet<string>): HTMLDivElement {
    const action = folderAction(s);
    const row = document.createElement("div");
    row.className = "srow home";
    row.dataset.id = s.id;
    row.tabIndex = 0;
    row.setAttribute("role", "button");
    setTip(
      row,
      action === "open" ? "home.rowOpen" : "home.rowNoFolder",
      action === "open" ? { folder: s.folder ?? "" } : undefined,
    );

    const meta = document.createElement("span");
    meta.className = "smeta";
    meta.textContent = "created " + fmtDate(s.createdAt) + " · updated " + fmtDate(s.updatedAt);
    // The visible line is SHORT on purpose (it must not wrap): the exact timestamps live in the card.
    setTip(meta, "sessions.dates", {
      created: new Date(s.createdAt).toLocaleString(),
      updated: new Date(s.updatedAt).toLocaleString(),
    });

    const name = document.createElement("span");
    name.className = "name";
    name.textContent = s.name || "Session";

    const label = document.createElement("span");
    label.className = "srow-open";
    label.textContent = folderActionLabel(action);

    const folder = document.createElement("span");
    folder.className = "srow-folder" + (s.folder && s.folderMissing ? " missing" : "");
    folder.textContent = s.folder ?? "(folder not set)";
    // The path is DATA (a value, not an explanation): the ROW's card says the folder is gone.
    folder.title = s.folderMissing ? "" : (s.folder ?? "");

    const choose = () => deps.post({ type: "openSessionFolder", id: s.id });
    row.addEventListener("click", choose);
    row.addEventListener("keydown", (e) => {
      // ONLY the row's own keys choose the folder. A key pressed on ✎/🗑 belongs to that
      // button (Enter on a button fires its click, which is already handled and stopped):
      // letting it bubble would pick a workspace INSTEAD of renaming — a write gesture
      // disguised as another one.
      if (e.target !== row) return;
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      choose();
    });

    // Rename + delete, the same two keys (and the same wording) as a normal row: one
    // vocabulary across the two lists, and a working session is untouchable in both.
    const actions = document.createElement("span");
    actions.className = "srow-actions";
    actions.innerHTML =
      '<button class="rename" data-tip="sessions.rename" aria-label="Rename this session">' +
      icon("pencil", 13) +
      "</button>" +
      '<button class="del" data-tip="sessions.delete" aria-label="Delete this session">' +
      icon("trash", 13, 'stroke-width="2"') +
      "</button>";
    const renameBtn = actions.querySelector(".rename") as HTMLButtonElement;
    const delBtn = actions.querySelector(".del") as HTMLButtonElement;
    if (working.has(s.id)) {
      delBtn.disabled = true;
      setTip(delBtn, "sessions.locked.delete");
      renameBtn.disabled = true;
      setTip(renameBtn, "sessions.locked.rename");
    }
    renameBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      deps.post({ type: "renameSession", id: s.id });
    });
    delBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      deps.post({ type: "deleteSession", id: s.id });
    });

    row.appendChild(meta);
    row.appendChild(name);
    row.appendChild(label);
    row.appendChild(actions);
    row.appendChild(folder);
    return row;
  }

  // Full-text search over the MAIN list (SQLite FTS5), debounced. The same query field exists in the
  // all-sessions window with its own `scope` (see sessions-manager.ts): the reply is routed by it.
  let searchTimer: number | undefined;
  search.addEventListener("input", () => {
    const q = search.value.trim();
    window.clearTimeout(searchTimer);
    if (!q) {
      searchIds = null;
      render(deps.sessions());
      return;
    }
    searchTimer = window.setTimeout(
      () => deps.post({ type: "searchSessions", query: q, scope: "main" }),
      SEARCH_DEBOUNCE_MS,
    );
  });

  return {
    render,
    applySearch(query, matches) {
      // Ignore a STALE reply: the user may have kept typing, so only apply it if it matches the field.
      if (query !== search.value.trim()) return;
      searchIds = new Set(matches.map((m) => m.sessionId));
      render(deps.sessions());
    },
  };
}
