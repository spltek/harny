import { describe, it, expect } from "vitest";
import { createSessionClock } from "./session-clock";
import type { ConfigState, InitState, SessionInfo } from "./state";

/**
 * WHERE WE ARE: which session is on screen, which tabs are open, who is working, and the two
 * sequence counters that keep a stale message from rewriting any of it.
 *
 * The rules are about the ANSWER, not about the drawing: a state push replaces the tab list
 * wholesale, an OMITTED session list means "unchanged", the busy set dies with a turn that ends
 * even when the host forgot to repeat it, and a `switchView` (or a `config` push) whose sequence
 * went backwards is REFUSED rather than applied last.
 */

function session(id: string, name = id): SessionInfo {
  return { id, name } as SessionInfo;
}

function init(over: Partial<InitState> = {}): InitState {
  return {
    sessions: [],
    openIds: [],
    messages: [],
    config: {} as ConfigState,
    ...over,
  };
}

describe("a page is born with the state it was drawn from", () => {
  it("an empty init invents nothing", () => {
    const clock = createSessionClock(init());
    expect(clock.activeId()).toBeUndefined();
    expect(clock.openIds()).toEqual([]);
    expect(clock.sessions()).toEqual([]);
    expect([...clock.workingIds()]).toEqual([]);
    expect(clock.homeMode()).toBe(false);
    expect(clock.workspace()).toEqual({ folder: undefined, count: 0 });
  });

  it("everything the host sent is what the clock answers", () => {
    const clock = createSessionClock(
      init({
        activeId: "a",
        openIds: ["a", "b"],
        sessions: [session("a"), session("b")],
        workingIds: ["b"],
        config: {
          workspaceFolderCount: 2,
          workspaceFolder: "/proj",
          workspaceReady: false,
        } as ConfigState,
      }),
    );
    expect(clock.activeId()).toBe("a");
    expect(clock.openIds()).toEqual(["a", "b"]);
    expect(clock.sessions().map((s) => s.id)).toEqual(["a", "b"]);
    expect([...clock.workingIds()]).toEqual(["b"]);
    expect(clock.homeMode()).toBe(true);
    expect(clock.workspace()).toEqual({ folder: "/proj", count: 2 });
  });

  it("a workspace that is readier than the rest is not home", () => {
    const clock = createSessionClock(init({ config: { workspaceReady: true } as ConfigState }));
    expect(clock.homeMode()).toBe(false);
  });

  it("a payload that leaves the lists and the config OUT reads as empty, not as undefined", () => {
    // The host's payload is `JSON.parse`d: a field this build expects but that one did not send
    // must read as "nothing", or the first reader crashes on a value the panel never had.
    const clock = createSessionClock({ messages: [] } as unknown as InitState);
    expect(clock.openIds()).toEqual([]);
    expect(clock.sessions()).toEqual([]);
    expect([...clock.workingIds()]).toEqual([]);
    expect(clock.workspace()).toEqual({ folder: undefined, count: 0 });
    expect(clock.homeMode()).toBe(false);
  });
});

describe("the session on screen", () => {
  it("hands back the session being LEFT, so its draft can be parked", () => {
    const clock = createSessionClock(init({ activeId: "a" }));
    expect(clock.adoptActive("b")).toBe("a");
    expect(clock.activeId()).toBe("b");
    expect(clock.adoptActive("c")).toBe("b");
  });

  it("a session can be closed with nothing to show: the one left is still handed back", () => {
    const clock = createSessionClock(init({ activeId: "a" }));
    expect(clock.adoptActive(undefined)).toBe("a");
    expect(clock.activeId()).toBeUndefined();
  });
});

describe("the tabs and the list", () => {
  it("the tab list is replaced wholesale, never merged", () => {
    const clock = createSessionClock(init({ openIds: ["a", "b"] }));
    clock.adoptTabs(["c"]);
    expect(clock.openIds()).toEqual(["c"]);
    clock.adoptTabs([]);
    expect(clock.openIds()).toEqual([]);
  });

  it("an OMITTED session list leaves the one on screen alone", () => {
    const clock = createSessionClock(init({ sessions: [session("a")] }));
    clock.adoptList(undefined);
    expect(clock.sessions().map((s) => s.id)).toEqual(["a"]);
    clock.adoptList([session("b"), session("c")]);
    expect(clock.sessions().map((s) => s.id)).toEqual(["b", "c"]);
    // …and an EMPTY list is an answer, not an omission: every session was closed.
    clock.adoptList([]);
    expect(clock.sessions()).toEqual([]);
  });
});

