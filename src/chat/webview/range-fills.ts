/**
 * EVERY SLIDER'S ACCENT FILL — the one rule that applies to all of them.
 *
 * `--fill` is DERIVED state: anything can write `.value` (a config push, a bound derived from
 * another knob, a modal opening on a draft) and most of those writes fire no event at all. So there
 * is no per-slider wiring to forget and no call site to remember — one reconciliation repaints
 * whatever drifted, and it only touches the DOM when the value really changed.
 *
 * It listens in BUBBLE phase on purpose (no capture): this runs AFTER the panel's own handlers, so
 * a handler that re-bounds another slider (the compaction trigger driving the landing knob) has
 * already written the new value by the time we look. Painting ten sliders is a string compare each.
 *
 * …and it runs again after EVERY host message: the panel's own `message` listener is registered
 * earlier, so by the time this one runs the message has been applied. That matters because a
 * partial `config` push — what changing the model sends — writes the context slider's `.value`
 * straight from its own handler, never through `applyView`: the knob moved and the orange fill
 * stayed at the previous value (67% fill under a knob at 100%).
 */

/** The CSS value a slider's track is filled to. */
function fillOf(el: HTMLInputElement): string {
  // `Number("")` is 0, which is exactly the low bound a slider that declares none starts at — the
  // high one is the browser's own default, so that is the bound the guard is for.
  const min = Number(el.min);
  const max = el.max === "" ? 100 : Number(el.max);
  const span = max - min;
  const pct = span > 0 ? ((Number(el.value) - min) / span) * 100 : 0;
  return `${Math.max(0, Math.min(100, pct))}%`;
}

/** Repaint every slider whose fill drifted from its value — and only those. */
export function syncRangeFills(): void {
  for (const el of document.querySelectorAll<HTMLInputElement>('input[type="range"]')) {
    const next = fillOf(el);
    if (el.style.getPropertyValue("--fill") !== next) el.style.setProperty("--fill", next);
  }
}

/** What can move a slider: the three events the page fires, and the host's `message`. */
export const RANGE_FILL_EVENTS = ["input", "change", "click"] as const;

/** Wire the four listeners. Called ONCE, at load: the panel never re-wires a slider by hand. */
export function installRangeFills(): void {
  for (const type of RANGE_FILL_EVENTS) document.addEventListener(type, syncRangeFills);
  window.addEventListener("message", syncRangeFills);
}
