// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import { createPageWiring, type PageWiringDeps } from "./page-wiring";

/**
 * THE PAGE'S OWN BUTTONS: Stop tells the host; the stack toggle flips a class, announces it and
 * REMEMBERS it (merging into whatever the page had saved) — and re-reads the skills only when the
 * stack is SHOWN; "Collapse all", Focus and the Follow pill never bubble up to that toggle; Focus
 * and the Follow pill flip themselves in both directions; a click inside the transcript or the
 * pending list re-reads what is open; the window regaining focus re-reads the skills; and the
 * sessions head expands a collapsed list and collapses an open one.
 */
function harness(opts: { saved?: object | undefined; armed?: boolean; following?: boolean; hidden?: boolean } = {}) {
  const el = <T extends HTMLElement>(tag = "button"): T => document.createElement(tag) as T;
  const els = {
    abortBtn: el<HTMLButtonElement>(),
    ctlToggle: el<HTMLButtonElement>(),
    collapseAllBtn: el<HTMLButtonElement>(),
    focusModeBtn: el<HTMLButtonElement>(),
    followPill: el<HTMLButtonElement>(),
    newSessionBtn: el<HTMLButtonElement>(),
    sessionHead: el<HTMLElement>("div"),
    messages: el<HTMLElement>("div"),
    pendingArea: el<HTMLElement>("div"),
  };
  const list = el<HTMLElement>("div");
  if (opts.hidden ?? false) list.classList.add("hidden");

  const calls: string[] = [];
  const state = { saved: opts.saved as object | undefined };
  const deps = {
    els,
    host: {
      state: vi.fn(() => state.saved),
      save: vi.fn((next: object) => {
        state.saved = next;
        calls.push("save");
      }),
      post: vi.fn((message: { type: string }) => calls.push(`post:${message.type}`)),
    },
    stack: { body: document.body },
    transcript: {
      collapseAll: vi.fn(() => calls.push("collapseAll")),
      updateActions: vi.fn(() => calls.push("updateActions")),
    },
    focus: {
      armed: vi.fn(() => opts.armed ?? false),
      set: vi.fn((on: boolean) => calls.push(`focus:${on}`)),
    },
    follow: {
      following: vi.fn(() => opts.following ?? false),
      setFollow: vi.fn((on: boolean) => calls.push(`follow:${on}`)),
      pinToBottom: vi.fn(() => calls.push("pinToBottom")),
    },
    sessions: {
      list,
      setExpanded: vi.fn((on: boolean) => calls.push(`expanded:${on}`)),
    },
  } satisfies PageWiringDeps;

  createPageWiring(deps).install(window);
  return { deps, els, calls, state };
}

/** A click that reports whether it reached the top of the tree. */
function click(target: HTMLElement, parent: HTMLElement = document.body): boolean {
  let bubbled = false;
  const spy = (): void => {
    bubbled = true;
  };
  document.body.addEventListener("click", spy, { once: true });
  // A DETACHED element never bubbles to the body, so the target must be IN the page for the
  // question to mean anything.
  parent.appendChild(target);
  target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  document.body.removeEventListener("click", spy);
  return bubbled;
}

beforeEach(() => {
  document.body.className = "";
  document.body.innerHTML = "";
});

describe("the three buttons that only tell the host", () => {
  it("Stop posts abort", () => {
    const { deps, els } = harness();
    els.abortBtn.click();
    expect(deps.host.post).toHaveBeenCalledTimes(1);
    expect(deps.host.post).toHaveBeenCalledWith({ type: "abort" });
  });

  it("New session posts newSession", () => {
    const { deps, els } = harness();
    els.newSessionBtn.click();
    expect(deps.host.post).toHaveBeenCalledWith({ type: "newSession" });
  });

  it("the window regaining focus re-reads the skills (an install shows up without a reload)", () => {
    const { deps } = harness();
    window.dispatchEvent(new Event("focus"));
    expect(deps.host.post).toHaveBeenCalledTimes(1);
    expect(deps.host.post).toHaveBeenCalledWith({ type: "getSkills" });
  });
});

