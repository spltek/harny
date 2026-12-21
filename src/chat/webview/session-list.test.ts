// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createSessionList, type SessionList } from "./session-list";
import { fmtDate } from "./sessions-manager";
import { KEY_ATTR, ARGS_ATTR } from "./tips";
import type { SessionInfo } from "./state";

/**
 * The sessions list on its own: the rows it draws, the two shapes a row takes (open a session /
 * pick the folder it lives in), the gestures each one posts, and the search that narrows it.
 *
 * The rules worth pinning, because each of them is a mistake the panel once made: the row of the
 * session ALREADY on screen must not reload anything, a session whose folder is GONE must not ask
 * to be opened, a working session's keys must be inert in BOTH lists, and a search reply that no
 * longer matches the field must be dropped rather than applied to a list the user has left.
 */

let list: HTMLDivElement;
let search: HTMLInputElement;
let post: ReturnType<typeof vi.fn<(message: unknown) => void>>;
let veil: ReturnType<typeof vi.fn<(name?: string) => void>>;
let collapse: ReturnType<typeof vi.fn<() => void>>;
let ui: SessionList;

/** The panel's state, read through the deps on every render (it moves while the list stands still). */
let state: {
  activeId: string | undefined;
  openIds: string[];
  workingIds: Set<string>;
  homeMode: boolean;
  sessions: SessionInfo[];
};

const session = (id: string, extra: Partial<SessionInfo> = {}): SessionInfo =>
  ({
    id,
    name: id.toUpperCase(),
    createdAt: 0,
    updatedAt: 0,
    messageCount: 3,
    folder: "/here",
    ...extra,
  }) as SessionInfo;

const rows = (): HTMLDivElement[] => [...list.querySelectorAll<HTMLDivElement>(".srow")];
const rowOf = (id: string): HTMLDivElement => rows().find((r) => r.dataset.id === id)!;
const nameOf = (row: HTMLDivElement): HTMLSpanElement => row.querySelector(".name") as HTMLSpanElement;
const actionsOf = (row: HTMLDivElement): HTMLButtonElement[] => [
  ...row.querySelectorAll<HTMLButtonElement>(".srow-actions button"),
];

beforeEach(() => {
  document.body.innerHTML = '<div id="sessions"></div><input id="session-search" type="text" />';
  list = document.getElementById("sessions") as HTMLDivElement;
  search = document.getElementById("session-search") as HTMLInputElement;
  post = vi.fn<(message: unknown) => void>();
  veil = vi.fn<(name?: string) => void>();
  collapse = vi.fn<() => void>();
  state = { activeId: undefined, openIds: [], workingIds: new Set(), homeMode: false, sessions: [] };
  ui = createSessionList(
    { list, search },
    {
      post,
      activeId: () => state.activeId,
      openIds: () => state.openIds,
      workingIds: () => state.workingIds,
      homeMode: () => state.homeMode,
      sessions: () => state.sessions,
      veil,
      collapse,
    },
  );
});

afterEach(() => {
  vi.useRealTimers();
});

describe("an empty list", () => {
  it("says why it is empty: no sessions here, no workspace at all, or a search that matched nothing", () => {
    ui.render([]);
    expect(list.textContent).toBe("No sessions in this folder. Create a new session.");
    expect(list.querySelector(".empty")!.className).toBe("empty");

    state.homeMode = true;
    ui.render([]);
    expect(list.textContent).toBe("No sessions yet. Open a folder to start one.");

    state.homeMode = false;
    state.sessions = [session("a")];
    ui.render(state.sessions);
    search.value = "zzz";
    ui.applySearch("zzz", []);
    expect(list.textContent).toBe("No session matches the search.");
    expect(list.querySelector(".empty")!.className).toBe("empty no-match");
  });
});

