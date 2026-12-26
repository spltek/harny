// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import { createSessionShow, type SessionShow, type SessionShowDeps, type ViewState } from "./session-show";
import type { ChatMsg, ConfigState, SessionInfo } from "./state";

/** Everything the show says to a collaborator, in the ORDER it said it. */
interface Recorder {
  calls: string[];
  /** Whose draft/sections are parked: the session you are LEAVING. */
  setPrevActive(id: string | undefined): void;
  /** The session that will be on screen after the show. */
  setActive(id: string | undefined): void;
  /** `/` what the host's tab list says. */
  setOpenIds(ids: string[]): void;
  /** Is the switch sequence the newest one? */
  setSwitchAccepted(ok: boolean): void;
  /** Does the transcript render anything? (false = the welcome takes its place.) */
  setRendered(ok: boolean): void;
  /** Is the workspace locked (no folder, or one that was deleted)? */
  setLocked(locked: boolean): void;
  /** What `captureAnchor` hands back: the parked reading position. */
  setAnchor(anchor: { top: number } | null): void;
  /** Was the reader at the end of the transcript before the wipe? */
  setAtEnd(atEnd: boolean): void;
}

function setup(over: Partial<SessionShowDeps> = {}): { rec: Recorder; show: SessionShow } {
  const calls: string[] = [];
  let active: string | undefined = "s1";
  let prevActive: string | undefined = undefined;
  let openIds: string[] = ["s1", "s2"];
  let switchOk = true;
  let rendered = true;
  let locked = false;
  let anchor: { top: number } | null = { top: 120 };
  let atEnd = true;
  const sessions = [{ id: "s1" }, { id: "s2" }] as unknown as SessionInfo[];

  const base: SessionShowDeps = {
    clock: {
      openIds: () => openIds,
      activeId: () => active,
      sessions: () => sessions,
      adoptTabs: (ids: string[]) => calls.push("adoptTabs:" + ids.join(",")),
      adoptActive: (id: string | undefined) => {
        calls.push("adoptActive:" + id);
        return prevActive;
      },
      adoptWorkspace: (c: Partial<ConfigState> | undefined) => calls.push("adoptWorkspace:" + (c ? "config" : "none")),
      adoptHome: (home: boolean) => calls.push("adoptHome:" + home),
      adoptList: (l: SessionInfo[] | undefined) => calls.push("adoptList:" + (l ? "list" : "none")),
      adoptBusy: (ids: string[] | undefined) => calls.push("adoptBusy:" + (ids ? ids.join(",") : "none")),
      acceptSwitch: (seq: number | undefined, cfg: number | undefined) => {
        calls.push(`acceptSwitch:${seq === undefined ? "-" : seq}|${cfg === undefined ? "-" : cfg}`);
        return switchOk;
      },
    } as unknown as SessionShowDeps["clock"],
    compositions: {
      stash: (id: string | undefined) => calls.push("stash:" + id),
      restore: (id: string | undefined) => calls.push("restore:" + id),
      prune: (ids: string[]) => calls.push("prune:" + ids.join(",")),
    },
    viewMemory: {
      stash: (id: string | undefined) => calls.push("viewStash:" + id),
      restore: (id: string | undefined) => calls.push("viewRestore:" + id),
      prune: (ids: string[]) => calls.push("viewPrune:" + ids.join(",")),
    },
    focus: {
      prune: (ids: string[]) => calls.push("focusPrune:" + ids.join(",")),
      applyFor: (id: string | undefined) => calls.push("focusApply:" + id),
    },
    lists: {
      renderSessions: () => calls.push("renderSessions"),
      renderTabs: () => calls.push("renderTabs"),
    },
    panels: {
      controls: {
        renderContextWindow: (c: ConfigState) => calls.push("contextWindow:" + Object.keys(c).join(",")),
        renderOutputTokens: (c: ConfigState) => calls.push("outputTokens:" + Object.keys(c).join(",")),
        renderSamplerControl: (c: ConfigState) => calls.push("sampler:" + Object.keys(c).join(",")),
        renderPresence: (v: unknown) => calls.push("presence:" + String(v)),
        renderFrequency: (v: unknown) => calls.push("frequency:" + String(v)),
        renderMetrics: (c: ConfigState) => calls.push("metrics:" + Object.keys(c).join(",")),
      } as unknown as SessionShowDeps["panels"]["controls"],
      modelController: {
        render: (c: ConfigState) => calls.push("model:" + Object.keys(c).join(",")),
      } as unknown as SessionShowDeps["panels"]["modelController"],
      configPanel: {
        renderThinkingSelect: (c: ConfigState) => calls.push("thinking:" + Object.keys(c).join(",")),
        renderControl: (c: ConfigState) => calls.push("control:" + Object.keys(c).join(",")),
        renderSkills: (skills: unknown[]) => calls.push("skills:" + JSON.stringify(skills)),
      } as unknown as SessionShowDeps["panels"]["configPanel"],
      policy: {
        mode: () => "analyze",
        setTrusted: (t: boolean) => calls.push("trusted:" + t),
        applyMode: (m: string) => calls.push("mode:" + m),
        applyParallel: (on: boolean) => calls.push("parallel:" + on),
        applyRunPolicy: (src?: Record<string, unknown>, opts?: { reset?: boolean }) =>
          calls.push(`runPolicy:${JSON.stringify(src)}:${JSON.stringify(opts)}`),
      } as unknown as SessionShowDeps["panels"]["policy"],
      compactionCard: {
        applyPolicy: (p: unknown) => calls.push("compactionPolicy:" + JSON.stringify(p)),
      } as unknown as SessionShowDeps["panels"]["compactionCard"],
    },
    transcript: {
      render: (msgs: ChatMsg[]) => {
        calls.push("renderMessages:" + msgs.length);
        return rendered;
      },
      turn: {
        reset: () => calls.push("turn.reset"),
        ensureWorking: () => calls.push("ensureWorking"),
        appendLive: (thinking: string, answer: string) => calls.push(`appendLive:${thinking}|${answer}`),
        clearAnswer: () => calls.push("clearAnswer"),
        clearThinking: () => calls.push("clearThinking"),
        ensureCompaction: () => calls.push("ensureCompaction"),
      } as unknown as SessionShowDeps["transcript"]["turn"],
      pendingTools: {
        replay: (lt: unknown) => calls.push("replayTools:" + JSON.stringify(lt ?? null)),
      } as unknown as SessionShowDeps["transcript"]["pendingTools"],
      pending: {
        render: (items: unknown[]) => calls.push("pending:" + items.length),
      } as unknown as SessionShowDeps["transcript"]["pending"],
      follow: {
        captureAnchor: () => {
          calls.push("captureAnchor");
          return anchor;
        },
        atEnd: () => {
          calls.push("atEnd");
          return atEnd;
        },
        wipeTranscript: () => calls.push("wipeTranscript"),
        recoverPosition: (wasAtEnd: boolean, restore: () => void) => {
          calls.push("recoverPosition:" + wasAtEnd);
          restore();
        },
        restoreAnchor: (a: unknown) => calls.push("restoreAnchor:" + JSON.stringify(a)),
        setFollow: (on: boolean) => calls.push("setFollow:" + on),
        armPaintPin: () => calls.push("armPaintPin"),
        landOnEnd: () => calls.push("landOnEnd"),
      } as unknown as SessionShowDeps["transcript"]["follow"],
    },
    chrome: {
      homeShell: {
        workspaceLocked: (ws: unknown) => {
          calls.push("workspaceLocked:" + JSON.stringify(ws ?? null));
          return locked;
        },
        renderWorkspaceShell: () => calls.push("renderWorkspaceShell"),
        renderEmptyShell: () => calls.push("renderEmptyShell"),
        addWelcome: () => calls.push("addWelcome"),
      } as unknown as SessionShowDeps["chrome"]["homeShell"],
      runChrome: { setStreaming: (on: boolean) => calls.push("setStreaming:" + on) },
      gestures: { hideVeil: () => calls.push("hideVeil") } as unknown as SessionShowDeps["chrome"]["gestures"],
      applyWorkingLock: () => calls.push("applyWorkingLock"),
      syncRangeFills: () => calls.push("syncRangeFills"),
      focusPrompt: () => calls.push("focusPrompt"),
    },
  };
  const deps = { ...base, ...over };
  const show = createSessionShow(deps);
  const rec: Recorder = {
    calls,
    setPrevActive: (id) => {
      prevActive = id;
    },
    setActive: (id) => {
      active = id;
    },
    setOpenIds: (ids) => {
      openIds = ids;
    },
    setSwitchAccepted: (ok) => {
      switchOk = ok;
    },
    setRendered: (ok) => {
      rendered = ok;
    },
    setLocked: (v) => {
      locked = v;
    },
    setAnchor: (a) => {
      anchor = a;
    },
    setAtEnd: (v) => {
      atEnd = v;
    },
  };
  return { rec, show };
}

