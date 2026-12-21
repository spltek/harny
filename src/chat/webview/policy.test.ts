// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import { createPolicy, isChatMode, DEFAULT_MODE, type Policy, type PolicyDeps, type ChatMode } from "./policy";
import type { Vars } from "../../i18n";

/**
 * The two behaviour pills on their own: the CHOICE on screen, the POLICY the run enforces, and
 * what the gap between the two says.
 *
 * `view.test.ts` walks them through the whole panel; these pin what THIS module owns and what it
 * refuses: a Build that Restricted Mode does not offer, a click that lands on the next TURN rather
 * than the next RUN (and the tooltip that says so), and every key/mouse gesture of the dropdown.
 */

const html = `
  <div id="mode-select">
    <button id="mode-btn" aria-expanded="false">
      <span id="mode-btn-label">Analyze</span>
      <svg id="mode-btn-icon-analyze"></svg>
      <svg id="mode-btn-icon-agent" class="hidden"></svg>
    </button>
    <div id="mode-menu" class="hidden">
      <button class="mode-item" data-mode="analyze"></button>
      <button class="mode-item" data-mode="agent"></button>
    </div>
  </div>
  <button id="parallel-btn" aria-pressed="false"></button>`;

const el = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const items = (): HTMLButtonElement[] => Array.from(document.querySelectorAll<HTMLButtonElement>(".mode-item"));
const item = (mode: ChatMode): HTMLButtonElement => items().find((i) => i.dataset.mode === mode)!;

type Tip = { key: string; args?: Vars };

let streaming: boolean;
let post: ReturnType<typeof vi.fn<(m: unknown) => void>>;
let focusPrompt: ReturnType<typeof vi.fn<() => void>>;
let locks: ReturnType<typeof vi.fn<() => void>>;
let tips: Map<HTMLElement, Tip>;
let policy: Policy;

beforeEach(() => {
  document.body.innerHTML = html;
  streaming = false;
  post = vi.fn<(m: unknown) => void>();
  focusPrompt = vi.fn<() => void>();
  locks = vi.fn<() => void>();
  tips = new Map();
  const deps: PolicyDeps = {
    els: {
      modeSelect: el("mode-select"),
      modeBtn: el<HTMLButtonElement>("mode-btn"),
      modeBtnLabel: el<HTMLSpanElement>("mode-btn-label"),
      modeBtnIconAnalyze: el("mode-btn-icon-analyze") as unknown as SVGElement,
      modeBtnIconAgent: el("mode-btn-icon-agent") as unknown as SVGElement,
      modeMenu: el("mode-menu"),
      modeItems: items(),
      parallelBtn: el<HTMLButtonElement>("parallel-btn"),
    },
    post,
    setTip: (target, key, args) => {
      tips.set(target, { key, args });
    },
    focusPrompt,
    streaming: () => streaming,
    locks,
    onOutsideClick: (handler) => document.addEventListener("click", handler),
    onKeydown: (handler) => window.addEventListener("keydown", handler),
  };
  policy = createPolicy(deps);
});

describe("isChatMode / DEFAULT_MODE", () => {
  it("accepts only the two modes and starts from Analyze", () => {
    expect(isChatMode("analyze")).toBe(true);
    expect(isChatMode("agent")).toBe(true);
    expect(isChatMode("build")).toBe(false);
    expect(isChatMode(undefined)).toBe(false);
    expect(DEFAULT_MODE).toBe("analyze");
    expect(policy.mode()).toBe("analyze");
    expect(policy.parallel()).toBe(false);
  });
});

