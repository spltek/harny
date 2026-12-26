import { describe, it, expect, vi } from "vitest";
import { ModelLimitsResolver, type ModelsDevLimits } from "./model-limits-resolver";
import { ModelLimitStore } from "./model-limit-store";
import {
  CONTEXT_SLIDER_STEP,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_OUTPUT_TOKENS,
  MAX_CONTEXT_WINDOW,
  MIN_CONTEXT_WINDOW,
  MIN_OUTPUT_TOKENS,
  OUTPUT_SLIDER_STEP,
  reachableStep,
} from "../core/config/context-window";
import { modelsDevProviderCandidates } from "../core/llm/models-dev";
import type { SessionRuntime } from "./session-registry";

/**
 * The ORDER of the limit sources (host answer, cache, user, catalog) and the races around it.
 * Each test drives `ensure` / `enrich` with a real `ModelLimitStore`, so a remembered value is
 * observed by the NEXT call exactly as the panel would observe it.
 */

interface Rt {
  sessionId: string;
  model: string;
  modelProvider?: string;
  contextWindow?: number;
  outputTokens?: number;
}

const BASE_URL = "http://host:8080/v1";

function runtime(over: Partial<Rt> = {}): SessionRuntime {
  return { sessionId: "s1", model: "m1", modelProvider: "p1", ...over } as unknown as SessionRuntime;
}

function harness(opts: { catalog?: ModelsDevLimits; limits?: ModelLimitStore } = {}) {
  const limits = opts.limits ?? new ModelLimitStore();
  let current: SessionRuntime | undefined;
  const ask = vi.fn(async (_req: Record<string, unknown>): Promise<unknown> => ({
    contextWindow: 200_000,
    outputTokens: 8_192,
  }));
  const save = vi.fn();
  const commit = vi.fn((persist: () => void) => persist());
  const pushConfig = vi.fn();
  const providerBaseUrl = vi.fn((_provider: string) => BASE_URL as string | undefined);
  const getLimits = vi.fn(
    async (_model: string, _candidates: readonly string[]): Promise<{ context?: number; output?: number }> => ({
      context: undefined,
      output: undefined,
    }),
  );
  const catalog: ModelsDevLimits | undefined = "catalog" in opts ? opts.catalog : { getLimits };
  const resolver = new ModelLimitsResolver({
    limits,
    catalog,
    providerBaseUrl,
    isCurrent: (rt, model) => rt === current && rt.model === model,
    save,
    commit,
    pushConfig,
    ask,
  });
  return {
    resolver,
    limits,
    ask,
    save,
    commit,
    pushConfig,
    providerBaseUrl,
    getLimits,
    setCurrent: (rt: SessionRuntime | undefined) => {
      current = rt;
    },
  };
}

