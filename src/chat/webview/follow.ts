import { BOTTOM_EPS, createScrollAnchors, type ScrollAnchor, type ScrollAnchors } from "./scroll-anchor";

/**
 * ══ MODULE BOUNDARY ══
 *
 * FOLLOWING THE LIVE EDGE — the switch, the enforcement, the geometry net.
 *
 * Lifted out of `view.ts` with the state it owns: the reader's DECLARATION (`autoScroll`), the
 * hold, the ledger of the two numbers that tell a hand from a reflow, the anchor across a rebuild,
 * and the observer that re-takes the end after every layout. Nothing here renders a message: the
 * box, the pill and the three questions the engine asks the panel (`busy`, `transcriptActions`,
 * `pulseLock`) arrive through the deps, so the rules can be read — and mutated — on their own.
 */
export interface FollowDeps {
  /** The transcript box (`#messages`): the scrollport, and the thing that grows. */
  box: HTMLElement;
  /** The Follow pill: the switch's only author. */
  pill: HTMLButtonElement;
  /** Is the session on screen working? A stopped session has no live edge to follow. */
  busy(): boolean;
  /** Write the pill's `aria-pressed` from the two facts it is about. */
  transcriptActions(): void;
  /** Re-phase a lock pulse on an edge (the pill lighting). */
  pulseLock(el: HTMLElement): void;
}

export interface Follow {
  /** The switch, read-only from outside: the pill and the report both read it. */
  following(): boolean;
  /** The switch's ONLY writer: ON off the clock is a no-op, never a state. */
  setFollow(on: boolean): void;
  /** A working edge: the grant on the way in, the lock on the way out, the park wiped. */
  syncToWork(busy: boolean): void;
  /** Take the end now, if the switch is on and the session works. */
  pinToBottom(): void;
  /** Put the box on its end unconditionally. */
  landOnEnd(): void;
  /** Is the box at its end right now? (a fractional offset counts as the end) */
  atEnd(): boolean;
  /** The ONE position rule: the end if that is where the reader was, `otherwise` if not. */
  recoverPosition(atEnd: boolean, otherwise?: () => void): void;
  /** Re-read the ledger: a restructure of OURS is not a hand. */
  syncLedger(): void;
  /** Drop every message and start a fresh transcript (a new context). */
  wipeTranscript(): void;
  /** A fresh context opens at its end: a paint, not a follow. */
  armPaintPin(): void;
  /** The layout is about to go away: read the position while it can still be read. */
  rememberGap(): void;
  /** The layout is back: was the reader at the end when it went away? */
  resumeFromHidden(): boolean;
  /** The reading position, before a rebuild destroys the nodes. */
  captureAnchor(): ScrollAnchor | null;
  /** Put the reading position back after that rebuild. */
  restoreAnchor(anchor: ScrollAnchor | null): void;
}