describe("applyMode", () => {
  it("paints the pill, the icons and the selection, and tells the host when asked", () => {
    policy.applyMode("agent", { notify: true });
    expect(policy.mode()).toBe("agent");
    expect(el("mode-btn").classList.contains("is-agent")).toBe(true);
    expect(el("mode-btn-label").textContent).toBe("Build");
    expect(el("mode-btn-icon-agent").classList.contains("hidden")).toBe(false);
    expect(el("mode-btn-icon-analyze").classList.contains("hidden")).toBe(true);
    expect(item("agent").classList.contains("is-active")).toBe(true);
    expect(item("agent").getAttribute("aria-selected")).toBe("true");
    expect(item("analyze").getAttribute("aria-selected")).toBe("false");
    expect(post).toHaveBeenCalledWith({ type: "setMode", mode: "agent" });
  });

  it("stays silent when it is only rendering the host's truth", () => {
    policy.applyMode("agent");
    expect(post).not.toHaveBeenCalled();
  });

  it("falls back to Analyze for anything that is not a mode", () => {
    policy.applyMode("agent");
    policy.applyMode("build" as unknown as ChatMode);
    expect(policy.mode()).toBe("analyze");
    expect(el("mode-btn-label").textContent).toBe("Analyze");
  });

  it("gives each item the generic explanation of what it does", () => {
    policy.applyMode("analyze");
    expect(tips.get(item("analyze"))?.key).toBe("mode.analyze");
    expect(tips.get(item("agent"))?.key).toBe("mode.build");
  });

  it("in Restricted Mode refuses to resolve to Build and says why", () => {
    policy.setTrusted(false);
    policy.applyMode("agent", { notify: true });
    expect(policy.mode()).toBe("analyze");
    expect(post).toHaveBeenCalledWith({ type: "setMode", mode: "analyze" });
    expect(item("agent").disabled).toBe(true);
    expect(tips.get(item("agent"))?.key).toBe("mode.untrusted");
    expect(item("analyze").disabled).toBe(false);
  });

  it("offers Build again once the folder is trusted", () => {
    policy.setTrusted(false);
    policy.applyMode("analyze");
    policy.setTrusted(true);
    policy.applyMode("agent");
    expect(policy.mode()).toBe("agent");
    expect(item("agent").disabled).toBe(false);
    expect(tips.get(item("agent"))?.key).toBe("mode.build");
  });

  it("explains a locked-out Build on the pill itself when there is no run to talk about", () => {
    policy.setTrusted(false);
    policy.refreshHints();
    expect(tips.get(el("mode-btn"))?.key).toBe("mode.untrusted");
  });
});

describe("applyParallel", () => {
  it("presses the pill and tells the host when asked", () => {
    policy.applyParallel(true, { notify: true });
    expect(policy.parallel()).toBe(true);
    expect(el("parallel-btn").classList.contains("is-on")).toBe(true);
    expect(el("parallel-btn").getAttribute("aria-pressed")).toBe("true");
    expect(post).toHaveBeenCalledWith({ type: "setParallel", parallel: true });
    expect(tips.get(el("parallel-btn"))?.key).toBe("parallel.toggle");
  });

  it("stays silent when it is only rendering the host's truth", () => {
    policy.applyParallel(true);
    expect(post).not.toHaveBeenCalled();
  });
});

describe("applyRunPolicy", () => {
  it("is a choice again when no run is live", () => {
    policy.applyRunPolicy({ streaming: false, runMode: "agent", runParallel: true });
    expect(policy.pinned()).toBe(false);
    expect(tips.get(el("mode-btn"))?.key).toBe("mode.summary");
    expect(tips.get(el("parallel-btn"))?.key).toBe("parallel.toggle");
  });

  it("takes the policies the HOST says the run is enforcing", () => {
    streaming = true;
    policy.applyMode("agent");
    policy.applyParallel(true);
    policy.applyRunPolicy({ streaming: true, runMode: "agent", runParallel: true });
    expect(tips.get(el("mode-btn"))?.key).toBe("mode.lockedRun");
    expect(tips.get(el("mode-btn"))?.args).toEqual({ running: "Build" });
    expect(tips.get(el("parallel-btn"))?.key).toBe("parallel.lockedRun");
    expect(tips.get(el("parallel-btn"))?.args).toEqual({ running: "ON" });
  });

  it("reads the live run from the panel when the source does not say", () => {
    streaming = true;
    policy.applyMode("agent");
    policy.applyParallel(true);
    policy.applyRunPolicy();
    expect(tips.get(el("mode-btn"))?.key).toBe("mode.lockedRun");
    expect(tips.get(el("mode-btn"))?.args).toEqual({ running: "Build" });
  });

  it("falls back to the CHOICE on screen when the host has not spoken yet", () => {
    streaming = true;
    policy.applyMode("agent");
    policy.applyParallel(true);
    policy.applyRunPolicy({ streaming: true });
    expect(tips.get(el("mode-btn"))?.args).toEqual({ running: "Build" });
    expect(tips.get(el("parallel-btn"))?.args).toEqual({ running: "ON" });
  });

  it("keeps the previous answer when the host omits a field", () => {
    streaming = true;
    policy.applyParallel(true);
    policy.applyRunPolicy({ streaming: true, runMode: "agent", runParallel: true });
    policy.applyRunPolicy({ streaming: true, runMode: "analyze" });
    expect(tips.get(el("parallel-btn"))?.args).toEqual({ running: "ON" });
  });

  it("drops the previous answer on reset and falls back to the choice", () => {
    streaming = true;
    policy.applyRunPolicy({ streaming: true, runMode: "analyze", runParallel: true });
    expect(policy.pinned()).toBe(true);
    policy.applyRunPolicy({ streaming: true }, { reset: true });
    expect(policy.pinned()).toBe(false);
    expect(tips.get(el("parallel-btn"))?.args).toEqual({ running: "OFF" });
  });

  it("re-evaluates the lock table with the same snapshot", () => {
    policy.applyRunPolicy({ streaming: true, runMode: "agent" });
    expect(locks).toHaveBeenCalled();
  });
});

