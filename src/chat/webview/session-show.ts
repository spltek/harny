/**
 * WHAT SHOWING A SESSION DOES: the projection the host just pushed goes on screen — the clock's
 * tabs, its active id and who is working; the draft and the folded sections of the session you
 * land on; the config paint; the rebuilt transcript; the fragments of the run still in flight —
 * and the two ways the host asks for it (`refresh` after a compaction or a cut, `switchView` on a
 * tab click).
 *
 * The STATE is not here: every fact belongs to the module that owns it (the clock, the
 * compositions, the view memory, the focus, the panels, the live turn, the follow), and this file
 * is the ORDER they are applied in — which is the whole of what a "show" is, and the reason it is
 * ONE place: the config paint, the restore of the open sections and the landing at the end of the
 * transcript have to happen in this order on every path that shows a session, and a path that
 * skipped one of them left the panel telling a lie about the session on screen.
 */
import type { ChatMsg, ConfigState, SessionInfo } from "./state";
import type { SessionClock } from "./session-clock";
import type { Compositions } from "./composition";
import type { Focus } from "./focus";
import type { ModelControls } from "./model-controls";
import type { ModelController } from "./model-controller";
import type { ConfigPanel } from "./config-panel";
import type { CompactionPolicy } from "./compaction-policy";
import { isChatMode, type Policy } from "./policy";
import type { LiveTurn } from "./live-turn";
import type { PendingTools } from "./pending-tools";
import type { PendingSection, PendingViewItem } from "./pending-section";
import type { Follow } from "./follow";
import type { PageGestures } from "./page-gestures";
import type { HostMessage } from "./host-router";
import type { SessionLiveProjection } from "../session-live-state";
// The config push and the compaction policy it carries are the same two shapes here as in the
// panel: the pure reading of `compact*` lives in `compaction-state.ts`.
import { compactionPolicyFromConfig } from "./compaction-state";

/** A projection of a whole state: what `init` carries, and what `switchView` answers with. */
export interface ViewState {
  /** Absent = "keep the list you already have": a plain tab switch does not re-send
   * it (it is a `SELECT *` on the session table, and the list only changes when a
   * session is created, branched, renamed or closed). */
  sessions?: SessionInfo[];
  openIds: string[];
  activeId?: string;
  messages: ChatMsg[];
  config: ConfigState;
  workingIds?: string[];
}

/** The UNCOMMITTED part of the turn in flight, replayed because the history cannot have it yet. */
export interface LiveProjection {
  streaming?: boolean;
  liveThinking?: string;
  liveAnswer?: string;
  liveTurn?: SessionLiveProjection;
}

export interface SessionShowDeps {
  /** Which session is on screen, its tabs, who is working: the state a show ADOPTS. */
  clock: SessionClock;
  /** The prompt and its attachments, per session: parked and restored around the switch. */
  compositions: Pick<Compositions, "stash" | "restore" | "prune">;
  /** What you had OPEN, per session: the sections, not the scroll. */
  viewMemory: {
    stash(id: string | undefined): void;
    restore(id: string | undefined): void;
    prune(openIds: string[]): void;
  };
  /** The per-session focus mode: it follows the run, so it follows the session. */
  focus: Pick<Focus, "prune" | "applyFor">;
  /** The two lists that draw the clock: the session rows on the left and the tab strip. */
  lists: { renderSessions(sessions: SessionInfo[]): void; renderTabs(sessions: SessionInfo[]): void };
  /** The request envelope: the config card, the pills and the footer metrics a push repaints. */
  panels: {
    controls: Pick<
      ModelControls,
      | "renderContextWindow"
      | "renderOutputTokens"
      | "renderSamplerControl"
      | "renderPresence"
      | "renderFrequency"
      | "renderMetrics"
    >;
    modelController: Pick<ModelController, "render">;
    configPanel: Pick<ConfigPanel, "renderThinkingSelect" | "renderControl" | "renderSkills">;
    policy: Pick<Policy, "setTrusted" | "applyMode" | "mode" | "applyParallel" | "applyRunPolicy">;
    compactionCard: Pick<CompactionPolicy, "applyPolicy">;
  };
  /** The transcript box: the rebuild, the turn in flight and the reader's place in it. */
  transcript: {
    render(msgs: ChatMsg[]): boolean;
    turn: Pick<
      LiveTurn,
      "reset" | "ensureWorking" | "appendLive" | "clearAnswer" | "clearThinking" | "ensureCompaction"
    >;
    pendingTools: Pick<PendingTools, "replay">;
    pending: Pick<PendingSection, "render">;
    follow: Pick<
      Follow,
      | "captureAnchor"
      | "atEnd"
      | "wipeTranscript"
      | "recoverPosition"
      | "restoreAnchor"
      | "setFollow"
      | "armPaintPin"
      | "landOnEnd"
    >;
  };
  /** The panel's own furniture: the two shells, the veil, the locks and the caret. */
  chrome: {
    homeShell: {
      workspaceLocked(o: { workspaceReady?: boolean }): boolean;
      renderWorkspaceShell(): void;
      renderEmptyShell(): void;
      addWelcome(): void;
    };
    runChrome: { setStreaming(on: boolean): void };
    gestures: Pick<PageGestures, "hideVeil">;
    applyWorkingLock(): void;
    syncRangeFills(): void;
    focusPrompt(): void;
  };
}

