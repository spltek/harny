// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createRunChrome, phaseLockPulse, rebasePulse, type RunChromeDeps } from "./run-chrome";

/**
 * A RUN IS LIVE: what the panel freezes and what it beats.
 *
 * The two edges are NOT the same sentence: the rising one starts the policy, the beat and the
 * Working bar; the falling one RELEASES the session from the host's working set (the lock cannot
 * outlive the turn it belongs to) and hands the panel back its policy. Everything else — the locks,
 * the rows, the MCP switches — is re-patched on both, because both mean "the picture changed".
 */

let deps: {
  sendBtn: HTMLButtonElement;
  abortBtn: HTMLButtonElement;
  attachBtn: HTMLButtonElement;
  inputEl: HTMLTextAreaElement;
  activeSession: ReturnType<typeof vi.fn<() => string | undefined>>;
  releaseActive: ReturnType<typeof vi.fn<() => void>>;
  applyWorkingLock: ReturnType<typeof vi.fn<() => void>>;
  applyWorkingRows: ReturnType<typeof vi.fn<() => void>>;
  refreshMcpSwitches: ReturnType<typeof vi.fn<(busy: boolean) => void>>;
  ensureWorking: ReturnType<typeof vi.fn<() => void>>;
  onRunStart: ReturnType<typeof vi.fn<() => void>>;
  menuOpen: ReturnType<typeof vi.fn<() => boolean>>;
  closeMenu: ReturnType<typeof vi.fn<() => void>>;
  onRunEnd: ReturnType<typeof vi.fn<() => void>>;
  refreshHints: ReturnType<typeof vi.fn<() => void>>;
  renderSteer: ReturnType<typeof vi.fn<() => void>>;
  syncEnabled: ReturnType<typeof vi.fn<(busy: boolean) => void>>;
};

let chrome: ReturnType<typeof createRunChrome>;
let buttons: HTMLButtonElement[];

function el<T extends HTMLElement>(tag: string): T {
  const node = document.createElement(tag) as T;
  document.body.appendChild(node);
  return node;
}

beforeEach(() => {
  deps = {
    sendBtn: el<HTMLButtonElement>("button"),
    abortBtn: el<HTMLButtonElement>("button"),
    attachBtn: el<HTMLButtonElement>("button"),
    inputEl: el<HTMLTextAreaElement>("textarea"),
    activeSession: vi.fn<() => string | undefined>(() => "s1"),
    releaseActive: vi.fn<() => void>(),
    applyWorkingLock: vi.fn<() => void>(),
    applyWorkingRows: vi.fn<() => void>(),
    refreshMcpSwitches: vi.fn<(busy: boolean) => void>(),
    ensureWorking: vi.fn<() => void>(),
    onRunStart: vi.fn<() => void>(),
    menuOpen: vi.fn<() => boolean>(() => false),
    closeMenu: vi.fn<() => void>(),
    onRunEnd: vi.fn<() => void>(),
    refreshHints: vi.fn<() => void>(),
    renderSteer: vi.fn<() => void>(),
    syncEnabled: vi.fn<(busy: boolean) => void>(),
  };
  buttons = [el<HTMLButtonElement>("button"), el<HTMLButtonElement>("button")];
  buttons[0].className = "branch-at";
  buttons[1].className = "truncate-at";
  for (const b of buttons) b.disabled = false;
  const d: RunChromeDeps = {
    els: {
      sendBtn: deps.sendBtn,
      abortBtn: deps.abortBtn,
      attachBtn: deps.attachBtn,
      inputEl: deps.inputEl,
    },
    activeSession: deps.activeSession,
    releaseActive: deps.releaseActive,
    applyWorkingLock: deps.applyWorkingLock,
    applyWorkingRows: deps.applyWorkingRows,
    refreshMcpSwitches: deps.refreshMcpSwitches,
    ensureWorking: deps.ensureWorking,
    policy: {
      onRunStart: deps.onRunStart,
      menuOpen: deps.menuOpen,
      closeMenu: deps.closeMenu,
      onRunEnd: deps.onRunEnd,
      refreshHints: deps.refreshHints,
    },
    steer: { render: deps.renderSteer },
    guardrails: { syncEnabled: deps.syncEnabled },
  };
  chrome = createRunChrome(d);
});

