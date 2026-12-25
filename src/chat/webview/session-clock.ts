/**
 * THE SESSION CLOCK — which session this panel is showing, which tabs are open, and what the host
 * last said about the window they live in.
 *
 * Nine `let`s in `view.ts` said all of it from wherever a message happened to land, and every
 * surface that draws a session (`session-list.ts`, the tab strip) was handed a fistful of thunks
 * to read them back. Which session is on screen is ONE fact: it moves on a state push, it decides
 * home mode, it releases the busy flag when a turn ends, and — the reason the two sequence
 * counters live here too — it is what a STALE message would corrupt. So the state and the rules
 * that keep it honest are the same module, and the surfaces that draw it are given this object.
 *
 * What it does not own: the transcript, the run's chrome, the drafts. It owns the ANSWER to
 * "where are we", and nothing the user types.
 */
import type { ConfigState, InitState, SessionInfo } from "./state";

/** What a surface that DRAWS the session state may ask. The answers move under the reader without
 *  the surface being touched (a tab opens, a turn starts, a switch lands), which is why they are
 *  asked rather than passed. */
export interface SessionView {
  /** The session ON SCREEN: its own row reloads nothing and its tab is the active one. */
  activeId(): string | undefined;
  /** The open tabs, in the order the host listed them (or the order a committed drag left). */
  openIds(): string[];
  /** The sessions with a turn in flight: their rows and their tab × are inert. */
  workingIds(): ReadonlySet<string>;
  /** The sessions the host listed, most recent first. */
  sessions(): SessionInfo[];
  /** No usable workspace folder: a row picks a folder instead of opening a session. */
  homeMode(): boolean;
}

/** The window's folder as the host reports it: it may no longer exist on disk, and `count` is
 *  anything but 1 in the states Harny cannot work in. */
export interface WorkspaceFolders {
  folder: string | undefined;
  count: number;
}

export interface SessionClock extends SessionView {
  workspace(): WorkspaceFolders;
  /** A state landed: this is the session on screen now. Returns the one being LEFT, so the caller
   *  can park what belonged to it (its draft, its focus, its place in the transcript). */
  adoptActive(id: string | undefined): string | undefined;
  /** The host's tab list: a state push, or the order a committed drag left behind. */
  adoptTabs(ids: string[]): void;
  /** The list the host sent. An OMITTED one means UNCHANGED — a plain tab switch does not re-send
   *  it (it is a `SELECT *` on the session table, and the list only moves when a session is
   *  created, branched, renamed or closed). */
  adoptList(list: SessionInfo[] | undefined): void;
  /** Which sessions are working, as the host last said. */
  adoptBusy(ids: string[] | undefined): void;
  /** The session ON SCREEN is not working any more. A `done` can arrive for a session the host
   *  never marked busy, so the filter has nothing to remove and that is not a case. */
  release(): void;
  /** The window the session lives in. A push that says nothing about the folder leaves the last
   *  answer standing: only the host knows, and it does not repeat it. */
  adoptWorkspace(config: Partial<ConfigState> | undefined): void;
  /** Home or not — no usable folder AND no session on screen (see `renderViewState`). */
  adoptHome(home: boolean): void;
  /** A `switchView` landed. Its sequence must not go BACKWARDS: the host posts one per click and
   *  each awaits a config build, so two clicks can resolve out of order and the older one would
   *  show the tab you already left. It also raises the config sequence it carries, so the config
   *  push that answers it cannot be taken for an older one. */
  acceptSwitch(switchSeq: number | undefined, configSeq: number | undefined): boolean;
  /** A `config` push: an older async answer must not revert the one already applied. */
  acceptConfig(configSeq: number | undefined): boolean;
}

export function createSessionClock(init: InitState): SessionClock {
  let activeId: string | undefined = init.activeId;
  let openIds: string[] = init.openIds || [];
  let sessions: SessionInfo[] = init.sessions || [];
  let working = new Set<string>(init.workingIds || []);
  let folder: string | undefined = init.config?.workspaceFolder;
  /** Folders open in the window (host truth): 1 is the only state Harny can work in. */
  let folderCount = init.config?.workspaceFolderCount ?? 0;
  let home = init.config?.workspaceReady === false;
  /** Highest config sequence applied: older async pushes are IGNORED, so a slow response can never
   *  clobber the current mode/controls with a stale one. */
  let lastConfigSeq = -1;
  /** Last `switchView` applied (see the stale-switch guard). */
  let lastSwitchSeq = 0;

  return {
    activeId: () => activeId,
    openIds: () => openIds,
    workingIds: () => working,
    sessions: () => sessions,
    homeMode: () => home,
    workspace: () => ({ folder, count: folderCount }),

    adoptActive(id) {
      const prev = activeId;
      activeId = id;
      return prev;
    },
    adoptTabs(ids) {
      openIds = ids;
    },
    adoptList(list) {
      if (list) sessions = list;
    },
    adoptBusy(ids) {
      working = new Set(ids || []);
    },
    release() {
      working = new Set([...working].filter((id) => id !== activeId));
    },
    adoptWorkspace(config) {
      folderCount = config?.workspaceFolderCount ?? folderCount;
      folder = config?.workspaceFolder ?? folder;
    },
    adoptHome(show) {
      home = show;
    },
    acceptSwitch(switchSeq, configSeq) {
      if (typeof switchSeq === "number") {
        if (switchSeq < lastSwitchSeq) return false;
        lastSwitchSeq = switchSeq;
      }
      if (typeof configSeq === "number") lastConfigSeq = Math.max(lastConfigSeq, configSeq);
      return true;
    },
    acceptConfig(configSeq) {
      if (typeof configSeq === "number") {
        if (configSeq < lastConfigSeq) return false;
        lastConfigSeq = configSeq;
      }
      return true;
    },
  };
}