/** The show, plus the recorder it writes into. */
function boot(over: Partial<SessionShowDeps> = {}) {
  return setup(over);
}

const state = (
  over: Partial<{ openIds: string[]; activeId?: string; messages: ChatMsg[]; config: ConfigState }> = {},
) => ({
  openIds: over.openIds ?? ["s1", "s2"],
  activeId: "activeId" in over ? over.activeId : "s1",
  sessions: [{ id: "s1" }, { id: "s2" }] as unknown as SessionInfo[],
  messages: over.messages ?? [{ role: "user", content: "hi" } as unknown as ChatMsg],
  config: over.config ?? ({ mode: "build" } as unknown as ConfigState),
});

describe("session-show — applying a projection", () => {
  it("adopts the clock first, then draws the two lists and who is working", () => {
    const { rec, show } = boot();
    show.applyView(state({ config: { mode: "build" } as unknown as ConfigState }));
    const seq = rec.calls.filter((c) =>
      /^(adoptTabs|adoptActive|adoptWorkspace|adoptHome|adoptList|adoptBusy|renderSessions|renderTabs)/.test(c),
    );
    expect(seq).toEqual([
      "adoptTabs:s1,s2",
      "adoptActive:s1",
      "adoptWorkspace:config",
      "adoptHome:false",
      "adoptList:list",
      "adoptBusy:none",
      "renderSessions",
      "renderTabs",
    ]);
  });

  it("parks the draft and the open sections of the session you LEAVE, and restores the one you enter", () => {
    const { rec, show } = boot();
    rec.setPrevActive("s0");
    show.applyView(state());
    expect(rec.calls).toContain("stash:s0");
    expect(rec.calls).toContain("restore:s1");
    expect(rec.calls).toContain("viewStash:s0");
  });

  it("does not park anything when the session on screen did not change", () => {
    const { rec, show } = boot();
    rec.setPrevActive("s1");
    show.applyView(state());
    expect(rec.calls.some((c) => c.startsWith("stash:") || c.startsWith("viewStash:"))).toBe(false);
    expect(rec.calls).toContain("focusApply:s1");
  });

  it("prunes the drafts, the open sections and the focus of the tabs that are gone", () => {
    const { rec, show } = boot();
    rec.setOpenIds(["s1"]);
    show.applyView(state({ openIds: ["s1"] }));
    expect(rec.calls).toContain("prune:s1");
    expect(rec.calls).toContain("viewPrune:s1");
    expect(rec.calls).toContain("focusPrune:s1");
  });

  it("paints the whole config card, trust before the mode", () => {
    const { rec, show } = boot();
    show.applyView(state({ config: { mode: "agent", workspaceTrusted: true, parallel: true } as ConfigState }));
    const i = (p: string) => rec.calls.findIndex((c) => c.startsWith(p));
    expect(i("trusted:true")).toBeGreaterThan(-1);
    expect(i("mode:agent")).toBeGreaterThan(i("trusted:true"));
    expect(rec.calls).toContain("parallel:true");
    const keys = "mode,workspaceTrusted,parallel";
    expect(rec.calls).toContain("model:" + keys);
    expect(rec.calls).toContain("thinking:" + keys);
    expect(rec.calls).toContain("contextWindow:" + keys);
    expect(rec.calls).toContain("outputTokens:" + keys);
    expect(rec.calls).toContain("sampler:" + keys);
    expect(rec.calls).toContain("control:" + keys);
    expect(rec.calls).toContain("metrics:" + keys);
    expect(rec.calls.some((c) => c.startsWith("presence:"))).toBe(true);
    expect(rec.calls.some((c) => c.startsWith("frequency:"))).toBe(true);
    expect(rec.calls.some((c) => c.startsWith("compactionPolicy:"))).toBe(true);
  });

  it("keeps the current mode when the push carries none, and leaves trust/parallel alone when absent", () => {
    const { rec, show } = boot();
    show.applyView(state({ config: {} as ConfigState }));
    expect(rec.calls).toContain("mode:analyze");
    expect(rec.calls.some((c) => c.startsWith("trusted:"))).toBe(false);
    expect(rec.calls.some((c) => c.startsWith("parallel:"))).toBe(false);
    expect(rec.calls).toContain("model:");
  });

  it("paints the penalties the push carries", () => {
    const { rec, show } = boot();
    show.applyView(state({ config: { presencePenalty: 0.5, frequencyPenalty: -0.25 } as ConfigState }));
    expect(rec.calls).toContain("presence:0.5");
    expect(rec.calls).toContain("frequency:-0.25");
  });

  it("survives a projection that carries no config at all, and keeps the mode it has", () => {
    const { rec, show } = boot();
    show.applyView({
      openIds: ["s1"],
      activeId: "s1",
      messages: [],
      config: undefined,
      sessions: [],
    } as unknown as ViewState);
    expect(rec.calls).toContain("adoptWorkspace:none");
    expect(rec.calls).toContain("mode:analyze");
    expect(rec.calls).toContain("model:");
    expect(rec.calls.some((c) => c.startsWith("trusted:"))).toBe(false);
    expect(rec.calls.some((c) => c.startsWith("compactionPolicy:") && c.includes('"threshold":80'))).toBe(true);
  });

  it("adopts an omitted list as UNCHANGED and an omitted busy set as none", () => {
    const { rec, show } = boot();
    show.applyView({
      openIds: ["s1"],
      activeId: "s1",
      messages: [],
      config: {} as ConfigState,
    });
    expect(rec.calls).toContain("adoptList:none");
    expect(rec.calls).toContain("adoptBusy:none");
  });

  it("starts the tabs from an empty list when the projection carries none", () => {
    const { rec, show } = boot();
    show.applyView({ openIds: [], activeId: "s1", messages: [], config: {} as ConfigState });
    expect(rec.calls).toContain("adoptTabs:");
    const other = boot();
    other.show.applyView({ activeId: "s1", messages: [], config: {} as ConfigState } as never);
    expect(other.rec.calls).toContain("adoptTabs:");
  });

  it("draws the workspace shell on a locked folder with no session", () => {
    const { rec, show } = boot();
    rec.setLocked(true);
    show.applyView(state({ activeId: undefined }));
    expect(rec.calls).toContain("adoptHome:true");
    expect(rec.calls).toContain("renderWorkspaceShell");
    expect(rec.calls.some((c) => c.startsWith("renderMessages"))).toBe(false);
  });

  it("keeps the chat of a session that is open even when the folder is gone", () => {
    const { rec, show } = boot();
    rec.setLocked(true);
    show.applyView(state({ activeId: "s1" }));
    expect(rec.calls).toContain("adoptHome:false");
    expect(rec.calls).toContain("renderMessages:1");
    expect(rec.calls).not.toContain("renderWorkspaceShell");
  });

  it("draws the empty shell when there is no session at all", () => {
    const { rec, show } = boot();
    show.applyView(state({ activeId: undefined }));
    expect(rec.calls).toContain("renderEmptyShell");
    expect(rec.calls.some((c) => c.startsWith("renderMessages"))).toBe(false);
  });

  it("puts the welcome back when the projection has nothing to render", () => {
    const { rec, show } = boot();
    rec.setRendered(false);
    show.applyView(state({ messages: [] }));
    expect(rec.calls).toContain("renderMessages:0");
    expect(rec.calls).toContain("addWelcome");
  });

  it("renders an empty transcript when the projection carries no messages at all", () => {
    const { rec, show } = boot();
    show.applyView({ openIds: ["s1"], activeId: "s1", config: {} as ConfigState } as never);
    expect(rec.calls).toContain("renderMessages:0");
  });

  it("asks the shell whether the folder is locked with the config it was given", () => {
    const { rec, show } = boot();
    rec.setLocked(false);
    show.applyView(state());
    expect(rec.calls).toContain('workspaceLocked:{"mode":"build"}');
  });

  it("does not greet an empty transcript when there IS something to render", () => {
    const { rec, show } = boot();
    show.applyView(state());
    expect(rec.calls).not.toContain("addWelcome");
  });

  it("resets the turn and wipes the transcript before rendering, and takes the end LAST", () => {
    const { rec, show } = boot();
    show.applyView(state());
    const i = (p: string) => rec.calls.findIndex((c) => c.startsWith(p));
    expect(i("wipeTranscript")).toBeGreaterThan(-1);
    expect(i("turn.reset")).toBeGreaterThan(i("wipeTranscript"));
    expect(i("renderMessages")).toBeGreaterThan(i("turn.reset"));
    expect(i("applyWorkingLock")).toBeGreaterThan(i("renderMessages"));
    expect(i("setFollow:true")).toBeGreaterThan(i("applyWorkingLock"));
    expect(i("viewRestore:s1")).toBeGreaterThan(i("setFollow:true"));
    expect(i("syncRangeFills")).toBeGreaterThan(i("viewRestore:s1"));
    expect(i("armPaintPin")).toBeGreaterThan(-1);
    expect(i("landOnEnd")).toBeGreaterThan(i("syncRangeFills"));
  });

  it("clears the two body classes a previous shell may have left", () => {
    const { show } = boot();
    document.body.classList.add("no-workspace", "no-session");
    show.applyView(state());
    expect(document.body.classList.contains("no-workspace")).toBe(false);
    expect(document.body.classList.contains("no-session")).toBe(false);
  });
});