export function createFollow(deps: FollowDeps): Follow {
  const box = deps.box;
  const pill = deps.pill;

  // ── Following the live edge: ONE switch, and it exists only while the session WORKS ──
  //
  // A stopped session has no live edge, so the Follow has no meaning there: the pill is DISABLED and
  // dark whenever the session on screen is not working, and the working state is both its PERMISSION
  // and its GRANT — entering `working` lights it and takes the end, leaving it puts it out and locks
  // it. The reader never has to switch on the obvious, and can never be left holding a switch that
  // has nothing to move.
  //
  // WORKING, ON  — the end is where the box lives. It may leave only while a hand is HOLDING it (a
  //                press on the scrollbar or in the transcript, a finger on the glass): the release
  //                brings it back on the spot. Content arriving, a resize, a card that grows, a fold,
  //                a rebuild — all of it re-takes the end.
  // WORKING, OFF — the reader switched it off mid-run, so the box is parked until the run ends:
  //                nothing moves it — not a delta, not a resize, not a rebuild. The next run grants
  //                it again, because that is the moment the live edge means something again.
  //
  // Who flips it: the pill (while a run is live), and the places where the reader says what they are
  // looking at — a message typed about the run, a `⌘F` jump that parks it back. Only EDGES of
  // `working` are acted on, so a park chosen mid-run survives every status message the host sends.
  // No gesture and no position decides anything.
  //
  // The version this replaces deduced "the reader has moved" from a scroll offset, and a position has
  // a dozen authors we do not control: our own pin, an anchor restore, scroll anchoring when a card
  // above the viewport grows, the browser nudging a fractional offset. Every one of them looks like a
  // hand leaving — that is the race that kept eating the Follow, and the way to end it is to stop
  // playing: the reader declares, the code obeys.
  /**
   * The switch. It is only ever TRUE while the session works (see `setFollow`), and not observable
   * from outside: the first message (`init`) grants it outright — opening a session is a NEW CONTEXT
   * with no reader in place to keep — which is why a mutant that flips it SURVIVES and is baselined
   * instead of chased.
   */
  let autoScroll = true;
  /** A hand is ON the box, so it may move it. ONE flag for every kind of hold — a press on the bar, a
   * drag over a message, a finger on the glass — because they all end the same way: at the end. */
  let handHeld = false;

  /** The two numbers as we last knew them, and the ONLY way to tell a hand from a reflow: a hand moves
   * the offset and leaves the CEILING alone, while everything that lowers the offset without a hand
   * lowers the ceiling with it — a fold closing or an image removed (the content gets shorter), a
   * rebuild, and equally the box getting TALLER, which clamps the offset down just the same. Testing
   * the CONTENT height alone left that second case unanswerable: the box grew, the offset came down,
   * the height had not moved, and a reflow was read as a hand — the Follow going out under a reader
   * who had touched nothing. `lastOffset` is also moved by OUR writes, because they are not hands.
   */
  let lastOffset = box.scrollTop;
  let lastMax = box.scrollHeight - box.clientHeight;

  /** The distance to the end, read on the way OUT of the tab: hidden, the box has no layout
   * (`clientHeight` 0) and `gapFromEnd()` is arithmetic on nothing. `null` = nobody has left yet. */
  let gapWhenHidden: number | null = null;

  /** The ledger, re-read: OUR writes and OUR surgery are not hands, and both are only known to us.
   * A write has its own number (`landOnEnd`), but a RESTRUCTURE does not: moving a node — a diff is
   * rebuilt in place — removes content
   * ABOVE and inserts it BELOW, so the ceiling comes out unchanged while the browser lowers the offset
   * to keep the reader on his line. That is arithmetic's blind spot: "offset fell, ceiling did not" is
   * exactly what a hand looks like. Read back here, once, where we already paid for the layout (the
   * node we just built), and the event that follows arrives with nothing to prove. */
  function syncLedger(): void {
    lastOffset = box.scrollTop;
    lastMax = box.scrollHeight - box.clientHeight;
  }

  /** The reader's word about the run IN FLIGHT: `null` = they have not said anything, so the run
   * starting IS the answer. Wiped the instant the session stops working — a choice about a turn that
   * is over is not a choice, and carrying it into the next run would silently turn "no objection"
   * into "parked" for a run nobody has seen yet. */
  let followChoice: boolean | null = null;

  /** The pill, written in ONE place: the flag, the beat's phase lock and the attribute together, so a
   * lit pill with a dead animation (or a dark one still breathing) is not a state a call site can
   * produce. Idempotent, so any pass may call it — a pass that repeats the state writes nothing at
   * all, because the beat is locked on the EDGE that starts it and never re-seeked. */
  function setFollowState(lit: boolean): void {
    const wasLit = autoScroll;
    autoScroll = lit;
    if (lit && !wasLit) {
      // THE BEAT STARTS HERE, so the phase lock belongs to the SAME EDGE — and to nothing else:
      // the pill's `harny-pulse` begins the instant `deps.transcriptActions()` makes it
      // `aria-pressed`, and a CSS animation starts from zero unless it is told where in the shared
      // cycle it is.
      //
      // Not on every pass, which is what this used to do and why the Follow was the one thing in the
      // panel that drifted. `animation-delay` is not a start parameter: it is part of the timing, so
      // writing it on an animation that is ALREADY RUNNING does not re-phase it, it SEEKS it. Every
      // lock pass therefore added the time since the previous one to a beat that was already
      // counting — the pill ran its cycle faster than the Play key beside it and jumped at each pass,
      // while the key, the Working bar and the halos (locked once, when they are born) stayed in
      // step. "The value written is where the animation already is" is true only for the element
      // that is starting NOW, which on this pill is the light and nothing later.
      //
      // So the state is idempotent: a pass that finds it already lit does nothing at all, and a
      // park → re-follow is a real restart (a real edge), where the offset is recomputed and lands
      // in phase.
      deps.pulseLock(pill);
    } else if (!lit) {
      // Dark: the offset describes a cycle this pill is no longer in, and the next light recomputes it.
      pill.style.animationDelay = "";
      pill.style.removeProperty("--pulse-delay");
    }
    deps.transcriptActions();
  }

  /** The switch's ONE writer: the pill in the action row reads it, so a flip anywhere else would
   * leave the pill describing a state that is no longer true. Writing it also asks the one question
   * it cannot answer itself — is there an edge to follow? — so `ON` off the clock is not a state, it
   * is a no-op, and no caller can light a switch that has nothing to move. */
  function setFollow(on: boolean): void {
    const busy = deps.busy();
    // A choice about nothing is not a choice: off the clock the pill cannot be lit at all (permission),
    // so recording "off" here would disarm the grant of the run that has not started yet.
    followChoice = busy ? on : null;
    // An explicit flip decides the position, so the opening paint's allowance is spent: the switch is
    // the reader (or the grant) talking, and nothing is waiting for a layout to say where to land.
    paintPin = false;
    setFollowState(on && busy);
  }

  /** Nothing below calls `preventDefault`: these listeners OBSERVE a gesture the browser is already
   * performing, so they never need to be able to hold the scroll back. Named once, out of the
   * measured hunks, because a mutator inside them can only produce the option that means the same
   * thing — a mutant no test could ever kill, guarding a rule nobody needs. */
  const PASSIVE = { passive: true } as const;

  /** The distance between the box and the end, in px. Zero (or a fraction, or a negative from an
   * overscroll) means it IS at the end. Deliberately NOT clamped: clamped, "parked just above the end"
   * and "at the end" become indistinguishable. */
  function gapFromEnd(): number {
    return box.scrollHeight - box.scrollTop - box.clientHeight;
  }

  /** Take the end — but only while the switch is ON and there is an edge to take. Every caller goes
   * through here, and the guard lives INSIDE it, so a parked reader can never be moved by a call site
   * that forgot to ask, and a stopped session can never be dragged to an end it does not have. */
  function pinToBottom(): void {
    if (!autoScroll || !deps.busy()) return;
    landOnEnd();
  }

  /** The end, unconditionally — each caller has already asked who may take it: `pinToBottom`, a fresh
   * context's paint (`paintPin`), `endTurn` (whose clock stops on the next line) and, through
   * `recoverPosition`, every rebuild that owed a position back. */
  function landOnEnd(): void {
    const height = box.scrollHeight;
    const max = Math.max(0, height - box.clientHeight);
    box.scrollTop = max;
    // OUR write: it is not a hand, so the ledger starts here — read back, because the box clamps. The
    // height was measured once, above: measuring is the only thing a pin costs.
    lastOffset = box.scrollTop;
    lastMax = max;
  }

  /** THE position rule: the END belongs to whoever was AT it, and everyone else keeps the place they
   * chose. Four moments ask it — a turn closing, a tab coming back, a transcript rebuilt from history,
   * an idle box that grew — so none of them spells the `if` out on its own (a missing guard is how a
   * run-end rebuild dropped a reader at the top of the chat). `atEnd` is what the caller can witness:
   * the pill on the clock, the geometry off it. `otherwise` is the parked half; a HOLD outranks both. */
  function recoverPosition(atEnd: boolean, otherwise?: () => void): void {
    if (atEnd && !handHeld) landOnEnd();
    else otherwise?.();
  }

  /** The END is following, and nothing is asked about who brought the box there — a drag, the wheel, a
   * fold, a reflow. At the end there is nothing to park FROM and nothing to move, so the switch has
   * ONE fixed point instead of a latch that outlives the geometry: a reader who comes back to the end
   * has taken the refusal back, and the next delta follows again. Asked BEFORE the proof, because a
   * hand that ends AT the end is not a hand going back.
   *
   * Shared with the release, where no proof exists at all: a hold suppresses the EVENTS, never the
   * position, so a drag that ends on the end has to be answered here too — otherwise the bar dragged
   * to the bottom leaves a dark pill on a box that is already at the end. */
  function settle(handWentBack: boolean): void {
    if (gapFromEnd() <= BOTTOM_EPS) {
      // Only during a run: that is when there is a Follow to take back. Off the clock the switch is
      // inert anyway, and this would be a DOM pass for nothing.
      if (!autoScroll && deps.busy()) setFollow(true);
      return;
    }
    // Away from the end the reader asked to look back: the switch goes off and the box stays where the
    // hand left it, instead of being fought back to an end they just refused.
    if (handWentBack) return setFollow(false);
    pinToBottom(); // following: the end comes back. Parked: the guard inside refuses, and that is right.
  }

  /** Set by a session being OPENED, cleared by the first geometry delivery or scroll it gets: a fresh
   * context lands on its END, and that is a paint, not a follow — an idle session has no live edge to
   * follow and still has to open on its last message, because the alternative is opening it at
   * whatever offset the previous session happened to leave behind. It is a WIDTH OF ONE SETTLE and not
   * a mode: once the rebuilt bubbles have reported their height, the reader owns the position again
   * (any scroll of theirs withdraws it, and so does `setFollow`). */
  let paintPin = false;

  /** Armed by a WIPE, cleared by the first scroll or geometry delivery after it: the movement a
   * rebuild causes is the browser's — the clamp of the empty box, our own `landOnEnd` read back — and
   * never a hand, which cannot act inside the one task that wipes and rebuilds. */
  let rebuilt = false;

  /** Wipe and arm in one call: the flag is only ever true because a wipe just happened, so no site can
   * wipe without arming it, or arm it without wiping. */
  function wipeTranscript(): void {
    box.innerHTML = "";
    rebuilt = true;
  }

  // ── The switch, ENFORCED ──
  //
  // While it is ON the box cannot REST away from the end: a scroll that ends anywhere else is taken
  // back in the same event, before the paint. A HOLD is the one exception — a press on the content
  // dragging a selection — because that is not the reader leaving, and it is answered on release
  // rather than fought mid-flight.
  //
  // The reader IS the other one, but only when they can be PROVEN: the panel is not allowed to guess
  // "something went back, must have been a hand", because a reflow goes back too — a fold closing
  // above the viewport, an image removed, a rebuild — and that guess is what kept switching the Follow
  // off under a reader who had touched nothing. There are exactly two proofs: a wheel, which nothing
  // of ours can emit, and the arithmetic below, where a hand moves the offset and a reflow moves the
  // offset AND the CEILING — the room to fall, which shrinks both when the content gets shorter and
  // when the box gets taller.
  //
  // And the END is not a proof but a FIXED POINT: arriving there is following, whatever brought the
  // box — a drag, a wheel, a fold, a reflow. At the end there is nothing to park FROM and nothing to
  // move, so a park cannot outlive the geometry that justified it: the switch reads "at the end, or
  // the reader has not refused", and a refusal expires the moment they come back to the end.
  box.addEventListener(
    "wheel",
    (e) => {
      // A wheel is the one thing no code of ours can emit: a hand is on the transcript, and it is
      // going back. The sign decides, not the device — a mouse notch, two fingers and a trackball are
      // the same event, and trying to tell them apart is a guess we do not need to make.
      if (e.ctrlKey) return; // pinch-zoom, not a scroll
      if (e.deltaY < 0) setFollow(false);
    },
    PASSIVE,
  );
  box.addEventListener(
    "scroll",
    () => {
      // The rebuild's own movement, one delivery wide and never a hand (see `rebuilt`): the empty
      // box's clamp, or our own `landOnEnd` reported back.
      if (rebuilt) {
        rebuilt = false;
        if (box.scrollTop === 0 || box.scrollTop === lastOffset) {
          syncLedger();
          return;
        }
      }
      const offset = box.scrollTop;
      // A HAND went back: the offset fell. That alone is not enough, because the browser lowers it too
      // — a fold closing above the viewport, an image removed, a rebuild, and the box getting TALLER —
      // to keep the reader on the same line. Every one of those takes the CEILING down by the same
      // amount, and a hand never touches it: the ceiling is the content height MINUS the viewport, so
      // a shorter transcript and a taller window say the same thing. One comparison settles who did
      // it. Measured only when the offset fell, because measuring is the only thing a scroll costs.
      let back = lastOffset - offset > BOTTOM_EPS;
      if (back) {
        const max = box.scrollHeight - box.clientHeight;
        back = lastMax - max <= BOTTOM_EPS;
        lastMax = max;
      }
      lastOffset = offset;
      // Any OTHER scroll ends the opening paint's allowance: on an idle session we write nothing, so a
      // movement there is the reader's, and it is not to be yanked back later.
      paintPin = false;
      if (handHeld) return;
      settle(back);
    },
    PASSIVE,
  );

  /** The release brings the box back. The listener is on the WINDOW because a scrollbar drag that
   * ends outside the panel never reaches a listener on the box — and that is exactly the case where
   * the box would otherwise be left parked with the switch ON. */
  function releaseHand(): void {
    if (!handHeld) return;
    handHeld = false;
    settle(false); // the gesture was the HOLD, so there is no proof here — only the position
  }
  box.addEventListener(
    "pointerdown",
    () => {
      handHeld = true;
    },
    PASSIVE,
  );
  box.addEventListener(
    "touchstart",
    () => {
      handHeld = true;
    },
    PASSIVE,
  );
  box.addEventListener("touchend", releaseHand, PASSIVE);
  box.addEventListener("touchcancel", releaseHand, PASSIVE);
  window.addEventListener("pointerup", releaseHand, PASSIVE);
  window.addEventListener("pointercancel", releaseHand, PASSIVE);

  // ── The net: the end is a POSITION, not an event ──
  //
  // Pinning at every call site that MIGHT grow the transcript means every one of them has to
  // remember — a delta, a coalesced markdown paint, a fold, a rebuild, an image that decodes a
  // second later, a font that swaps, the panel getting narrower — and the one that forgets is
  // invisible.
  //
  // So nothing in the rendering code pins. We watch the GEOMETRY: the box and every bubble in it.
  // Anything that changes the height resizes one of them, and the notification arrives AFTER layout
  // and BEFORE paint — exactly when the end can be re-taken. The mutation observer is not a pin: it
  // only keeps the watch list current, and its first delivery subscribes everything at once — the
  // box included — so there is deliberately no separate initial call (the mutation run proved a line
  // nothing could tell apart from its absence). A parked reader is untouched either way: the guard
  // lives inside the pin.
  const geometry = new ResizeObserver(() => {
    if (handHeld) return; // a drag in progress: the release pins, pinning now would fight it
    rebuilt = false; // the rebuild has reported a height: any movement from here is read like the rest
    if (paintPin) {
      // The opening context has just been laid out, so this is where its end really is. It IS the
      // end: `pinToBottom` would only repeat the write, or refuse it for being off the clock.
      paintPin = false;
      landOnEnd();
      return;
    }
    if (deps.busy()) {
      pinToBottom();
      return;
    }
    // Off the clock `pinToBottom` refuses and the pill is disabled, so this is the only chance an idle
    // session gets: the end it was on, read from the LEDGER (a move we never heard is not a move), for
    // the paints that land after the opening — an image, a font, a markdown flush.
    recoverPosition(box.scrollTop === lastOffset && lastOffset >= lastMax - BOTTOM_EPS);
  });
  const watchedGeometry = new WeakSet<Element>();
  function watchGeometry(el: Element): void {
    if (watchedGeometry.has(el)) return;
    watchedGeometry.add(el);
    geometry.observe(el);
  }
  function watchTranscript(): void {
    watchGeometry(box);
    for (const child of Array.from(box.children)) watchGeometry(child);
  }
  new MutationObserver(watchTranscript).observe(box, { childList: true });

  /**
   * The working state is the Follow's permission AND its grant.
   *
   * Permission: off the clock there is no live edge, so `setFollow` refuses to light and `pinToBottom`
   * refuses to move. Grant: a run starting is "show me the live edge" — the reader acted on the run
   * itself, which is the one thing the switch means — so it lights itself and takes the end in the
   * same breath, and a run ending puts it out and locks it, because from that instant there is nothing
   * left to follow. In between, the reader owns it.
   *
   * AND IT IS DERIVED, not edged: lit = working AND the reader has not parked THIS run. An edge cache
   * was the fragile version of the same sentence — it remembered a transition instead of reading the
   * two facts it is about, so a pass that arrived while the panel's own flag was already false (a
   * `done` with the session still listed, a status that never carried the set) left the pill lit over
   * a run that was over: attached Follow, detached working. Reading the facts cannot do that, and the
   * park survives every status message of the run for free, because `followChoice === false` is a
   * sentence about the run in flight, not about a transition.
   */
  function syncToWork(busy: boolean): void {
    if (!busy) followChoice = null;
    const wasLit = autoScroll;
    setFollowState(busy && followChoice !== false);
    // The grant takes the end; a reader who was already following is left where the deliveries put
    // them, because a status message is not a reason to move somebody who is reading. It does NOT
    // spend the opening paint's allowance: if the box cannot be measured yet, that allowance is the
    // only thing that will land the reader on the last message once it can, and burning it here would
    // trade "on the living edge" for "at the top of a context I cannot measure".
    if (autoScroll && !wasLit) pinToBottom();
  }

  const anchors: ScrollAnchors = createScrollAnchors({ box, landOnEnd, syncLedger });

  // The two the panel asks instead of reaching for a number: the hidden-tab pair reads the gap on
  // the way OUT (while the layout still exists) and answers "at the end?" on the way back — the gap
  // itself is nobody else's business.
  const rememberGap = (): void => {
    gapWhenHidden = gapFromEnd();
  };
  const resumeFromHidden = (): boolean => {
    const wasAtEnd = gapWhenHidden !== null && gapWhenHidden <= BOTTOM_EPS;
    gapWhenHidden = null;
    return wasAtEnd;
  };
  const armPaintPin = (): void => {
    paintPin = true;
  };

  return {
    following: () => autoScroll,
    setFollow,
    syncToWork,
    pinToBottom,
    landOnEnd,
    atEnd: () => gapFromEnd() <= BOTTOM_EPS,
    recoverPosition,
    syncLedger,
    wipeTranscript,
    armPaintPin,
    rememberGap,
    resumeFromHidden,
    captureAnchor: () => anchors.capture(),
    restoreAnchor: (anchor) => anchors.restore(anchor),
  };
}
