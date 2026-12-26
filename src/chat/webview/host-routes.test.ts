import { describe, it, expect } from "vitest";
import { createHostRoutes, type HostRoutesDeps } from "./host-routes";
import type { HostHandler, HostMessage } from "./host-router";
import type { SessionInfo } from "./state";

interface Harness {
  routes: Record<string, HostHandler>;
  calls: string[];
  args: unknown[];
  /** How many times the session list was READ (a veil for a bad id must not read it). */
  listReads: number;
}

function setup(over: Partial<HostRoutesDeps> = {}): Harness {
  const calls: string[] = [];
  const args: unknown[] = [];
  const counter = { reads: 0 };
  const sessions: SessionInfo[] = [
    { id: "s1", name: "Alpha", createdAt: 0, updatedAt: 0, messageCount: 0 },
    { id: "s2", name: "Beta", createdAt: 0, updatedAt: 0, messageCount: 0 },
  ];
  const deps: HostRoutesDeps = {
    clock: {
      sessions: () => {
        counter.reads++;
        return sessions;
      },
      adoptBusy: (ids) => {
        calls.push("adoptBusy");
        args.push(ids);
      },
    },
    tables: {
      stream: { delta: () => calls.push("stream.delta") },
      config: { config: () => calls.push("config.config") },
      sessions: { sessions: () => calls.push("sessions.sessions") },
    },
    find: { open: () => calls.push("find.open") },
    attach: {
      refused: (msg) => {
        calls.push("attach.refused");
        args.push(msg);
      },
      picked: (msg) => {
        calls.push("attach.picked");
        args.push(msg);
      },
    },
    show: {
      refresh: (msg) => {
        calls.push("show.refresh");
        args.push(msg);
      },
      switchView: (msg) => {
        calls.push("show.switchView");
        args.push(msg);
      },
    },
    chrome: {
      releaseActive: () => calls.push("releaseActive"),
      applyWorkingRows: () => calls.push("applyWorkingRows"),
      setStreaming: (active) => {
        calls.push("setStreaming");
        args.push(active);
      },
      showVeil: (name) => {
        calls.push("showVeil");
        args.push(name);
      },
    },
    ...over,
  };
  const routes = createHostRoutes(deps).routes;
  return {
    routes,
    calls,
    args,
    get listReads() {
      return counter.reads;
    },
  };
}

describe("createHostRoutes — the tables it spreads in", () => {
  it("carries the three families of messages as they are", () => {
    const h = setup();
    h.routes.delta({ type: "delta" });
    h.routes.config({ type: "config" });
    h.routes.sessions({ type: "sessions" });
    expect(h.calls).toEqual(["stream.delta", "config.config", "sessions.sessions"]);
  });
});

describe("createHostRoutes — the routes with no table of their own", () => {
  it("opens the find bar on the host's keybinding", () => {
    const h = setup();
    h.routes.openFind({ type: "openFind" });
    expect(h.calls).toEqual(["find.open"]);
  });

  it("hands the refused path and the picked files to the chips, message and all", () => {
    const h = setup();
    const refused: HostMessage = { type: "attachRefused", path: "/nope", reason: "big" };
    const picked: HostMessage = { type: "attachments", files: [{ path: "/a" }] };
    h.routes.attachRefused(refused);
    h.routes.attachments(picked);
    expect(h.calls).toEqual(["attach.refused", "attach.picked"]);
    expect(h.args[0]).toBe(refused);
    expect(h.args[1]).toBe(picked);
  });

  it("forwards a refresh and a switchView to the show that owns them", () => {
    const h = setup();
    const refresh: HostMessage = { type: "refresh", messages: [] };
    const sw: HostMessage = { type: "switchView", sessionId: "s2" };
    h.routes.refresh(refresh);
    h.routes.switchView(sw);
    expect(h.calls).toEqual(["show.refresh", "show.switchView"]);
    expect(h.args[0]).toBe(refresh);
    expect(h.args[1]).toBe(sw);
  });
});

describe("createHostRoutes — status", () => {
  it("adopts the busy set the host sent, patches the rows and sets the flag — in that order", () => {
    const h = setup();
    h.routes.status({ type: "status", workingIds: ["s2"], active: true });
    expect(h.calls).toEqual(["adoptBusy", "applyWorkingRows", "setStreaming"]);
    expect(h.args[0]).toEqual(["s2"]);
    expect(h.args[1]).toBe(true);
  });

  it("releases the set it holds when the host says this session stopped and sends no list", () => {
    const h = setup();
    h.routes.status({ type: "status", active: false });
    expect(h.calls).toEqual(["releaseActive", "applyWorkingRows", "setStreaming"]);
    expect(h.args[0]).toBe(false);
  });

  it("keeps the list it was just sent even when that same message says not active", () => {
    const h = setup();
    h.routes.status({ type: "status", workingIds: [], active: false });
    expect(h.calls).toEqual(["adoptBusy", "applyWorkingRows", "setStreaming"]);
    expect(h.args[0]).toEqual([]);
  });

  it("does not release anything while the session is active, or when the flag is missing", () => {
    const a = setup();
    a.routes.status({ type: "status", active: true });
    expect(a.calls).toEqual(["applyWorkingRows", "setStreaming"]);
    expect(a.args[0]).toBe(true);

    const b = setup();
    b.routes.status({ type: "status" });
    expect(b.calls).toEqual(["applyWorkingRows", "setStreaming"]);
    // Whatever the host sent, the flag the panel derives from is a BOOLEAN.
    expect(b.args[0]).toBe(false);

    const c = setup();
    c.routes.status({ type: "status", active: "yes" });
    expect(c.args[0]).toBe(true);
  });
});

describe("createHostRoutes — switching", () => {
  it("names the session it is switching to from the list it already holds", () => {
    const h = setup();
    h.routes.switching({ type: "switching", id: "s2" });
    expect(h.calls).toEqual(["showVeil"]);
    expect(h.args[0]).toBe("Beta");
  });

  it("shows a nameless veil for a session it does not know, or an id that is not a string", () => {
    const unknown = setup();
    unknown.routes.switching({ type: "switching", id: "ghost" });
    expect(unknown.calls).toEqual(["showVeil"]);
    expect(unknown.args[0]).toBeUndefined();
    // A string id IS looked up in the list we hold (that is where the name comes from).
    expect(unknown.listReads).toBe(1);

    const bad = setup();
    bad.routes.switching({ type: "switching", id: 7 });
    expect(bad.calls).toEqual(["showVeil"]);
    expect(bad.args[0]).toBeUndefined();
    // …and an id that is not a string does not even read it: no lookup can name it.
    expect(bad.listReads).toBe(0);
  });
});