export interface SessionShow {
  /** Put one projection on screen: the clock first, then the lists, the config, the transcript. */
  applyView(state: ViewState): void;
  /** Put the live turn of a session that is still working back on screen. */
  replayLive(state: LiveProjection): void;
  /** A `refresh` push: the transcript is rebuilt from the committed messages it carries. */
  refresh(msg: HostMessage): void;
  /** A `switchView` push: another session's whole state replaces the one on screen. */
  switchView(msg: HostMessage): void;
}

export function createSessionShow(deps: SessionShowDeps): SessionShow {
  const { clock, compositions, viewMemory, focus, lists, panels, transcript, chrome } = deps;
  const { renderSessions, renderTabs } = lists;
  const { modelController, configPanel, policy, compactionCard } = panels;
  const {
    renderContextWindow,
    renderOutputTokens,
    renderSamplerControl,
    renderPresence,
    renderFrequency,
    renderMetrics,
  } = panels.controls;
  const { render: renderMessages, turn, pendingTools, pending, follow } = transcript;
  const { homeShell, runChrome, gestures, applyWorkingLock, syncRangeFills, focusPrompt } = chrome;

  function applyView(state: ViewState): void {
    clock.adoptTabs(state.openIds || []);
    const activeId = state.activeId;
    const prevActiveId = clock.adoptActive(activeId);
    // The prompt AND its attachments belong to the SESSION: park the one you are
    // leaving, bring back the one you are entering. Nothing is thrown away, so a
    // half-written prompt (and the files picked for it) survives a tab switch.
    if (prevActiveId !== activeId) {
      compositions.stash(prevActiveId);
      compositions.restore(activeId);
      viewMemory.stash(prevActiveId);
    }
    // A session that no longer exists (closed tab, deleted): free its draft.
    compositions.prune(clock.openIds());
    viewMemory.prune(clock.openIds());
    // Focus is per session too: a closed tab's arming goes with it (see `focus.prune`)…
    focus.prune(clock.openIds());
    // …and the mode on screen is THIS session's, applied before anything is drawn: a switch back to
    // a working session re-opens the section it is inside in `replayLive` right after, and
    // that replay asks `focus.armed()` — so the value must already be the new session's.
    focus.applyFor(activeId);
    // The HOME state is decided per RENDER: the same list selects sessions with a root and
    // chooses a WORKSPACE without one (see `renderHomeRow` in session-list.ts).
    clock.adoptWorkspace(state.config);
    // …but a SESSION that is open wins: with no usable folder the workspace is what the user
    // has to replace, and replacing it needs no chat — while taking the chat away from a
    // session that is still RUNNING leaves a live turn with no STOP button and a transcript
    // streaming into a hero (seen in the field). Home is for "nothing to talk to".
    const showHome = homeShell.workspaceLocked(state.config || {}) && !activeId;
    clock.adoptHome(showHome);
    // An omitted list means "unchanged": keep the one already rendered (see the
    // `sessions?` note on the parameter type).
    clock.adoptList(state.sessions);
    clock.adoptBusy(state.workingIds);
    renderSessions(clock.sessions());
    renderTabs(clock.sessions());
    modelController.render(state.config || {});
    configPanel.renderThinkingSelect(state.config || {});
    // Trust BEFORE the mode: applyMode decides what the menu may offer.
    if (state.config && typeof state.config.workspaceTrusted === "boolean") {
      policy.setTrusted(state.config.workspaceTrusted);
    }
    // Always: the gate is rendered even when the state carries no mode (see the config handler).
    policy.applyMode(isChatMode(state.config?.mode) ? state.config.mode : policy.mode());
    if (state.config && typeof state.config.parallel === "boolean") {
      policy.applyParallel(state.config.parallel);
    }
    renderContextWindow(state.config || {});
    renderOutputTokens(state.config || {});
    renderSamplerControl(state.config || {});
    configPanel.renderControl(state.config || {});
    renderPresence(state.config && state.config.presencePenalty);
    renderFrequency(state.config && state.config.frequencyPenalty);
    compactionCard.applyPolicy(compactionPolicyFromConfig(state.config));
    renderMetrics(state.config || {});
    // The HOME class is a STATE, not a one-way latch: a session can follow it (a refresh,
    // a folder opened while this page is alive), and a body class that is only ever ADDED
    // would keep the control stack hidden for good.
    document.body.classList.remove("no-workspace");
    follow.wipeTranscript();
    turn.reset();
    if (showHome) {
      homeShell.renderWorkspaceShell();
    } else if (activeId) {
      document.body.classList.remove("no-session");
      if (!renderMessages(state.messages || [])) homeShell.addWelcome();
    } else {
      homeShell.renderEmptyShell();
    }
    // Selecting/opening a session is a new CONTEXT, not a position to preserve: there is no reader
    // to keep in place yet, so the freshly shown (possibly still working) session starts from its
    // end. The locks come FIRST, because they are also what tells the Follow whether a run is live
    // here (and lights it when one is); the end itself is taken by setFollow/the net, when the
    // rebuilt bubbles report their size.
    applyWorkingLock();
    follow.setFollow(true);
    // …and what you had OPEN comes back with it (see stashViewMemory). The SCROLL is not carried
    // over: every open lands on the end, whether the session is new, working, or one you left
    // halfway down — a saved offset would point into a transcript that has grown since, and the
    // last message is where a conversation is picked up.
    follow.armPaintPin(); // a fresh context opens at its end: a paint, not a follow (see the flag)
    viewMemory.restore(activeId);
    // The accent fill under every knob follows its value, and a config push is what moves them
    // without an `input` event (renderContextWindow & co. write `.value` directly).
    syncRangeFills();
    // …and the end is taken HERE, not in a delivery. A notification can be spent by a scroll event
    // that arrives first (globally that is what `rebuilt` is for), and an idle session has nothing to
    // fall back on: no `pinToBottom` off the clock, no pill to click. One forced layout per open, the
    // same price `endTurn` pays for the last paint of a turn; the allowance above still stands for the
    // growth that follows (fonts, decoded images), which this measurement cannot see yet.
    follow.landOnEnd();
  }
  /**
   * Replay the live (uncommitted) part of a session's in-flight turn.
   *
   * Two sources, because the turn has two halves the history cannot provide yet:
   *  · the BUBBLES (tool calls, sub-agent bubbles + their nested logs) — the
   *    assistant turn reaches the history only when the WHOLE tool batch commits
   *    (`history.addGroup`), which in Parallel can be minutes;
   *  · the TEXT of the current segment (thinking / answer).
   *
   * Needed on switchView, on `refresh` and on the first load: returning to a
   * session that is still working must show its progress, not a blank bar. The
   * replayed bubbles stay registered in `pendingToolCalls`, so the live events
   * that keep arriving land in them instead of being dropped.
   */
  function replayLive(state: LiveProjection): void {
    if (!state.streaming) return;
    turn.ensureWorking();
    const thinking = String(state.liveThinking || "");
    const answer = String(state.liveAnswer || "");
    const lt = state.liveTurn;
    const hasBubbles = (lt?.toolCalls?.length ?? 0) > 0 || Object.keys(lt?.subAgents ?? {}).length > 0;
    // Text written BEFORE the tool calls belongs ABOVE their bubbles (the live DOM
    // never removes it: `turn.clearAnswer` only drops the reference). Text
    // written after a tool result belongs below.
    const textFirst = !lt?.textAfterTools;
    if (textFirst) turn.appendLive(thinking, answer);
    pendingTools.replay(lt);
    // With bubbles replayed BELOW it, the restored text is no longer the bubble the
    // next delta must extend (the live path drops the reference on `toolCall` for
    // the same reason). Without this, post-rebuild text would keep growing above
    // the sub-agent bubbles.
    if (textFirst && hasBubbles) {
      turn.clearAnswer();
      turn.clearThinking();
    }
    if (!textFirst) turn.appendLive(thinking, answer);
  }
  function refresh(msg: HostMessage): void {
    // Capture the reading position BEFORE the wipe: without it the rebuild lands at
    // the same pixel offset in a DIFFERENT transcript (see captureAnchor).
    const anchor = follow.captureAnchor();
    // …and the DISTANCE TO THE END, which no anchor covers: the wipe empties the box, the browser
    // clamps the offset to 0, and the rebuild grows a new end with nobody left to take it. A
    // run-end refresh arrives off the clock, so `pinToBottom` refuses every geometry that follows.
    // Read it HERE, while the old transcript is still on screen and the number is true.
    const wasAtEnd = follow.atEnd();
    // Sections survive the rebuild too (the ANCHOR below owns the scroll): folding
    // everything back on every run-end refresh is the same loss as on a switch.
    viewMemory.stash(clock.activeId());
    follow.wipeTranscript();
    // The reset drops the stale reference to any previously appended compaction bubble (already
    // wiped with the container) so a later auto-compaction shows a fresh one.
    turn.reset();
    document.body.classList.remove("no-workspace");
    if (homeShell.workspaceLocked({ workspaceReady: msg.workspaceReady })) {
      homeShell.renderWorkspaceShell();
    } else if (!clock.activeId()) {
      homeShell.renderEmptyShell();
    } else if (!renderMessages(msg.messages || [])) {
      homeShell.addWelcome();
    }
    // A refresh can land MID-RUN (a compaction, a ✂ cut, a new model): the turn
    // still streaming is not in the committed messages, so rebuilding from them
    // alone would drop the answer being written — and the deltas that follow
    // would start a NEW bubble mid-word. The host sends its live text along; put
    // it back before anything else touches the transcript.
    replayLive(msg);
    // …and the policies it streams under, for the same reason: the pill is rebuilt from
    // nothing, and the choice on screen is not what the run is enforcing.
    policy.applyRunPolicy(
      { streaming: !!msg.streaming, runMode: msg.runMode, runParallel: msg.runParallel },
      { reset: true },
    );
    // A refresh (e.g. after a ✂ cut) rebuilds the transcript: return the caret
    // to the prompt so the user can keep typing from the clean point.
    if (Array.isArray(msg.skills)) configPanel.renderSkills(msg.skills);
    // Open sections back, scroll NOT (the anchor below is authoritative there).
    viewMemory.restore(clock.activeId());
    // The content is settled: the END for whoever was at it, the ANCHOR for whoever had parked.
    // Off the clock is not a reason to refuse: this position belonged to the reader.
    follow.recoverPosition(wasAtEnd, () => follow.restoreAnchor(anchor));
    focusPrompt();
  }
  function switchView(msg: HostMessage): void {
    // Incremental tab switch WITHOUT reloading the page: the streaming state
    // (working bubble, buffers) survives, so returning to a session that is
    // still working relocks and keeps streaming.
    //
    // A STALER switch must not be applied: the host posts one per click and each
    // awaits a config build, so two clicks can resolve out of order. Applying the
    // older one last would show the tab you already left — with the config of the
    // current one.
    if (typeof msg.switchSeq === "number") {
      if (!clock.acceptSwitch(msg.switchSeq, undefined)) return;
    }
    clock.acceptSwitch(undefined, msg.configSeq);
    // The state is here: whatever was being opened is on screen now.
    gestures.hideVeil();
    applyView({
      // Passed through UNTOUCHED: an omitted list means "keep the one you have" (a
      // plain tab switch does not re-send it). Coercing it to `[]` — as this line
      // did — turned "unchanged" into "empty", and `[]` is TRUTHY: every tab click
      // wiped the list, and every tab then fell back to the generic "Session" name
      // because no id could be found. One coercion, two very visible symptoms.
      sessions: msg.sessions,
      openIds: msg.openIds || [],
      activeId: msg.activeId,
      messages: msg.messages || [],
      config: msg.config || {},
      workingIds: msg.workingIds || [],
    });
    replayLive(msg); // replay the in-flight thinking/answer
    // A compaction that was running when you left must come back too: the bubble
    // is DOM-only, so without this the session looks idle until it finishes.
    if (msg.compacting) turn.ensureCompaction();
    runChrome.setStreaming(!!msg.streaming);
    // …and the run we are now following has ITS OWN policies: a marker taken for the
    // previous session would be a lie about this one (see applyRunPolicy).
    policy.applyRunPolicy(
      { streaming: !!msg.streaming, runMode: msg.config?.runMode, runParallel: msg.config?.runParallel },
      { reset: true },
    );
    pending.render((msg.pending as PendingViewItem[]) || []);
    // Opening/switching a session always lands the caret in the prompt, so
    // the user can type immediately.
    focusPrompt();
  }
  return { applyView, replayLive, refresh, switchView };
}