describe("session-show — replaying the live turn", () => {
  const live = (over: Record<string, unknown> = {}) => ({ streaming: true, ...over }) as never;

  it("does nothing at all when nothing is streaming", () => {
    const { rec, show } = boot();
    show.replayLive(live({ streaming: false, liveThinking: "t", liveAnswer: "a" }));
    expect(rec.calls).toEqual([]);
  });

  it("puts the text back, ABOVE the bubbles, and clears the bubbles' reference when there are any", () => {
    const { rec, show } = boot();
    show.replayLive(live({ liveThinking: "t", liveAnswer: "a", liveTurn: { toolCalls: [{ id: "c1" }] } }));
    expect(rec.calls).toEqual([
      "ensureWorking",
      "appendLive:t|a",
      'replayTools:{"toolCalls":[{"id":"c1"}]}',
      "clearAnswer",
      "clearThinking",
    ]);
  });

  it("keeps the text bubble when no tool call was replayed below it", () => {
    const { rec, show } = boot();
    show.replayLive(live({ liveThinking: "t", liveAnswer: "a", liveTurn: {} }));
    expect(rec.calls).toEqual(["ensureWorking", "appendLive:t|a", "replayTools:{}"]);
  });

  it("reads sub-agents as bubbles too", () => {
    const { rec, show } = boot();
    show.replayLive(live({ liveTurn: { subAgents: { s1: {} } } }));
    expect(rec.calls).toContain("clearAnswer");
  });

  it("appends the text LAST when it was written after the tool calls", () => {
    const { rec, show } = boot();
    show.replayLive(live({ liveAnswer: "a", liveTurn: { textAfterTools: true, toolCalls: [{ id: "c1" }] } }));
    expect(rec.calls).toEqual([
      "ensureWorking",
      'replayTools:{"textAfterTools":true,"toolCalls":[{"id":"c1"}]}',
      "appendLive:|a",
    ]);
  });

  it("treats a missing live text as empty, not as `undefined`", () => {
    const { rec, show } = boot();
    show.replayLive(live({}));
    expect(rec.calls).toContain("appendLive:|");
  });

  it("replays nothing of the turn when the projection carries no liveTurn", () => {
    const { rec, show } = boot();
    show.replayLive(live({ liveThinking: "t" }));
    expect(rec.calls).toEqual(["ensureWorking", "appendLive:t|", "replayTools:null"]);
  });
});

