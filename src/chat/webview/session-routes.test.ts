// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from "vitest";
import { createSessionRoutes, type SessionRoutesDeps } from "./session-routes";
import type { HostMessage } from "./host-router";
import type { SessionInfo } from "./state";

interface Recorder {
  calls: string[];
  /** The list the clock holds: what `sessions()` answers with. */
  list: SessionInfo[];
  /** Is the all-sessions window up? */
  setOpen(open: boolean): void;
  /** Did the last `adoptList` get an array? (the recorder takes it as-is) */
  adopted: SessionInfo[][];
}

function setup(over: Partial<SessionRoutesDeps> = {}): {
  rec: Recorder;
  handlers: Record<string, (m: HostMessage) => void>;
} {
  const calls: string[] = [];
  const list: SessionInfo[] = [];
  let open = false;
  const adopted: SessionInfo[][] = [];

  const base = {
    clock: {
      sessions: () => list,
      adoptList: (next: SessionInfo[]) => {
        calls.push("adoptList:" + next.length);
        adopted.push(next);
        // In place: the recorder's view of the list stays the SAME array.
        list.length = 0;
        list.push(...next);
      },
    },
    lists: { renderSessions: (s: SessionInfo[]) => calls.push("render:" + s.map((x) => x.id).join(",")) },
    modals: {
      alertDialog: { open: (r: unknown) => calls.push("alert:" + JSON.stringify(r)) },
      nameDialog: { open: (r: unknown) => calls.push("name:" + JSON.stringify(r)) },
      dbVacuum: {
        open: (m: unknown) => calls.push("vacuumOpen:" + JSON.stringify(m)),
        running: () => calls.push("vacuumRunning"),
        skipped: () => calls.push("vacuumSkipped"),
        applySettings: (t: unknown, f: unknown) => calls.push(`vacuumSettings:${t}/${f}`),
        showResult: (r: unknown) => calls.push("vacuumResult:" + JSON.stringify(r)),
      },
    },
    manager: {
      renderData: (d: unknown) => calls.push("managerData:" + JSON.stringify(d)),
      show: () => calls.push("managerShow"),
      isOpen: () => {
        calls.push("isOpen");
        return open;
      },
      close: () => calls.push("managerClose"),
      applySearch: (q: string, m: unknown) => calls.push(`managerSearch:${q}/${JSON.stringify(m)}`),
    },
    search: { applySessionSearch: (q: string, m: unknown) => calls.push(`mainSearch:${q}/${JSON.stringify(m)}`) },
    dates: { fmtDate: (ms: number) => "D" + ms },
    tips: {
      setTip: (el: HTMLElement, key: string, args: unknown) =>
        calls.push(`tip:${el.className}/${key}:${JSON.stringify(args)}`),
    },
  } as unknown as SessionRoutesDeps;

  const merged = { ...base, ...over } as SessionRoutesDeps;
  const { handlers } = createSessionRoutes(merged);
  return {
    rec: {
      calls,
      list,
      setOpen: (o) => (open = o),
      adopted,
    },
    handlers,
  };
}

/** The rows and the tab a rename patches. */
function seedRow(id: string): void {
  document.body.innerHTML = `
    <div class="srow" data-id="${id}"><span class="name">old</span><span class="smeta">old meta</span></div>
    <div class="srow" data-id="${id}"><span class="name">old</span><span class="smeta">old meta</span></div>
    <div class="tab" data-id="${id}"><span>old tab</span><span>other</span></div>
    <div class="srow" data-id="other"><span class="name">untouched</span></div>`;
}

describe("the routes", () => {
  it("routes every key the host can send", () => {
    const { handlers } = setup();
    expect(Object.keys(handlers).sort()).toEqual([
      "dbVacuumResult",
      "dbVacuumRunning",
      "dbVacuumSettings",
      "dbVacuumSkipped",
      "modal",
      "renameSession",
      "sessionMeta",
      "sessions",
      "sessionsManager",
      "sessionsManagerClose",
      "sessionsSearchResult",
    ]);
  });
});