describe("the rows", () => {
  it("draw a session: the dates before the name, one row per session, in the host's order", () => {
    ui.render([session("b", { createdAt: 1000, updatedAt: 2000 }), session("a", { name: "" })]);
    expect(rows().map((r) => r.dataset.id)).toEqual(["b", "a"]);
    expect(rowOf("b").querySelector(".smeta")!.textContent).toBe(
      "created " + fmtDate(1000) + " · updated " + fmtDate(2000),
    );
    // A session with no name yet still has a row: the label is the fallback, not an empty string.
    expect(nameOf(rowOf("a")).textContent).toBe("Session");
  });

  it("mark the open session and the one with a turn in flight", () => {
    state.openIds = ["a"];
    state.workingIds = new Set(["b"]);
    ui.render([session("a"), session("b"), session("c")]);
    expect(rowOf("a").className).toBe("srow open");
    expect(rowOf("b").className).toBe("srow is-working");
    expect(rowOf("c").className).toBe("srow");
  });

  it("say when a folder is gone IN the row, and on the card why the click cannot open it", () => {
    ui.render([session("a", { folder: "/gone", folderMissing: true })]);
    const row = rowOf("a");
    expect(row.querySelector(".srow-folder.missing")!.textContent).toBe("/gone — missing");
    expect(row.getAttribute(KEY_ATTR)).toBe("sessions.folderGone");
  });

  it("say where an open session of ANOTHER folder lives, instead of pretending it is local", () => {
    state.openIds = ["a", "b"];
    ui.render([
      session("a", { foreign: true, folder: "/elsewhere" }),
      session("b", { foreign: true, folder: undefined }),
    ]);
    expect(rowOf("a").className).toBe("srow open foreign");
    expect(rowOf("a").getAttribute(KEY_ATTR)).toBe("sessions.foreignFolder");
    expect(rowOf("a").getAttribute(ARGS_ATTR)).toContain("elsewhere");
    // No folder at all: the sentence cannot name one, so the key is the one without a value.
    expect(rowOf("b").getAttribute(KEY_ATTR)).toBe("sessions.foreignNoFolder");
    expect(rowOf("b").hasAttribute(ARGS_ATTR)).toBe(false);
  });

  it("offer branch, rename and delete on every row", () => {
    ui.render([session("a")]);
    const keys = actionsOf(rowOf("a"));
    expect(keys.map((b) => b.className)).toEqual(["branch", "rename", "del"]);
    expect(keys.map((b) => b.getAttribute("data-tip"))).toEqual([
      "sessions.branch",
      "sessions.rename",
      "sessions.delete",
    ]);
  });

  it("make the keys of a working session inert, each with its own reason", () => {
    state.workingIds = new Set(["a"]);
    ui.render([session("a")]);
    const [branch, rename, del] = actionsOf(rowOf("a"));
    expect([branch.disabled, rename.disabled, del.disabled]).toEqual([true, true, true]);
    expect([branch.getAttribute(KEY_ATTR), rename.getAttribute(KEY_ATTR), del.getAttribute(KEY_ATTR)]).toEqual([
      "sessions.locked.branch",
      "sessions.locked.rename",
      "sessions.locked.delete",
    ]);
  });
});

describe("picking a session", () => {
  it("posts openSession for another session, veils it, and collapses the list", () => {
    state.activeId = "a";
    ui.render([session("a"), session("b", { name: "Second" })]);
    nameOf(rowOf("b")).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(post).toHaveBeenCalledWith({ type: "openSession", id: "b" });
    expect(veil).toHaveBeenCalledWith("Second");
    expect(collapse).toHaveBeenCalledTimes(1);
  });

  it("reloads nothing for the session already on screen: no message, no veil — the gesture only gets out of the way", () => {
    state.activeId = "a";
    ui.render([session("a")]);
    nameOf(rowOf("a")).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(post).not.toHaveBeenCalled();
    expect(veil).not.toHaveBeenCalled();
    expect(collapse).toHaveBeenCalledTimes(1);
  });

  it("sends a session whose folder is GONE to the picker, not to an open the host would refuse", () => {
    ui.render([session("a", { folder: "/gone", folderMissing: true })]);
    nameOf(rowOf("a")).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(post).toHaveBeenCalledWith({ type: "openSessionFolder", id: "a" });
    expect(veil).not.toHaveBeenCalled();
    // Nothing was chosen, so the list has no reason to collapse under the user.
    expect(collapse).not.toHaveBeenCalled();
  });

  it("posts branch/rename/delete from the row's keys without picking the row, and stops the click there", () => {
    ui.render([session("a")]);
    // A listener above the row must never see these clicks: acting ON a row is not choosing it.
    const above = vi.fn();
    list.addEventListener("click", above);
    for (const [cls, type] of [
      ["branch", "branchSession"],
      ["rename", "renameSession"],
      ["del", "deleteSession"],
    ] as const) {
      post.mockClear();
      const btn = rowOf("a").querySelector(`.${cls}`) as HTMLButtonElement;
      btn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      expect(post).toHaveBeenCalledWith({ type, id: "a" });
    }
    expect(above).not.toHaveBeenCalled();
    expect(collapse).not.toHaveBeenCalled();
  });
});

