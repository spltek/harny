// ── The prompt's event wiring: every gesture the box answers to ──
//
// The box is where every gesture lands: a paste that may be a path, a plain-text drop, a keystroke
// that resizes it in TWO ways (the height and the slash menu), a resize of the panel, a tab coming
// back, Enter and Esc. They are wired here, in one place, because the ORDER is a contract — the
// paste and the drop before the `input` listeners, the coalesced measure before the visibility
// catch-up — and spreading it over the view is how that gets lost.

import type { Attachments } from "./attachments";
import type { Follow } from "./follow";
import type { Keyboard } from "./keyboard";
import type { LiveTurn } from "./live-turn";
import type { SlashMenu } from "./slash-menu";
import type { Steer } from "./steer";
import type { Send } from "./send";
import type { SubAgentBubbles } from "./subagent-bubbles";
import { rafThrottle } from "./raf-throttle";

export interface PromptEventsDeps {
  /** The box itself: the listener target for everything but the window/document ones. */
  input: HTMLTextAreaElement;
  /** The two gestures that may SWALLOW a path-like payload (and hand it back when refused). */
  attach: Pick<Attachments, "handlePaste" | "installDragAndDrop">;
  /** Re-measure the box: one height read per frame, coalesced (see below). */
  resize: () => void;
  /** The slash menu: re-read the predicate on a keystroke, and claim the keys it owns. */
  slash: Pick<SlashMenu, "update" | "handleKey">;
  /** Enter: the momentary modifier hold, then the send. */
  typing: { steer: Pick<Steer, "holdIfModifier">; send: Pick<Send, "press"> };
  /** Esc must never abort the run while a modal/overlay is up. */
  keyboard: Pick<Keyboard, "isOverlayVisible">;
  /** The Stop button IS the live-run flag: Esc stops only what can be stopped. */
  abort: { button: HTMLButtonElement; post(): void };
  /** What a hidden tab owes its reader when it comes back. */
  hidden: {
    turn: Pick<LiveTurn, "flush">;
    subAgents: Pick<SubAgentBubbles, "flush">;
    messages: HTMLElement;
    follow: Pick<Follow, "rememberGap" | "resumeFromHidden" | "recoverPosition" | "syncLedger">;
  };
}

export interface PromptEvents {
  /** Register the listeners. */
  install(win: Window, doc: Document): void;
}

export function createPromptEvents(deps: PromptEventsDeps): PromptEvents {
  const { input, attach, resize, slash, typing, keyboard, abort, hidden } = deps;

  function install(win: Window, doc: Document): void {
    input.addEventListener("paste", (e) => {
      void attach.handlePaste(e);
    });
    attach.installDragAndDrop();
    input.addEventListener("input", resize);
    input.addEventListener("input", () => slash.update());
    // Recompute the height when the input's width changes (panel/window resize),
    // because line wrapping depends on width. Guarded ResizeObserver avoids loops.
    // Both paths are COALESCED to one measure per frame: `resize` reads
    // `scrollHeight` (a forced layout of the whole transcript), and a resize gesture
    // fires these handlers dozens of times per second — one gesture could force
    // hundreds of layouts back to back.
    const resizeSoon = rafThrottle(resize);
    if (typeof ResizeObserver !== "undefined") {
      new ResizeObserver(resizeSoon).observe(input);
    }
    win.addEventListener("resize", resizeSoon);
    // Frames AND timers are throttled while the webview is hidden or occluded: when
    // it comes back (or the resize ends) the buffered stream must show at once
    // instead of waiting for a frame that may not come.
    doc.addEventListener("visibilitychange", () => {
      if (doc.visibilityState !== "visible") {
        // Read the position BEFORE the layout goes away (see `rememberGap`).
        hidden.follow.rememberGap();
        return;
      }
      hidden.turn.flush();
      for (const bubble of Array.from(hidden.messages.querySelectorAll(".msg.tool.subagent"))) {
        hidden.subAgents.flush(bubble);
      }
      // Everything that landed while the tab was away — the flush just above, the tool bubbles the
      // run kept appending, the stop line of an interrupt — grew a transcript no pin could follow,
      // because the box was collapsed. And if the run ENDED meanwhile the clock is stopped, so
      // `pinToBottom` refuses from here on: the turn's last block was left BELOW the fold, which is
      // what a reader coming back from another tab saw. A reader who was AT the end when the tab
      // went away finds the end again; one who had parked stays on their own line (the same
      // permission every other pin asks for, answered from the geometry read BEFORE the layout went
      // away).
      const wasAtEnd = hidden.follow.resumeFromHidden();
      // The restore also moves the offset under the browser's hand: the ledger takes it where the
      // reader was not at the end, so the scroll event that follows is not read as a reader going
      // back.
      hidden.follow.recoverPosition(wasAtEnd, hidden.follow.syncLedger);
    });
    input.addEventListener("keydown", (e) => {
      // The slash menu captures navigation/selection keys while it is open.
      if (slash.handleKey(e)) return;
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        // The OS's own modifier is a momentary override to Steer; otherwise the toggle decides.
        typing.steer.holdIfModifier(e);
        typing.send.press();
      }
      if (e.key === "Escape") {
        // An open modal/overlay owns Esc (the LIFO dispatcher closes the top-most
        // one); it must NOT also stop the run. When no overlay is open, Esc in the
        // prompt is the Stop shortcut.
        if (keyboard.isOverlayVisible()) return;
        if (!abort.button.disabled) abort.post();
      }
    });
  }

  return { install };
}
