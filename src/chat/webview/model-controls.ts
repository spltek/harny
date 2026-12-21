import type { ConfigState } from "./state";
import { formatContext } from "./model-state";
import {
  clampContextWindow,
  clampOutputTokens,
  CONTEXT_SLIDER_STEP,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_OUTPUT_TOKENS,
  MAX_CONTEXT_WINDOW,
  MAX_OUTPUT_TOKENS,
  MIN_CONTEXT_WINDOW,
  MIN_OUTPUT_TOKENS,
  OUTPUT_SLIDER_STEP,
  reachableStep,
} from "../../core/config/context-window";
import { clampTemperature, clampTopP, TEMPERATURE_MAX, TEMPERATURE_MIN, TEMPERATURE_STEP } from "../temperature";
import { createNumberField, type NumberBounds } from "./num-field";
import { rafThrottle } from "./raf-throttle";
import type { Vars } from "../../i18n";

/**
 * The request-envelope controls: the context-window and output-token sliders, the three sampling
 * steppers (temperature/top-P, presence, frequency) and the footer metrics that report the
 * window they are holding.
 *
 * Every one of these has the same shape: the model decides the CAP (a detected window is smaller
 * than the global ceiling), the provider decides the value, and typing the number is the same
 * decision as dragging it. The module owns the widgets, the "what is the current max" state and
 * the message it posts; the panel owns where they sit and when they lock.
 */

export interface ModelControlsDeps {
  /** The panel's single way out (a vscode.postMessage). */
  post(message: unknown): void;
  /** The shared hover card, keyed by catalog entry (see src/i18n/). */
  setTip(el: HTMLElement, key: string, args?: Vars): void;
  clearTip(el: HTMLElement): void;
}

export interface ModelControls {
  /** The elements, for the panel's lock table (what a working run freezes). */
  els: {
    ctxRange: HTMLInputElement;
    ctxValue: HTMLInputElement;
    ctxRangeLabel: HTMLSpanElement;
    outRange: HTMLInputElement;
    outValue: HTMLInputElement;
    outRangeLabel: HTMLSpanElement;
    sampRange: HTMLInputElement;
    sampRangeLabel: HTMLSpanElement;
    sampValue: HTMLInputElement;
    sampAuto: HTMLButtonElement;
    samplerTemp: HTMLInputElement;
    samplerTopp: HTMLInputElement;
    presenceRange: HTMLInputElement;
    presenceValue: HTMLInputElement;
    presenceAuto: HTMLButtonElement;
    freqRange: HTMLInputElement;
    freqValue: HTMLInputElement;
    freqAuto: HTMLButtonElement;
  };
  renderContextWindow(c: ConfigState): void;
  renderOutputTokens(c: ConfigState): void;
  renderSamplerControl(c: ConfigState): void;
  renderPresence(value: unknown): void;
  renderFrequency(value: unknown): void;
  renderMetrics(c: ConfigState): void;
}

/** Compact token counts: 12345 -> "12.3k", 2000000 -> "2M". */
export function fmtTokens(n: number): string {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1).replace(/\.0$/, "") + "M";
  if (n >= 1_000) return (n / 1_000).toFixed(1).replace(/\.0$/, "") + "k";
  return String(n);
}

/** One sampling stepper: a float box, its track and the Auto reset, sharing one commit path. */
interface FloatControl {
  /** A config push: an absent/NaN value paints the Auto state. */
  render(value: unknown): void;
}

