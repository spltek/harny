/**
 * THE PROMPT BOX ITSELF: its height, the text a swallowed gesture hands back, and focus.
 *
 * Height: the textarea grows with what it holds up to `MAX_INPUT_HEIGHT`, and past the cap it
 * SCROLLS instead. The cap must match `#user-input`'s `max-height` in view-html.ts — the CSS is
 * what stops the box pushing the transcript off screen, this is what stops the inline height
 * fighting it.
 *
 * Insert: the callers are the gestures that had to SWALLOW text to find out whether it named a
 * file — a path-like paste, a plain-text drop — and had to give it back when it did not.
 * `setRangeText` keeps the textarea's undo stack; the two `input` listeners are run by hand
 * because no event is dispatched, and resize + slash menu is all an `input` event would do anyway.
 */
export interface PromptBoxDeps {
  input: HTMLTextAreaElement;
  /** The slash menu re-reads the text after an insert, as it would on an `input` event. */
  slash: { update(): void };
}

export interface PromptBox {
  /** Fit the box to its content, and switch to scrolling past the cap. */
  resize(): void;
  /** Put text in at the caret, as if it had been typed there. */
  insert(text: string): void;
  /** Return keyboard focus to the prompt (after a run, a menu close, a session switch). */
  focus(): void;
}

const MAX_INPUT_HEIGHT = 240; // must match #user-input max-height in view-html.ts

export function createPromptBox(deps: PromptBoxDeps): PromptBox {
  const { input } = deps;

  function resize(): void {
    input.style.height = "auto";
    const next = Math.min(input.scrollHeight, MAX_INPUT_HEIGHT);
    input.style.height = next + "px";
    input.style.overflowY = next >= MAX_INPUT_HEIGHT ? "auto" : "hidden";
  }

  return {
    resize,
    insert(text) {
      if (text === "") return;
      const start = input.selectionStart ?? input.value.length;
      const end = input.selectionEnd ?? start;
      input.setRangeText(text, start, end, "end");
      resize();
      deps.slash.update();
      input.focus();
    },
    focus() {
      input.focus();
    },
  };
}