describe("the control stack toggle", () => {
  it("SHOWING it: flips the class off, announces expanded, merges the state and re-reads skills", () => {
    document.body.classList.add("controls-collapsed");
    const { deps, els, calls } = harness({ saved: { other: 1 } });
    els.ctlToggle.click();
    expect(document.body.classList.contains("controls-collapsed")).toBe(false);
    expect(els.ctlToggle.getAttribute("aria-expanded")).toBe("true");
    // The page's other saved keys survive: the toggle merges, it does not overwrite.
    expect(deps.host.save).toHaveBeenCalledWith({ other: 1, controlsCollapsed: false });
    expect(calls).toEqual(["save", "post:getSkills"]);
  });

  it("HIDING it: flips the class on, announces collapsed and asks the host NOTHING", () => {
    const { deps, els } = harness({ saved: { other: 1 } });
    els.ctlToggle.click();
    expect(document.body.classList.contains("controls-collapsed")).toBe(true);
    expect(els.ctlToggle.getAttribute("aria-expanded")).toBe("false");
    expect(deps.host.save).toHaveBeenCalledWith({ other: 1, controlsCollapsed: true });
    expect(deps.host.post).not.toHaveBeenCalled();
  });

  it("with NOTHING saved yet the state is still an object — not a throw on `prev ?? {}`", () => {
    const { deps, els } = harness({ saved: undefined });
    els.ctlToggle.click();
    expect(deps.host.save).toHaveBeenCalledWith({ controlsCollapsed: true });
  });
});

describe("the three controls on the strip never reach the stack toggle", () => {
  it("Collapse all: stops the bubble, folds the batch, then repaints the row", () => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const { deps, els, calls } = harness();
    expect(click(els.collapseAllBtn, parent)).toBe(false);
    expect(calls).toEqual(["collapseAll", "updateActions"]);
    expect(deps.transcript.collapseAll).toHaveBeenCalledTimes(1);
    expect(deps.transcript.updateActions).toHaveBeenCalledTimes(1);
  });

  it("Focus flips the MODE both ways and stops the bubble", () => {
    const armed = harness({ armed: false });
    expect(click(armed.els.focusModeBtn)).toBe(false);
    expect(armed.deps.focus.set).toHaveBeenCalledWith(true);
    const unarmed = harness({ armed: true });
    expect(click(unarmed.els.focusModeBtn)).toBe(false);
    expect(unarmed.deps.focus.set).toHaveBeenCalledWith(false);
  });

  it("the Follow pill takes the switch both ways, and turning it ON also takes the end", () => {
    const off = harness({ following: false });
    expect(click(off.els.followPill)).toBe(false);
    expect(off.deps.follow.setFollow).toHaveBeenCalledWith(true);
    expect(off.calls).toEqual(["follow:true", "pinToBottom"]);
    const on = harness({ following: true });
    expect(click(on.els.followPill)).toBe(false);
    expect(on.deps.follow.setFollow).toHaveBeenCalledWith(false);
    // Turning it OFF moves nothing at all: the reader stays where they parked.
    expect(on.calls).toEqual(["follow:false", "pinToBottom"]);
  });
});

describe("a click inside the two folding lists re-reads what is open", () => {
  it("in the transcript", () => {
    const { deps, els } = harness();
    els.messages.click();
    expect(deps.transcript.updateActions).toHaveBeenCalledTimes(1);
  });

  it("in the pending list", () => {
    const { deps, els } = harness();
    els.pendingArea.click();
    expect(deps.transcript.updateActions).toHaveBeenCalledTimes(1);
  });

  it("and a click anywhere else does NOT", () => {
    const { deps } = harness();
    document.body.click();
    expect(deps.transcript.updateActions).not.toHaveBeenCalled();
  });
});

describe("the sessions head", () => {
  it("expands a COLLAPSED list", () => {
    const { deps, els } = harness({ hidden: true });
    els.sessionHead.click();
    expect(deps.sessions.setExpanded).toHaveBeenCalledWith(true);
  });

  it("collapses an OPEN one", () => {
    const { deps, els } = harness({ hidden: false });
    els.sessionHead.click();
    expect(deps.sessions.setExpanded).toHaveBeenCalledWith(false);
  });
});