describe("the home list", () => {
  it("makes the WHOLE row the control: a click, Enter and Space pick its folder", () => {
    state.homeMode = true;
    ui.render([session("a")]);
    const row = rowOf("a");
    expect(row.getAttribute("role")).toBe("button");
    expect(row.tabIndex).toBe(0);

    row.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    row.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    const space = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });
    row.dispatchEvent(space);
    expect(post).toHaveBeenCalledTimes(3);
    expect(post).toHaveBeenCalledWith({ type: "openSessionFolder", id: "a" });
    // Space scrolls by default: the row has taken the key, so it must also stop the default.
    expect(space.defaultPrevented).toBe(true);

    // Any other key is not a gesture.
    post.mockClear();
    row.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    expect(post).not.toHaveBeenCalled();
  });

  it("does not pick the workspace for a key that belongs to one of the row's own buttons", () => {
    state.homeMode = true;
    ui.render([session("a")]);
    const renameBtn = rowOf("a").querySelector(".rename") as HTMLButtonElement;
    renameBtn.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    renameBtn.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
    // The row's own choose is silent: renaming must not turn into a folder pick.
    expect(post).not.toHaveBeenCalled();
  });

  it("offers rename and delete but never branch: a branch is a session, and home has no folder for it", () => {
    state.homeMode = true;
    ui.render([session("a")]);
    const keys = actionsOf(rowOf("a"));
    expect(keys.map((b) => b.className)).toEqual(["rename", "del"]);
    keys[0].dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(post).toHaveBeenCalledWith({ type: "renameSession", id: "a" });
  });

  it("keeps a working session's keys inert here too, with the same wording as the normal row", () => {
    state.homeMode = true;
    state.workingIds = new Set(["a"]);
    ui.render([session("a")]);
    const [rename, del] = actionsOf(rowOf("a"));
    expect([rename.disabled, del.disabled]).toEqual([true, true]);
    expect([rename.getAttribute(KEY_ATTR), del.getAttribute(KEY_ATTR)]).toEqual([
      "sessions.locked.rename",
      "sessions.locked.delete",
    ]);
  });

  it("labels the click by what it does: open a session that has a folder, repair one that has none", () => {
    state.homeMode = true;
    ui.render([session("a", { folder: "/here" }), session("b", { folder: "/gone", folderMissing: true })]);
    const open = rowOf("a");
    expect(open.querySelector(".srow-open")!.textContent).toBe("Open session");
    expect(open.querySelector(".srow-folder")!.textContent).toBe("/here");
    expect(open.getAttribute(KEY_ATTR)).toBe("home.rowOpen");
    expect(open.getAttribute(ARGS_ATTR)).toContain("folder=%2Fhere");

    const repair = rowOf("b");
    expect(repair.querySelector(".srow-open")!.textContent).toBe("Change folder & open…");
    // The path is a value, not an explanation: no OS tooltip on it, the row's card says it is gone.
    expect((repair.querySelector(".srow-folder") as HTMLElement).title).toBe("");
    expect(repair.querySelector(".srow-folder")!.className).toBe("srow-folder missing");
    expect(repair.getAttribute(KEY_ATTR)).toBe("home.rowNoFolder");
  });
});

describe("the search", () => {
  it("asks the host once per pause, with the main list's own scope", () => {
    vi.useFakeTimers();
    search.value = "first";
    search.dispatchEvent(new Event("input"));
    search.value = "second";
    search.dispatchEvent(new Event("input"));
    vi.advanceTimersByTime(179);
    expect(post).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith({ type: "searchSessions", query: "second", scope: "main" });
  });

  it("does not ask about an empty field: it brings the whole list back", () => {
    vi.useFakeTimers();
    state.sessions = [session("a"), session("b")];
    ui.render(state.sessions);
    search.value = "a";
    ui.applySearch("a", [{ sessionId: "a" }]);
    expect(rows().map((r) => r.dataset.id)).toEqual(["a"]);

    search.value = "   ";
    search.dispatchEvent(new Event("input"));
    vi.advanceTimersByTime(500);
    expect(post).not.toHaveBeenCalled();
    expect(rows().map((r) => r.dataset.id)).toEqual(["a", "b"]);
  });

  it("filters the list on the host's reply, and drops a STALE one", () => {
    state.sessions = [session("a"), session("b")];
    ui.render(state.sessions);
    search.value = "b";
    // A reply for a query the field no longer holds describes a list the user has left.
    ui.applySearch("a", [{ sessionId: "a" }]);
    expect(rows().map((r) => r.dataset.id)).toEqual(["a", "b"]);
    ui.applySearch("b", [{ sessionId: "b" }]);
    expect(rows().map((r) => r.dataset.id)).toEqual(["b"]);
  });

  it("keeps the filtered list through a re-render from the host, until the field is emptied", () => {
    state.sessions = [session("a"), session("b")];
    ui.render(state.sessions);
    search.value = "b";
    ui.applySearch("b", [{ sessionId: "b" }]);
    // A fresh list arrives (a turn ended, a session was renamed) but the field still holds a query.
    state.sessions = [session("a2"), session("b2")];
    ui.render(state.sessions);
    expect(list.textContent).toBe("No session matches the search.");
    ui.applySearch("b", [{ sessionId: "b2" }]);
    expect(rows().map((r) => r.dataset.id)).toEqual(["b2"]);
  });
});
