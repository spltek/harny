import { describe, expect, it } from "vitest";
import { EMPTY_DB_VACUUM_STATS, type SessionSummary } from "../core/sessions/types";
import { folderSessions, managerPayload, sessionRows } from "./session-list";

function summary(id: string, folder: string | undefined, name = id): SessionSummary {
  return { id, name, folder, createdAt: 1, updatedAt: 2, messages: 0 } as unknown as SessionSummary;
}

describe("folderSessions", () => {
  it("keeps only the sessions of the current folder", () => {
    const all = [summary("a", "/w"), summary("b", "/other"), summary("c", "/w")];
    expect(folderSessions(all, "/w").map((s) => s.id)).toEqual(["a", "c"]);
  });

  it("keeps EVERYTHING when there is no folder to scope to", () => {
    const all = [summary("a", "/w"), summary("b", undefined), summary("c", "/other")];
    expect(folderSessions(all, undefined).map((s) => s.id)).toEqual(["a", "b", "c"]);
  });
});

describe("sessionRows", () => {
  it("lists this folder's sessions, then the OPEN sessions of other folders as foreign", () => {
    const all = [summary("a", "/w"), summary("b", "/other"), summary("c", "/w"), summary("d", "/elsewhere")];
    const rows = sessionRows(all, "/w", ["a", "b"]);
    expect(rows.map((r) => r.id)).toEqual(["a", "c", "b"]);
    expect(rows.map((r) => r.foreign)).toEqual([undefined, undefined, true]);
  });

  it("does not repeat an open session that is already in the folder's list", () => {
    const all = [summary("a", "/w")];
    const rows = sessionRows(all, "/w", ["a"]);
    expect(rows.map((r) => r.id)).toEqual(["a"]);
    expect(rows[0]!.foreign).toBeUndefined();
  });

  it("drops an open id whose session is gone instead of leaving a hole", () => {
    const all = [summary("a", "/w")];
    const rows = sessionRows(all, "/w", ["a", "ghost", "b"]);
    expect(rows.map((r) => r.id)).toEqual(["a"]);
  });

  it("scopes by folder only when there IS a folder, keeping open tabs visible in both cases", () => {
    const all = [summary("a", "/w"), summary("b", "/other")];
    const noFolder = sessionRows(all, undefined, ["b"]);
    expect(noFolder.map((r) => r.id)).toEqual(["a", "b"]);
    expect(noFolder.every((r) => r.foreign === undefined)).toBe(true);
  });

  it("returns an empty list when there is nothing to show", () => {
    expect(sessionRows([], "/w", [])).toEqual([]);
  });
});

describe("managerPayload", () => {
  it("carries every list field, the show flag and the VACUUM footer", () => {
    const sessions = [summary("a", "/w"), summary("b", "/other")];
    const vacuum = { stats: EMPTY_DB_VACUUM_STATS, threshold: 20, minFreeMB: 50 };
    expect(managerPayload({ sessions, currentFolder: "/w", workingIds: ["a"], vacuum, show: false })).toEqual({
      type: "sessionsManager",
      sessions,
      currentFolder: "/w",
      workingIds: ["a"],
      show: false,
      vacuum,
    });
  });

  it("keeps a silent refresh silent and passes ALL folders through", () => {
    const sessions = [summary("a", "/w"), summary("b", "/other")];
    const payload = managerPayload({
      sessions,
      currentFolder: undefined,
      workingIds: [],
      vacuum: { stats: EMPTY_DB_VACUUM_STATS, threshold: 5, minFreeMB: 1 },
      show: false,
    });
    expect(payload.show).toBe(false);
    expect((payload.sessions as SessionSummary[]).map((s) => s.id)).toEqual(["a", "b"]);
    expect(payload.currentFolder).toBeUndefined();
  });
});