describe("a rename", () => {
  beforeEach(() => seedRow("s1"));

  it("patches every row's label, the tab label and the tab's tooltip — and nothing else", () => {
    const { handlers } = setup();
    handlers.renameSession({ id: "s1", name: "Renamed" });
    const names = [...document.querySelectorAll(".srow[data-id='s1'] .name")].map((e) => e.textContent);
    expect(names).toEqual(["Renamed", "Renamed"]);
    expect(document.querySelector(".srow[data-id='other'] .name")?.textContent).toBe("untouched");
    const tab = document.querySelector<HTMLElement>(".tab[data-id='s1']");
    expect(tab?.querySelector("span:first-child")?.textContent).toBe("Renamed");
    expect(tab?.title).toBe("Renamed");
    // The dates were not part of the message: the meta stays as it was.
    expect(document.querySelector(".srow[data-id='s1'] .smeta")?.textContent).toBe("old meta");
  });

  it("falls back to the bare word Session when no name was sent", () => {
    const { handlers } = setup();
    handlers.renameSession({ id: "s1" });
    expect(document.querySelector(".srow[data-id='s1'] .name")?.textContent).toBe("Session");
  });

  it("does nothing at all without a STRING id", () => {
    document.body.innerHTML = `
      <div class="srow" data-id="undefined"><span class="name">old</span></div>
      <div class="srow" data-id="3"><span class="name">old</span></div>`;
    const { handlers } = setup();
    handlers.renameSession({ name: "Renamed" });
    handlers.renameSession({ id: 3, name: "Renamed" });
    const names = [...document.querySelectorAll(".srow .name")].map((e) => e.textContent);
    expect(names).toEqual(["old", "old"]);
  });

  it("renames the rows of a session that has no tab on screen", () => {
    document.body.innerHTML = `<div class="srow" data-id="s1"><span class="name">old</span></div>`;
    const { handlers } = setup();
    expect(() => handlers.renameSession({ id: "s1", name: "Renamed" })).not.toThrow();
    expect(document.querySelector(".srow[data-id='s1'] .name")?.textContent).toBe("Renamed");
  });

  it("rewrites the dates too when the rename carried them", () => {
    const { handlers } = setup();
    handlers.renameSession({ id: "s1", name: "Renamed", createdAt: 5, updatedAt: 9 });
    const metas = [...document.querySelectorAll(".srow[data-id='s1'] .smeta")].map((e) => e.textContent);
    expect(metas).toEqual(["created D5 · updated D9", "created D5 · updated D9"]);
  });

  it("leaves the dates alone when only ONE of them is a number", () => {
    const { handlers } = setup();
    handlers.renameSession({ id: "s1", name: "Renamed", createdAt: 5 });
    expect(document.querySelector(".srow[data-id='s1'] .smeta")?.textContent).toBe("old meta");
  });

  it("leaves the dates alone when only the UPDATE is one", () => {
    const { handlers } = setup();
    handlers.renameSession({ id: "s1", name: "Renamed", updatedAt: 9 });
    expect(document.querySelector(".srow[data-id='s1'] .smeta")?.textContent).toBe("old meta");
  });
});

