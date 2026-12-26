import { modelsDevProviderCandidates } from "../core/llm/models-dev";
import type { SessionSettingsPatch } from "../core/sessions/types";
import {
  CONTEXT_SLIDER_STEP,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_OUTPUT_TOKENS,
  MAX_CONTEXT_WINDOW,
  MIN_CONTEXT_WINDOW,
  MIN_OUTPUT_TOKENS,
  OUTPUT_SLIDER_STEP,
  clampAdoptedContextWindow,
  clampAdoptedOutputTokens,
  reachableStep,
  toContextWindow,
  toOutputTokens,
} from "../core/config/context-window";
import type { ModelLimitStore } from "./model-limit-store";
import type { SessionRuntime } from "./session-registry";

/** The models.dev catalog as this flow reads it: a fallback window + the reachability flag. */
export interface ModelsDevLimits {
  getLimits(modelId: string, providerCandidates: readonly string[]): Promise<{ context?: number; output?: number }>;
  /** False when the catalog is currently UNREACHABLE (for the UI warning). */
  isReachable?(): boolean;
}

export interface ModelLimitsResolverDeps {
  /** The one owner of the limits (models.dev cache + what the user typed). */
  limits: ModelLimitStore;
  /** The models.dev catalog, when configured: the fallback for the windows a host does not report. */
  catalog?: ModelsDevLimits;
  /** Base URL of a provider, to build the models.dev candidate ids. */
  providerBaseUrl(provider: string): string | undefined;
  /** Is this runtime still the session on screen, on this model? A raced answer must not apply. */
  isCurrent(rt: SessionRuntime, model: string): boolean;
  /** Persist one session's settings row. */
  save(id: string, patch: SessionSettingsPatch): void;
  /** Persist, then refresh the view's config (the settings' effect is derived on every read). */
  commit(persist: () => void): void;
  /** Refresh the view's config (a background resolution changed the model list). */
  pushConfig(): void;
  /** Ask the user for the two limits in the panel's own form (its answer, or undefined). */
  ask(req: Record<string, unknown>): Promise<unknown>;
}

/**
 * Where a model's limits come from, in order: the host's `/models` answer (passed in), the
 * models.dev cache, a previous answer of the user's for the same `provider|model`, the catalog
 * itself — and when one side is STILL unknown everywhere, a question in the panel's own form
 * (same two sliders as the Window / Output card) instead of a silent default.
 *
 * Owns no state: the cache and the user's answers live in `ModelLimitStore`, the session's
 * adopted numbers in its runtime. What it owns is the ORDER and the races (a resolution that
 * lands after the user switched model or session is dropped).
 */
export class ModelLimitsResolver {
  constructor(private readonly deps: ModelLimitsResolverDeps) {}

