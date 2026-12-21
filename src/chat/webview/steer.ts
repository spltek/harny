/**
 * THE INSERT HINT — Queue or Steer, and the modifier that chooses between them.
 *
 * The hint under the prompt is a pure INDICATOR (it has no click handler): it shows Steer while a
 * run is live AND Ctrl/Cmd is held, Queue otherwise. Releasing the key — or the run ending, or the
 * window going away — returns it to Queue; a sent message leaves it as it is. It replaced the
 * Queue/Steer pill that used to sit in the model row.
 *
 * It owns three things because they cannot be separated without lying:
 *
 *  · WHICH KEY (the macOS rule): the primary modifier is ⌘, with Ctrl accepted as an alias because
 *    the hint says "Ctrl/Cmd"; off macOS Meta is the Super/Windows key, so a bare tap of it must
 *    not light the pill and hijack the next message. Read lazily, so a test can stub the platform.
 *  · THE FLAG: whether the modifier is held right now — which is also the answer `mode()` gives the
 *    sender (Enter, the play key) to decide Queue vs Steer. One flag, one reader.
 *  · THE RECOVERY: a `keyup` is not guaranteed to arrive here. On macOS ⌘⇧4 / ⌘⇧5 (screenshot,
 *    screen recording) take Cmd's keyup for the system overlay, and the VS Code window is never
 *    deactivated, so `blur` does not fire either — leaving the pill on "Steer" until the next
 *    Ctrl/Cmd press (reported: "every now and then the steer state gets stuck"). It is not
 *    cosmetic: `mode()` reads the same flag, so the next plain ⏎ would have STEERED instead of
 *    queued.
 *
 * The recovery re-derives the state from any event that carries the truth, the way a browser
 * corrects a stuck key. Two rules keep it safe on EVERY platform:
 *   · it only ever CLEARS. Setting stays the business of a bare modifier keydown, so no mouse move,
 *     focus change or keystroke can light the pill on its own;
 *   · it asks the SAME provider the pill uses (`holdsSteerModifier`), so it can never disagree with
 *     what the hint shows — and off macOS, where Meta is the Super key, a tap of it still does
 *     nothing.
 *
 * `install()` is where the listeners go, and the ORDER matters: the capture `keydown` must be
 * registered so the correction lands before the key's own handler decides Queue vs Steer.
 */

export interface SteerDeps {
  /** `#insert-hint`: the line under the prompt, and the word inside it. */
  hint: HTMLElement;
  label: HTMLElement;
  /** The shared hover card (`setTip`): the sentence never lives in the view. */
  tip(el: HTMLElement, key: string): void;
  /** Is a run live on the session on screen? Only a live run has a choice to make. */
  working(): boolean;
  /** Is there a text selection? Then the modifier belongs to the COPY (⌘C / Ctrl+C), not to Steer:
   *  lighting the pill there reads as "your copy was taken as a command". */
  hasSelection(): boolean;
}

export interface Steer {
  /** The mode a new message will use right now. */
  mode(): "queue" | "steer";
  /** Paint the hint: word + the toned "Steer" pill + dim when idle. */
  render(): void;
  /** A gesture's event carries the modifier: hold it if it does (the play key, Enter). */
  holdIfModifier(e: KeyboardEvent | MouseEvent): void;
  /** Register the listeners (see the ordering note above). */
  install(win: Window, doc: Document): void;
}