describe("a history write", () => {
  beforeEach(() => seedRow("s1"));

  it("moves the session's dates in the clock and patches that row with its tooltip", () => {
    const { rec, handlers } = setup();
    rec.list.push({ id: "s1", name: "one", createdAt: 1, updatedAt: 2 } as SessionInfo);
    handlers.sessionMeta({ meta: [{ id: "s1", createdAt: 7, updatedAt: 8 }] });
    expect(rec.list[0].createdAt).toBe(7);
    expect(rec.list[0].updatedAt).toBe(8);
    const meta = document.querySelector(".srow[data-id='s1'] .smeta");
    expect(meta?.textContent).toBe("created D7 · updated D8");
    expect(rec.calls).toContain(
      `tip:smeta/sessions.dates:${JSON.stringify({
        created: new Date(7).toLocaleString(),
        updated: new Date(8).toLocaleString(),
      })}`,
    );
  });

  it("skips an id the list does not know", () => {
    const { rec, handlers } = setup();
    handlers.sessionMeta({ meta: [{ id: "ghost", createdAt: 7, updatedAt: 8 }] });
    expect(rec.calls).toEqual([]);
    expect(document.querySelector(".srow[data-id='s1'] .smeta")?.textContent).toBe("old meta");
  });

  it("patches the session the entry NAMES, not the first one in the list", () => {
    document.body.innerHTML = `
      <div class="srow" data-id="s1"><span class="smeta">old meta</span></div>
      <div class="srow" data-id="s2"><span class="smeta">old meta</span></div>`;
    const { rec, handlers } = setup();
    const first = { id: "s1", name: "one", createdAt: 1, updatedAt: 2 } as SessionInfo;
    const second = { id: "s2", name: "two", createdAt: 3, updatedAt: 4 } as SessionInfo;
    rec.list.push(first, second);
    handlers.sessionMeta({ meta: [{ id: "s2", createdAt: 7, updatedAt: 8 }] });
    // The row the entry did NOT name is left exactly as it was — dates and row alike.
    expect(first.createdAt).toBe(1);
    expect(first.updatedAt).toBe(2);
    expect(document.querySelector(".srow[data-id='s1'] .smeta")?.textContent).toBe("old meta");
    expect(second.createdAt).toBe(7);
    expect(second.updatedAt).toBe(8);
    expect(document.querySelector(".srow[data-id='s2'] .smeta")?.textContent).toBe("created D7 · updated D8");
  });

  it("skips a message that carries no list of dates", () => {
    const { rec, handlers } = setup();
    rec.list.push({ id: "s1", name: "one", createdAt: 1, updatedAt: 2 } as SessionInfo);
    handlers.sessionMeta({ meta: "nope" });
    expect(rec.calls).toEqual([]);
    expect(rec.list[0].updatedAt).toBe(2);
  });

  it("reads nothing out of the stray entries a broken payload may carry", () => {
    const { rec, handlers } = setup();
    // A session with no id on the list: the ONLY way a junk entry could ever match it.
    rec.list.push({ id: undefined as unknown as string, createdAt: 1, updatedAt: 2 } as SessionInfo);
    expect(() => handlers.sessionMeta({ meta: [null] })).not.toThrow();
    expect(rec.calls).toEqual([]);
    // …and a payload that is not a list at all iterates nothing.
    handlers.sessionMeta({ meta: "nope" });
    handlers.sessionMeta({});
    expect(rec.calls).toEqual([]);
    expect(rec.list[0].updatedAt).toBe(2);
  });
});

describe("the list the section asks for", () => {
  it("adopts it and draws the rows the clock now holds", () => {
    const { rec, handlers } = setup();
    const sent = [
      { id: "a", name: "A" },
      { id: "b", name: "B" },
    ] as SessionInfo[];
    handlers.sessions({ sessions: sent });
    expect(rec.adopted[0]).toBe(sent);
    expect(rec.calls).toEqual(["adoptList:2", "render:a,b"]);
  });

  it("adopts an EMPTY list when the message carried none", () => {
    const { rec, handlers } = setup();
    rec.list.push({ id: "old", name: "Old" } as SessionInfo);
    handlers.sessions({});
    expect(rec.adopted[0]).toEqual([]);
    expect(rec.calls).toEqual(["adoptList:0", "render:"]);
  });
});

