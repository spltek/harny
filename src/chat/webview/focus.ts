/**
 * FOCUS: reading a run as it happens, without a click per step.
 *
 * Sections are born folded, so following a run by hand is one click per thought and one per tool
 * — the work this mode removes. Armed, every NEW section presents itself OPEN and stays open: the
 * transcript of a run is the run, read top to bottom.
 *
 * It never closes anything, and that is the whole of the mode: no section is taken away from under
 * the reader, the geometry only grows (at the bottom, where the Follow lives), and a fold the
 * reader closes by hand needs no mark and no exception — a mode that does not close has nothing to
 * overrule. "Collapse all" is the reader's one word for the opposite (`collapseAllSections` in the
 * panel, which re-asserts the bottom afterwards).
 *
 * Not its business: sub-agent bubbles (their log is opened by hand, on purpose — `focusTargetOf`
 * names them out) and history replayed with `pulse: false`, where a re-render is not the agent
 * working anywhere.
 *
 * The mode belongs to a SESSION and lives in the webview state (see `FOCUS_STATE_KEY`), never in
 * the session itself: reopening that session tomorrow starts it folded again. The panel owns the
 * fold (`setBodyFold`), the pill, the pill re-query and the session it has on screen; this module
 * owns what "armed" means and which section that opens.
 */

/** The fold Focus may open for `el`, or null when Focus has no business there. */
function focusTargetOf(el: HTMLElement | null): HTMLElement | null {
  if (!el) return null;
  // Sub-agent bubbles wear `.msg.tool` too (a `Delegate` call IS a tool call): their body is the
  // reader's to open, so they are named out BEFORE the selector can pick them up.
  if (el.classList.contains("subagent")) return null;
  if (!el.matches(".thinking-block, .msg.tool")) return null;
  return el.querySelector<HTMLElement>(".thinking-body, .tool-details");
}

/**
 * Where each session's arming is kept: one flag per session id, in the webview state.
 *
 * PER SESSION, not per panel. The mode is about the run you were reading, so a NEW session starts
 * with Focus OFF — its transcript is born folded, like any other — and going back to a session you
 * armed restores it, mid-stream included. What it is NOT is part of the session: nothing of this
 * ever reaches the store, so reopening that session tomorrow starts it folded, exactly like one you
 * never armed. That is the line between a reading convenience and a property of the conversation,
 * and it is why this is not `saveSettings` the way Parallel is.
 */
const FOCUS_STATE_KEY = "focusModeBySession";

export interface FocusDeps {
  /** The webview state, as the host keeps it across reloads. */
  getState(): Record<string, unknown> | undefined;
  setState(state: Record<string, unknown>): void;
  /** The bucket a session's state is filed under (`draftKey`: no session on screen is one more). */
  draftKey(id: string | undefined): string;
  /** The session on screen, as of NOW: a tab switch moves it under the mode. */
  activeId(): string | undefined;
  /** The tool bubbles still waiting for their result, in the order they were called. */
  pendingTools(): Iterable<HTMLElement>;
  /** The reasoning block currently streaming, if any (the live phase before any tool). */
  currentThinking(): HTMLElement | null;
  /** Fold `body` as its own header would: class, arrow, announced state, selection release. */
  fold(body: HTMLElement, open: boolean): void;
  /** The pill whose `aria-pressed` carries the state (a MODE: never `disabled`). */
  pill: HTMLElement;
  /** Re-query the transcript action pills after an armed fold touched the transcript. */
  onFold(): void;
}

export interface Focus {
  /** Armed or not for the session ON SCREEN. */
  armed(): boolean;
  /** Arm or disarm the session on screen: the pill's click. */
  set(on: boolean): void;
  /** "The agent works HERE now": open the section, and leave it open. */
  on(el: HTMLElement | null): void;
  /** Open the section the run is in right now: reasoning first, then the tool still running. */
  onLive(): void;
  /** Put the pill — and the mode — where session `id` left them. */
  applyFor(id: string | undefined): void;
  /** A closed tab takes its arming with it: the map must not outlive the sessions it describes. */
  prune(openIds: string[]): void;
  /** Seed the per-session map from a panel that kept ONE switch for the whole window. */
  seedLegacy(id: string | undefined): void;
}