export function createSteer(deps: SteerDeps): Steer {
  const { hint, label } = deps;
  let held = false;

  function mode(): "queue" | "steer" {
    return deps.working() && held ? "steer" : "queue";
  }

  function render(): void {
    const working = deps.working();
    const isSteer = working && held;
    hint.classList.toggle("is-steer", isSteer);
    // Idle has no meaningful choice: dim the line exactly like the old disabled pill.
    hint.classList.toggle("is-idle", !working);
    label.textContent = isSteer ? "Steer" : "Queue";
    // Three states, three catalog keys — the sentence never lives in the view, and the hint is a
    // pure INDICATOR, so the card is the only place it can explain itself.
    deps.tip(hint, isSteer ? "insert.steer" : working ? "insert.queueActive" : "insert.queue");
    // Switching Queue <-> Steer is a decision about the run in progress, but this function also
    // runs for the INDICATOR — and holding Ctrl/Cmd (⌘C, a copy!) switches the mode on every key
    // press. It must never move the viewport nor steal focus: it used to call `followAndFocus()`,
    // so a reader parked above the bottom was yanked to the last message and lost the selection
    // they were about to copy, on the very keystroke that was meant to copy it.
  }

  /** Release the indicator when the event's OWN modifier state says the key is not held. */
  function release(): void {
    if (!held) return;
    held = false;
    render();
  }

  /** Clear a stuck modifier using an event's own `metaKey`/`ctrlKey`. */
  function sync(e: Event): void {
    if (!held) return;
    if (holdsSteerModifier(e as MouseEvent)) return;
    release();
  }

  function holdIfModifier(e: KeyboardEvent | MouseEvent): void {
    held = held || holdsSteerModifier(e);
  }

  function install(win: Window, doc: Document): void {
    // Driven purely by Ctrl/Cmd: keyup may be missed when the window loses focus with the key
    // down, so blur releases it too.
    win.addEventListener("keydown", (e) => {
      if (!isSteerModifierKey(e)) return;
      if (deps.hasSelection()) return;
      held = true;
      render();
    });
    win.addEventListener("keyup", (e) => {
      if (!isSteerModifierKey(e)) return;
      held = false;
      render();
    });
    win.addEventListener("blur", () => {
      held = false;
      render();
    });
    // ── Stuck-modifier recovery ──
    // CAPTURE, and that is the whole point: the key's OWN handler decides with this flag (Enter
    // picks Queue vs Steer), so the correction has to happen BEFORE it. A bubble listener on
    // window runs after the textarea's handler — one event too late to matter.
    win.addEventListener("keydown", (e) => sync(e), { capture: true });
    // The mouse is the cheapest truth there is: coming back to the panel means moving or clicking,
    // and both carry the real modifier state. Passive — they never influence the event.
    win.addEventListener("mousemove", sync, { passive: true });
    win.addEventListener("mousedown", sync, { passive: true });
    // Back from another app: the keyup went there, so the state is UNKNOWABLE — start clean and
    // let the next key say otherwise. Companion of `blur`, which covers the way out.
    win.addEventListener("focus", release);
    doc.addEventListener("visibilitychange", () => {
      if (doc.hidden) release();
    });
  }

  return { mode, render, holdIfModifier, install };
}

/**
 * macOS-only gestures. Two things genuinely differ, and the rest of the UI is deliberately the
 * same on every OS:
 *
 *  · the PRIMARY modifier is ⌘ (Ctrl is accepted as an alias, because the hint says "Ctrl/Cmd");
 *  · Ctrl+click IS a secondary click, so the context menu would pop from a Ctrl+click over a
 *    control — that is the only reason that menu was ever suppressed.
 *
 * Read lazily (never at module scope), so a test can stub the platform per case.
 */
export function isMacPlatform(): boolean {
  const ua = typeof navigator === "undefined" ? "" : (navigator.userAgent ?? "");
  // `darwin` is what a bare JS runtime (jsdom, a headless harness) reports instead of
  // `Macintosh`; real Chromium in a webview always says Macintosh.
  return /Macintosh|Mac OS X|iPhone|iPad|darwin/i.test(ua);
}

/** Does this EVENT hold the modifier that forces Steer? Meta is the Windows/Super key off macOS,
 * so a bare tap of it must not light the pill and hijack the next message. */
export function holdsSteerModifier(e: KeyboardEvent | MouseEvent): boolean {
  return isMacPlatform() ? e.metaKey || e.ctrlKey : e.ctrlKey;
}

/** The same question for a bare modifier keydown (no other key involved yet). */
export function isSteerModifierKey(e: KeyboardEvent): boolean {
  return isMacPlatform() ? e.key === "Meta" || e.key === "Control" : e.key === "Control";
}
