/**
 * THE TWO BEHAVIOUR PILLS — Analyze/Build and Parallel — and what a run in flight does with them.
 *
 * They are not request parameters (those are the model controls): a click on either is ACCEPTED
 * immediately, and where it LANDS depends on the run. With Parallel ON the run keeps its policy
 * to its last tool result, so a click lands on the NEXT RUN; with Parallel OFF a run that does not
 * orchestrate re-reads the mode at every turn boundary, so the click lands on the NEXT TURN.
 *
 * That is why this module owns TWO pairs of values, and never one:
 *  · the CHOICE on screen — what the user picked (`currentMode`, `parallelOn`);
 *  · the POLICY the run in flight is enforcing (`runModeAtStart`, `runParallelAtStart`), as the
 *    HOST reports it, never inferred from the pills.
 * The pill is painted from the second and accepted from the first, and the gap between the two is
 * the pending mark plus the tooltip that says when the click will land (see `refreshHints`).
 * A control locked to a policy it does not show is how the panel used to lie: hence the tooltips
 * name the policy the run is using AND the one way to stop now (Stop).
 *
 * `workspaceTrusted` lives here too because it is not a fact about the panel but about what may be
 * OFFERED: in Restricted Mode the host runs every session as Analyze, so the panel refuses to
 * offer Build and says why, where the choice is made — it does not invent the rule.
 */
import type { Vars } from "../../i18n";

export type ChatMode = "analyze" | "agent";
export const DEFAULT_MODE: ChatMode = "analyze";

export function isChatMode(v: unknown): v is ChatMode {
  return v === "analyze" || v === "agent";
}

export interface PolicyEls {
  /** `#mode-select`, the box the outside-click closes against. */
  modeSelect: HTMLElement;
  modeBtn: HTMLButtonElement;
  modeBtnLabel: HTMLSpanElement;
  modeBtnIconAnalyze: SVGElement;
  modeBtnIconAgent: SVGElement;
  modeMenu: HTMLElement;
  modeItems: HTMLButtonElement[];
  parallelBtn: HTMLButtonElement;
}

export interface PolicyDeps {
  els: PolicyEls;
  /** The panel's single way out (a `vscode.postMessage`). */
  post(message: unknown): void;
  /** The shared hover card, keyed by catalog entry. */
  setTip(el: HTMLElement, key: string, args?: Vars): void;
  /** The caret back in the box after the dropdown closes. */
  focusPrompt(): void;
  /** Is a run live on the panel (the host's `workingIds` are NOT this: see setStreaming). */
  streaming(): boolean;
  /** Re-evaluate the lock table (a policy change re-patches what a run may break). */
  locks(): void;
  /** The document/window the listeners are installed on — the panel's own, injected so a test can
   * drive them without a second global. */
  onOutsideClick(handler: (e: MouseEvent) => void): void;
  onKeydown(handler: (e: KeyboardEvent) => void): void;
}

export interface Policy {
  /** The mode the panel is offering (the CHOICE, not what the run is doing). */
  mode(): ChatMode;
  /** The Parallel choice on screen. */
  parallel(): boolean;
  /** Is the run pinned to a policy (Parallel ON, or no run at all)? See `runPinnedPolicy`. */
  pinned(): boolean;
  /** The host's Workspace Trust: false = Restricted Mode, where Build is not on offer. */
  setTrusted(trusted: boolean): void;
  /** Render the active mode: button accent + label/icon, dropdown selection, what is on offer. */
  applyMode(mode: ChatMode, opts?: { notify?: boolean }): void;
  /** Render the pressed Parallel state. */
  applyParallel(on: boolean, opts?: { notify?: boolean }): void;
  /** Take the policies the run in flight is ACTUALLY enforcing from what the host just said. */
  applyRunPolicy(
    source?: { streaming?: boolean; runMode?: unknown; runParallel?: unknown },
    opts?: { reset?: boolean },
  ): void;
  /** Repaint both pills: pending marks and the tooltips that say when a click would land. */
  refreshHints(): void;
  /** A run STARTED here: pin the snapshot to the choice on screen, until the host corrects it. */
  onRunStart(): void;
  /** The run ENDED: what the panel holds is this session's choice again. */
  onRunEnd(): void;
  /** Is the dropdown open (a run start closes it, so the label on screen is never a sent one)? */
  menuOpen(): boolean;
  closeMenu(): void;
}

