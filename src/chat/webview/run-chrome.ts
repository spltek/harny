/**
 * THE PANEL'S OWN CLOCK FOR "A RUN IS LIVE", and the ONE beat every pulsing surface shares.
 *
 * Two things that look unrelated live in one file because they are the same fact seen twice: while a
 * session works, the panel FREEZES what a switch would break (`setStreaming` walks every surface the
 * lock table cannot own) and BEATS (`harny-pulse`, one clock for the whole page). A run that starts
 * without the beat, or a beat that starts without the locks, is the bug this module exists to make
 * impossible to write.
 *
 * While the active session's LLM works (streaming OR compaction) everything below the transcript is
 * disabled except Stop; the sessions list / tabs stay usable so you can open or switch to another
 * session and work in parallel.
 */

/** Everything the run chrome touches that it does not own: the widgets it disables, the cards it
 * dims, and the two sentences the panel says about a run ("this session works" / "it does not"). */
export interface RunChromeDeps {
  els: {
    sendBtn: HTMLButtonElement;
    abortBtn: HTMLButtonElement;
    attachBtn: HTMLButtonElement;
    inputEl: HTMLTextAreaElement;
  };
  /** The session on screen, if any: the prompt and the `+` button follow it (not the run), so they
   * are enabled for a session that exists even while it works. */
  activeSession: () => string | undefined;
  /** "The session on screen is not working": the one release the falling edge and every terminal
   * message share (see view.ts). */
  releaseActive: () => void;
  /** One choke point for the locks that follow "this session streams". */
  applyWorkingLock: () => void;
  /** The rows and tabs read the same set and are re-patched from the same release. */
  applyWorkingRows: () => void;
  /** The MCP switches dim the moment a run starts: the guard made VISIBLE, not just enforced. */
  refreshMcpSwitches: (busy: boolean) => void;
  /** Put the Working bar up if it is not up yet: a run the panel did not send itself (a queued
   * message the host dispatched, a session switched to while it works) has no other progress
   * indicator. */
  ensureWorking: () => void;
  policy: {
    onRunStart: () => void;
    menuOpen: () => boolean;
    closeMenu: () => void;
    onRunEnd: () => void;
    refreshHints: () => void;
  };
  steer: { render: () => void };
  guardrails: { syncEnabled: (busy: boolean) => void };
}

// THE ONE CLOCK. `harny-pulse` (1.2s, view.css) is the panel's only beat, and `pulseClockStart` is
// the single reference every pulsing surface measures itself against. It is an ORIGIN, not a
// per-run start, and it is `const` so that no edge can move it.
//
// An origin is only worth anything if it can be READ AGAIN, and that is the whole difference
// between the two levers that exist for putting an animation in phase:
//   · `animation-delay` is RELATIVE — a style WRITE, so it is free (no read, no forced recalc), and
//     it places an animation correctly at the one moment it is created. It cannot fix anything
//     later: the value that would put a surface back on the beat depends on when it started.
//   · `Animation.startTime` is ABSOLUTE — where the animation sits on the document timeline, which
//     is the clock the browser is already running. Pointing it at the origin puts a surface in
//     phase BY CONSTRUCTION whatever it was doing before, and pointing it there twice changes
//     nothing.
//
// Reading the absolute lever is what costs: `getAnimations()` updates style, and this panel renders
// streaming deltas, so a read per pulsing surface would be a forced recalc per bubble. So the
// cheap lever is used where the cheap lever is enough and the expensive one is used ONCE, on the
// turn start: `rebasePulse` adopts every surface on the page onto the origin and clears the
// relative offsets behind it, so nothing is ever shifted twice. There is no timer, no animation
// frame loop and no observer anywhere in this: while the panel pulses, this code does NOTHING —
// the compositor runs the beat — and a turn start costs exactly one style read.
//
// Re-dating the clock at each turn (what this used to do) needed every surface ALREADY pulsing to
// be found and re-seeked in the same tick by a selector string — a memory, not a rule — and the
// seek itself was a visible jump for everything that did not need moving.
const PULSE_MS = 1200; // must match harny-pulse (1.2s) — the panel has ONE beat, see view.css
const pulseClockStart = performance.now();

