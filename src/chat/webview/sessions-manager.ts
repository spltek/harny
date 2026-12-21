/**
 * THE ALL-SESSIONS MANAGER (the gear next to "New session").
 *
 * One window over EVERY session of the workspace, whatever folder it points at: the list, the
 * full-text search, and the two per-row gestures (open / re-point). It is a REPORT of what the host
 * holds — the rows are drawn from the host's list, the order is the host's (`SessionManager.list()`
 * sorts most recent first), and every button is a message: this module owns no session, it only
 * asks.
 *
 * Two rules the window has to keep, because they are the reason it exists at all:
 *
 * - A session whose folder is GONE is still listed, in red, with the picker as its action: the
 *   transcript is in the database, and the row is how you rescue it (`missing`).
 * - OPEN is not the only gesture: on a session that already lives HERE the picker is not how you
 *   open it, it is how you take it to ANOTHER folder (see `session-folder.ts`).
 */
import { icon } from "../icons";
import { sameFolder } from "../folder-path";
import { folderAction, folderActionLabel, folderMoveLabel, showsMove } from "./session-folder";
import { setTip } from "./tips";
import type { SessionInfo } from "./state";
import type { VacuumStats } from "./db-vacuum";

export interface SessionsManagerData {
  sessions: SessionInfo[];
  currentFolder?: string;
  /** The VACUUM report, when the host sent one with the list (see `db-vacuum.ts`). */
  vacuum?: { stats: VacuumStats; threshold: number; minFreeMB: number };
}

export interface SessionsManagerDeps {
  post(message: unknown): void;
  /** Hand the VACUUM numbers to the module that owns the report. */
  renderVacuum(stats: VacuumStats, threshold: number, minFreeMB: number): void;
}

export interface SessionsManager {
  /** Re-render the rows (keeps the modal's current shown/hidden state). */
  renderData(data: SessionsManagerData): void;
  /** Reveal the window: only on a gear click, never on a silent refresh. */
  show(): void;
  close(): void;
  isOpen(): boolean;
  /** Apply a full-text reply. A STALE one (the field moved on) is dropped. */
  applySearch(query: string, matches: { sessionId: string; snippet?: string }[]): void;
}

/** Compact date+time: dd/mm hh:mm (local time). Shared with the home list's rows. */
export function fmtDate(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return pad(d.getDate()) + "/" + pad(d.getMonth() + 1) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
}

