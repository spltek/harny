// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import { createFocus, type Focus, type FocusDeps } from "./focus";

/**
 * The Focus mode on its own: the per-session arming, what it opens, and what it refuses to open.
 *
 * `view.test.ts` walks the mode through the whole panel (a real run, a real tab switch, the real
 * fold); these pin what THIS module owns: which section a step opens, what the session map holds,
 * and every case where the answer is "nothing".
 */

const html = `
  <div id="transcript">
    <div class="thinking-block" id="think"><div class="thinking-body collapsed" id="think-body"></div></div>
    <div class="msg tool" id="tool"><div class="tool-details collapsed" id="tool-body"></div></div>
    <div class="msg tool subagent" id="sa"><div class="tool-details collapsed" id="sa-body"></div></div>
    <div id="plain"></div>
  </div>
  <button id="focus-mode" aria-pressed="false"></button>`;

const el = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

let state: Record<string, unknown> | undefined;
let setState: ReturnType<typeof vi.fn<(next: Record<string, unknown>) => void>>;
let activeId: string | undefined;
let pending: HTMLElement[];
let thinking: HTMLElement | null;
let fold: ReturnType<typeof vi.fn<(body: HTMLElement, open: boolean) => void>>;
let onFold: ReturnType<typeof vi.fn<() => void>>;
let focus: Focus;

/** The state map as the panel would keep it: one flag per session, under the module's own key. */
const armed = (): Record<string, boolean> | undefined =>
  state?.["focusModeBySession"] as Record<string, boolean> | undefined;

beforeEach(() => {
  document.body.innerHTML = html;
  state = {};
  setState = vi.fn<(next: Record<string, unknown>) => void>((next) => {
    state = next;
  });
  activeId = "s1";
  pending = [];
  thinking = null;
  fold = vi.fn<(body: HTMLElement, open: boolean) => void>((body, open) => {
    body.classList.toggle("collapsed", !open);
  });
  onFold = vi.fn<() => void>();
  const deps: FocusDeps = {
    getState: () => state,
    setState,
    draftKey: (id) => id ?? "",
    activeId: () => activeId,
    pendingTools: () => pending,
    currentThinking: () => thinking,
    fold,
    pill: el("focus-mode"),
    onFold,
  };
  focus = createFocus(deps);
});

describe("the mode and its pill", () => {
  it("starts disarmed, with the pill dark and nothing written", () => {
    expect(focus.armed()).toBe(false);
    expect(el("focus-mode").getAttribute("aria-pressed")).toBe("false");
    expect(setState).not.toHaveBeenCalled();
  });

  it("arms the session on screen: the pill lights and the flag is filed under that session", () => {
    focus.set(true);
    expect(focus.armed()).toBe(true);
    expect(el("focus-mode").getAttribute("aria-pressed")).toBe("true");
    expect(armed()).toEqual({ s1: true });
  });

  it("arming twice writes once: the second click changes nothing", () => {
    focus.set(true);
    focus.set(true);
    expect(setState).toHaveBeenCalledTimes(1);
  });

  it("keeps the rest of the webview state: a draft beside the flag is not overwritten", () => {
    state = { draft: { s1: { text: "hello", files: [] } } };
    focus.set(true);
    expect(state.draft).toEqual({ s1: { text: "hello", files: [] } });
    expect(armed()).toEqual({ s1: true });
  });

  it("files the flag under the empty bucket while no session is on screen", () => {
    activeId = undefined;
    focus.set(true);
    expect(armed()).toEqual({ "": true });
  });

  it("disarming closes nothing: the section it opened stays open", () => {
    focus.set(true);
    const body = el("think-body");
    body.classList.remove("collapsed");
    fold.mockClear();
    focus.set(false);
    expect(focus.armed()).toBe(false);
    expect(el("focus-mode").getAttribute("aria-pressed")).toBe("false");
    expect(fold).not.toHaveBeenCalled();
    expect(body.classList.contains("collapsed")).toBe(false);
    expect(armed()).toEqual({ s1: false });
  });

  it("never tells the host: the mode only ever writes the webview state", () => {
    focus.set(true);
    expect(setState).toHaveBeenCalledTimes(1);
    expect(Object.keys(state ?? {})).toEqual(["focusModeBySession"]);
  });
});

