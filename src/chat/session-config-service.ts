import type { LoopGuardOptions } from "../core/agent/loop-guard";
import { resolveLoopGuardOptions } from "../core/agent/loop-guard";
import { SessionConfigProvider } from "../core/config/session-config-provider";
import type { ConfigProvider, HarnyConfig, ProviderCatalog } from "../core/config/types";
import {
  clampAdoptedOutputTokens,
  clampContextWindow,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_OUTPUT_TOKENS,
  MIN_OUTPUT_TOKENS,
  REQUEST_SAFETY_MARGIN,
  REQUEST_SAFETY_MARGIN_SHARE,
  usableContext,
} from "../core/config/context-window";
import type { ModelCeilings, ModelLimitStore } from "./model-limit-store";
import type { SessionRegistry, SessionRuntime } from "./session-registry";

export interface SessionConfigServiceDeps {
  config: ConfigProvider;
  registry: SessionRegistry;
  providers: ProviderCatalog;
  modelLimits: ModelLimitStore;
}

/** Derives per-session model configuration and request budgets at read time. */
export class SessionConfigService {
  constructor(private readonly deps: SessionConfigServiceDeps) {}

  forSession(sessionId: string): ConfigProvider {
    return new SessionConfigProvider(this.deps.config, () => this.deriveOverrides(sessionId));
  }

  deriveOverrides(sessionId: string): Partial<HarnyConfig> {
    const rt = this.deps.registry.get(sessionId);
    return rt?.model ? this.computeOverrides(rt, rt.model, rt.modelProvider) : {};
  }

  configFor(rt: SessionRuntime): HarnyConfig {
    return this.forSession(rt.sessionId).get();
  }

  /**
   * The CEILING of each token slider for a model: its OWN detected limit, else the global
   * fallback. ONE source, because the TRACK the panel draws and the CLAMP the host applies must be
   * the same number. They were not: `buildConfig` scaled the slider to the model's 4.2M while the
   * setters clamped with the 2M/512k fallback, so every value picked above the fallback came back
   * as the fallback — the top of the track was unreachable, and a session whose output budget had
   * just been adopted at 4.2M snapped to 524 288 the first time the slider was touched.
   *
   * The two sides are INDEPENDENT, and an unknown OUTPUT ceiling is the WINDOW's own: a reply
   * cannot be longer than the context that has to hold it, so the output track stops where the
   * window stops. `MAX_OUTPUT_TOKENS` is therefore only the top when even the window is unknown —
   * the same 5 000 000, which is why nothing needs a special case. A model that DECLARES its
   * output keeps that number even in the theoretical case where it exceeds the window: a declared
   * limit is a fact, and the request clamp bounds it anyway.
   */
  ceilingsFor(providerName: string | undefined, model: string | undefined): ModelCeilings {
    return this.deps.modelLimits.ceilingsFor(providerName, model);
  }

  /**
   * The window that governs the CONTEXT MATH for this session. The bar's base,
   * the compaction threshold and the output clamp all read it from HERE, so they
   * cannot disagree — a bar saying "100%" while the trigger still waits for 80%
   * is exactly the class of bug this avoids.
   */
  budgetWindow(rt?: SessionRuntime): number {
    return clampContextWindow(
      rt?.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
      this.ceilingsFor(rt?.modelProvider, rt?.model).ctx,
    );
  }

  /**
   * The output budget the session ASKS for: the per-session override, else the
   * provider entry's declared max output, else the config default. This is the
   * number the context math must reserve — exactly the value
   * {@link computeOverrides} sends when nothing has to be clamped.
   */
  configuredOutputTokens(rt?: SessionRuntime): number {
    if (typeof rt?.outputTokens === "number") return clampAdoptedOutputTokens(rt.outputTokens);
    const entry = rt?.modelProvider ? this.deps.providers.getProvider(rt.modelProvider) : undefined;
    if (typeof entry?.maxTokens === "number") {
      const ceiling = this.ceilingsFor(rt?.modelProvider, rt?.model).out;
      return Math.min(ceiling, Math.max(1, Math.round(entry.maxTokens)));
    }
    const configured = this.deps.config.get().maxTokens;
    return typeof configured === "number" && configured > 0 ? Math.round(configured) : DEFAULT_OUTPUT_TOKENS;
  }

