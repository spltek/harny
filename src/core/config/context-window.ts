/**
 * Context-window / output-token bounds shared by the host and the webview.
 *
 * Model: for an IDENTIFIED model the slider SCALE is the model's real maximum
 * (which may exceed the global fallback), and the VALUE defaults to that same
 * maximum. For an UNIDENTIFIED side the scale is the fallback and the value is
 * the default: `MAX_CONTEXT_WINDOW` for the window, and for the output the
 * WINDOW's own ceiling — `MAX_OUTPUT_TOKENS` only when the window is unknown too.
 * The two sides are independent: not knowing one says nothing about the other.
 */

// ── Context window ───────────────────────────────────────────────────────────
export const DEFAULT_CONTEXT_WINDOW = 128_000;
export const MIN_CONTEXT_WINDOW = 1_000;
/** FALLBACK ceiling when a model's context window is UNKNOWN. An identified
 * model uses its own (possibly higher) limit instead, so this is only the top of
 * the track for a model that said nothing: a DECLARATION ceiling, never a truth
 * about the model. It is the largest window we have met (subq-savant reports
 * 4 194 304) rounded UP to a round number, and the rounding is load-bearing — the
 * track's range must be a multiple of `CONTEXT_SLIDER_STEP` or `reachableStep`
 * degrades to a 1-token thumb (4 194 304 − 1 000 is not a multiple of 1 000;
 * 5 000 000 − 1 000 is 4 999 × 1 000). It is NOT the value: see
 * `DEFAULT_CONTEXT_WINDOW`, which stays where it is so an unknown model still
 * costs the session what a small one does. */
export const MAX_CONTEXT_WINDOW = 5_000_000;
/** Nominal slider step for the context window (see `reachableStep`). */
export const CONTEXT_SLIDER_STEP = 1_000;

/**
 * Clamp/round a value into `[MIN, max]`; invalid -> default. `max` is the
 * EFFECTIVE ceiling (the model's own limit when known, else the global
 * fallback) and is NOT additionally capped by the global value.
 */
export function clampContextWindow(v: number, max: number = MAX_CONTEXT_WINDOW): number {
  const hi = Math.max(MIN_CONTEXT_WINDOW, Math.round(max));
  if (!Number.isFinite(v)) return Math.min(hi, DEFAULT_CONTEXT_WINDOW);
  return Math.min(hi, Math.max(MIN_CONTEXT_WINDOW, Math.round(v)));
}

/**
 * Tokens the INPUT may occupy for a request to still be accepted.
 *
 * The provider counts `input + max_tokens` against the context window, so the
 * input alone can never use the whole window: the room reserved for the
 * response (the `max_tokens` actually sent) is subtracted here. Measuring the
 * fill against the RAW window is what made Harny's bar read 66% while the
 * provider was already refusing the request at 63% (1M window, 384k output).
 */
export function usableContext(window: number, reserve: number): number {
  const w = Math.max(0, Math.round(window));
  const r = Math.max(0, Math.round(reserve));
  return Math.max(1, w - r);
}

/**
 * Safety margin subtracted when clamping the output budget to the room left.
 * It absorbs what the measured input does not yet include: the messages
 * appended after the last reported usage (the footer counter lags by exactly
 * those) plus provider/estimator drift. Never subtracted from the declared
 * budget (that one is exact); it only makes the CLAMP more conservative.
 */
export const REQUEST_SAFETY_MARGIN = 8_192;

/**
 * The margin as a SHARE of the window, so it scales down on small models instead
 * of swallowing them: a fixed 8192 is 8% of a 100k model but 100% of an 8k one.
 * The clamp uses `min(REQUEST_SAFETY_MARGIN, window × this)`.
 */
export const REQUEST_SAFETY_MARGIN_SHARE = 0.05;

/**
 * A step that makes `max` REACHABLE: the nominal step when it divides the range
 * (nice snapping), otherwise 1. A step that does not divide made the thumb stop
 * just short of a model's detected maximum (e.g. max 7 963 with step 256).
 * Shared with the host, which sends the same steps for the alert's sliders.
 */
export function reachableStep(min: number, max: number, nominal: number): number {
  const span = max - min;
  return span > 0 && span % nominal === 0 ? nominal : 1;
}