describe("the modals", () => {
  it("opens the alert, the name prompt or the vacuum card by kind", () => {
    const alert = setup();
    alert.handlers.modal({ kind: "alert", title: "T" });
    expect(alert.rec.calls).toEqual(["alert:" + JSON.stringify({ kind: "alert", title: "T" })]);

    const name = setup();
    name.handlers.modal({ kind: "name", mode: "save", id: 3, current: "cur", modalId: "m1" });
    expect(name.rec.calls).toEqual(["name:" + JSON.stringify({ mode: "save", id: 3, current: "cur", modalId: "m1" })]);

    const vacuum = setup();
    vacuum.handlers.modal({ kind: "dbVacuum", threshold: 5 });
    expect(vacuum.rec.calls).toEqual(["vacuumOpen:" + JSON.stringify({ kind: "dbVacuum", threshold: 5 })]);
  });

  it("opens nothing for a kind it does not know", () => {
    const { rec, handlers } = setup();
    handlers.modal({ kind: "somethingElse" });
    handlers.modal({});
    expect(rec.calls).toEqual([]);
  });

  it("hands the vacuum card its three answers and its settings", () => {
    const { rec, handlers } = setup();
    handlers.dbVacuumRunning({});
    handlers.dbVacuumSkipped({});
    handlers.dbVacuumSettings({ threshold: 12, minFreeMB: 34 });
    handlers.dbVacuumResult({ result: { ok: true } });
    expect(rec.calls).toEqual([
      "vacuumRunning",
      "vacuumSkipped",
      "vacuumSettings:12/34",
      "vacuumResult:" + JSON.stringify({ ok: true }),
    ]);
  });

  it("passes the vacuum settings through even when the host sent neither", () => {
    const { rec, handlers } = setup();
    handlers.dbVacuumSettings({});
    expect(rec.calls).toEqual(["vacuumSettings:undefined/undefined"]);
  });
});

describe("the all-sessions window", () => {
  it("re-renders its rows and opens it only when the host says so", () => {
    const rows = [{ id: "a" }];
    const quiet = setup();
    quiet.handlers.sessionsManager({ sessions: rows, currentFolder: "/w", vacuum: { stats: {} } });
    expect(quiet.rec.calls).toEqual([
      "managerData:" + JSON.stringify({ sessions: rows, currentFolder: "/w", vacuum: { stats: {} } }),
    ]);

    const open = setup();
    open.handlers.sessionsManager({ sessions: rows, show: true });
    expect(open.rec.calls).toEqual([
      "managerData:" + JSON.stringify({ sessions: rows, currentFolder: undefined, vacuum: undefined }),
      "managerShow",
    ]);
  });

  it("draws an EMPTY list when the message carried none", () => {
    const { rec, handlers } = setup();
    handlers.sessionsManager({});
    expect(rec.calls).toEqual([
      "managerData:" + JSON.stringify({ sessions: [], currentFolder: undefined, vacuum: undefined }),
    ]);
  });

  it("closes the form when it was up, and stays silent when it was not", () => {
    const up = setup();
    up.rec.setOpen(true);
    up.handlers.sessionsManagerClose({});
    expect(up.rec.calls).toEqual(["isOpen", "managerClose"]);

    const down = setup();
    down.handlers.sessionsManagerClose({});
    expect(down.rec.calls).toEqual(["isOpen"]);
  });
});

describe("the full-text answers", () => {
  const matches = [{ sessionId: "s1", snippet: "a <b>match</b>" }];

  it("gives the sidebar's reply to the sidebar, which drops its own stale ones", () => {
    const { rec, handlers } = setup();
    handlers.sessionsSearchResult({ scope: "main", query: "word", matches });
    expect(rec.calls).toEqual([`mainSearch:word/${JSON.stringify(matches)}`]);
  });

  it("gives every other scope to the all-sessions window", () => {
    const { rec, handlers } = setup();
    handlers.sessionsSearchResult({ scope: "all", query: "word", matches });
    expect(rec.calls).toEqual([`managerSearch:word/${JSON.stringify(matches)}`]);

    const unscoped = setup();
    unscoped.handlers.sessionsSearchResult({});
    expect(unscoped.rec.calls).toEqual(["managerSearch:/[]"]);
  });

  it("sends an empty match list and an empty query when the host sent neither", () => {
    const { rec, handlers } = setup();
    handlers.sessionsSearchResult({ scope: "main" });
    expect(rec.calls).toEqual(["mainSearch:/[]"]);
  });

  it("never mistakes an empty string query for a missing one", () => {
    const { rec, handlers } = setup();
    handlers.sessionsSearchResult({ scope: "main", query: "", matches: [] });
    expect(rec.calls).toEqual(["mainSearch:/[]"]);
  });
});