describe("session-show — a `refresh`", () => {
  const msg = (over: Record<string, unknown> = {}) => ({
    type: "refresh",
    messages: [{ role: "user", content: "hi" }],
    ...over,
  });

  it("reads the position BEFORE the wipe and restores it AFTER the rebuild", () => {
    const { rec, show } = boot();
    show.refresh(msg());
    const i = (p: string) => rec.calls.findIndex((c) => c.startsWith(p));
    expect(i("captureAnchor")).toBeLessThan(i("wipeTranscript"));
    expect(i("atEnd")).toBeLessThan(i("wipeTranscript"));
    expect(i("wipeTranscript")).toBeLessThan(i("turn.reset"));
    expect(i("turn.reset")).toBeLessThan(i("renderMessages:1"));
    expect(i("renderMessages:1")).toBeLessThan(i("viewRestore:s1"));
    expect(i("recoverPosition:true")).toBeGreaterThan(i("viewRestore:s1"));
    expect(rec.calls).toContain('restoreAnchor:{"top":120}');
    expect(rec.calls[rec.calls.length - 1]).toBe("focusPrompt");
  });

  it("stashes the open sections of the session on screen before rebuilding", () => {
    const { rec, show } = boot();
    show.refresh(msg());
    expect(rec.calls).toContain("viewStash:s1");
  });

  it("replays the live turn and the run's policies the host sent along", () => {
    const { rec, show } = boot();
    show.refresh(msg({ streaming: true, runMode: "build", runParallel: true, liveAnswer: "a" }));
    expect(rec.calls).toContain("appendLive:|a");
    expect(rec.calls).toContain('runPolicy:{"streaming":true,"runMode":"build","runParallel":true}:{"reset":true}');
  });

  it("passes the skills list through when the host sent one, and skips it when it did not", () => {
    const { rec, show } = boot();
    show.refresh(msg({ skills: ["a", "b"] }));
    expect(rec.calls).toContain('skills:["a","b"]');
    const other = boot();
    other.show.refresh(msg());
    expect(other.rec.calls.some((c) => c.startsWith("skills:"))).toBe(false);
  });

  it("draws the workspace shell when the folder is locked, instead of a transcript", () => {
    const { rec, show } = boot();
    rec.setLocked(true);
    show.refresh(msg({ workspaceReady: true }));
    expect(rec.calls).toContain('workspaceLocked:{"workspaceReady":true}');
    expect(rec.calls).toContain("renderWorkspaceShell");
    expect(rec.calls.some((c) => c.startsWith("renderMessages"))).toBe(false);
  });

  it("draws the empty shell when no session is on screen", () => {
    const { rec, show } = boot();
    rec.setActive(undefined);
    show.refresh(msg());
    expect(rec.calls).toContain("renderEmptyShell");
    expect(rec.calls.some((c) => c.startsWith("renderMessages"))).toBe(false);
  });

  it("puts the welcome back when the refreshed transcript is empty", () => {
    const { rec, show } = boot();
    rec.setRendered(false);
    show.refresh(msg());
    expect(rec.calls).toContain("addWelcome");
  });

  it("rebuilds from an empty message list when the push carries none", () => {
    const { rec, show } = boot();
    show.refresh({ type: "refresh" });
    expect(rec.calls).toContain("renderMessages:0");
  });

  it("hands the parked position back through the recovery, and reports a reader who was NOT at the end", () => {
    const { rec, show } = boot();
    rec.setAtEnd(false);
    rec.setAnchor(null);
    show.refresh(msg());
    expect(rec.calls).toContain("recoverPosition:false");
    expect(rec.calls).toContain("restoreAnchor:null");
  });
});

