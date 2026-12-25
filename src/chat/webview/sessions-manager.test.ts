// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createSessionsManager, fmtDate, type SessionsManager, type SessionsManagerData } from "./sessions-manager";
import type { SessionInfo } from "./state";

/**
 * The all-sessions window on its own: the rows it draws from the host's list, the two gestures
 * each row can offer, and the search that filters them.
 *
 * The panel's tests still walk the whole webview; these pin what THIS module owns. The rule worth
 * pinning is the row's: a session whose folder is GONE is offered the picker, a session that lives
 * HERE is offered open + open-elsewhere, and a session that lives elsewhere is offered open.
 */

const html = `
  <button id="sessions-gear-btn"></button>
  <div id="sessions-modal" class="hidden">
    <div class="sm-backdrop"></div>
    <div class="sm-card">
      <input id="sessions-search" type="text" />
      <div id="sessions-manager-list"></div>
      <button id="sessions-close">Close</button>
    </div>
  </div>`;

let post: ReturnType<typeof vi.fn<(message: unknown) => void>>;
let renderVacuum: ReturnType<typeof vi.fn<(s: unknown, t: number, m: number) => void>>;
let ui: SessionsManager;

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

const el = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const rows = (): HTMLDivElement[] => [...document.querySelectorAll<HTMLDivElement>(".sm-row")];
const rowButtons = (row: HTMLDivElement): HTMLButtonElement[] => [
  ...row.querySelectorAll<HTMLButtonElement>(".sm-actions button"),
];

beforeEach(() => {
  document.body.innerHTML = html;
  post = vi.fn<(message: unknown) => void>();
  renderVacuum = vi.fn<(s: unknown, t: number, m: number) => void>();
  ui = createSessionsManager({ post, renderVacuum });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the rows", () => {
  it("say when there is nothing at all, and when the search matched nothing", () => {
    ui.renderData({ sessions: [], currentFolder: "/here" });
    expect(el("sessions-manager-list").textContent).toBe("No sessions yet.");

    ui.renderData({ sessions: [session("a")], currentFolder: "/here" });
    el<HTMLInputElement>("sessions-search").value = "zzz";
    el("sessions-search").dispatchEvent(new Event("input"));
    ui.applySearch("zzz", []);
    expect(el("sessions-manager-list").textContent).toBe("No session matches the search.");
  });

  it("draw a session: name, meta, folder, and the 'this folder' tag", () => {
    ui.renderData({ sessions: [session("a", { name: "Alpha" })], currentFolder: "/here" });
    const row = rows()[0];
    expect(row.dataset.id).toBe("a");
    expect(row.querySelector(".sm-name")!.textContent).toBe("Alphathis folder");
    expect(row.querySelector(".sm-meta")!.textContent).toContain("3 msg");
    const folder = row.querySelector(".sm-folder")!;
    expect(folder.textContent).toBe("/here");
    expect(folder.className).toBe("sm-folder");
  });

  it("wrap the three lines in `.sm-main`, and the tag in `.sm-tag`", () => {
    ui.renderData({ sessions: [session("a")], currentFolder: "/here" });
    const row = rows()[0];
    expect([...row.children].map((c) => c.className)).toEqual(["sm-main", "sm-actions"]);
    expect(row.querySelector(".sm-tag")!.className).toBe("sm-tag");
    expect(row.querySelector(".sm-tag")!.textContent).toBe("this folder");
  });

  it("say the meta line with both dates and the message count", () => {
    const createdAt = new Date(2026, 2, 4, 9, 5).getTime();
    const updatedAt = new Date(2026, 3, 5, 10, 6).getTime();
    ui.renderData({
      sessions: [session("a", { createdAt, updatedAt, messageCount: 7 })],
      currentFolder: "/here",
    });
    expect(rows()[0].querySelector(".sm-meta")!.textContent).toBe("created 04/03 09:05 · updated 05/04 10:06 · 7 msg");
  });

  it("name a nameless row `Session` rather than leaving the line empty", () => {
    ui.renderData({ sessions: [session("a", { name: "" })], currentFolder: "/here" });
    expect(rows()[0].querySelector(".sm-name span")!.textContent).toBe("Session");
  });

  it("tooltip the folder line with its path, and with NOTHING when there is no path to show", () => {
    ui.renderData({
      sessions: [
        session("here"),
        session("there", { folder: "/there" }),
        session("gone", { folder: "/gone", folderMissing: true }),
        session("unset", { folder: undefined }),
      ],
      currentFolder: "/here",
    });
    const [here, there, gone, unset] = rows();
    expect(here.querySelector<HTMLElement>(".sm-folder")!.title).toBe("/here");
    expect(there.querySelector<HTMLElement>(".sm-folder")!.title).toBe("/there");
    // The `— missing` is already the visible text; the tooltip does not name a path that is gone,
    // and an unpointed row has no path at all.
    expect(gone.querySelector(".sm-folder")!.getAttribute("title")).toBe("");
    expect(unset.querySelector(".sm-folder")!.getAttribute("title")).toBe("");
  });

  it("mark a session whose folder is gone, and one with no folder at all", () => {
    ui.renderData({
      sessions: [session("gone", { folderMissing: true }), session("unset", { folder: undefined })],
      currentFolder: "/here",
    });
    const [gone, unset] = rows();
    expect(gone.querySelector(".sm-folder")!.className).toBe("sm-folder missing");
    expect(gone.querySelector(".sm-folder")!.textContent).toContain("— missing");
    expect(unset.querySelector(".sm-folder")!.className).toBe("sm-folder unset");
    expect(unset.querySelector(".sm-folder")!.textContent).toBe("(folder not set)");
    // Neither can be opened: both offer the picker instead.
    expect(rowButtons(gone).map((b) => b.textContent)).toEqual(["Change folder & open…", ""]);
    expect(rowButtons(unset).map((b) => b.textContent)).toEqual(["Change folder & open…", ""]);
  });

  it("offer OPEN + OPEN ELSEWHERE only for a session that lives here", () => {
    ui.renderData({ sessions: [session("here")], currentFolder: "/here" });
    const buttons = rowButtons(rows()[0]);
    expect(buttons.map((b) => b.className)).toEqual([
      "secondary-ghost folder-btn",
      "secondary-ghost move-btn",
      "secondary-ghost del-btn",
    ]);
    expect(buttons[0].textContent).toBe("Open session");
    expect(buttons[1].textContent).toBe("Open elsewhere…");
  });

  it("offer OPEN alone for a session living in ANOTHER folder", () => {
    ui.renderData({ sessions: [session("other", { folder: "/there" })], currentFolder: "/here" });
    const buttons = rowButtons(rows()[0]);
    expect(buttons.map((b) => b.className)).toEqual(["secondary-ghost folder-btn", "secondary-ghost del-btn"]);
    expect(buttons[0].textContent).toBe("Open session");
  });
});