describe("what a step opens", () => {
  it("does nothing at all while disarmed", () => {
    focus.on(el("think"));
    focus.on(el("tool"));
    expect(fold).not.toHaveBeenCalled();
    expect(onFold).not.toHaveBeenCalled();
  });

  it("opens the reasoning section a step is born in, and re-queries the pills once", () => {
    focus.set(true);
    fold.mockClear();
    onFold.mockClear();
    focus.on(el("think"));
    expect(fold).toHaveBeenCalledWith(el("think-body"), true);
    expect(el("think-body").classList.contains("collapsed")).toBe(false);
    expect(onFold).toHaveBeenCalledTimes(1);
  });

  it("opens a tool bubble the same way", () => {
    focus.set(true);
    focus.on(el("tool"));
    expect(fold).toHaveBeenCalledWith(el("tool-body"), true);
    expect(onFold).toHaveBeenCalledTimes(1);
  });

  it("a section already open costs neither a fold nor a re-query", () => {
    focus.set(true);
    const body = el("tool-body");
    body.classList.remove("collapsed");
    fold.mockClear();
    onFold.mockClear();
    focus.on(el("tool"));
    expect(fold).not.toHaveBeenCalled();
    expect(onFold).not.toHaveBeenCalled();
  });

  it("never opens a sub-agent log: that one is the reader's to open", () => {
    focus.set(true);
    focus.on(el("sa"));
    expect(fold).not.toHaveBeenCalled();
    expect(onFold).not.toHaveBeenCalled();
  });

  it("ignores anything that is not a section, and a null element", () => {
    focus.set(true);
    focus.on(el("plain"));
    focus.on(null);
    expect(fold).not.toHaveBeenCalled();
    expect(onFold).not.toHaveBeenCalled();
  });
});

describe("what is live right now", () => {
  it("opens the live reasoning block when there is one", () => {
    thinking = el("think");
    focus.set(true);
    expect(fold).toHaveBeenCalledWith(el("think-body"), true);
  });

  it("otherwise opens the tool bubble still running, not the one that already answered", () => {
    const answered = el("tool");
    answered.classList.remove("tool-call-pending");
    const running = document.createElement("div");
    running.className = "msg tool tool-call-pending";
    running.innerHTML = '<div class="tool-details collapsed"></div>';
    document.getElementById("transcript")!.appendChild(running);
    pending = [answered, running];
    thinking = null;
    focus.set(true);
    expect(fold).toHaveBeenCalledWith(running.querySelector(".tool-details"), true);
    expect(fold).toHaveBeenCalledTimes(1);
  });

  it("prefers the last of several runs still pending", () => {
    const a = document.createElement("div");
    a.className = "msg tool tool-call-pending";
    a.innerHTML = '<div class="tool-details collapsed"></div>';
    const b = a.cloneNode(true) as HTMLElement;
    document.getElementById("transcript")!.append(a);
    document.getElementById("transcript")!.append(b);
    pending = [a, b];
    focus.set(true);
    expect(fold).toHaveBeenCalledWith(b.querySelector(".tool-details"), true);
  });

  it("opens nothing when the bubble is no longer on screen", () => {
    const gone = document.createElement("div");
    gone.className = "msg tool tool-call-pending";
    gone.innerHTML = '<div class="tool-details collapsed"></div>';
    pending = [gone]; // never attached: a stale map entry, not a live card
    focus.set(true);
    expect(fold).not.toHaveBeenCalled();
  });

  it("a rebuild that continues a run re-opens the section it is still inside", () => {
    focus.set(true);
    const running = document.createElement("div");
    running.className = "msg tool tool-call-pending";
    running.innerHTML = '<div class="tool-details collapsed"></div>';
    document.getElementById("transcript")!.appendChild(running);
    pending = [running];
    fold.mockClear();
    onFold.mockClear();
    focus.onLive();
    expect(fold).toHaveBeenCalledWith(running.querySelector(".tool-details"), true);
    expect(onFold).toHaveBeenCalledTimes(1);
  });

  it("…and does nothing while disarmed: a rebuild is not an activation", () => {
    const running = document.createElement("div");
    running.className = "msg tool tool-call-pending";
    running.innerHTML = '<div class="tool-details collapsed"></div>';
    document.getElementById("transcript")!.appendChild(running);
    pending = [running];
    focus.onLive();
    expect(fold).not.toHaveBeenCalled();
  });
});