afterEach(() => {
  document.body.innerHTML = "";
  delete (document as unknown as { getAnimations?: unknown }).getAnimations;
});

describe("the flag", () => {
  it("starts false and follows the edges", () => {
    expect(chrome.isActive()).toBe(false);
    chrome.setStreaming(true);
    expect(chrome.isActive()).toBe(true);
    chrome.setStreaming(false);
    expect(chrome.isActive()).toBe(false);
  });
});

describe("the rising edge", () => {
  it("starts the policy, the beat and the Working bar", () => {
    chrome.setStreaming(true);
    expect(deps.onRunStart).toHaveBeenCalledTimes(1);
    expect(deps.ensureWorking).toHaveBeenCalledTimes(1);
    expect(deps.sendBtn.classList.contains("blinking")).toBe(true);
    expect(deps.sendBtn.style.animationDelay).toMatch(/^-\d/);
    // The fall's sentences are NOT said on the way in.
    expect(deps.releaseActive).not.toHaveBeenCalled();
    expect(deps.applyWorkingRows).not.toHaveBeenCalled();
    expect(deps.onRunEnd).not.toHaveBeenCalled();
  });

  it("says it once: a second `true` is not a second edge", () => {
    chrome.setStreaming(true);
    const started = deps.onRunStart.mock.calls.length;
    const beat = deps.sendBtn.style.animationDelay;
    deps.sendBtn.style.animationDelay = "";
    chrome.setStreaming(true);
    expect(deps.onRunStart.mock.calls.length).toBe(started);
    expect(deps.sendBtn.style.animationDelay).toBe("");
    expect(beat).toMatch(/^-\d/);
  });
});

describe("the falling edge", () => {
  it("releases the session and hands the policy back", () => {
    chrome.setStreaming(true);
    chrome.setStreaming(false);
    expect(deps.releaseActive).toHaveBeenCalledTimes(1);
    expect(deps.applyWorkingRows).toHaveBeenCalledTimes(1);
    expect(deps.onRunEnd).toHaveBeenCalledTimes(1);
    expect(deps.sendBtn.classList.contains("blinking")).toBe(false);
  });

  it("`false` when nothing was live is not a transition", () => {
    chrome.setStreaming(false);
    expect(deps.releaseActive).not.toHaveBeenCalled();
    expect(deps.applyWorkingRows).not.toHaveBeenCalled();
    // ...but the picture is still re-patched: the first paint answers a host set that may list us.
    expect(deps.applyWorkingLock).toHaveBeenCalledTimes(1);
    expect(deps.refreshMcpSwitches).toHaveBeenCalledWith(false);
    expect(deps.onRunEnd).toHaveBeenCalledTimes(1);
  });
});