  /**
   * A selected model whose host did not report a context window: try the cached
   * models.dev value, then the catalog itself; when NEITHER source knows it, ASK
   * (in-panel form with the same two sliders as the Window / Output card).
   */
  async ensure(
    rt: SessionRuntime,
    model: string,
    provider?: string,
    alert = true,
    adoptedCtx?: number,
    adoptedOut?: number,
  ): Promise<void> {
    // "Identified" comes from BOTH sources: the values the HOST reported (passed
    // in) and the models.dev cache (list enrichment / a previous resolution).
    const known = provider ? this.deps.limits.known(provider, model) : {};
    let ctx = adoptedCtx ?? known.context;
    let out = adoptedOut ?? known.output;
    // 1) Already resolved (host and/or enrichment): apply it immediately.
    if (ctx || out) {
      this.apply(rt, model, { context: ctx, output: out });
      if (ctx && out) return;
    }
    // 2) The USER already sized this model and one side is still missing (the
    //    other comes from a source added since): fill the gap silently — the
    //    question was answered, it must not be asked twice for the same model.
    const answered = provider ? this.deps.limits.userFor(provider, model) : undefined;
    if (answered && this.deps.isCurrent(rt, model)) {
      const patch: SessionSettingsPatch = {};
      if (!ctx) {
        ctx = answered.context;
        rt.contextWindow = ctx;
        patch.contextWindow = ctx;
      }
      if (!out) {
        out = answered.output;
        rt.outputTokens = out;
        patch.outputTokens = out;
      }
      // At least one side WAS missing (a fully known model returned above) and the
      // user's answer carries both: the gap is filled — commit, never ask twice.
      this.deps.commit(() => this.deps.save(rt.sessionId, patch));
      return;
    }
    // 3) Ask models.dev (cached catalog) for whatever is still missing (a side
    //    always is: a fully known model returned in step 1 or 2).
    const catalog = this.deps.catalog;
    if (catalog && provider) {
      const limits = await catalog
        .getLimits(model, modelsDevProviderCandidates(provider, this.deps.providerBaseUrl(provider)))
        .catch((): { context?: number; output?: number } => ({}));
      this.deps.limits.remember(provider, model, limits);
      if (limits.context && !ctx) ctx = limits.context;
      if (limits.output && !out) out = limits.output;
    }
    if (ctx || out) {
      this.apply(rt, model, { context: ctx, output: out });
      if (ctx && out) return;
    }
    // 4) At least ONE side is unknown everywhere: ASK FOR IT — in the form of the
    //    same two sliders the Window / Output card has, pre-filled with the values
    //    in use (so OK without touching anything is exactly today's behaviour).
    //    A local model whose host reports nothing (llama.cpp & friends) is
    //    precisely this case, and pointing at another card was a dead end: the
    //    answer belongs in the question. Skipped for a SILENT (on-open) pass.
    if (!alert) return;
    if (!this.deps.isCurrent(rt, model)) return; // raced
    const missing = [ctx ? "" : "context window", out ? "" : "max output tokens"].filter(Boolean).join(" and ");
    const maxCtx = ctx ?? MAX_CONTEXT_WINDOW;
    // The output track stops where the WINDOW stops (see `ceilingsFor`): asking for an answer
    // longer than the context that must hold it is a contradiction, not a declaration.
    const maxOut = out ?? maxCtx;
    const answer = await this.deps.ask({
      kind: "alert",
      alertKind: "info",
      title: "Model limits unknown",
      message:
        `Harny could not determine the ${missing} for "${model}" (the host did not report it and it is not in ` +
        "models.dev), so it applied defaults. The sliders below start from the values in use — set the real " +
        "ones and auto-compaction and the output cap follow them.",
      confirmText: "Apply",
      fields: [
        {
          key: "contextWindow",
          label: "Context window",
          min: MIN_CONTEXT_WINDOW,
          max: maxCtx,
          step: reachableStep(MIN_CONTEXT_WINDOW, maxCtx, CONTEXT_SLIDER_STEP),
          value: Math.min(rt.contextWindow ?? DEFAULT_CONTEXT_WINDOW, maxCtx),
          // The sentence is the CATALOG's, the number is the host's: `alert.detected` is shared by
          // both fields on purpose (it is the same sentence), the two "unknown" ones are not —
          // a window and a reply ceiling are unknown for different reasons.
          hintKey: ctx ? "alert.detected" : "alert.ctxUnknown",
          hintArgs: ctx ? { tokens: ctx } : undefined,
        },
        {
          key: "outputTokens",
          label: "Max output tokens",
          min: MIN_OUTPUT_TOKENS,
          max: maxOut,
          step: reachableStep(MIN_OUTPUT_TOKENS, maxOut, OUTPUT_SLIDER_STEP),
          value: Math.min(rt.outputTokens ?? DEFAULT_OUTPUT_TOKENS, maxOut),
          hintKey: out ? "alert.detected" : "alert.outUnknown",
          hintArgs: out ? { tokens: out } : undefined,
        },
      ],
    });
    // A raced form answer needs no early exit: `applyUser` below is where a stale
    // runtime is refused, and `pick` only READS this runtime.
    if (!answer || typeof answer !== "object") return; // dismissed: defaults stay
    const values = answer as { contextWindow?: unknown; outputTokens?: unknown };
    // A side the answer does not carry (a host/webview skew, or a form that only
    // asked one question) keeps what is in use: a missing number must never
    // silently reset a limit to the default.
    const pick = (v: unknown, fallback: number, clamp: (n: number) => number): number => {
      // `Number` covers both the form's numbers and its stringified ones.
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? clamp(n) : fallback;
    };
    this.applyUser(rt, model, provider, {
      context: pick(values.contextWindow, rt.contextWindow ?? DEFAULT_CONTEXT_WINDOW, toContextWindow),
      output: pick(values.outputTokens, rt.outputTokens ?? DEFAULT_OUTPUT_TOKENS, toOutputTokens),
    });
  }

