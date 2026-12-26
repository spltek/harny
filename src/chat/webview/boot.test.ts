// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import { boot, type BootDeps } from "./boot";
import type { InitState } from "./state";

/**
 * THE BOOT: the stack comes back collapsed unless the page remembered otherwise; the drafts are
 * loaded BEFORE the paint and the parked one restored AFTER it; Focus is seeded before the render;
 * the host's `init` is reflected, never overwritten (no reset to defaults); a compacting run is
 * re-attached, the streaming flag and the pending list come back; `getConfig` and the caret only
 * exist once there is a session; interactive help is OFF unless the host says it was asked for; the
 * veil goes up BEFORE the hello — and `ready` is the LAST thing that happens.
 */
function harness(init: Partial<InitState> = {}, opts: { state?: object | undefined; activeId?: string | null } = {}) {
  const calls: string[] = [];
  const body = document.createElement("div");
  const toggle = document.createElement("div");
  const activeId = (opts.activeId === undefined ? "s1" : opts.activeId) ?? undefined;
  const deps = {
    page: {
      body,
      toggle,
      installTips: vi.fn(() => calls.push("tips")),
    },
    host: {
      state: vi.fn(() => {
        calls.push("state");
        return opts.state as { controlsCollapsed?: boolean } | undefined;
      }),
      post: vi.fn((m: { type: string }) => calls.push(`post:${m.type}`)),
    },
    compositions: {
      load: vi.fn(() => calls.push("compositions.load")),
      restore: vi.fn(() => calls.push("compositions.restore")),
    },
    focus: {
      seedLegacy: vi.fn(() => calls.push("focus.seed")),
      applyFor: vi.fn(() => calls.push("focus.apply")),
    },
    session: {
      activeId: vi.fn(() => activeId),
      show: {
        applyView: vi.fn(() => calls.push("applyView")),
        replayLive: vi.fn(() => calls.push("replayLive")),
      },
      turn: { ensureCompaction: vi.fn(() => calls.push("ensureCompaction")) },
      pending: { render: vi.fn(() => calls.push("pending.render")) },
      setStreaming: vi.fn((on: boolean) => calls.push(`streaming:${on}`)),
    },
    gestures: {
      applyHelp: vi.fn((on: boolean) => calls.push(`help:${on}`)),
      showVeil: vi.fn((name?: string) => calls.push(`veil:${name}`)),
    },
    focusPrompt: vi.fn(() => calls.push("focusPrompt")),
    init: init as InitState,
  } satisfies BootDeps;

  boot(deps);
  return { deps, calls, body, toggle };
}