describe("what both edges say", () => {
  it("one lock choke point, the switches, the rows' pulse and the hints", () => {
    chrome.setStreaming(true);
    chrome.setStreaming(false);
    expect(deps.applyWorkingLock).toHaveBeenCalledTimes(2);
    expect(deps.refreshMcpSwitches.mock.calls).toEqual([[true], [false]]);
    expect(deps.renderSteer).toHaveBeenCalledTimes(2);
    expect(deps.refreshHints).toHaveBeenCalledTimes(2);
    expect(deps.syncEnabled.mock.calls).toEqual([[true], [false]]);
  });

  it("the prompt stays usable: only the RUN disables Stop, the SESSION enables send and +", () => {
    chrome.setStreaming(true);
    expect(deps.sendBtn.disabled).toBe(false);
    expect(deps.attachBtn.disabled).toBe(false);
    expect(deps.abortBtn.disabled).toBe(false);
    expect(deps.inputEl.disabled).toBe(false);
    deps.activeSession.mockReturnValue(undefined);
    chrome.setStreaming(false);
    expect(deps.sendBtn.disabled).toBe(true);
    expect(deps.attachBtn.disabled).toBe(true);
    expect(deps.abortBtn.disabled).toBe(true);
  });

  it("the placeholder names what Enter and Esc do while a run is live", () => {
    chrome.setStreaming(true);
    expect(deps.inputEl.placeholder).toBe("Enter to send · Ctrl/Cmd = Steer · Esc to stop");
    chrome.setStreaming(false);
    expect(deps.inputEl.placeholder).toBe("Ask Harny... (Enter to send, Esc to abort)");
  });

  it("the bubble pill's action keys follow the lock; the copy key beside them does not", () => {
    chrome.setStreaming(true);
    expect(buttons.map((b) => b.disabled)).toEqual([true, true]);
    chrome.setStreaming(false);
    expect(buttons.map((b) => b.disabled)).toEqual([false, false]);
  });

  it("a dropdown left open is closed when the run starts, never on the way out", () => {
    deps.menuOpen.mockReturnValue(true);
    chrome.setStreaming(false);
    expect(deps.closeMenu).not.toHaveBeenCalled();
    chrome.setStreaming(true);
    expect(deps.closeMenu).toHaveBeenCalledTimes(1);
  });

  it("a menu that is already closed is not closed again", () => {
    chrome.setStreaming(true);
    expect(deps.closeMenu).not.toHaveBeenCalled();
  });
});

describe("the one beat", () => {
  it("phase-locks a fresh surface on BOTH levers the stylesheet reads", () => {
    const node = document.createElement("div");
    phaseLockPulse(node);
    const delay = node.style.animationDelay;
    expect(delay).toBe(node.style.getPropertyValue("--pulse-delay"));
    expect(delay).toMatch(/^-\d+(\.\d+)?ms$/);
    const ms = Number(delay.slice(1, -2));
    expect(ms).toBeGreaterThanOrEqual(0);
    expect(ms).toBeLessThan(1200);
  });

  it("the sweep ADOPTS every pulsing surface onto the origin and drops its offsets", () => {
    const target = document.createElement("div");
    target.style.animationDelay = "-40ms";
    target.style.setProperty("--pulse-delay", "-40ms");
    const anim = { animationName: "harny-pulse", effect: { target }, startTime: 0 };
    const other = { animationName: "spin", effect: { target: null }, startTime: 7 };
    (document as unknown as { getAnimations: () => unknown[] }).getAnimations = () => [anim, other];
    rebasePulse();
    expect(anim.startTime).toBeTypeOf("number");
    expect(anim.startTime).not.toBe(0);
    expect(target.style.animationDelay).toBe("");
    expect(target.style.getPropertyValue("--pulse-delay")).toBe("");
    expect(other.startTime).toBe(7); // somebody else's animation is none of our business
  });

  it("the sweep reaches the play key on the rising edge", () => {
    const anim = { animationName: "harny-pulse", effect: { target: deps.sendBtn }, startTime: 0 };
    (document as unknown as { getAnimations: () => unknown[] }).getAnimations = () => [anim];
    chrome.setStreaming(true);
    expect(anim.startTime).not.toBe(0);
    expect(deps.sendBtn.style.animationDelay).toBe("");
  });

  it("a surface inside a non-element target is left alone (no crash, no write)", () => {
    const anim = { animationName: "harny-pulse", effect: { target: null }, startTime: 0 };
    (document as unknown as { getAnimations: () => unknown[] }).getAnimations = () => [anim];
    expect(() => rebasePulse()).not.toThrow();
    expect(anim.startTime).toBeTypeOf("number");
  });

  it("without the API (an engine that has no Web Animations) the sweep is a no-op", () => {
    expect(() => rebasePulse()).not.toThrow();
  });
});