export function createSessionsManager(deps: SessionsManagerDeps): SessionsManager {
  const sessionsModal = document.getElementById("sessions-modal") as HTMLDivElement;
  const sessionsManagerList = document.getElementById("sessions-manager-list") as HTMLDivElement;
  const sessionsCloseBtn = document.getElementById("sessions-close") as HTMLButtonElement;
  const sessionsSearchInput = document.getElementById("sessions-search") as HTMLInputElement;
  const sessionsGearBtn = document.getElementById("sessions-gear-btn") as HTMLButtonElement;

  /** The last full list pushed by the host (unfiltered), plus the search filter. */
  let smSessions: SessionInfo[] = [];
  let smCurrentFolder: string | undefined;
  /** Matching session ids for the active search (null = no filter). */
  let smSearchIds: Set<string> | null = null;
  /** Best matching snippet per session (FTS5, `[...]` around the terms). */
  let smSnippets = new Map<string, string>();

  function render(): void {
    const visible = smSearchIds ? smSessions.filter((s) => smSearchIds!.has(s.id)) : smSessions;
    sessionsManagerList.innerHTML = "";
    if (visible.length === 0) {
      const p = document.createElement("div");
      p.className = "sm-empty";
      p.textContent = smSearchIds ? "No session matches the search." : "No sessions yet.";
      sessionsManagerList.appendChild(p);
      return;
    }
    for (const s of visible) {
      const row = document.createElement("div");
      row.className = "sm-row";
      row.dataset.id = s.id;

      const main = document.createElement("div");
      main.className = "sm-main";
      const nameLine = document.createElement("div");
      nameLine.className = "sm-name";
      const nameSpan = document.createElement("span");
      nameSpan.textContent = s.name || "Session";
      nameLine.appendChild(nameSpan);
      if (sameFolder(s.folder, smCurrentFolder)) {
        const tag = document.createElement("span");
        tag.className = "sm-tag";
        tag.textContent = "this folder";
        nameLine.appendChild(tag);
      }
      const meta = document.createElement("div");
      meta.className = "sm-meta";
      meta.textContent =
        "created " + fmtDate(s.createdAt) + " · updated " + fmtDate(s.updatedAt) + " · " + s.messageCount + " msg";
      const folder = document.createElement("div");
      const folderKnown = !!s.folder;
      folder.className = "sm-folder" + (folderKnown && s.folderMissing ? " missing" : folderKnown ? "" : " unset");
      folder.textContent = folderKnown ? s.folder + (s.folderMissing ? " — missing" : "") : "(folder not set)";
      folder.title = s.folderMissing ? "" : s.folder || "";
      main.appendChild(nameLine);
      main.appendChild(meta);
      main.appendChild(folder);
      // Why this session matched: the FTS5 snippet, matched terms in bold.
      const snippet = smSnippets.get(s.id);
      if (snippet) {
        const sn = document.createElement("div");
        sn.className = "sm-snippet";
        for (const part of snippet.split(/(\[[^\]]*\])/g)) {
          if (part.startsWith("[") && part.endsWith("]")) {
            const b = document.createElement("b");
            b.textContent = part.slice(1, -1);
            sn.appendChild(b);
          } else if (part) {
            sn.appendChild(document.createTextNode(part));
          }
        }
        main.appendChild(sn);
      }

      const actions = document.createElement("span");
      actions.className = "sm-actions";
      const folderBtn = document.createElement("button");
      folderBtn.className = "secondary-ghost folder-btn";
      // The rule AND its wording are shared with the home list (see session-folder.ts).
      const action = folderAction(s, smCurrentFolder);
      folderBtn.textContent = folderActionLabel(action);
      if (action === "pick") {
        setTip(folderBtn, "sessionEditor.pickFolder");
        folderBtn.addEventListener("click", () => deps.post({ type: "sessionsManagerChangeFolder", id: s.id }));
      } else {
        setTip(folderBtn, action === "here" ? "sessionEditor.openHere" : "sessionEditor.openOther");
        folderBtn.addEventListener("click", () => deps.post({ type: "sessionsManagerOpenFolder", id: s.id }));
      }
      const del = document.createElement("button");
      del.className = "secondary-ghost del-btn";
      setTip(del, "sessions.delete");
      del.innerHTML = icon("trash", 13, 'stroke-width="2"');
      del.addEventListener("click", () => deps.post({ type: "deleteSession", id: s.id }));
      actions.appendChild(folderBtn);
      if (showsMove(action)) {
        // A SECOND gesture, and a different one: on a session that already lives HERE the picker is
        // not how you open it (that is the button above) — it is how you take it to ANOTHER folder.
        // The pointer moves, the transcript stays where it is, and the session opens where it now
        // points. It used to be the row's ONLY action, which is why the two had to be separated.
        const move = document.createElement("button");
        move.className = "secondary-ghost move-btn";
        move.textContent = folderMoveLabel();
        setTip(move, "sessionEditor.move");
        move.addEventListener("click", () => deps.post({ type: "sessionsManagerChangeFolder", id: s.id }));
        actions.appendChild(move);
      }
      actions.appendChild(del);

      row.appendChild(main);
      row.appendChild(actions);
      sessionsManagerList.appendChild(row);
    }
  }

  function close(): void {
    sessionsModal.classList.add("hidden");
    sessionsManagerList.innerHTML = "";
    // Reset the search so reopening the form starts from the full list.
    sessionsSearchInput.value = "";
    smSearchIds = null;
    smSnippets = new Map();
  }

  // Full-text search (SQLite FTS5 over messages), debounced. TWO independent fields: the MAIN
  // sessions list (filtered to the current folder's sessions) and this modal. `scope` routes the
  // reply to the right one.
  let smSearchTimer: number | undefined;
  sessionsSearchInput.addEventListener("input", () => {
    const q = sessionsSearchInput.value.trim();
    window.clearTimeout(smSearchTimer);
    if (!q) {
      smSearchIds = null;
      smSnippets = new Map();
      render();
      return;
    }
    smSearchTimer = window.setTimeout(() => deps.post({ type: "searchSessions", query: q, scope: "modal" }), 180);
  });

  sessionsGearBtn.addEventListener("click", () => deps.post({ type: "getAllSessions" }));
  sessionsCloseBtn.addEventListener("click", close);
  sessionsModal.querySelector(".sm-backdrop")?.addEventListener("click", close);

  return {
    renderData(data) {
      smSessions = data.sessions || [];
      smCurrentFolder = data.currentFolder;
      if (data.vacuum) deps.renderVacuum(data.vacuum.stats, data.vacuum.threshold, data.vacuum.minFreeMB);
      render();
    },
    show: () => sessionsModal.classList.remove("hidden"),
    close,
    isOpen: () => !sessionsModal.classList.contains("hidden"),
    applySearch(query, matches) {
      // Ignore a STALE reply: the user may have kept typing, so only apply it if it matches the
      // field.
      if (query !== sessionsSearchInput.value.trim()) return;
      smSearchIds = new Set(matches.map((m) => m.sessionId));
      smSnippets = new Map(matches.map((m) => [m.sessionId, m.snippet ?? ""]));
      render();
    },
  };
}