describe("the gestures", () => {
  it("each button posts its own message with the row's id", () => {
    ui.renderData({ sessions: [session("here")], currentFolder: "/here" });
    const [folderBtn, move, del] = rowButtons(rows()[0]);
    folderBtn.click();
    expect(post).toHaveBeenLastCalledWith({ type: "sessionsManagerOpenFolder", id: "here" });
    move.click();
    expect(post).toHaveBeenLastCalledWith({ type: "sessionsManagerChangeFolder", id: "here" });
    del.click();
    expect(post).toHaveBeenLastCalledWith({ type: "deleteSession", id: "here" });
  });

  it("tooltip the picker, the open and the move apart, and the trash is the 13px stroke icon", () => {
    ui.renderData({
      sessions: [session("here"), session("gone", { folderMissing: true })],
      currentFolder: "/here",
    });
    const [picked] = rowButtons(rows()[1]);
    const [folderBtn, move, del] = rowButtons(rows()[0]);
    expect(picked.getAttribute("data-tip")).toBe("sessionEditor.pickFolder");
    expect(folderBtn.getAttribute("data-tip")).toBe("sessionEditor.openHere");
    expect(move.getAttribute("data-tip")).toBe("sessionEditor.move");
    expect(del.getAttribute("data-tip")).toBe("sessions.delete");
    expect(del.innerHTML).toContain('stroke-width="2"');
  });

  it("the picker asks the host to choose a folder, not to open", () => {
    ui.renderData({ sessions: [session("gone", { folderMissing: true })], currentFolder: "/here" });
    rowButtons(rows()[0])[0].click();
    expect(post).toHaveBeenLastCalledWith({ type: "sessionsManagerChangeFolder", id: "gone" });
  });

  it("the gear asks for the list; the close button and the backdrop put the window away", () => {
    el("sessions-gear-btn").click();
    expect(post).toHaveBeenLastCalledWith({ type: "getAllSessions" });

    ui.renderData({ sessions: [session("a")], currentFolder: "/here" });
    ui.show();
    expect(ui.isOpen()).toBe(true);
    el<HTMLButtonElement>("sessions-close").click();
    expect(ui.isOpen()).toBe(false);
    expect(el("sessions-manager-list").innerHTML).toBe("");

    ui.show();
    el("sessions-modal").querySelector<HTMLElement>(".sm-backdrop")!.click();
    expect(ui.isOpen()).toBe(false);
  });

  it("a silent refresh never OPENS the window, and only the host's `show` does", () => {
    ui.renderData({ sessions: [session("a")], currentFolder: "/here" });
    expect(ui.isOpen()).toBe(false);
    expect(rows()).toHaveLength(1);
  });

  it("a shell with no backdrop still builds, and the close button still closes", () => {
    document.body.innerHTML = html.replace('<div class="sm-backdrop"></div>', "");
    const bare = createSessionsManager({ post, renderVacuum });
    bare.renderData({ sessions: [session("a")], currentFolder: "/here" });
    bare.show();
    expect(bare.isOpen()).toBe(true);
    el<HTMLButtonElement>("sessions-close").click();
    expect(bare.isOpen()).toBe(false);
  });

  it("a push with no `sessions` field draws the empty list, not a ghost row", () => {
    ui.renderData({ currentFolder: "/here" } as SessionsManagerData);
    expect(rows()).toHaveLength(0);
    expect(el("sessions-manager-list").textContent).toBe("No sessions yet.");
  });
});