describe("the arming of a session", () => {
  it("puts the pill where the session left it, without opening anything", () => {
    state = { focusModeBySession: { s1: true, s2: false } };
    focus.applyFor("s1");
    expect(focus.armed()).toBe(true);
    expect(el("focus-mode").getAttribute("aria-pressed")).toBe("true");
    expect(fold).not.toHaveBeenCalled();
    expect(setState).not.toHaveBeenCalled();
  });

  it("a session you never armed starts folded, even beside one that is armed", () => {
    state = { focusModeBySession: { s1: true } };
    focus.applyFor("s2");
    expect(focus.armed()).toBe(false);
    expect(el("focus-mode").getAttribute("aria-pressed")).toBe("false");
  });

  it("an unreadable map reads as empty, never as armed", () => {
    state = { focusModeBySession: "yes" };
    focus.applyFor("s1");
    expect(focus.armed()).toBe(false);
  });

  it("a session with no id yet is its own bucket and inherits nothing", () => {
    state = { focusModeBySession: { s1: true } };
    focus.applyFor(undefined);
    expect(focus.armed()).toBe(false);
  });
});

describe("pruning the closed tabs", () => {
  it("drops the arming of the sessions that are gone, and keeps the open ones", () => {
    state = { focusModeBySession: { s1: true, s2: true, s3: true } };
    focus.prune(["s1", "s2"]);
    expect(armed()).toEqual({ s1: true, s2: true });
    expect(state.focusModeBySession).toBeDefined();
  });

  it("writes nothing when every session is still open", () => {
    state = { focusModeBySession: { s1: true, s2: false } };
    focus.prune(["s1", "s2"]);
    expect(setState).not.toHaveBeenCalled();
  });

  it("keeps the session on screen even when the open list does not name it", () => {
    state = { focusModeBySession: { s1: true, s2: true } };
    focus.prune([]);
    expect(armed()).toEqual({ s1: true });
  });

  it("keeps the empty bucket, and the rest of the webview state", () => {
    state = { draft: { s1: { text: "", files: [] } }, focusModeBySession: { "": true, s9: true } };
    focus.prune(["s2"]);
    expect(armed()).toEqual({ "": true });
    expect(state.draft).toEqual({ s1: { text: "", files: [] } });
  });
});

describe("the panel that kept ONE switch", () => {
  it("seeds the session it was left in, and drops the old key in the same write", () => {
    state = { focusMode: true, draft: { s1: { text: "x", files: [] } } };
    focus.seedLegacy("s1");
    expect(state).toEqual({
      draft: { s1: { text: "x", files: [] } },
      focusModeBySession: { s1: true },
    });
    expect("focusMode" in state!).toBe(false);
  });

  it("seeds nothing when the switch was off", () => {
    state = { focusMode: false };
    focus.seedLegacy("s1");
    expect(setState).not.toHaveBeenCalled();
  });

  it("seeds nothing when there is no legacy key at all", () => {
    state = { draft: {} };
    focus.seedLegacy("s1");
    expect(setState).not.toHaveBeenCalled();
  });

  it("leaves a panel that already speaks per session alone", () => {
    state = { focusMode: true, focusModeBySession: { s2: true } };
    focus.seedLegacy("s1");
    expect(setState).not.toHaveBeenCalled();
    expect(armed()).toEqual({ s2: true });
  });

  it("seeds the empty bucket while no session is on screen", () => {
    state = { focusMode: true };
    focus.seedLegacy(undefined);
    expect(armed()).toEqual({ "": true });
  });
});