export function createModelControls(deps: ModelControlsDeps): ModelControls {
  const { post, setTip, clearTip } = deps;
  const ctxRange = document.getElementById("ctx-range") as HTMLInputElement;
  const ctxValue = document.getElementById("ctx-value") as HTMLInputElement;
  const ctxRangeLabel = document.getElementById("ctx-range-label") as HTMLSpanElement;
  const outRange = document.getElementById("out-range") as HTMLInputElement;
  const outValue = document.getElementById("out-value") as HTMLInputElement;
  const outRangeLabel = document.getElementById("out-range-label") as HTMLSpanElement;
  const sampRange = document.getElementById("samp-range") as HTMLInputElement;
  const sampRangeLabel = document.getElementById("samp-range-label") as HTMLSpanElement;
  const sampValue = document.getElementById("samp-value") as HTMLInputElement;
  const sampAuto = document.getElementById("samp-auto") as HTMLButtonElement;
  const samplerTemp = document.getElementById("sampler-temp") as HTMLInputElement;
  const samplerTopp = document.getElementById("sampler-topp") as HTMLInputElement;
  const presenceRange = document.getElementById("presence-range") as HTMLInputElement;
  const presenceValue = document.getElementById("presence-value") as HTMLInputElement;
  const presenceAuto = document.getElementById("presence-auto") as HTMLButtonElement;
  const freqRange = document.getElementById("freq-range") as HTMLInputElement;
  const freqValue = document.getElementById("freq-value") as HTMLInputElement;
  const freqAuto = document.getElementById("freq-auto") as HTMLButtonElement;
  const metTokens = document.getElementById("met-tokens") as HTMLSpanElement;
  const metCtx = document.getElementById("met-ctx") as HTMLSpanElement;
  const metPct = document.getElementById("met-pct") as HTMLSpanElement;
  const metWindow = document.getElementById("met-window") as HTMLSpanElement;
  const metCache = document.getElementById("met-cache") as HTMLSpanElement;
  const ctxBar = document.getElementById("ctx-bar") as HTMLDivElement;

  // ── Context-window slider ──
  // The slider MAXIMUM follows the model: its DETECTED window when known, else the
  // global ceiling — so you can only DECREASE the value, never exceed the model.
  let currentCtxMax = MAX_CONTEXT_WINDOW;
  let currentOutMax = MAX_OUTPUT_TOKENS;

  // TWO DOMAINS, ONE OBJECT EACH: the cap and the grain follow the model, so the keyboard has to read
  // them at keystroke time instead of trusting the constants the markup was built with. `tokens`
  // because `128k` is how a window gets written, `integer` because half a token is not a token.
  const ctxBounds: NumberBounds = {
    min: MIN_CONTEXT_WINDOW,
    max: MAX_CONTEXT_WINDOW,
    step: CONTEXT_SLIDER_STEP,
    integer: true,
    tokens: true,
  };
  const outBounds: NumberBounds = {
    min: MIN_OUTPUT_TOKENS,
    max: MAX_OUTPUT_TOKENS,
    step: OUTPUT_SLIDER_STEP,
    integer: true,
    tokens: true,
  };

  function sendContextWindow(value: number): void {
    const v = clampContextWindow(value, currentCtxMax);
    ctxField.render(v);
    post({ type: "setContextWindow", value: v });
  }

  /** Show a host-pushed window value: the NUMBER keeps the exact value while the
   * slider sits on the nearest step (dragging afterwards moves by steps). */
  function renderContextWindow(c: ConfigState): void {
    currentCtxMax = c.maxContextWindow ?? MAX_CONTEXT_WINDOW;
    ctxRange.max = String(currentCtxMax);
    ctxRange.step = String(reachableStep(MIN_CONTEXT_WINDOW, currentCtxMax, CONTEXT_SLIDER_STEP));
    // The keyboard follows the track: same cap, same grain, so `↑` lands where a notch would.
    ctxBounds.max = currentCtxMax;
    ctxBounds.step = Number(ctxRange.step);
    ctxRangeLabel.textContent = `(${formatContext(MIN_CONTEXT_WINDOW)} → ${formatContext(currentCtxMax)})`;
    const v = clampContextWindow(c.contextWindow || DEFAULT_CONTEXT_WINDOW, currentCtxMax);
    ctxField.render(v);
  }

  // ── Output-tokens slider (max tokens per response) ──
  function sendOutputTokens(value: number): void {
    const v = clampOutputTokens(value, currentOutMax);
    outField.render(v);
    post({ type: "setOutputTokens", value: v });
  }

  function renderOutputTokens(c: ConfigState): void {
    currentOutMax = c.maxOutputTokens ?? MAX_OUTPUT_TOKENS;
    outRange.max = String(currentOutMax);
    outRange.step = String(reachableStep(MIN_OUTPUT_TOKENS, currentOutMax, OUTPUT_SLIDER_STEP));
    outBounds.max = currentOutMax;
    outBounds.step = Number(outRange.step);
    outRangeLabel.textContent = `(${formatContext(MIN_OUTPUT_TOKENS)} → ${formatContext(currentOutMax)})`;
    const v = clampOutputTokens(c.outputTokens ?? DEFAULT_OUTPUT_TOKENS, currentOutMax);
    outField.render(v);
  }

  // TYPING A NUMBER IS THE SAME DECISION AS DRAGGING ONE: both end in `send*`, which clamps and
  // renders the value that SURVIVED, so a typed 2 000 000 against a 128k model comes back as 128k
  // instead of leaving the box disagreeing with the track. `empty` is absent on purpose — a window
  // has no Auto state, so an emptied box reverts rather than sending something nobody asked for.
  const ctxField = createNumberField({
    input: ctxValue,
    range: ctxRange,
    bounds: ctxBounds,
    commit: (v) => {
      if (v !== null) sendContextWindow(v);
    },
  });
  const outField = createNumberField({
    input: outValue,
    range: outRange,
    bounds: outBounds,
    commit: (v) => {
      if (v !== null) sendOutputTokens(v);
    },
  });

  // ── Sampling controls (Temperature, Presence/Frequency penalty) ──
  // Each is a 0.0→2.0 float stepper with an "Auto" reset: digits + ONE
  // decimal point, empty = Auto (not sent). One factory keeps them identical.
  function createFloatControl(
    refs: { range: string; value: string; auto: string },
    sendType: "setSamplerValue" | "setPresencePenalty" | "setFrequencyPenalty",
    clamp: (v: number) => number | undefined = clampTemperature,
    /** The provider's default for this knob: where the slider snaps on Auto. */
    defaultValue = 1,
    /** The scale the box accepts. A MUTABLE object the caller owns, because the sampler's cap
     *  follows the selected radio and the field has to read it at keystroke time. */
    bounds: NumberBounds = { min: TEMPERATURE_MIN, max: TEMPERATURE_MAX, step: TEMPERATURE_STEP },
  ): FloatControl {
    const range = document.getElementById(refs.range) as HTMLInputElement;
    const input = document.getElementById(refs.value) as HTMLInputElement;
    const auto = document.getElementById(refs.auto) as HTMLButtonElement;

    // Auto = the value is NOT sent; the slider still snaps to the default so the
    // control visibly shows what the provider will use. The BOX goes blank (the placeholder says
    // "Auto") and the button lights up: with the word gone from the number, that is where the state
    // lives — and a blank box nobody explained would read as "not set yet".
    const showAuto = (): void => {
      field.render(null);
      range.value = String(defaultValue);
      auto.classList.add("is-on");
      auto.setAttribute("aria-pressed", "true");
    };

    const show = (v: number): void => {
      field.render(v);
      auto.classList.remove("is-on");
      auto.setAttribute("aria-pressed", "false");
    };

    // ONE commit path for slider, box and button: clamp, then show what actually survived. A typed
    // number can never bypass the clamp the track respects.
    const send = (value: number | null): void => {
      const v = value === null ? undefined : clamp(value);
      if (v === undefined) showAuto();
      else show(v);
      post({ type: sendType, value: v ?? null });
    };
    // Typing is a DRAFT (the engine mirrors it onto the track, nothing is sent); the slider drags
    // and the box's commit both come back here.
    const field = createNumberField({ input, range, bounds, empty: null, commit: send });
    const sendThrottled = rafThrottle(() => send(Number(range.value)));
    range.addEventListener("input", () => {
      show(Number(range.value));
      sendThrottled();
    });
    range.addEventListener("change", () => send(Number(range.value)));
    auto.addEventListener("click", () => send(null));
    return {
      render: (value: unknown) => {
        const v = typeof value === "number" && Number.isFinite(value) ? Math.round(value * 10) / 10 : undefined;
        if (v === undefined) showAuto();
        else show(v);
      },
    };
  }

  // Shared sampler stepper: the scale follows the selected radio (0.0–2.0 when
  // Temperature, 0.0–1.0 when Top-P); switching mode resets the value to Auto.
  const samplerClamp = (v: number): number | undefined => (samplerTopp.checked ? clampTopP(v) : clampTemperature(v));
  /** The sampler's editable domain — ONE object, so the field cannot disagree with the track. */
  const samplerBounds: NumberBounds = { min: TEMPERATURE_MIN, max: TEMPERATURE_MAX, step: TEMPERATURE_STEP };
  const samplerControl = createFloatControl(
    { range: "samp-range", value: "samp-value", auto: "samp-auto" },
    "setSamplerValue",
    samplerClamp,
    1,
    samplerBounds,
  );

  /**
   * The sampler slider's SCALE follows the selected radio: Temperature spans
   * 0.0–2.0, Top-P spans 0.0–1.0. Re-adapting on every switch keeps the WHOLE
   * track usable (a fixed 0–2 max made Top-P use only half of it).
   */
  function applySamplerScale(active: "temperature" | "topP"): void {
    const max = active === "topP" ? 1 : TEMPERATURE_MAX;
    sampRange.min = String(TEMPERATURE_MIN);
    sampRange.max = String(max);
    sampRange.step = String(TEMPERATURE_STEP);
    // The keyboard follows the track: a typed 1.4 is a temperature, not a Top-P.
    samplerBounds.max = max;
    sampRangeLabel.textContent = `(${TEMPERATURE_MIN.toFixed(1)} → ${max.toFixed(1)})`;
    // The number under the track follows the radio: it explains whichever parameter is selected, so
    // its card has to move with the selection ("Auto" is an answer to the same question).
    setTip(sampValue, active === "topP" ? "param.topP" : "param.temperature");
  }

  /** Sampler radios: brand the active option; show its value in the shared stepper. */
  function renderSamplerControl(c: ConfigState): void {
    const active = c.sampler === "topP" ? "topP" : "temperature"; // default = temperature
    samplerTemp.checked = active === "temperature";
    samplerTopp.checked = active === "topP";
    applySamplerScale(active);
    samplerControl.render(active === "topP" ? c.topP : c.temperature);
  }

  samplerTemp.addEventListener("change", () => {
    applySamplerScale("temperature");
    post({ type: "setSamplerMode", mode: "temperature" });
  });
  samplerTopp.addEventListener("change", () => {
    applySamplerScale("topP");
    post({ type: "setSamplerMode", mode: "topP" });
  });

  const presenceControl = createFloatControl(
    { range: "presence-range", value: "presence-value", auto: "presence-auto" },
    "setPresencePenalty",
    clampTemperature,
    0,
  );
  const freqControl = createFloatControl(
    { range: "freq-range", value: "freq-value", auto: "freq-auto" },
    "setFrequencyPenalty",
    clampTemperature,
    0,
  );

  /** What the session holds against what its context can read: the context guard's two numbers,
   * written by every metrics paint (the one place the config hands them over). */
  let contextFill = { used: 0, usable: 0 };

  /** True while the session on screen holds more than its context can read. Nothing fits any more,
   * so the play key stops being a send and becomes the question "why not?" (see `send`). */
  function overContext(): boolean {
    return contextFill.usable > 0 && contextFill.used > contextFill.usable;
  }

  function renderMetrics(c: ConfigState): void {
    // The window the sliders are HOLDING, clamped with the ceiling the host published for them —
    // never with the global fallback. A 4.2M model's track ran to 4.2M while this line capped the
    // same window at 2M and printed "/2M": two numbers for one window, an inch apart, and the wrong
    // one under the track (a 4.2M window with its output budget reserved read "1M/2M").
    const window = clampContextWindow(
      c.contextWindow || DEFAULT_CONTEXT_WINDOW,
      c.maxContextWindow ?? MAX_CONTEXT_WINDOW,
    );
    // The base of the bar is the USABLE budget, not the raw window: the provider
    // counts `input + max_tokens` against the window, so only `window − reserve`
    // is reachable by the input. Measured against the window the bar showed 66%
    // while the request was already being rejected; against the usable budget the
    // same state reads 100% — which is the truth that matters.
    const ctx = c.contextUsable && c.contextUsable > 0 ? c.contextUsable : window;
    const reserve = Math.max(0, window - ctx);
    const used = c.contextTokens ?? 0;
    contextFill = { used, usable: ctx };
    metCtx.textContent = fmtTokens(ctx);
    metTokens.textContent = fmtTokens(used);
    // Exact counts stay reachable through the card (the visible number is rounded).
    setTip(metTokens, "metrics.tokensExact", { used });
    setTip(
      metCtx,
      reserve ? "metrics.ctx" : "metrics.ctxNoReserve",
      reserve
        ? { window: fmtTokens(window), reserve: fmtTokens(reserve), usable: fmtTokens(ctx) }
        : { window: fmtTokens(window) },
    );
    // The declared window, attached to the usable value with no connector words:
    // "663.3k / 616k/1M (100%)". Most contracted form that still says where the
    // usable number comes from — without it the footer shows "616k" with no trace
    // of the 1M the model card promises. The full breakdown (and the 384k reserve
    // that explains the gap) stays in the tooltip.
    metWindow.textContent = reserve > 0 ? `/${fmtTokens(window)}` : "";
    // The same breakdown, with the RAW counts: the note is a contracted echo of the usable value.
    if (reserve > 0) setTip(metWindow, "metrics.ctx", { window, reserve, usable: ctx });
    else clearTip(metWindow);
    const pct = ctx > 0 ? Math.max(0, Math.min(100, Math.round((used / ctx) * 100))) : 0;
    metPct.textContent = "(" + pct + "%)";
    metPct.classList.toggle("warn", pct >= 90);
    // A session that cannot send any more says so where its numbers are. The dialog has already
    // spoken once (the host announces the rise); this is the card that stays reachable.
    if (overContext()) setTip(metPct, "metrics.over", { used: fmtTokens(used), usable: fmtTokens(ctx) });
    else clearTip(metPct);
    ctxBar.style.width = pct + "%";
    ctxBar.classList.toggle("warn", pct >= 90);
    // Prompt-cache badge: always occupies its slot so the layout is stable and
    // the feature is discoverable even when the provider doesn't report hits.
    const cached = c.cachedTokens;
    const write = c.cachedWrite;
    if (cached !== undefined && cached > 0 && used > 0) {
      // Clamp to 100%: cached can momentarily exceed the rough context estimate
      // (e.g. right after compaction the estimate differs from real usage).
      const saved = Math.min(100, Math.round((cached / used) * 100));
      const writeTxt = write && write > 0 ? " · write " + fmtTokens(write) : "";
      metCache.textContent = "⚡ cache " + fmtTokens(cached) + " (" + saved + "%)" + writeTxt;
      setTip(metCache, write && write > 0 ? "metrics.cacheReadWrite" : "metrics.cacheRead", {
        cached,
        saved,
        written: write ?? 0,
      });
      metCache.classList.remove("idle");
    } else if (write && write > 0) {
      // Cache cold but this turn wrote into it: tell that truth instead of "–".
      metCache.textContent = "⚡ write " + fmtTokens(write);
      setTip(metCache, "metrics.cacheWrite", { written: write });
      metCache.classList.remove("idle");
    } else {
      metCache.textContent = "⚡ cache –";
      setTip(metCache, "metrics.cacheUnknown");
      metCache.classList.add("idle");
    }
  }
  const sendContextThrottled = rafThrottle(() => sendContextWindow(Number(ctxRange.value)));
  const sendOutputThrottled = rafThrottle(() => sendOutputTokens(Number(outRange.value)));
  ctxRange.addEventListener("input", () => {
    ctxField.render(Number(ctxRange.value));
    sendContextThrottled();
  });
  ctxRange.addEventListener("change", () => sendContextWindow(Number(ctxRange.value)));
  outRange.addEventListener("input", () => {
    outField.render(Number(outRange.value));
    sendOutputThrottled();
  });
  outRange.addEventListener("change", () => sendOutputTokens(Number(outRange.value)));

  return {
    els: {
      ctxRange,
      ctxValue,
      ctxRangeLabel,
      outRange,
      outValue,
      outRangeLabel,
      sampRange,
      sampRangeLabel,
      sampValue,
      sampAuto,
      samplerTemp,
      samplerTopp,
      presenceRange,
      presenceValue,
      presenceAuto,
      freqRange,
      freqValue,
      freqAuto,
    },
    renderContextWindow,
    renderOutputTokens,
    renderSamplerControl,
    renderPresence: (value) => presenceControl.render(value),
    renderFrequency: (value) => freqControl.render(value),
    renderMetrics,
  };
}
