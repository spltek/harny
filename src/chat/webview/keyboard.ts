/**
 * The panel's GLOBAL KEY MATRIX: the two chords the webview OWNS (⌘F opens find and brings you to
 * the field, ⌘C copies what the transcript has selected) and the two Esc rules — Esc closes the
 * TOP-MOST overlay only (LIFO, so nested modals close in the order they were opened) and, with
 * nothing over the transcript, Esc is Stop.
 *
 * Declared facade: it owns NOTHING but the ORDER of the overlay list. `find`, `clipboard` and
 * `slash` own their state; this module only knows which of them answers a keystroke, and which
 * surface is up over the transcript.
 */
import { isMacPlatform } from "./steer";
import type { Find } from "./find";
import type { Clipboard } from "./clipboard";
import type { SlashMenu } from "./slash-menu";

/** A surface that can be up OVER the transcript. */
export interface Overlay {
  visible(): boolean;
  /**
   * Absent when the surface closes ITSELF on Esc (its own component owns the chord). Such an entry
   * still counts as "something is up": Esc must never mean Stop while it is on screen.
   */
  close?: () => void;
}

export interface KeyboardDeps {
  /** Every surface that can be up over the transcript, in the order Esc must try them. */
  overlays: Overlay[];
  /** ⌘F: brings the reader TO the field (selecting what is there), never toggles the bar away. */
  find: Pick<Find, "focusOrOpen" | "isOpen" | "close">;
  /** ⌘C: the OS's own copy, owned, so a selection made in the transcript is what is copied. */
  clipboard: Pick<Clipboard, "ownsSelection" | "copyable" | "copyText" | "isMenuOpen" | "hideMenu">;
  /** The slash menu owns Esc while it is open (it closes the menu). */
  slash: Pick<SlashMenu, "visible">;
  /** The Stop button: its own `disabled` state says whether a run is live to abort. */
  abort: { button: HTMLButtonElement; post(): void };
  /** The window the three listeners are installed on — the panel's own, injected so a test can
   *  drive them without a second global. `capture` is the chord listener's phase. */
  onKeydown(handler: (e: KeyboardEvent) => void, capture?: boolean): void;
}

export interface Keyboard {
  /** True when ANY modal/overlay is up: Esc must close it, and must never abort the run. */
  isOverlayVisible(): boolean;
}

export function createKeyboard(deps: KeyboardDeps): Keyboard {
  const { overlays, find, clipboard, slash, abort, onKeydown } = deps;
  const isOverlayVisible = (): boolean => overlays.some((o) => o.visible());

  // ⌘F / Ctrl+F opens find; Esc closes it. The modifier is the host OS's, like every other one.
  onKeydown((e) => {
    const primary = isMacPlatform() ? e.metaKey : e.ctrlKey;
    if (primary && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "f") {
      e.preventDefault();
      // Also stop the event: our listener is in the CAPTURE phase on window, so this keeps the
      // chord away from any listener the host injects into the page. (When the host's keybinding
      // wins, the key never gets here and the `openFind` message does the job instead.)
      e.stopPropagation();
      e.stopImmediatePropagation();
      // Standard behaviour, owned by the engine: ⌘F brings you TO the field (selecting what is
      // there) and never toggles the bar away — Esc is the way out.
      find.focusOrOpen();
      return;
    }
    // ⌘C / Ctrl+C: the OS's own copy, OWNED. The native path copies the FOCUSED frame's
    // selection, which is the prompt's textarea as often as it is the transcript — and an empty
    // textarea copies nothing, so the clipboard silently kept the previous content (see
    // `lastSelectionRange`). Copying from here also means the selection is read at THIS
    // keystroke, every keystroke, so the same passage can be copied again and another one can
    // be copied next.
    if (primary && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "c") {
      const el = e.target instanceof Element ? e.target : null;
      // A control carrying its OWN selection (a prompt the user select-all'd) is the control's
      // copy: leave it to the browser, which is the only one that can see that selection.
      if (!clipboard.ownsSelection(el?.closest("input, textarea, [contenteditable='true']") ?? null)) {
        const { text, range } = clipboard.copyable(!isOverlayVisible());
        if (text) {
          e.preventDefault();
          // Same reason as ⌘F: the chord is ours, not the host's.
          e.stopPropagation();
          e.stopImmediatePropagation();
          void clipboard.copyText(text, range);
          return;
        }
      }
    }
    if (e.key === "Escape") {
      if (find.isOpen()) {
        // Esc closes find BEFORE it reaches Stop: searching is the more local context.
        e.preventDefault();
        e.stopPropagation();
        find.close();
        return;
      }
      if (clipboard.isMenuOpen()) {
        e.preventDefault();
        e.stopPropagation();
        clipboard.hideMenu();
      }
    }
  }, true);

  // GLOBAL Esc = Stop. The textarea is no longer disabled while working, but Esc
  // in a modal/overlay must still take precedence. Modals/overlays take
  // precedence: if one is open, Esc closes it (its own handler) and must NOT
  // abort the run.
  onKeydown((e) => {
    // Ignore stale handlers (a re-imported module in tests leaves its listener on
    // the shared window) and any detached button: only the live view acts.
    // The slash menu owns Esc while it is open (it closes the menu).
    if (e.key !== "Escape" || !abort.button.isConnected || abort.button.disabled || slash.visible()) return;
    // Do NOT hijack an Escape that is closing a native control (an open <select>,
    // a focused input/button): that is the user dismissing something, not Stop.
    const target = e.target as Partial<Element>;
    // `window` itself is a legitimate target (a key dispatched on the window, not on a node) and,
    // like a stray host listener, it has no `closest`: ask only when the target can answer. A
    // keydown always has a target, so the event's own `?.` is not a case — the method's is.
    if (target.closest?.("input, textarea, select, button, [contenteditable='true']")) return;
    if (isOverlayVisible()) return;
    e.preventDefault();
    abort.post();
  });

  // Esc closes the TOP-MOST overlay only (LIFO). ONE dispatcher instead of a listener per modal:
  // with nested modals open (e.g. All sessions → Compact) Esc must close the LAST one opened, not
  // whichever listener happens to fire first (which also left the inner modal open).
  //
  // Registered AFTER the Stop listener on purpose: it runs second, and closing the overlay first
  // would leave the guard above reading "nothing is up" and abort the run on the same keystroke.
  onKeydown((e) => {
    if (e.key !== "Escape") return;
    for (const o of overlays) {
      if (!o.close || !o.visible()) continue;
      e.preventDefault();
      o.close();
      return;
    }
  });

  return { isOverlayVisible };
}