/** ADOPT every pulsing surface onto the absolute clock — the attach, and the heal.
 *
 * The search is `document.getAnimations()` and not a selector: the engine already knows every
 * animation it is running, so a surface nobody remembered to list is still found, and one that
 * restarted (a bubble that settled and streamed again, a class toggled twice inside one style
 * update, an animation the engine started a frame late) is put back rather than left behind.
 *
 * The relative offsets written at birth are CLEARED here, per target, because a delay on top of an
 * anchor would shift the beat it was just pinned to — the fix turning into a second desync. After
 * this sweep the page is on the absolute lever only, and re-running it changes nothing. */
export function rebasePulse(): void {
  if (typeof document.getAnimations !== "function") return;
  for (const anim of document.getAnimations()) {
    if ((anim as CSSAnimation).animationName !== "harny-pulse") continue;
    const target = (anim.effect as KeyframeEffect | null)?.target;
    if (target instanceof HTMLElement) {
      target.style.animationDelay = "";
      target.style.removeProperty("--pulse-delay");
    }
    anim.startTime = pulseClockStart;
  }
}

export function phaseLockPulse(el: HTMLElement): void {
  const elapsed = (performance.now() - pulseClockStart) % PULSE_MS;
  // Write-only, so it stays free: the OPACITY pulses (`.working`, the play key) animate the element
  // itself and take the inline delay; the streaming HALO beats on the element's `::after`, and a
  // pseudo-element cannot be given an inline style — so the same offset travels as a custom
  // property the pseudo inherits (`animation-delay: var(--pulse-delay)` in view.css). Without this,
  // every working area would drift out of phase with the button by up to a full cycle. Both go
  // away at the next `rebasePulse`, which anchors instead of shifting.
  el.style.animationDelay = "-" + elapsed + "ms";
  el.style.setProperty("--pulse-delay", "-" + elapsed + "ms");
}