export function createFocus(deps: FocusDeps): Focus {
  /** Armed or not for the session on screen. */
  let armedNow = false;

  /** The whole map, as the last write left it (an unreadable one reads as empty — never "armed"). */
  function focusStates(): Record<string, boolean> {
    const raw = (deps.getState() as Record<string, unknown> | undefined)?.[FOCUS_STATE_KEY];
    return raw && typeof raw === "object" ? (raw as Record<string, boolean>) : {};
  }

  /** Was the session `id` left armed? The key follows the drafts' convention (`draftKey`): the
   *  panel with no session on screen is one more bucket, and it inherits nothing from the one you
   *  left. */
  function armedIn(id: string | undefined): boolean {
    return focusStates()[deps.draftKey(id)] === true;
  }

  /** The tool bubble still running, if any — the section Focus opens when it is armed mid-run. */
  function liveToolEl(): HTMLElement | null {
    // Only the ones still pending: a call whose result already arrived is not where the agent is,
    // so arming Focus then opens nothing instead of the last card of the previous step.
    const live = Array.from(deps.pendingTools()).filter(
      (el) => el.isConnected && el.classList.contains("tool-call-pending"),
    );
    return live.length > 0 ? live[live.length - 1] : null;
  }

  const focus: Focus = {
    armed: () => armedNow,

    on(el: HTMLElement | null): void {
      if (!armedNow) return;
      const body = focusTargetOf(el);
      if (!body || !body.classList.contains("collapsed")) return;
      deps.fold(body, true);
      // Once per activation, not per fold: the pills' state is a query over every section.
      deps.onFold();
    },

    onLive(): void {
      if (!armedNow) return;
      focus.on(deps.currentThinking() ?? liveToolEl());
    },

    set(on: boolean): void {
      const changed = armedNow !== on;
      armedNow = on;
      deps.pill.setAttribute("aria-pressed", String(on));
      if (changed) {
        // A preference OF THIS SESSION, kept in the webview state: it survives a reload of the
        // panel (a run you were following comes back armed) and goes with the tab when it is
        // closed (see `prune`). Never written into the session itself.
        const prev = deps.getState();
        deps.setState({
          ...(prev ?? {}),
          [FOCUS_STATE_KEY]: { ...focusStates(), [deps.draftKey(deps.activeId())]: on },
        });
      }
      // Arming mid-run opens the section the agent is in right now, instead of waiting for the
      // next step: reasoning first (it is the live phase), otherwise the tool that is still
      // running.
      if (on) focus.onLive();
    },

    applyFor(id: string | undefined): void {
      const armed = armedIn(id);
      armedNow = armed;
      deps.pill.setAttribute("aria-pressed", String(armed));
    },

    prune(openIds: string[]): void {
      const states = focusStates();
      const keys = Object.keys(states);
      const onScreen = deps.draftKey(deps.activeId());
      const kept = keys.filter((key) => !key || key === onScreen || openIds.includes(key));
      if (kept.length === keys.length) return;
      const prev = deps.getState();
      const next: Record<string, boolean> = {};
      for (const key of kept) next[key] = states[key] === true;
      deps.setState({ ...(prev ?? {}), [FOCUS_STATE_KEY]: next });
    },

    seedLegacy(id: string | undefined): void {
      const state = deps.getState();
      if (!state || state[FOCUS_STATE_KEY] !== undefined || state.focusMode !== true) return;
      const rest = { ...state };
      delete rest.focusMode;
      deps.setState({ ...rest, [FOCUS_STATE_KEY]: { [deps.draftKey(id)]: true } });
    },
  };

  return focus;
}
