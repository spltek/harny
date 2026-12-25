/**
 * THE PAGE'S OWN GESTURES — the furniture that belongs to the PAGE and not to a session: the veil
 * that says a switch is under way, the switch that turns the explanations on, and the counter that
 * gives the queued messages their ids.
 *
 * Three `let`s in `view.ts` for three things the page owns while it is alive. They are here because
 * the page is the only owner: no host message reads them back, no state push rewrites them, and
 * they are gone with the page (VS Code destroys it whenever the panel is hidden).
 */

/**
 * INTERACTIVE HELP — the panel's one teaching switch, on the Sessions line.
 *
 * OFF by default: every control that has an explanation explains itself (the card on hover and on
 * keyboard focus, the question-mark pointer on inert text) only once you ask for it. Someone who
 * already knows the panel should not have it changing shape under the pointer, and an explanation
 * nobody requested is noise on a surface this dense.
 *
 * The switch itself is the one element that always answers (`data-tip-always`), in both states: a
 * switch that also went mute would be a switch you cannot find your way back from.
 *
 * The state lives in the HOST's memory and nowhere else (see `interactiveHelp` in chat-view.ts):
 * not `setState`, not `settings.json`. VS Code destroys this page whenever the panel is hidden, so
 * a flag kept here would forget the answer on the next open; the host hands it back in `init`.
 * The process forgets it on window reload — the intended lifetime of a decision about this panel.
 */

/** A switch that never completes must not leave the veil up forever. */
export const SWITCH_VEIL_TIMEOUT_MS = 8000;

export interface PageGesturesDeps {
  /** The veil the page was built with: `null` is a page without one, which still switches. */
  veil: HTMLElement | null;
  /** The switch that turns the explanations on (a click here governs the PANEL, not a list). */
  helpToggle: HTMLButtonElement;
  /** The panel's own explanations, which the switch turns on and off. */
  setHelpEnabled(on: boolean): void;
  /** The host remembers the answer: it is not the page's to keep (see the file's note). */
  post(message: { type: "setInteractiveHelp"; on: boolean }): void;
}

export interface PageGestures {
  /**
   * Announce that a session is being opened/activated, on the transcript.
   *
   * A switch is NOT instant: the host rebuilds the config (`buildConfig`) and can be busy
   * finishing a turn before it posts the new state, and until it does the OLD transcript sits
   * there looking final — the click seems to have been ignored, which is exactly how a user ends
   * up clicking three more times. Naming the session is the other half: a wrong click is noticed
   * at once instead of after the fact.
   *
   * `name` is optional on purpose: a switch started by the host (a row, the manager, a branch) may
   * name a session the strip has not listed yet.
   */
  showVeil(name?: string): void;
  /** Take the veil down: the state it was waiting for has arrived (or never will). */
  hideVeil(): void;
  /** The switch's state, mirrored in `aria-pressed` for anyone not looking at the colour. */
  applyHelp(on: boolean): void;
  /** The id of a queued message this panel just sent (the host echoes it back). */
  nextPendingId(): string;
}

export function createPageGestures(deps: PageGesturesDeps): PageGestures {
  let veilTimer: ReturnType<typeof setTimeout> | undefined;
  let helpOn = false;
  let pendingSeq = 0;

  const veil = deps.veil;
  const label = veil?.querySelector<HTMLElement>(".switch-label");

  const gestures: PageGestures = {
    showVeil(name) {
      if (label) label.textContent = name ? `Opening “${name}”…` : "Opening session…";
      veil?.classList.add("visible");
      // The net is re-armed from THIS switch, never stacked on the one already up.
      clearTimeout(veilTimer);
      veilTimer = setTimeout(gestures.hideVeil, SWITCH_VEIL_TIMEOUT_MS);
    },
    hideVeil() {
      veil?.classList.remove("visible");
      // Cancelled, not left to fire: the switch the net was armed for is over.
      clearTimeout(veilTimer);
    },
    applyHelp(on) {
      helpOn = on;
      deps.helpToggle.setAttribute("aria-pressed", String(on));
      deps.setHelpEnabled(on);
    },
    nextPendingId: () => "c" + ++pendingSeq,
  };

  deps.helpToggle.addEventListener("click", (event) => {
    // The head collapses the session list on click: this switch governs the PANEL, not that list.
    event.stopPropagation();
    gestures.applyHelp(!helpOn);
    deps.post({ type: "setInteractiveHelp", on: helpOn });
  });

  return gestures;
}