describe("pending: the gap between the choice and the run", () => {
  it("marks the mode pending and sends the click to the NEXT TURN when the run is free", () => {
    streaming = true;
    policy.applyRunPolicy({ streaming: true, runMode: "analyze", runParallel: false });
    policy.applyMode("agent");
    expect(el("mode-btn").classList.contains("is-pending")).toBe(true);
    expect(tips.get(el("mode-btn"))?.key).toBe("mode.nextTurn");
    expect(tips.get(el("mode-btn"))?.args).toEqual({ wanted: "Build", running: "Analyze" });
  });

  it("says the mode is LOCKED while Parallel pins the run to its policy", () => {
    streaming = true;
    policy.applyRunPolicy({ streaming: true, runMode: "analyze", runParallel: true });
    policy.applyMode("agent");
    expect(policy.pinned()).toBe(true);
    expect(tips.get(el("mode-btn"))?.key).toBe("mode.locked");
    expect(tips.get(el("mode-btn"))?.args).toEqual({ wanted: "Build", running: "Analyze" });
  });

  it("marks Parallel pending too, naming both values", () => {
    streaming = true;
    policy.applyRunPolicy({ streaming: true, runMode: "analyze", runParallel: false });
    policy.applyParallel(true);
    expect(el("parallel-btn").classList.contains("is-pending")).toBe(true);
    expect(tips.get(el("parallel-btn"))?.key).toBe("parallel.locked");
    expect(tips.get(el("parallel-btn"))?.args).toEqual({ wanted: "ON", running: "OFF" });
  });

  it("clears both marks when the run ends", () => {
    streaming = true;
    policy.applyRunPolicy({ streaming: true, runMode: "analyze", runParallel: false });
    policy.applyMode("agent");
    policy.applyParallel(true);
    policy.onRunEnd();
    policy.refreshHints();
    expect(el("mode-btn").classList.contains("is-pending")).toBe(false);
    expect(el("parallel-btn").classList.contains("is-pending")).toBe(false);
    expect(tips.get(el("mode-btn"))?.key).toBe("mode.summary");
  });

  it("describes a summary: the pill says what it is when nothing is running", () => {
    policy.refreshHints();
    expect(tips.get(el("mode-btn"))?.key).toBe("mode.summary");
  });

  it("says the free next turn when the run is not pinned and nobody switched yet", () => {
    streaming = true;
    policy.applyMode("agent");
    policy.applyRunPolicy({ streaming: true, runMode: "agent", runParallel: false });
    expect(tips.get(el("mode-btn"))?.key).toBe("mode.nextTurnFree");
    expect(tips.get(el("mode-btn"))?.args).toEqual({ running: "Build" });
  });
});

describe("onRunStart / onRunEnd", () => {
  it("pins the snapshot to the choice on screen until the host corrects it", () => {
    policy.applyMode("agent");
    policy.applyParallel(true);
    policy.onRunStart();
    expect(policy.pinned()).toBe(true);
    expect(tips.get(el("mode-btn"))?.args).toEqual({ running: "Build" });
  });

  it("does not overwrite what the host already said", () => {
    policy.applyMode("analyze");
    policy.applyRunPolicy({ streaming: true, runMode: "agent", runParallel: false });
    policy.onRunStart();
    // The host's Build survives a start whose choice on screen is Analyze: it is the truth.
    expect(tips.get(el("mode-btn"))?.key).toBe("mode.nextTurn");
    expect(tips.get(el("mode-btn"))?.args).toEqual({ wanted: "Analyze", running: "Build" });
  });

  it("forgets the run on the way out: the pin follows the run, not the switch", () => {
    policy.applyParallel(true);
    policy.onRunStart();
    policy.applyParallel(false);
    // Still pinned to the run's ON until the run itself ends.
    expect(policy.pinned()).toBe(true);
    policy.onRunEnd();
    expect(policy.pinned()).toBe(false);
  });
});