describe("the search", () => {
  it("posts a debounced query with its own scope", () => {
    vi.useFakeTimers();
    const input = el<HTMLInputElement>("sessions-search");
    input.value = "needle";
    input.dispatchEvent(new Event("input"));
    expect(post).not.toHaveBeenCalled();
    vi.advanceTimersByTime(180);
    expect(post).toHaveBeenCalledWith({ type: "searchSessions", query: "needle", scope: "modal" });
  });

  it("filters the rows and bolds the matched terms of the snippet", () => {
    ui.renderData({ sessions: [session("a"), session("b")], currentFolder: "/here" });
    el<HTMLInputElement>("sessions-search").value = "need";
    ui.applySearch("need", [{ sessionId: "b", snippet: "a [need]le here" }]);
    expect(rows().map((r) => r.dataset.id)).toEqual(["b"]);
    const sn = rows()[0].querySelector(".sm-snippet")!;
    expect(sn.querySelector("b")!.textContent).toBe("need");
    expect(sn.textContent).toBe("a needle here");
  });

  it("drops a STALE reply and keeps the rows the field is asking about", () => {
    ui.renderData({ sessions: [session("a"), session("b")], currentFolder: "/here" });
    const input = el<HTMLInputElement>("sessions-search");
    input.value = "need";
    input.dispatchEvent(new Event("input"));
    ui.applySearch("nee", [{ sessionId: "a", snippet: "x" }]);
    expect(rows().map((r) => r.dataset.id)).toEqual(["a", "b"]);
  });

  it("a second keystroke REPLACES the pending query: one post, for the last thing typed", () => {
    vi.useFakeTimers();
    const input = el<HTMLInputElement>("sessions-search");
    input.value = "ne";
    input.dispatchEvent(new Event("input"));
    vi.advanceTimersByTime(120);
    input.value = "need";
    input.dispatchEvent(new Event("input"));
    vi.advanceTimersByTime(100);
    expect(post).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith({ type: "searchSessions", query: "need", scope: "modal" });
  });

  it("a field holding only spaces is no query: the filter drops instead of asking the host", () => {
    vi.useFakeTimers();
    ui.renderData({ sessions: [session("a"), session("b")], currentFolder: "/here" });
    const input = el<HTMLInputElement>("sessions-search");
    input.value = "need";
    ui.applySearch("need", [{ sessionId: "a", snippet: "x" }]);
    input.value = "   ";
    input.dispatchEvent(new Event("input"));
    vi.advanceTimersByTime(500);
    expect(post).not.toHaveBeenCalled();
    expect(rows().map((r) => r.dataset.id)).toEqual(["a", "b"]);
  });

  it("a window that re-renders before any data says there is nothing yet", () => {
    const input = el<HTMLInputElement>("sessions-search");
    input.value = "   ";
    input.dispatchEvent(new Event("input"));
    expect(rows()).toHaveLength(0);
    expect(el("sessions-manager-list").textContent).toBe("No sessions yet.");
  });

  it("a reply for a PADDED field still lands: the query is compared trimmed", () => {
    ui.renderData({ sessions: [session("a"), session("b")], currentFolder: "/here" });
    el<HTMLInputElement>("sessions-search").value = "  need  ";
    ui.applySearch("need", [{ sessionId: "b", snippet: "x" }]);
    expect(rows().map((r) => r.dataset.id)).toEqual(["b"]);
  });

  it("bolds only what the host BRACKETED: a stray `]` and an open `[` stay text", () => {
    ui.renderData({ sessions: [session("a")], currentFolder: "/here" });
    el<HTMLInputElement>("sessions-search").value = "need";
    // a text that ENDS with a bracket the host never opened
    ui.applySearch("need", [{ sessionId: "a", snippet: "[need] and]" }]);
    let sn = rows()[0].querySelector(".sm-snippet")!;
    expect([...sn.querySelectorAll("b")].map((b) => b.textContent)).toEqual(["need"]);
    expect(sn.textContent).toBe("need and]");
    // and a bracket the host opened and never closed
    ui.applySearch("need", [{ sessionId: "a", snippet: "[need][open" }]);
    sn = rows()[0].querySelector(".sm-snippet")!;
    expect([...sn.querySelectorAll("b")].map((b) => b.textContent)).toEqual(["need"]);
    expect(sn.textContent).toBe("need[open");
    // The empty head/tail the split hands over are not appended as text nodes.
    expect(sn.childNodes).toHaveLength(2);
  });

  it("a reply with no snippet draws no snippet line at all", () => {
    ui.renderData({ sessions: [session("a"), session("b")], currentFolder: "/here" });
    el<HTMLInputElement>("sessions-search").value = "need";
    ui.applySearch("need", [{ sessionId: "b" }]);
    expect(rows().map((r) => r.dataset.id)).toEqual(["b"]);
    expect(rows()[0].querySelector(".sm-snippet")).toBeNull();
  });

  it("an emptied field brings the whole list back and clears the snippets", () => {
    ui.renderData({ sessions: [session("a"), session("b")], currentFolder: "/here" });
    const input = el<HTMLInputElement>("sessions-search");
    input.value = "need";
    ui.applySearch("need", [{ sessionId: "b", snippet: "[need]" }]);
    input.value = "";
    input.dispatchEvent(new Event("input"));
    expect(rows()).toHaveLength(2);
    expect(document.querySelector(".sm-snippet")).toBeNull();
  });

  it("closing the window resets the search so reopening starts from the full list", () => {
    ui.renderData({ sessions: [session("a"), session("b")], currentFolder: "/here" });
    const input = el<HTMLInputElement>("sessions-search");
    input.value = "need";
    ui.applySearch("need", [{ sessionId: "a", snippet: "x" }]);
    ui.show();
    ui.close();
    expect(input.value).toBe("");
    ui.renderData({ sessions: [session("a"), session("b")], currentFolder: "/here" });
    expect(rows()).toHaveLength(2);
  });
});

describe("the VACUUM report", () => {
  it("is handed to the module that owns it, when the host sends one", () => {
    const stats = { pageCount: 10, freePages: 2, pageSize: 4096, bytesFree: 8192, bytesTotal: 40960, ratio: 0.2 };
    ui.renderData({ sessions: [], vacuum: { stats, threshold: 20, minFreeMB: 4 } });
    expect(renderVacuum).toHaveBeenCalledWith(stats, 20, 4);

    ui.renderData({ sessions: [] });
    expect(renderVacuum).toHaveBeenCalledTimes(1);
  });
});

describe("fmtDate", () => {
  it("is dd/mm hh:mm in local time", () => {
    const ts = new Date(2026, 2, 4, 9, 5).getTime();
    expect(fmtDate(ts)).toBe("04/03 09:05");
  });
});