describe("the control stack comes back the way it was left", () => {
  it("COLLAPSED by default, announced as not expanded", () => {
    const { body, toggle } = harness();
    expect(body.classList.contains("controls-collapsed")).toBe(true);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });

  it("an OPEN stack the page remembered wins over the default", () => {
    const { body, toggle } = harness({}, { state: { controlsCollapsed: false } });
    expect(body.classList.contains("controls-collapsed")).toBe(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
  });

  it("a COLLAPSED stack the page remembered stays collapsed", () => {
    const { body, toggle } = harness({}, { state: { controlsCollapsed: true } });
    expect(body.classList.contains("controls-collapsed")).toBe(true);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });
});

describe("the drafts that survived the reload", () => {
  it("are loaded BEFORE the first paint and the parked one restored AFTER it", () => {
    const { deps, calls } = harness();
    expect(deps.compositions.load).toHaveBeenCalledTimes(1);
    expect(deps.compositions.restore).toHaveBeenCalledWith("s1");
    const load = calls.indexOf("compositions.load");
    const paint = calls.indexOf("applyView");
    const restore = calls.indexOf("compositions.restore");
    expect(load).toBeLessThan(paint);
    expect(paint).toBeLessThan(restore);
  });
});

describe("Focus is seeded and applied BEFORE the first transcript render", () => {
  it("for the session on screen", () => {
    const { deps, calls } = harness();
    expect(deps.focus.seedLegacy).toHaveBeenCalledWith("s1");
    expect(deps.focus.applyFor).toHaveBeenCalledWith("s1");
    const seed = calls.indexOf("focus.seed");
    const apply = calls.indexOf("focus.apply");
    const paint = calls.indexOf("applyView");
    expect(seed).toBeLessThan(apply);
    expect(apply).toBeLessThan(paint);
  });
});

describe("the host is authoritative for the first render", () => {
  it("passes every field of init, with an EMPTY fallback for the ones it omitted", () => {
    const { deps } = harness({ activeId: "s1" });
    expect(deps.session.show.applyView).toHaveBeenCalledWith({
      sessions: [],
      openIds: [],
      activeId: "s1",
      messages: [],
      config: {},
      workingIds: [],
    });
  });

  it("passes the host's own lists through untouched — nothing is reset to a default", () => {
    const { deps } = harness({
      sessions: [{ id: "s1" } as never],
      openIds: ["s1", "s2"],
      activeId: "s2",
      messages: [{ role: "user", content: "hi" } as never],
      config: { mode: "build" } as never,
      workingIds: ["s2"],
    });
    expect(deps.session.show.applyView).toHaveBeenCalledWith({
      sessions: [{ id: "s1" }],
      openIds: ["s1", "s2"],
      activeId: "s2",
      messages: [{ role: "user", content: "hi" }],
      config: { mode: "build" },
      workingIds: ["s2"],
    });
  });

  it("replays the live projection of the turn in flight", () => {
    const init = { activeId: "s1", streaming: true };
    const { deps } = harness(init);
    expect(deps.session.show.replayLive).toHaveBeenCalledWith(expect.objectContaining(init));
  });
});

describe("what the webview re-attaches on a reload", () => {
  it("a COMPACTING run is re-attached; one that is not stays untouched", () => {
    expect(harness({ compacting: true }).deps.session.turn.ensureCompaction).toHaveBeenCalledTimes(1);
    expect(harness({ compacting: false }).deps.session.turn.ensureCompaction).not.toHaveBeenCalled();
  });

  it("the streaming flag comes from init, and an absent one means NOT streaming", () => {
    expect(harness({ streaming: true }).calls).toContain("streaming:true");
    expect(harness({}).calls).toContain("streaming:false");
  });

  it("the pending list renders the host's items, or an empty one", () => {
    const withItems = harness({ pending: [{ id: "p1" }] as never });
    expect(withItems.deps.session.pending.render).toHaveBeenCalledWith([{ id: "p1" }]);
    expect(harness({}).deps.session.pending.render).toHaveBeenCalledWith([]);
  });
});

describe("what only exists once there IS a session on screen", () => {
  it("getConfig and the caret in the prompt", () => {
    const { deps } = harness({ activeId: "s1" });
    expect(deps.host.post).toHaveBeenCalledWith({ type: "getConfig" });
    expect(deps.focusPrompt).toHaveBeenCalledTimes(1);
  });

  it("with NO session nothing is asked for and the caret stays where it is", () => {
    const { deps } = harness({ activeId: undefined }, { activeId: null });
    expect(deps.host.post).not.toHaveBeenCalledWith({ type: "getConfig" });
    expect(deps.focusPrompt).not.toHaveBeenCalled();
  });
});

describe("the page's own furniture", () => {
  it("the hover tips are installed once", () => {
    const { deps } = harness();
    expect(deps.page.installTips).toHaveBeenCalledTimes(1);
  });

  it("interactive help is OFF unless the host says this panel asked for it", () => {
    expect(harness({}).calls).toContain("help:false");
    expect(harness({ config: { interactiveHelp: false } as never }).calls).toContain("help:false");
    expect(harness({ config: { interactiveHelp: true } as never }).calls).toContain("help:true");
  });

  it("the veil goes up when the host says the page is drawn offline, with its name", () => {
    const withVeil = harness({ veil: true, veilName: "offline" });
    expect(withVeil.deps.gestures.showVeil).toHaveBeenCalledWith("offline");
    expect(harness({}).deps.gestures.showVeil).not.toHaveBeenCalled();
  });
});

describe("the hello the host waits for", () => {
  it("`ready` is the LAST thing that happens — after the tips, the help and the veil", () => {
    const { deps, calls } = harness({ veil: true, veilName: "offline" });
    expect(calls[calls.length - 1]).toBe("post:ready");
    expect(calls).toContain("tips");
    expect(calls.indexOf("post:ready")).toBeGreaterThan(calls.indexOf("veil:offline"));
    expect(deps.host.post).toHaveBeenLastCalledWith({ type: "ready" });
  });
});