/**
 * Coerce a JSON message value to a number (NaN/undefined -> default).
 *
 * `max` is the ceiling the PANEL drew its track with — the model's own detected limit, else the
 * global fallback. The caller must pass the same number the slider was scaled with: clamping a
 * reachable value with a smaller ceiling answers something the track cannot show, and the setting
 * looks like it snapped back on its own (see `ChatViewProvider.ceilingsFor`).
 */
export function toContextWindow(v: unknown, max: number = MAX_CONTEXT_WINDOW): number {
  return clampContextWindow(typeof v === "number" ? v : Number(v), max);
}

/**
 * Clamp an ADOPTED (model-reported) value. Neither the slider MINIMUM nor the
 * global ceiling applies: a small model keeps its real (small) context and a
 * large model keeps its real (large) context — the scale follows the model.
 */
export function clampAdoptedContextWindow(v: number): number {
  if (!Number.isFinite(v) || v <= 0) return DEFAULT_CONTEXT_WINDOW;
  return Math.round(v);
}

// ── Output tokens (max tokens per response) ──────────────────────────────────
/** Default max output tokens per response (the value for an unknown model).
 *
 * 16 384 and not 8 192: the old default was a 2023 answering budget, and it is also the RESERVE
 * subtracted from the window for every session that has not set its own — 8k of a 128k window
 * reads as a rounding error, but on a 32k model it left a quarter of the context unavailable for
 * no reason the reader could see. It stays a "safe" number rather than a generous one: a model
 * with a known limit still adopts ITS limit, and `clampOutputTokens` never lets this default
 * exceed the ceiling it is given. `DEFAULT_CONFIG.maxTokens` carries the same value (they are the
 * same promise reached from two directions), so change both or the panel and the request disagree. */
export const DEFAULT_OUTPUT_TOKENS = 16_384;
export const MIN_OUTPUT_TOKENS = 8;
/** FALLBACK ceiling when a model's max output is UNKNOWN. An identified model
 * uses its own (possibly higher) limit instead. The same number as
 * `MAX_CONTEXT_WINDOW`, for the same reason and from the same observation: the
 * biggest output any model has reported (subq-savant: 4 194 304 — a figure that is
 * almost certainly its context length repeated by models.dev, which is exactly why
 * the VALUE stays `DEFAULT_OUTPUT_TOKENS`). Since a reply cannot be longer than
 * the context that has to hold it, the top of the OUTPUT track is really the
 * WINDOW's ceiling: this number is that top only when the window is unknown too,
 * and `ceilingsFor` prefers the window whenever it is known. This is what the
 * reader may DECLARE in the "Model limits unknown" form; it is not a claim about
 * the model, and nothing is adopted from it. */
export const MAX_OUTPUT_TOKENS = 5_000_000;
/** Nominal slider step for the output budget: 8 (not 256) because MIN is 8, so
 * the RANGE must stay a multiple of the step or the thumb could never REACH the
 * ceiling. 8 divides 5 000 000 − 8 exactly (624 999), and still snaps every real
 * model maximum (16 384, 32 768, 131 072…) to itself. */
export const OUTPUT_SLIDER_STEP = 8;

/**
 * Clamp/round a value into `[MIN, max]`; invalid -> default. `max` is the
 * EFFECTIVE ceiling (the model's own limit when known, else the window's — which
 * is this fallback only when the window is unknown too) and is NOT additionally
 * capped by the global value.
 */
export function clampOutputTokens(v: number, max: number = MAX_OUTPUT_TOKENS): number {
  const hi = Math.max(MIN_OUTPUT_TOKENS, Math.round(max));
  if (!Number.isFinite(v)) return Math.min(hi, DEFAULT_OUTPUT_TOKENS);
  return Math.min(hi, Math.max(MIN_OUTPUT_TOKENS, Math.round(v)));
}

/**
 * Coerce a JSON message value to a number (NaN/undefined -> default). `max` is the ceiling the
 * slider was scaled with (the model's own limit for output tokens, else the fallback) — the one
 * the panel's track reaches, so a value the user could pick is never answered with a smaller one.
 */
export function toOutputTokens(v: unknown, max: number = MAX_OUTPUT_TOKENS): number {
  return clampOutputTokens(typeof v === "number" ? v : Number(v), max);
}

/**
 * Clamp an ADOPTED (model-reported) max output. Neither the slider MINIMUM nor
 * the global ceiling applies: the scale follows the model's real limit.
 */
export function clampAdoptedOutputTokens(v: number): number {
  if (!Number.isFinite(v) || v <= 0) return DEFAULT_OUTPUT_TOKENS;
  return Math.round(v);
}