export function createPolicy(deps: PolicyDeps): Policy {
  const { els } = deps;

  let currentMode: ChatMode = DEFAULT_MODE;
  let parallelOn = false;
  let workspaceTrusted = true;
  /** The policies the RUN IN FLIGHT is actually enforcing (null = no run running). */
  let runModeAtStart: ChatMode | null = null;
  let runParallelAtStart: boolean | null = null;

  /** Is a run pinned to one policy? Parallel ON (orchestration) keeps its mode and its parallel
   *  to the last tool result; with no run at all there is nothing a switch could break. */
  function pinned(): boolean {
    return runParallelAtStart ?? parallelOn;
  }

  function refreshHints(): void {
    const runMode = runModeAtStart;
    const modePending = runMode !== null && currentMode !== runMode;
    els.modeBtn.classList.toggle("is-pending", modePending);
    // A switch can only reach the NEXT turn when the run is free to take it (no sub-agent in flight
    // to break); `parallelOn` when idle, because there is no run to be pinned.
    const modePinned = pinned();
    if (modePending) {
      const wanted = currentMode === "agent" ? "Build" : "Analyze";
      const running = runMode === "agent" ? "Build" : "Analyze";
      deps.setTip(els.modeBtn, modePinned ? "mode.locked" : "mode.nextTurn", { wanted, running });
    } else if (runMode !== null) {
      const running = runMode === "agent" ? "Build" : "Analyze";
      deps.setTip(els.modeBtn, modePinned ? "mode.lockedRun" : "mode.nextTurnFree", { running });
    } else if (!workspaceTrusted) {
      // No run to explain: the one fact about this pill is that Build is not on offer here.
      deps.setTip(els.modeBtn, "mode.untrusted");
    } else {
      deps.setTip(els.modeBtn, "mode.summary");
    }
    const runParallel = runParallelAtStart;
    const parallelPending = runParallel !== null && parallelOn !== runParallel;
    els.parallelBtn.classList.toggle("is-pending", parallelPending);
    if (parallelPending) {
      const wanted = parallelOn ? "ON" : "OFF";
      const running = runParallel ? "ON" : "OFF";
      deps.setTip(els.parallelBtn, "parallel.locked", { wanted, running });
    } else if (runParallel !== null) {
      const running = runParallel ? "ON" : "OFF";
      deps.setTip(els.parallelBtn, "parallel.lockedRun", { running });
    } else {
      deps.setTip(els.parallelBtn, "parallel.toggle");
    }
  }

  /** Render the active state: button accent + label/icon, dropdown selection.
   * `notify` tells the host to store it on the session runtime. The mode is NOT
   * persisted in the panel: every load starts from Analyze. */
  function applyMode(mode: ChatMode, opts?: { notify?: boolean }): void {
    if (!isChatMode(mode)) mode = DEFAULT_MODE;
    // Restricted Mode can never resolve to Build, so a stale "agent" (a push from another window, a
    // reload mid-grant) is shown as what the agent is actually doing: Analyze.
    if (!workspaceTrusted && mode === "agent") mode = DEFAULT_MODE;
    currentMode = mode;
    els.modeBtn.classList.toggle("is-agent", mode === "agent");
    els.modeBtnLabel.textContent = mode === "agent" ? "Build" : "Analyze";
    els.modeBtnIconAnalyze.classList.toggle("hidden", mode !== "analyze");
    els.modeBtnIconAgent.classList.toggle("hidden", mode !== "agent");
    for (const item of els.modeItems) {
      const on = item.dataset.mode === mode;
      item.classList.toggle("is-active", on);
      item.setAttribute("aria-selected", String(on));
    }
    // The Build CHOICE itself says it is unavailable (a disabled button, the reason in its card):
    // the pill alone would look like the click did nothing. The generic explanation is a catalog key
    // on each item, so the reason REPLACES it rather than stacking a second tooltip on top.
    for (const item of els.modeItems) {
      deps.setTip(item, item.dataset.mode === "agent" ? "mode.build" : "mode.analyze");
      if (item.dataset.mode !== "agent") continue;
      item.disabled = !workspaceTrusted;
      if (!workspaceTrusted) deps.setTip(item, "mode.untrusted");
    }
    if (opts?.notify) deps.post({ type: "setMode", mode });
    refreshHints();
  }

  /** Render the pressed state. `notify` tells the host (global switch). */
  function applyParallel(on: boolean, opts?: { notify?: boolean }): void {
    parallelOn = on;
    els.parallelBtn.classList.toggle("is-on", on);
    els.parallelBtn.setAttribute("aria-pressed", String(on));
    if (opts?.notify) deps.post({ type: "setParallel", parallel: on });
    refreshHints();
  }

  /** Take the policies the run in flight is ACTUALLY enforcing from what the host just said about
   * it (`Agent.runMode` / `Agent.runParallel`), and repaint the pill from those.
   *
   * `reset` is for a panel that now follows a DIFFERENT run (a session switch, a rebuilt view): a
   * snapshot taken for the previous one cannot describe this one, so it is dropped first. Without
   * the reset the missing fields below would keep the previous session's answer alive — the very
   * kind of stale-by-one-tab value this whole mechanism exists to delete.
   *
   * A host that says nothing about the run leaves the pill on the CHOICE on screen: that is what
   * the host will use on its first turn, so it is the true thing to say until corrected. */
  function applyRunPolicy(
    source?: { streaming?: boolean; runMode?: unknown; runParallel?: unknown },
    opts?: { reset?: boolean },
  ): void {
    if (opts?.reset) {
      runModeAtStart = null;
      runParallelAtStart = null;
    }
    const live = source?.streaming ?? deps.streaming();
    if (!live) {
      // No run to describe: the pills are choices again.
      runModeAtStart = null;
      runParallelAtStart = null;
    } else {
      if (isChatMode(source?.runMode)) runModeAtStart = source.runMode;
      else if (runModeAtStart === null) runModeAtStart = currentMode;
      if (typeof source?.runParallel === "boolean") runParallelAtStart = source.runParallel;
      else if (runParallelAtStart === null) runParallelAtStart = parallelOn;
    }
    refreshHints();
    // The mode is only locked while the run can be BROKEN by a switch (see LOCKS): that decision is
    // read from the same snapshot, so it is re-applied with it.
    deps.locks();
  }

  function onRunStart(): void {
    // The policies of THIS run are what the HOST says it is enforcing (see Agent.runMode), and they
    // are the only source: `runModeAtStart = currentMode` was the lie itself — a switch accepted
    // mid-run repainted the pill over a turn still reading only. The fallback here covers the one
    // case where the host has not spoken yet (a run started from this panel, our own click): the
    // choice on screen, which IS what the host will use on its first turn.
    runModeAtStart = runModeAtStart ?? currentMode;
    runParallelAtStart = runParallelAtStart ?? parallelOn;
    refreshHints();
  }

  function onRunEnd(): void {
    runModeAtStart = null;
    runParallelAtStart = null;
    refreshHints();
  }

  function closeMenu(): void {
    els.modeSelect.classList.remove("open");
    els.modeMenu.classList.add("hidden");
    els.modeBtn.setAttribute("aria-expanded", "false");
  }

  function menuOpen(): boolean {
    return !els.modeMenu.classList.contains("hidden");
  }

  function toggleMenu(): void {
    const opening = els.modeMenu.classList.contains("hidden");
    els.modeSelect.classList.toggle("open", opening);
    els.modeMenu.classList.toggle("hidden", !opening);
    els.modeBtn.setAttribute("aria-expanded", String(opening));
  }

  els.modeBtn.addEventListener("click", () => {
    if (els.modeBtn.disabled) return;
    toggleMenu();
  });

  for (const item of els.modeItems) {
    item.addEventListener("click", () => {
      closeMenu();
      // The dropdown is opened by the button and closed the moment the run starts (see
      // setStreaming), but a click can still be in flight from a KEYS-only path: the lock lives on
      // the BUTTON (see LOCKS), so the items have to ask it — otherwise a switch the host is not
      // offering would be posted by a surface that merely LOOKS free.
      if (els.modeBtn.disabled) return;
      const m = item.dataset.mode as ChatMode | undefined;
      if (!isChatMode(m)) return;
      if (m === currentMode) return;
      applyMode(m, { notify: true });
      deps.focusPrompt();
    });
  }

  // A click anywhere outside the dropdown closes it (the button itself is
  // inside #mode-select, so its own clicks keep it open / toggle it).
  deps.onOutsideClick((e) => {
    if (menuOpen() && !els.modeSelect.contains(e.target as Node)) {
      closeMenu();
      deps.focusPrompt();
    }
  });

  // Esc closes the dropdown and returns focus to the prompt.
  deps.onKeydown((e) => {
    if (e.key === "Escape" && menuOpen()) {
      e.preventDefault();
      closeMenu();
      deps.focusPrompt();
    }
  });

  els.parallelBtn.addEventListener("click", () => {
    if (els.parallelBtn.disabled) return;
    applyParallel(!parallelOn, { notify: true });
    deps.focusPrompt();
  });

  return {
    mode: () => currentMode,
    parallel: () => parallelOn,
    pinned,
    setTrusted: (trusted) => {
      workspaceTrusted = trusted;
    },
    applyMode,
    applyParallel,
    applyRunPolicy,
    refreshHints,
    onRunStart,
    onRunEnd,
    menuOpen,
    closeMenu,
  };
}