export function createRunChrome(deps: RunChromeDeps) {
  const { els, policy, steer, guardrails } = deps;
  let live = false;

  /** Is a run live on the session on screen? The flag is the panel's; `sessionBusy` ORs it with
   * the host's working set. */
  function isActive(): boolean {
    return live;
  }

  /** The panel's own clock for "a run is live". The Follow is NOT granted here: `syncFollowToWork`
   * owns that (via applyLocks, which this calls), because the working state has two sources — this
   * flag and the host's `workingIds` — and a grant per call site is exactly the class of bug the
   * switch exists to delete. */
  function setStreaming(active: boolean): void {
    const rising = active && !live;
    const falling = !active && live;
    live = active;
    // THE TURN ENDED, so the active session cannot still be in the working set — and this is not
    // bookkeeping: `workingIds` is what every control in the panel is locked on (see LOCKS /
    // sessionBusy). A terminal message — `done`, `interrupted`, `denied`, `error` — may arrive BEFORE
    // the host's `status`, which is the post that normally brings the released set: between the two
    // the panel knew the stream had stopped while the set still listed this session, so every control
    // stayed inert with the Working bar already gone, until some other message happened to arrive.
    // The set is the host's, but the one fact this transition proves is that the ACTIVE session is not
    // working: drop it here, so the lock cannot outlive the turn it belongs to. Other sessions are
    // left exactly as the host last said — a coarse "unlock everything" would let the user close a
    // session that is still running in the background. Beware: only a TRANSITION releases. The first
    // paint answers `setStreaming(false)` with a set that legitimately lists this session, because a
    // run was already in flight (a send preamble) when the panel was built.
    if (falling) deps.releaseActive();
    // ONE choke point for the locks that follow "this session streams": the optimistic send path
    // (clicking Play) never passes through a `status` message, so calling the lock at that message
    // only left the models gear clickable for a run started from this panel.
    deps.applyWorkingLock();
    // The rows and tabs read the same set (a working session cannot be closed or deleted): they are
    // re-patched from the same release, so no surface is left showing the turn that just ended.
    if (falling) deps.applyWorkingRows();
    // The MCP switches dim the moment a run starts (a mid-run toggle only lands on the next
    // turn) and come back when it stops: the guard is now VISIBLE, not just enforced.
    deps.refreshMcpSwitches(active);
    if (rising) {
      policy.onRunStart();
      // Nothing grants the Follow HERE any more: the grant belongs to `syncFollowToWork`, which sees
      // the working state itself (this flag is only one of the two it reads, the other being the
      // host's `workingIds`) and acts on its EDGES. One owner for "a run is live, so the Follow is
      // on", instead of a grant per call site — the class of bug this rule exists to delete.
    }
    els.sendBtn.classList.toggle("blinking", active);
    // The play key joins the ONE beat here, on this edge: its class above starts the animation, and
    // `phaseLockPulse` places it — a delay is right at birth, and free, because writing a style is
    // not reading one.
    if (rising) phaseLockPulse(els.sendBtn);
    // The prompt STAYS usable while working: Enter queues, Ctrl/Cmd+Enter steers.
    els.sendBtn.disabled = !deps.activeSession();
    els.abortBtn.disabled = !active;
    els.attachBtn.disabled = !deps.activeSession();
    els.inputEl.placeholder = active
      ? "Enter to send · Ctrl/Cmd = Steer · Esc to stop"
      : "Ask Harny... (Enter to send, Esc to abort)";
    steer.render();
    // A run that starts WITHOUT the optimistic send path must still show the working bar.
    if (active) deps.ensureWorking();
    // Every `disabled` that follows "this session runs" belongs to the LOCK TABLE now (applyLocks,
    // called at the top of this function): keeping a copy here is how the same bug landed four times.
    // What stays here is what the table cannot own — the compound Loop Guard state, which also
    // depends on the LEVEL, not just on the run.
    guardrails.syncEnabled(active);
    els.inputEl.disabled = false;
    // Mode and Parallel change policy, not request size: Parallel is decided once per run and a
    // run that ORCHESTRATES keeps its mode to its last tool result, so with Parallel ON the mode
    // is locked exactly like the request parameters — offering a switch would promise something
    // that does not happen. With Parallel OFF the switch DOES happen, at the next turn boundary
    // (see Agent.turnMode), so the mode stays free and the pill says where the click will land
    // (see refreshPolicyHints). Neither is ever locked SILENTLY: the tooltip names the policy the
    // run is using and says when a change would land. A dropdown left open is closed, so the
    // label on screen is never the one that already went out.
    if (active && policy.menuOpen()) policy.closeMenu();
    // The run is over: what the panel holds is this session's policy again.
    if (!active) policy.onRunEnd();
    policy.refreshHints();
    // The ACTION key of every bubble pill follows the same lock. The copy key beside it
    // deliberately does NOT: it changes nothing, and a run is exactly when you want the reply
    // on the clipboard.
    for (const b of document.querySelectorAll<HTMLButtonElement>(".branch-at, .truncate-at")) {
      b.disabled = active;
    }
    // ONE SWEEP, LAST — after every surface this turn start has created or toggled (the play key, the
    // working bar, the locks, the pill) is in the DOM. It is the single style READ the beat costs,
    // per turn: it adopts them all onto the absolute clock and drops the offsets they were born with
    // (a delay on top of an anchor would shift the beat it was just pinned to), and it picks up
    // anything that restarted unnoticed since the last turn — a bubble that settled and streamed
    // again, a class toggled twice inside one style update, a surface the stylesheet alone added.
    // Nothing per frame, nothing on a delta, and nothing at all while the panel pulses.
    if (rising) rebasePulse();
  }

  return { isActive, setStreaming };
}