describe("the dropdown", () => {
  it("opens and closes from the button", () => {
    el("mode-btn").click();
    expect(policy.menuOpen()).toBe(true);
    expect(el("mode-menu").classList.contains("hidden")).toBe(false);
    expect(el("mode-select").classList.contains("open")).toBe(true);
    expect(el("mode-btn").getAttribute("aria-expanded")).toBe("true");
    el("mode-btn").click();
    expect(policy.menuOpen()).toBe(false);
    expect(el("mode-btn").getAttribute("aria-expanded")).toBe("false");
  });

  it("does not open while the button is locked", () => {
    el<HTMLButtonElement>("mode-btn").disabled = true;
    el("mode-btn").click();
    expect(policy.menuOpen()).toBe(false);
  });

  it("a pick closes the menu, posts the mode and returns to the prompt", () => {
    policy.applyMode("analyze");
    el("mode-btn").click();
    item("agent").click();
    expect(policy.menuOpen()).toBe(false);
    expect(policy.mode()).toBe("agent");
    expect(post).toHaveBeenCalledWith({ type: "setMode", mode: "agent" });
    expect(focusPrompt).toHaveBeenCalled();
  });

  it("a pick of the mode already showing does nothing", () => {
    policy.applyMode("analyze");
    item("analyze").click();
    expect(post).not.toHaveBeenCalled();
    expect(focusPrompt).not.toHaveBeenCalled();
  });

  it("a pick on a locked button is swallowed (a click in flight from a keys-only path)", () => {
    policy.applyMode("analyze");
    el("mode-btn").click();
    el<HTMLButtonElement>("mode-btn").disabled = true;
    item("agent").click();
    expect(policy.mode()).toBe("analyze");
    expect(post).not.toHaveBeenCalled();
    expect(policy.menuOpen()).toBe(false);
  });

  it("a pick whose item carries no known mode is ignored", () => {
    policy.applyMode("analyze");
    const rogue = item("analyze");
    rogue.dataset.mode = "build";
    rogue.click();
    expect(policy.mode()).toBe("analyze");
    expect(post).not.toHaveBeenCalled();
  });

  it("closes on a click outside, and not on one inside", () => {
    el("mode-btn").click();
    el("mode-menu").click();
    expect(policy.menuOpen()).toBe(true);
    document.body.click();
    expect(policy.menuOpen()).toBe(false);
    expect(focusPrompt).toHaveBeenCalled();
  });

  it("a click outside while it is closed focuses nothing", () => {
    document.body.click();
    expect(focusPrompt).not.toHaveBeenCalled();
  });

  it("Esc closes it and stops the default; another key does not", () => {
    el("mode-btn").click();
    const other = new KeyboardEvent("keydown", { key: "a", cancelable: true });
    window.dispatchEvent(other);
    expect(policy.menuOpen()).toBe(true);
    expect(other.defaultPrevented).toBe(false);
    const esc = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
    window.dispatchEvent(esc);
    expect(policy.menuOpen()).toBe(false);
    expect(esc.defaultPrevented).toBe(true);
    expect(focusPrompt).toHaveBeenCalled();
  });

  it("Esc while closed is left to the rest of the panel", () => {
    const esc = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
    window.dispatchEvent(esc);
    expect(esc.defaultPrevented).toBe(false);
    expect(focusPrompt).not.toHaveBeenCalled();
  });

  it("closeMenu closes an open dropdown and is idempotent", () => {
    el("mode-btn").click();
    policy.closeMenu();
    policy.closeMenu();
    expect(policy.menuOpen()).toBe(false);
    expect(el("mode-select").classList.contains("open")).toBe(false);
    expect(el("mode-btn").getAttribute("aria-expanded")).toBe("false");
  });
});

describe("the Parallel button", () => {
  it("toggles and tells the host", () => {
    el("parallel-btn").click();
    expect(policy.parallel()).toBe(true);
    expect(post).toHaveBeenCalledWith({ type: "setParallel", parallel: true });
    expect(focusPrompt).toHaveBeenCalled();
    el("parallel-btn").click();
    expect(policy.parallel()).toBe(false);
    expect(post).toHaveBeenLastCalledWith({ type: "setParallel", parallel: false });
  });

  it("does nothing while locked", () => {
    el<HTMLButtonElement>("parallel-btn").disabled = true;
    el("parallel-btn").click();
    expect(policy.parallel()).toBe(false);
    expect(post).not.toHaveBeenCalled();
  });
});