  /**
   * The reserve used by the CONTEXT MATH (soglia + barra) and by the REQUEST
   * clamp: the configured output budget, capped at half the window so a
   * contradictory configuration (max_tokens ≥ window) cannot leave a negative
   * budget — and so the request can never claim more than the bar reserved for
   * it (`outputBudgetFor`). One number, so threshold, bar and request cannot
   * drift apart.
   */
  budgetReserve(rt?: SessionRuntime): number {
    return Math.max(
      MIN_OUTPUT_TOKENS,
      Math.min(this.configuredOutputTokens(rt), Math.floor(this.budgetWindow(rt) / 2)),
    );
  }

  outputBudgetFor(rt: SessionRuntime | undefined, configured?: number): number {
    const window = this.budgetWindow(rt);
    const margin = Math.min(REQUEST_SAFETY_MARGIN, Math.floor(window * REQUEST_SAFETY_MARGIN_SHARE));
    const room = Math.max(MIN_OUTPUT_TOKENS, window - (rt?.contextTokens ?? 0) - margin);
    return Math.min(configured ?? this.configuredOutputTokens(rt), room, this.budgetReserve(rt));
  }

  usableBudgetFor(sessionId: string): number {
    const rt = this.deps.registry.get(sessionId);
    return rt ? usableContext(this.budgetWindow(rt), this.budgetReserve(rt)) : 0;
  }

  /**
   * THIS session's Loop Guard options: the sensitivity preset (+ the opt-in answer
   * guard) overlaid with any EPHEMERAL field overrides. ONE place defines them, so the
   * agent and the sub-agents cannot end up guarded differently.
   */
  resolvedLoopGuard(rt: SessionRuntime): LoopGuardOptions {
    return {
      ...resolveLoopGuardOptions(rt.loopGuard, rt.loopGuardResponse),
      ...rt.loopGuardOverrides,
    };
  }

  loopGuardOptionsFor(sessionId: string): LoopGuardOptions {
    const rt = this.deps.registry.get(sessionId);
    return rt ? this.resolvedLoopGuard(rt) : resolveLoopGuardOptions(undefined, undefined);
  }

  computeOverrides(rt: SessionRuntime, model: string, providerName?: string): Partial<HarnyConfig> {
    const overrides: Partial<HarnyConfig> = { model, sessionId: rt.sessionId };
    if (providerName) {
      const entry = this.deps.providers.getProvider(providerName);
      if (entry) {
        overrides.activeProvider = providerName;
        overrides.provider = "openai-compatible";
        if (entry.baseUrl) overrides.baseUrl = entry.baseUrl;
        if (typeof entry.apiKey === "string") overrides.apiKey = entry.apiKey;
        if (typeof entry.enableThinking === "boolean") overrides.enableThinking = entry.enableThinking;
        overrides.thinkingMode = entry.thinkingMode;
        if (typeof entry.maxTokens === "number") {
          overrides.maxTokens = Math.min(
            this.ceilingsFor(providerName, rt.model).out,
            Math.max(1, Math.round(entry.maxTokens)),
          );
        }
        if (entry.extraHeaders) overrides.extraHeaders = entry.extraHeaders;
        overrides.sessionHeader = entry.sessionHeader;
        const ids = entry.models.map((item) => item.id);
        if (ids.length > 0) overrides.availableModels = ids;
        const modalities: Record<string, string[]> = {};
        for (const item of entry.models) if (item.input?.length) modalities[item.id] = item.input;
        if (Object.keys(modalities).length > 0) overrides.modelModalities = modalities;
      }
      const mode = entry?.thinkingMode;
      const reasoning = mode === "bool" || mode === "effort" || mode === "type" || mode === "reasoning";
      overrides.thinkingLevel = reasoning ? (rt.thinkingLevel ?? entry?.thinkingLevel) : undefined;
    } else if (rt.thinkingLevel) {
      overrides.thinkingLevel = rt.thinkingLevel;
    }
    if (typeof rt.outputTokens === "number") overrides.maxTokens = clampAdoptedOutputTokens(rt.outputTokens);
    if (typeof rt.presencePenalty === "number") overrides.presencePenalty = rt.presencePenalty;
    if (typeof rt.frequencyPenalty === "number") overrides.frequencyPenalty = rt.frequencyPenalty;
    const sampler = rt.sampler ?? "temperature";
    overrides.temperature =
      sampler === "temperature" && typeof rt.temperature === "number" ? rt.temperature : undefined;
    overrides.topP = sampler === "topP" && typeof rt.topP === "number" ? rt.topP : undefined;
    overrides.contextWindow = this.budgetWindow(rt);
    overrides.maxTokens = this.outputBudgetFor(rt, overrides.maxTokens);
    return overrides;
  }
}