describe("who is working", () => {
  it("the host's list is held as a set of its own", () => {
    const clock = createSessionClock(init({ workingIds: ["a"] }));
    const ids = ["b", "c"];
    clock.adoptBusy(ids);
    ids.push("d");
    expect([...clock.workingIds()]).toEqual(["b", "c"]);
    expect(clock.workingIds().has("b")).toBe(true);
  });

  it("a status with no list at all clears the set rather than keeping the old one", () => {
    const clock = createSessionClock(init({ workingIds: ["a"] }));
    clock.adoptBusy(undefined);
    expect(clock.workingIds().size).toBe(0);
  });

  it("a turn that ended releases the session on screen and nobody else", () => {
    const clock = createSessionClock(init({ activeId: "a", workingIds: ["a", "b"] }));
    clock.release();
    expect([...clock.workingIds()]).toEqual(["b"]);
  });

  it("releasing with no session on screen is not an error", () => {
    const clock = createSessionClock(init({ workingIds: ["b"] }));
    clock.release();
    expect([...clock.workingIds()]).toEqual(["b"]);
  });
});

describe("the window the session lives in", () => {
  it("a config that says nothing about the folder leaves the last answer standing", () => {
    const clock = createSessionClock(
      init({ config: { workspaceFolderCount: 1, workspaceFolder: "/proj" } as ConfigState }),
    );
    clock.adoptWorkspace({ mode: "agent" } as ConfigState);
    expect(clock.workspace()).toEqual({ folder: "/proj", count: 1 });
    clock.adoptWorkspace(undefined);
    expect(clock.workspace()).toEqual({ folder: "/proj", count: 1 });
  });

  it("a config that moves the folder or the count is taken", () => {
    const clock = createSessionClock(
      init({ config: { workspaceFolderCount: 0, workspaceFolder: "/old" } as ConfigState }),
    );
    clock.adoptWorkspace({ workspaceFolderCount: 1, workspaceFolder: "/new" } as ConfigState);
    expect(clock.workspace()).toEqual({ folder: "/new", count: 1 });
    // A count of ZERO is an answer too, not a missing field.
    clock.adoptWorkspace({ workspaceFolderCount: 0 } as ConfigState);
    expect(clock.workspace().count).toBe(0);
  });

  it("home is a decision of the caller, and it is a state, not a latch", () => {
    const clock = createSessionClock(init());
    clock.adoptHome(true);
    expect(clock.homeMode()).toBe(true);
    clock.adoptHome(false);
    expect(clock.homeMode()).toBe(false);
  });
});

describe("a stale message must not rewrite any of it", () => {
  it("a switchView whose sequence went backwards is refused", () => {
    const clock = createSessionClock(init());
    expect(clock.acceptSwitch(5, undefined)).toBe(true);
    expect(clock.acceptSwitch(5, undefined)).toBe(true);
    expect(clock.acceptSwitch(6, undefined)).toBe(true);
    expect(clock.acceptSwitch(5, undefined)).toBe(false);
    expect(clock.acceptSwitch(7, undefined)).toBe(true);
  });

  it("a switch with no sequence at all is always applied", () => {
    const clock = createSessionClock(init());
    expect(clock.acceptSwitch(undefined, undefined)).toBe(true);
    expect(clock.acceptSwitch(undefined, undefined)).toBe(true);
  });

  it("the config sequence a switch carries is RAISED, never lowered", () => {
    const clock = createSessionClock(init());
    clock.acceptConfig(9);
    clock.acceptSwitch(undefined, 3);
    // …so the config push that answers a slow switch cannot undo the newer one already applied.
    expect(clock.acceptConfig(8)).toBe(false);
    expect(clock.acceptConfig(9)).toBe(true);
    expect(clock.acceptConfig(10)).toBe(true);
  });

  it("a REFUSED switch raises nothing: its config sequence never lands", () => {
    const clock = createSessionClock(init());
    clock.acceptSwitch(5, undefined);
    expect(clock.acceptSwitch(2, 50)).toBe(false);
    expect(clock.acceptConfig(0)).toBe(true);
  });

  it("a first config push is applied whatever its sequence", () => {
    const clock = createSessionClock(init());
    expect(clock.acceptConfig(0)).toBe(true);
    expect(clock.acceptConfig(0)).toBe(true);
    expect(clock.acceptConfig(-3)).toBe(false);
  });

  it("a config push with no sequence is applied", () => {
    const clock = createSessionClock(init());
    clock.acceptConfig(4);
    expect(clock.acceptConfig(undefined)).toBe(true);
    expect(clock.acceptConfig(3)).toBe(false);
  });

  it("a switch that carries no config sequence does not wipe the one already applied", () => {
    const clock = createSessionClock(init());
    clock.acceptConfig(4);
    expect(clock.acceptSwitch(1, undefined)).toBe(true);
    expect(clock.acceptConfig(3)).toBe(false);
  });
});