describe("session-show — a `switchView`", () => {
  const msg = (over: Record<string, unknown> = {}) => ({
    type: "switchView",
    switchSeq: 4,
    configSeq: 7,
    activeId: "s2",
    openIds: ["s1", "s2"],
    messages: [],
    config: {},
    ...over,
  });

  it("applies nothing when the switch is OLDER than the one already shown", () => {
    const { rec, show } = boot();
    rec.setSwitchAccepted(false);
    show.switchView(msg());
    expect(rec.calls).toEqual(["acceptSwitch:4|-"]);
  });

  it("takes the switch sequence and then the config sequence it carries", () => {
    const { rec, show } = boot();
    show.switchView(msg());
    expect(rec.calls.slice(0, 2)).toEqual(["acceptSwitch:4|-", "acceptSwitch:-|7"]);
  });

  it("takes the config sequence even when the push carries no switch sequence", () => {
    const { rec, show } = boot();
    show.switchView(msg({ switchSeq: undefined }));
    expect(rec.calls[0]).toBe("acceptSwitch:-|7");
  });

  it("hides the veil, shows the state and replays the live turn of the session it lands on", () => {
    const { rec, show } = boot();
    show.switchView(msg({ streaming: true, liveAnswer: "a" }));
    const i = (p: string) => rec.calls.findIndex((c) => c.startsWith(p));
    expect(i("hideVeil")).toBeGreaterThan(i("acceptSwitch:-|7"));
    expect(i("adoptActive:s2")).toBeGreaterThan(i("hideVeil"));
    expect(i("ensureWorking")).toBeGreaterThan(i("renderMessages"));
    expect(i("setStreaming:true")).toBeGreaterThan(i("ensureCompaction") === -1 ? i("appendLive") : i("appendLive"));
    expect(i("focusPrompt")).toBe(rec.calls.length - 1);
  });

  it("passes an OMITTED tab list straight through — unchanged, not emptied", () => {
    const { rec, show } = boot();
    show.switchView(msg({ sessions: undefined }));
    expect(rec.calls).toContain("adoptList:none");
  });

  it("passes a tab list the host did send", () => {
    const { rec, show } = boot();
    show.switchView(msg({ sessions: [{ id: "s2" }] }));
    expect(rec.calls).toContain("adoptList:list");
  });

  it("brings back a compaction that was running when you left", () => {
    const { rec, show } = boot();
    show.switchView(msg({ compacting: true }));
    expect(rec.calls).toContain("ensureCompaction");
  });

  it("does not raise a compaction bubble when none was running", () => {
    const { rec, show } = boot();
    show.switchView(msg());
    expect(rec.calls).not.toContain("ensureCompaction");
  });

  it("adopts the run's policies as the host reports them, in a reset", () => {
    const { rec, show } = boot();
    show.switchView(msg({ streaming: true, config: { runMode: "build", runParallel: false } }));
    expect(rec.calls).toContain('runPolicy:{"streaming":true,"runMode":"build","runParallel":false}:{"reset":true}');
  });

  it("says the run is idle when the push does not say it is streaming", () => {
    const { rec, show } = boot();
    show.switchView(msg());
    expect(rec.calls).toContain("setStreaming:false");
    expect(rec.calls).toContain('runPolicy:{"streaming":false}:{"reset":true}');
  });

  it("renders the pending items the push carries, and none when it carries no list", () => {
    const { rec, show } = boot();
    show.switchView(msg({ pending: [{ id: "p1" }, { id: "p2" }] }));
    expect(rec.calls).toContain("pending:2");
  });

  it("fills in the fields a minimal push leaves out", () => {
    const { rec, show } = boot();
    show.switchView({ type: "switchView", configSeq: 7, activeId: "s2" });
    expect(rec.calls).toContain("adoptTabs:");
    expect(rec.calls).toContain("renderMessages:0");
    expect(rec.calls).toContain("adoptBusy:");
    expect(rec.calls).toContain("adoptWorkspace:config");
  });

  it("passes an empty pending list when the push has none", () => {
    const { rec, show } = boot();
    show.switchView(msg());
    expect(rec.calls).toContain("pending:0");
  });
});

describe("session-show — the shape of what it hands back", () => {
  it("hands back all four routes, and draws nothing until one is asked for", () => {
    const render = vi.fn();
    const stub = boot();
    void stub;
    const { show } = setup({ lists: { renderSessions: render, renderTabs: vi.fn() } });
    expect(Object.keys(show).sort()).toEqual(["applyView", "refresh", "replayLive", "switchView"]);
    expect(render).not.toHaveBeenCalled();
  });
});
