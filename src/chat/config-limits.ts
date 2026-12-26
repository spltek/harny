import {
  clampAdoptedOutputTokens,
  clampContextWindow,
  clampOutputTokens,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_OUTPUT_TOKENS,
  usableContext,
} from "../core/config/context-window";
import type { SessionRuntime } from "./session-registry";

/** What the limits section of the config payload needs to know about the session's model. */
export interface LimitFacts {
  /** The CEILING of each token slider for a model: its own detected limit, else the fallback. */
  ceilingsFor(provider?: string, model?: string): { ctx: number; out: number };
  /** The window that governs the context math (bar, threshold and clamp read the same number). */
  budgetWindow(rt?: SessionRuntime): number;
  /** The output budget reserved inside that window. */
  budgetReserve(rt?: SessionRuntime): number;
}

export interface LimitInputs {
  /** The active session's runtime, when there is one. */
  rt?: SessionRuntime;
  /** The provider + model whose limits bound the sliders. */
  provider?: string;
  model?: string;
  /** The config file's `maxTokens`: the default the session override replaces. */
  maxTokens?: number;
  facts: LimitFacts;
}

export interface LimitsPayload {
  contextWindow: number;
  /** The part of the window the INPUT may use: `window − reserve` (the footer bar's base). */
  contextUsable: number;
  /** Upper bound of the context slider: the model's DETECTED window, else the global max. */
  maxContextWindow: number;
  outputTokens: number;
  /** Upper bound of the output slider: the model's DETECTED max output, else the global max. */
  maxOutputTokens: number;
}

/**
 * The token sliders' section of the config payload: the window, the usable part of it, the two
 * slider maxima and the output value the request will actually send.
 *
 * ONE place, because the TRACK the panel draws and the CLAMP the host applies must be the same
 * number; the displayed value may be SMALLER than the slider MIN (a provider's declared maxTokens
 * like 123 must be honoured) but never above the model's real max.
 */
export function limitsPayload({ rt, provider, model, maxTokens, facts }: LimitInputs): LimitsPayload {
  // The model's DETECTED limits become the SLIDER MAXIMA (so you can only DECREASE from them,
  // never ask for more than the model supports); when a limit is unknown the global ceiling
  // applies. ONE pair, from `ceilingsFor`: these same maxima come back through the setters as
  // their clamp, which is what makes a value the track can reach survive the round trip.
  const { ctx: ctxMax, out: outMax } = facts.ceilingsFor(provider, model);
  // The value the request will actually send: the session override when set, otherwise the
  // config/provider default. The UI must show THIS (not a bare 8 192) so the slider matches the
  // real max_tokens.
  const cfgOutputDefault = maxTokens ?? DEFAULT_OUTPUT_TOKENS;
  return {
    contextWindow: clampContextWindow(rt?.contextWindow ?? DEFAULT_CONTEXT_WINDOW, ctxMax),
    // Same window + reserve the auto-compaction threshold uses, so the bar and the trigger are
    // one number by construction.
    contextUsable: usableContext(facts.budgetWindow(rt), facts.budgetReserve(rt)),
    // The slider SCALE is the model's real max (no global cap): an identified model can go up to
    // its own limit, an unknown one uses the fallback.
    maxContextWindow: clampContextWindow(ctxMax, ctxMax),
    outputTokens: Math.min(clampAdoptedOutputTokens(rt?.outputTokens ?? cfgOutputDefault), outMax),
    // Same rule for the output scale: the model's real max, else the fallback.
    maxOutputTokens: clampOutputTokens(outMax, outMax),
  };
}