/** Let the fire-and-forget enrich task reach its `pushConfig`. */
async function settle(): Promise<void> {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

describe("ModelLimitsResolver.ensure", () => {
  it("applies the host answer on both sides at once and never asks", async () => {
    const h = harness();
    const rt = runtime();
    h.setCurrent(rt);
    await h.resolver.ensure(rt, "m1", "p1", true, 200_000, 8_192);
    expect(rt.contextWindow).toBe(200_000);
    expect(rt.outputTokens).toBe(8_192);
    expect(h.commit).toHaveBeenCalledTimes(1);
    expect(h.save).toHaveBeenCalledWith("s1", { contextWindow: 200_000, outputTokens: 8_192 });
    // The store learnt the adopted numbers, so the sliders cap there from now on.
    expect(h.limits.known("p1", "m1")).toEqual({ context: 200_000, output: 8_192 });
    expect(h.ask).not.toHaveBeenCalled();
    expect(h.getLimits).not.toHaveBeenCalled();
  });

  it("applies what the cache already knows (both sides) and never asks", async () => {
    const h = harness();
    h.limits.remember("p1", "m1", { context: 64_000, output: 4_096 });
    const rt = runtime();
    h.setCurrent(rt);
    await h.resolver.ensure(rt, "m1", "p1");
    expect(rt.contextWindow).toBe(64_000);
    expect(rt.outputTokens).toBe(4_096);
    expect(h.save).toHaveBeenCalledWith("s1", { contextWindow: 64_000, outputTokens: 4_096 });
    expect(h.ask).not.toHaveBeenCalled();
    expect(h.getLimits).not.toHaveBeenCalled();
  });

  it("applies a single known side (cache) and asks the catalog only for the other", async () => {
    const h = harness();
    h.limits.remember("p1", "m1", { context: 64_000 });
    h.getLimits.mockResolvedValue({ context: 999_999, output: 4_096 });
    const rt = runtime();
    h.setCurrent(rt);
    await h.resolver.ensure(rt, "m1", "p1");
    expect(h.getLimits).toHaveBeenCalledWith("m1", modelsDevProviderCandidates("p1", BASE_URL));
    // The catalog's answer for the side already known does NOT overwrite it.
    expect(rt.contextWindow).toBe(64_000);
    expect(rt.outputTokens).toBe(4_096);
    expect(h.limits.known("p1", "m1")).toEqual({ context: 64_000, output: 4_096 });
    expect(h.ask).not.toHaveBeenCalled();
    // Applied twice: the cache-only side when the call started, then both after the catalog.
    expect(h.save.mock.calls).toEqual([
      ["s1", { contextWindow: 64_000 }],
      ["s1", { contextWindow: 64_000, outputTokens: 4_096 }],
    ]);
  });

  it("asks for the ONE missing side, pre-filled with the known one, and applies the answer", async () => {
    const h = harness();
    h.limits.remember("p1", "m1", { context: 64_000 });
    h.ask.mockResolvedValue({ contextWindow: 64_000, outputTokens: 4_096 });
    const rt = runtime();
    h.setCurrent(rt);
    await h.resolver.ensure(rt, "m1", "p1");
    expect(h.ask).toHaveBeenCalledTimes(1);
    const req = h.ask.mock.calls[0][0] as {
      title: string;
      message: string;
      confirmText: string;
      fields: Record<string, unknown>[];
    };
    expect(req.title).toBe("Model limits unknown");
    expect(req.confirmText).toBe("Apply");
    expect(req.message).toContain('could not determine the max output tokens for "m1" (the host did not report it');
    expect(req.message).not.toContain("context window and");
    expect(req.message).toContain("so it applied defaults");
    expect(req.message).toContain("auto-compaction and the output cap follow them");

    // The context field shows the KNOWN number (already adopted), capped at itself.
    expect(req.fields[0]).toEqual({
      key: "contextWindow",
      label: "Context window",
      min: MIN_CONTEXT_WINDOW,
      max: 64_000,
      step: reachableStep(MIN_CONTEXT_WINDOW, 64_000, CONTEXT_SLIDER_STEP),
      value: 64_000,
      hintKey: "alert.detected",
      hintArgs: { tokens: 64_000 },
    });
    // The output field is UNKNOWN: its track stops where the window stops, value from the default.
    expect(req.fields[1]).toEqual({
      key: "outputTokens",
      label: "Max output tokens",
      min: MIN_OUTPUT_TOKENS,
      max: 64_000,
      step: reachableStep(MIN_OUTPUT_TOKENS, 64_000, OUTPUT_SLIDER_STEP),
      value: DEFAULT_OUTPUT_TOKENS,
      hintKey: "alert.outUnknown",
      hintArgs: undefined,
    });

    const answer = { context: 64_000, output: 4_096 };
    expect(rt.outputTokens).toBe(4_096);
    expect(rt.contextWindow).toBe(64_000);
    expect(h.save).toHaveBeenLastCalledWith("s1", { contextWindow: 64_000, outputTokens: 4_096 });
    expect(h.limits.userFor("p1", "m1")).toEqual(answer);
    // A user answer is NOT a model claim: the sliders' cache still knows only the window.
    expect(h.limits.known("p1", "m1")).toEqual({ context: 64_000 });
  });

  it("fills only the missing WINDOW from the user's answer and leaves a known output alone", async () => {
    const h = harness();
    h.limits.rememberUser("p1", "m1", { context: 32_768, output: 2_048 });
    // The OUTPUT is known (a host report since the question); the window is not.
    h.limits.remember("p1", "m1", { output: 4_096 });
    const rt = runtime();
    h.setCurrent(rt);
    await h.resolver.ensure(rt, "m1", "p1");
    expect(rt.contextWindow).toBe(32_768);
    expect(rt.outputTokens).toBe(4_096);
    expect(h.save.mock.calls).toEqual([
      ["s1", { outputTokens: 4_096 }],
      ["s1", { contextWindow: 32_768 }],
    ]);
    expect(h.ask).not.toHaveBeenCalled();
  });

  it("asks the catalog only for the missing side, and never overwrites a side already known", async () => {
    const h = harness();
    h.limits.remember("p1", "m1", { output: 4_096 });
    h.getLimits.mockResolvedValue({ context: 32_000, output: 8_192 });
    const rt = runtime();
    h.setCurrent(rt);
    await h.resolver.ensure(rt, "m1", "p1");
    expect(h.getLimits).toHaveBeenCalledWith("m1", modelsDevProviderCandidates("p1", BASE_URL));
    expect(rt.contextWindow).toBe(32_000);
    // The catalog's output does NOT replace the one the cache already knew.
    expect(rt.outputTokens).toBe(4_096);
    expect(h.limits.known("p1", "m1")).toEqual({ context: 32_000, output: 4_096 });
    expect(h.ask).not.toHaveBeenCalled();
  });

  it("still caches what the catalog reported even if the session moved on meanwhile", async () => {
    const h = harness();
    h.getLimits.mockResolvedValue({ context: 32_000, output: 4_096 });
    const rt = runtime();
    h.setCurrent(undefined);
    await h.resolver.ensure(rt, "m1", "p1");
    expect(h.limits.known("p1", "m1")).toEqual({ context: 32_000, output: 4_096 });
    expect(rt.contextWindow).toBeUndefined();
    expect(rt.outputTokens).toBeUndefined();
    expect(h.save).not.toHaveBeenCalled();
    expect(h.ask).not.toHaveBeenCalled();
  });

  it("fills a gap from a previous USER answer silently, without asking twice", async () => {
    const h = harness();
    h.limits.rememberUser("p1", "m1", { context: 32_768, output: 2_048 });
    const rt = runtime();
    h.setCurrent(rt);
    await h.resolver.ensure(rt, "m1", "p1");
    expect(rt.contextWindow).toBe(32_768);
    expect(rt.outputTokens).toBe(2_048);
    expect(h.save).toHaveBeenCalledWith("s1", { contextWindow: 32_768, outputTokens: 2_048 });
    expect(h.ask).not.toHaveBeenCalled();
    expect(h.getLimits).not.toHaveBeenCalled();
  });

  it("fills only the missing side from the user's answer when the cache supplies the other", async () => {
    const h = harness();
    h.limits.rememberUser("p1", "m1", { context: 32_768, output: 2_048 });
    // The window is now KNOWN from a host report; the question was answered before that.
    h.limits.remember("p1", "m1", { context: 64_000 });
    const rt = runtime();
    h.setCurrent(rt);
    await h.resolver.ensure(rt, "m1", "p1");
    expect(rt.contextWindow).toBe(64_000);
    expect(rt.outputTokens).toBe(2_048);
    expect(h.save).toHaveBeenLastCalledWith("s1", { outputTokens: 2_048 });
    expect(h.ask).not.toHaveBeenCalled();
  });

  it("asks for BOTH sides when nothing knows either, and sends the defaults as the starting point", async () => {
    const h = harness();
    const rt = runtime();
    h.setCurrent(rt);
    await h.resolver.ensure(rt, "m1", "p1");
    const req = h.ask.mock.calls[0][0] as {
      kind: string;
      alertKind: string;
      message: string;
      fields: Record<string, unknown>[];
    };
    expect(req.kind).toBe("alert");
    expect(req.alertKind).toBe("info");
    expect(req.message).toContain('could not determine the context window and max output tokens for "m1"');
    expect(req.fields[0]).toEqual({
      key: "contextWindow",
      label: "Context window",
      min: MIN_CONTEXT_WINDOW,
      max: MAX_CONTEXT_WINDOW,
      step: reachableStep(MIN_CONTEXT_WINDOW, MAX_CONTEXT_WINDOW, CONTEXT_SLIDER_STEP),
      value: DEFAULT_CONTEXT_WINDOW,
      hintKey: "alert.ctxUnknown",
      hintArgs: undefined,
    });
    expect(req.fields[1]).toEqual({
      key: "outputTokens",
      label: "Max output tokens",
      min: MIN_OUTPUT_TOKENS,
      max: MAX_CONTEXT_WINDOW,
      step: reachableStep(MIN_OUTPUT_TOKENS, MAX_CONTEXT_WINDOW, OUTPUT_SLIDER_STEP),
      value: DEFAULT_OUTPUT_TOKENS,
      hintKey: "alert.outUnknown",
      hintArgs: undefined,
    });
    expect(rt.contextWindow).toBe(200_000);
    expect(rt.outputTokens).toBe(8_192);
    expect(h.save).toHaveBeenCalledWith("s1", { contextWindow: 200_000, outputTokens: 8_192 });
  });

  it("asks for the ONE missing side with the other UNKNOWN and keeps the formulas independent", async () => {
    const h = harness();
    h.limits.remember("p1", "m1", { output: 4_096 });
    const rt = runtime({ contextWindow: 10_000, outputTokens: 3_000 });
    h.setCurrent(rt);
    await h.resolver.ensure(rt, "m1", "p1");
    const req = h.ask.mock.calls[0][0] as { message: string; fields: Record<string, unknown>[] };
    expect(req.message).toContain("could not determine the context window for");
    expect(req.message).not.toContain("and max output tokens");
    // The window is the missing one: its ceiling is the global one, its value the runtime's.
    expect(req.fields[0]).toMatchObject({
      min: MIN_CONTEXT_WINDOW,
      max: MAX_CONTEXT_WINDOW,
      value: 10_000,
      hintKey: "alert.ctxUnknown",
      hintArgs: undefined,
    });
    // The output is the KNOWN one: its ceiling is itself, and it is already adopted.
    expect(req.fields[1]).toMatchObject({
      min: MIN_OUTPUT_TOKENS,
      max: 4_096,
      value: 4_096,
      hintKey: "alert.detected",
      hintArgs: { tokens: 4_096 },
    });
  });

  it("caps the starting values at the field's own ceiling (the track cannot show more)", async () => {
    const h = harness();
    h.limits.remember("p1", "m1", { output: 4_096 });
    const rt = runtime({ contextWindow: 128_000, outputTokens: 99_000 });
    h.setCurrent(rt);
    await h.resolver.ensure(rt, "m1", "p1");
    const req = h.ask.mock.calls[0][0] as { fields: Record<string, unknown>[] };
    // Both values are in the runtime but above their track: `Math.min` keeps them reachable.
    expect(req.fields[0].value).toBe(128_000);
    expect(req.fields[1].value).toBe(4_096);
  });

  it("uses the global context ceiling for a missing window and the window for a missing output", async () => {
    const h = harness();
    const rt = runtime({ contextWindow: 300_000, outputTokens: 40_000 });
    h.setCurrent(rt);
    await h.resolver.ensure(rt, "m1", "p1");
    const req = h.ask.mock.calls[0][0] as { fields: Record<string, unknown>[] };
    expect(req.fields[0].max).toBe(MAX_CONTEXT_WINDOW);
    expect(req.fields[0].value).toBe(300_000);
    expect(req.fields[1].max).toBe(MAX_CONTEXT_WINDOW);
    expect(req.fields[1].value).toBe(40_000);
  });

  it("stays silent when the window is UNKNOWN but the output is known: no modal, no clamp loss", async () => {
    const h = harness();
    h.limits.remember("p1", "m1", { output: 4_096 });
    const rt = runtime();
    h.setCurrent(rt);
    await h.resolver.ensure(rt, "m1", "p1", true);
    // The output is known, the window is not: the form is still asked (one side unknown) and
    // the window's own question is the only one.
    expect(h.ask).toHaveBeenCalledTimes(1);
    const req = h.ask.mock.calls[0][0] as { fields: Record<string, unknown>[] };
    expect(req.fields[0].hintKey).toBe("alert.ctxUnknown");
    expect(req.fields[1].hintKey).toBe("alert.detected");
    // The output field took the adopted 4 096 and the window field the default.
    expect(req.fields[1].value).toBe(4_096);
    expect(req.fields[0].value).toBe(DEFAULT_CONTEXT_WINDOW);
  });

  it("does not ask on a silent pass (alert = false), and leaves the runtime alone", async () => {
    const h = harness();
    const rt = runtime();
    h.setCurrent(rt);
    await h.resolver.ensure(rt, "m1", "p1", false);
    expect(h.ask).not.toHaveBeenCalled();
    expect(h.save).not.toHaveBeenCalled();
    expect(rt.contextWindow).toBeUndefined();
    expect(rt.outputTokens).toBeUndefined();
  });

  it("still applies what a silent pass FOUND in the catalog", async () => {
    const h = harness();
    h.getLimits.mockResolvedValue({ context: 32_000, output: undefined });
    const rt = runtime();
    h.setCurrent(rt);
    await h.resolver.ensure(rt, "m1", "p1", false);
    expect(h.save).toHaveBeenCalledWith("s1", { contextWindow: 32_000 });
    expect(h.ask).not.toHaveBeenCalled();
    expect(h.limits.known("p1", "m1")).toEqual({ context: 32_000 });
  });

  it("skips the catalog when none is configured and asks directly", async () => {
    const h = harness({ catalog: undefined });
    const rt = runtime();
    h.setCurrent(rt);
    await h.resolver.ensure(rt, "m1", "p1");
    expect(h.getLimits).not.toHaveBeenCalled();
    expect(h.ask).toHaveBeenCalledTimes(1);
    expect(rt.contextWindow).toBe(200_000);
  });

  it("skips the catalog (and the store lookup) without a provider, and does not remember the user's answer", async () => {
    const h = harness();
    const rt = runtime({ modelProvider: undefined });
    h.setCurrent(rt);
    await h.resolver.ensure(rt, "m1");
    expect(h.getLimits).not.toHaveBeenCalled();
    expect(h.ask).toHaveBeenCalledTimes(1);
    expect(rt.contextWindow).toBe(200_000);
    expect(rt.outputTokens).toBe(8_192);
    expect(h.limits.known("p1", "m1")).toEqual({});
    expect(h.limits.userFor("p1", "m1")).toBeUndefined();
  });

  it("treats a catalog failure as 'it does not know' and still asks", async () => {
    const h = harness();
    h.getLimits.mockRejectedValue(new Error("offline"));
    const rt = runtime();
    h.setCurrent(rt);
    await h.resolver.ensure(rt, "m1", "p1");
    expect(h.ask).toHaveBeenCalledTimes(1);
    expect(h.limits.known("p1", "m1")).toEqual({});
    expect(rt.contextWindow).toBe(200_000);
  });

  it("asks for the other side when the catalog only knows one", async () => {
    const h = harness();
    h.getLimits.mockResolvedValue({ context: 32_000, output: undefined });
    const rt = runtime();
    h.setCurrent(rt);
    await h.resolver.ensure(rt, "m1", "p1");
    const req = h.ask.mock.calls[0][0] as { message: string; fields: Record<string, unknown>[] };
    expect(req.message).toContain("could not determine the max output tokens for");
    expect(req.fields[0].hintKey).toBe("alert.detected");
    expect(req.fields[1].hintKey).toBe("alert.outUnknown");
    // The answer carries both fields of the form: both are applied.
    expect(rt.contextWindow).toBe(200_000);
    expect(rt.outputTokens).toBe(8_192);
  });

  it("leaves the defaults in place when the form is dismissed (undefined) or carries nothing usable", async () => {
    for (const answer of [undefined, null, "nope", 42]) {
      const h = harness();
      h.ask.mockResolvedValue(answer);
      const rt = runtime();
      h.setCurrent(rt);
      await h.resolver.ensure(rt, "m1", "p1");
      expect(h.save).not.toHaveBeenCalled();
      expect(rt.contextWindow).toBeUndefined();
      expect(rt.outputTokens).toBeUndefined();
    }
  });

  it("coerces the form's strings and rejects zero / negative / NaN sides", async () => {
    const h = harness();
    h.ask.mockResolvedValue({ contextWindow: "300000", outputTokens: "0" });
    const rt = runtime({ outputTokens: 12_000 });
    h.setCurrent(rt);
    await h.resolver.ensure(rt, "m1", "p1");
    expect(rt.contextWindow).toBe(300_000);
    // Zero is not a limit: the value in use stays.
    expect(rt.outputTokens).toBe(12_000);
    expect(h.save).toHaveBeenLastCalledWith("s1", {
      contextWindow: 300_000,
      outputTokens: 12_000,
    });

    const h2 = harness();
    h2.ask.mockResolvedValue({ contextWindow: "abc", outputTokens: -5 });
    const rt2 = runtime();
    h2.setCurrent(rt2);
    await h2.resolver.ensure(rt2, "m1", "p1");
    // Nothing usable at all: the defaults.
    expect(rt2.contextWindow).toBe(DEFAULT_CONTEXT_WINDOW);
    expect(rt2.outputTokens).toBe(DEFAULT_OUTPUT_TOKENS);
  });

  it("clamps the user's answer to the slider ranges (the form's own promise)", async () => {
    const h = harness();
    h.ask.mockResolvedValue({ contextWindow: 1, outputTokens: 1 });
    const rt = runtime();
    h.setCurrent(rt);
    await h.resolver.ensure(rt, "m1", "p1");
    expect(rt.contextWindow).toBe(MIN_CONTEXT_WINDOW);
    expect(rt.outputTokens).toBe(MIN_OUTPUT_TOKENS);
  });

  it("rounds a fractional adopted value (the sliders speak integers)", async () => {
    const h = harness();
    const rt = runtime();
    h.setCurrent(rt);
    await h.resolver.ensure(rt, "m1", "p1", true, 64_000.4, 4_095.6);
    expect(rt.contextWindow).toBe(64_000);
    expect(rt.outputTokens).toBe(4_096);
  });

  it("applies ONLY the side given, remembering that one and saving that one", async () => {
    const h = harness();
    const rt = runtime();
    h.setCurrent(rt);
    await h.resolver.ensure(rt, "m1", "p1", false, undefined, 4_096);
    expect(rt.contextWindow).toBeUndefined();
    expect(rt.outputTokens).toBe(4_096);
    // Applied once when read, once after the (empty) catalog pass: the same patch each time.
    expect(h.save.mock.calls).toEqual([
      ["s1", { outputTokens: 4_096 }],
      ["s1", { outputTokens: 4_096 }],
    ]);
    expect(h.limits.known("p1", "m1")).toEqual({ output: 4_096 });
  });

  it("a raced host answer is dropped: the user switched session or model meanwhile", async () => {
    const h = harness();
    const rt = runtime();
    h.setCurrent(undefined);
    await h.resolver.ensure(rt, "m1", "p1", true, 200_000, 8_192);
    expect(rt.contextWindow).toBeUndefined();
    expect(h.save).not.toHaveBeenCalled();
    expect(h.ask).not.toHaveBeenCalled();
  });

  it("a raced catalog answer is dropped, and the question is not asked for the stale model", async () => {
    const h = harness();
    let release!: (v: { context?: number; output?: number }) => void;
    h.getLimits.mockReturnValue(new Promise((r) => (release = (v) => r(v))));
    const rt = runtime();
    h.setCurrent(rt);
    const pending = h.resolver.ensure(rt, "m1", "p1");
    await Promise.resolve();
    h.setCurrent(runtime({ sessionId: "s2", model: "m2" }));
    release({ context: 32_000, output: 4_096 });
    await pending;
    expect(rt.contextWindow).toBeUndefined();
    expect(h.save).not.toHaveBeenCalled();
    expect(h.ask).not.toHaveBeenCalled();
  });

  it("a raced USER answer (answered before a switch) is not committed to the old runtime", async () => {
    const h = harness();
    h.limits.rememberUser("p1", "m1", { context: 32_768, output: 2_048 });
    const rt = runtime();
    h.setCurrent(runtime({ sessionId: "s2", model: "m2" }));
    await h.resolver.ensure(rt, "m1", "p1", false);
    expect(rt.contextWindow).toBeUndefined();
    expect(rt.outputTokens).toBeUndefined();
    expect(h.save).not.toHaveBeenCalled();
  });

  it("a raced FORM answer is dropped: the switch happened while the user was choosing", async () => {
    const h = harness();
    let release!: (v: unknown) => void;
    h.ask.mockReturnValue(new Promise((r) => (release = r)));
    const rt = runtime();
    h.setCurrent(rt);
    const pending = h.resolver.ensure(rt, "m1", "p1");
    await vi.waitFor(() => expect(h.ask).toHaveBeenCalled());
    h.setCurrent(runtime({ sessionId: "s2", model: "m2" }));
    release({ contextWindow: 300_000, outputTokens: 16_000 });
    await pending;
    expect(rt.contextWindow).toBeUndefined();
    expect(rt.outputTokens).toBeUndefined();
    expect(h.save).not.toHaveBeenCalled();
    expect(h.limits.userFor("p1", "m1")).toBeUndefined();
  });

  it("a model switch on the SAME runtime invalidates the answer", async () => {
    const h = harness();
    let release!: (v: unknown) => void;
    h.ask.mockReturnValue(new Promise((r) => (release = r)));
    const rt = runtime();
    h.setCurrent(rt);
    const pending = h.resolver.ensure(rt, "m1", "p1");
    await vi.waitFor(() => expect(h.ask).toHaveBeenCalled());
    rt.model = "m2";
    release({ contextWindow: 300_000, outputTokens: 16_000 });
    await pending;
    expect(rt.contextWindow).toBeUndefined();
    expect(h.save).not.toHaveBeenCalled();
  });
});

describe("ModelLimitsResolver.enrich", () => {
  const models = [
    { provider: "p1", model: "m1", contextLength: 0, maxOutputTokens: 0 },
    { provider: "p2", model: "m2", contextLength: 64_000, maxOutputTokens: 4_096 },
    { provider: "p3", model: "m3", contextLength: 128_000, maxOutputTokens: 0 },
  ];

  it("does nothing without a catalog", () => {
    const h = harness({ catalog: undefined });
    h.resolver.enrich(models);
    expect(h.limits.asked("p1", "m1")).toBe(false);
    expect(h.limits.asked("p3", "m3")).toBe(false);
    expect(h.getLimits).not.toHaveBeenCalled();
    expect(h.pushConfig).not.toHaveBeenCalled();
  });

  it("asks the catalog only for the models with a side missing, and pushes the config once", async () => {
    const h = harness();
    h.getLimits.mockImplementation(async (model: string): Promise<{ context?: number; output?: number }> =>
      model === "m1" ? { context: 32_000, output: 2_048 } : { context: 32_000 },
    );
    h.resolver.enrich(models);
    // Marked BEFORE the first await: a second config build cannot re-ask.
    expect(h.limits.asked("p1", "m1")).toBe(true);
    expect(h.limits.asked("p3", "m3")).toBe(true);
    expect(h.limits.asked("p2", "m2")).toBe(false);
    await settle();
    expect(h.getLimits.mock.calls).toEqual([
      ["m1", modelsDevProviderCandidates("p1", BASE_URL)],
      ["m3", modelsDevProviderCandidates("p3", BASE_URL)],
    ]);
    expect(h.limits.known("p1", "m1")).toEqual({ context: 32_000, output: 2_048 });
    expect(h.limits.known("p3", "m3")).toEqual({ context: 32_000 });
    expect(h.pushConfig).toHaveBeenCalledTimes(1);
  });

  it("does not push a config when nothing resolved", async () => {
    const h = harness();
    h.resolver.enrich([models[0]]);
    await settle();
    expect(h.getLimits).toHaveBeenCalledTimes(1);
    expect(h.pushConfig).not.toHaveBeenCalled();
  });

  it("skips a model already asked about", async () => {
    const h = harness();
    h.limits.markAsked("p1", "m1");
    h.resolver.enrich([models[0]]);
    expect(h.getLimits).not.toHaveBeenCalled();
    expect(h.pushConfig).not.toHaveBeenCalled();
  });

  it("does not mark or query when every model is already complete", () => {
    const h = harness();
    h.resolver.enrich([models[1]]);
    expect(h.getLimits).not.toHaveBeenCalled();
    expect(h.limits.asked("p2", "m2")).toBe(false);
  });

  it("survives a rejecting catalog: the other models still resolve, nothing throws", async () => {
    const h = harness();
    h.getLimits.mockImplementation(async (model: string): Promise<{ context?: number; output?: number }> => {
      if (model === "m1") throw new Error("offline");
      return { context: 32_000 };
    });
    h.resolver.enrich([models[0], models[2]]);
    await settle();
    expect(h.limits.known("p1", "m1")).toEqual({});
    expect(h.limits.known("p3", "m3")).toEqual({ context: 32_000 });
    expect(h.pushConfig).toHaveBeenCalledTimes(1);
  });
});