  /**
   * Limits the USER typed in the "Model limits unknown" form. They ARE the truth
   * about the model — the session adopts them and the question is not asked again
   * for this `provider|model` — but they are deliberately NOT written to the
   * models.dev maps: those CAP the sliders, and an underestimate must stay
   * correctable from the Window card without switching model first.
   */
  private applyUser(
    rt: SessionRuntime,
    model: string,
    provider: string | undefined,
    limits: { context: number; output: number },
  ): void {
    if (!this.deps.isCurrent(rt, model)) return;
    rt.contextWindow = limits.context;
    rt.outputTokens = limits.output;
    // The store ignores a missing provider itself (nothing to key by).
    this.deps.limits.rememberUser(provider, model, limits);
    this.deps.commit(() =>
      this.deps.save(rt.sessionId, {
        contextWindow: limits.context,
        outputTokens: limits.output,
      }),
    );
  }

  /** Apply resolved limits to the session (only if the model is still current). */
  private apply(rt: SessionRuntime, model: string, limits: { context?: number; output?: number }): void {
    if (!this.deps.isCurrent(rt, model)) return;
    const patch: SessionSettingsPatch = {};
    if (limits.context) {
      rt.contextWindow = clampAdoptedContextWindow(limits.context);
      patch.contextWindow = rt.contextWindow;
    }
    if (limits.output) {
      rt.outputTokens = clampAdoptedOutputTokens(limits.output);
      patch.outputTokens = rt.outputTokens;
    }
    // The store learns the ADOPTED numbers (clamped), so the sliders cap exactly there.
    this.deps.limits.remember(rt.modelProvider, model, { context: patch.contextWindow, output: patch.outputTokens });
    this.deps.commit(() => this.deps.save(rt.sessionId, patch));
  }

  /**
   * Resolve from models.dev (best-effort, BACKGROUND) the context windows that
   * a host did NOT report, so the model list shows them too. Each
   * `provider|model` is attempted at most once per session; when something
   * resolves, a config push refreshes the list.
   */
  enrich(
    providerModels: { provider: string; model: string; contextLength?: number; maxOutputTokens?: number }[],
  ): void {
    const catalog = this.deps.catalog;
    if (!catalog) return;
    const missing = providerModels.filter(
      (m) => (!m.contextLength || !m.maxOutputTokens) && !this.deps.limits.asked(m.provider, m.model),
    );
    for (const m of missing) this.deps.limits.markAsked(m.provider, m.model);
    void (async () => {
      let resolved = 0;
      for (const m of missing) {
        const limits = await catalog
          .getLimits(m.model, modelsDevProviderCandidates(m.provider, this.deps.providerBaseUrl(m.provider)))
          .catch((): { context?: number; output?: number } => ({}));
        if (this.deps.limits.remember(m.provider, m.model, limits)) resolved++;
      }
      if (resolved > 0) this.deps.pushConfig();
    })();
  }
}
