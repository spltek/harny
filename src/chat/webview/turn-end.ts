/**
 * A TURN IS OVER — the panel's own knowledge, and the strongest fact it will ever get — plus the
 * one gesture that puts the reader back on the live edge ("go live").
 *
 * `done`, `interrupted`, `denied` and `error` all mean the same thing about the session on screen:
 * it is not working any more. `sessionBusy()` ORs the panel's flag with the host's set, so a message
 * that ends the turn has to release BOTH — otherwise a set that outlived the run (`workingIds`
 * listing this session while our own flag was already false, which is exactly the state a panel
 * opened on a queued run is in) keeps `sessionBusy()` true: the Working bar disappears and the
 * Follow stays attached to nothing, with every locked control inert for a run that ended.
 *
 * `setStreaming` releases the id on its FALLING edge, which is not the same sentence: there is no
 * edge to fall when the flag was never true. Termination is not a transition to be observed — it is
 * a statement, so this release is unconditional.
 *
 * Lifted out of view.ts whole: it asked the panel for nothing but the Follow, the session clock,
 * the run's chrome and the prompt.
 */
import type { Follow } from "./follow";
import type { SessionClock } from "./session-clock";

export interface TurnEndDeps {
  follow: Pick<Follow, "following" | "setFollow" | "pinToBottom" | "recoverPosition">;
  /** The session clock: what `releaseActive` releases. */
  clock: Pick<SessionClock, "release">;
  /** The run's chrome — the panel's own flag "a run is live here". */
  chrome: { setStreaming(on: boolean): void };
  /** Return keyboard focus to the prompt. */
  focusPrompt(): void;
}

export interface TurnEnd {
  /** Back to the live edge and back into the prompt.
   *
   * Typing while the agent works (a queue, a steer), converting one into the other, cancelling one:
   * every one of those is the user talking ABOUT the run in progress. Each moves the pending footer
   * or the transcript — a place the reader is not looking at if they scrolled away — so the view
   * returns to following, and the caret returns where the next keystroke belongs. */
  goLive(): void;
  /** The session on screen is not working any more: repair the last paint, then release both halves. */
  endTurn(): void;
  /** "The session on screen is not working" — the ONE sentence the whole panel says in three places
   *  (a run ending, a terminal message, a status that drops the list), so it is written once.
   *  Deleting an id we do not have is not an error and not a case: the guard is for the type, not
   *  for a state. */
  releaseActive(): void;
}

export function createTurnEnd(deps: TurnEndDeps): TurnEnd {
  const { follow, clock, chrome, focusPrompt } = deps;

  function releaseActive(): void {
    clock.release();
  }

  function endTurn(): void {
    // THE LAST PAINT OF A TURN BELONGS TO THE TURN. Whatever the run wrote is in the DOM by now and
    // the browser has not laid it out yet: its geometry delivery arrives AFTER this handler returns,
    // when `setStreaming(false)` below has already put the Follow out — and `pinToBottom` refuses
    // off the clock, by design. So that delivery found a box that had grown and a guard that said
    // no: the one growth that belonged to the turn was the one growth nobody took, the box kept its
    // pixel offset while the ceiling rose, and the bar stopped halfway down its track. Only at the
    // end of a turn, only when the last paint was still owed — which is exactly the reported
    // "sometimes".
    //
    // Taking the end HERE costs ONE forced layout per turn (`landOnEnd` measures once; a pin always
    // does) and it is the last moment the question has an honest answer. A reader who parked is not
    // moved, and neither is one whose hand is ON the box: those are the net's own two refusals, and
    // the pin asked for here is the same question.
    follow.recoverPosition(follow.following());
    releaseActive();
    chrome.setStreaming(false);
  }

  function goLive(): void {
    // the reader just acted ON this run: the live edge is where they are looking
    follow.setFollow(true);
    follow.pinToBottom();
    focusPrompt();
  }

  return { goLive, endTurn, releaseActive };
}
