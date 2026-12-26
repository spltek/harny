import { describe, expect, it, vi } from "vitest";
import { DEFAULT_CONTEXT_WINDOW, DEFAULT_OUTPUT_TOKENS } from "../core/config/context-window";
import { limitsPayload, type LimitFacts } from "./config-limits";
import type { SessionRuntime } from "./session-registry";

/** Facts whose model declares its own limits (so nothing falls back to the global ceiling). */
function facts(over: Partial<LimitFacts> = {}): LimitFacts {
  return {
    ceilingsFor: () => ({ ctx: 400_000, out: 64_000 }),
    budgetWindow: () => 400_000,
    budgetReserve: () => 16_000,
    ...over,
  };
}

/** A runtime carrying only what the payload reads: the detected window and the session's tokens. */
function runtime(over: Record<string, unknown> = {}): SessionRuntime {
  return { contextWindow: 200_000, outputTokens: undefined, ...over } as unknown as SessionRuntime;
}

describe("limitsPayload", () => {
  it("bounds both sliders by the model's own limits", () => {
    const limits = limitsPayload({ facts: facts() });
    expect(limits.maxContextWindow).toBe(400_000);
    expect(limits.maxOutputTokens).toBe(64_000);
  });

  it("uses the session's detected window, not the model's ceiling", () => {
    // The window the PROVIDER reported is the bar's base: it can be below the model's maximum.
    expect(limitsPayload({ rt: runtime({ contextWindow: 200_000 }), facts: facts() }).contextWindow).toBe(200_000);
  });

  it("falls back to the default window when the session never reported one", () => {
    expect(limitsPayload({ rt: runtime({ contextWindow: undefined }), facts: facts() }).contextWindow).toBe(
      DEFAULT_CONTEXT_WINDOW,
    );
  });

  it("clamps a detected window that exceeds the model's ceiling", () => {
    const limits = limitsPayload({ rt: runtime({ contextWindow: 9_000_000 }), facts: facts() });
    expect(limits.contextWindow).toBe(400_000);
  });

  it("computes the usable context from the budget window and reserve", () => {
    const budgetWindow = vi.fn(() => 300_000);
    const budgetReserve = vi.fn(() => 20_000);
    const limits = limitsPayload({ rt: runtime(), facts: facts({ budgetWindow, budgetReserve }) });
    expect(limits.contextUsable).toBe(280_000);
  });

  it("shows the session's own output budget", () => {
    const limits = limitsPayload({ rt: runtime({ outputTokens: 12_345 }), facts: facts() });
    expect(limits.outputTokens).toBe(12_345);
  });

  it("shows the config default when the session has no override", () => {
    const limits = limitsPayload({ rt: runtime(), maxTokens: 32_000, facts: facts() });
    expect(limits.outputTokens).toBe(32_000);
  });

  it("falls back to the built-in output budget when no config default exists", () => {
    const limits = limitsPayload({ facts: facts() });
    expect(limits.outputTokens).toBe(DEFAULT_OUTPUT_TOKENS);
  });

  it("never shows an output budget above the model's real maximum", () => {
    const limits = limitsPayload({
      rt: runtime({ outputTokens: 999_999 }),
      facts: facts({ ceilingsFor: () => ({ ctx: 400_000, out: 8_192 }) }),
    });
    expect(limits.outputTokens).toBe(8_192);
  });

  it("asks the facts for the limits of THIS session's model", () => {
    const ceilingsFor = vi.fn(() => ({ ctx: 400_000, out: 64_000 }));
    limitsPayload({ provider: "p", model: "m", facts: facts({ ceilingsFor }) });
    expect(ceilingsFor).toHaveBeenCalledWith("p", "m");
  });

  it("hands the SESSION's runtime to the budget facts", () => {
    const rt = runtime();
    const budgetWindow = vi.fn(() => 300_000);
    const budgetReserve = vi.fn(() => 20_000);
    limitsPayload({ rt, facts: facts({ budgetWindow, budgetReserve }) });
    expect(budgetWindow).toHaveBeenCalledWith(rt);
    expect(budgetReserve).toHaveBeenCalledWith(rt);
  });
});
