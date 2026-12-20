import { describe, expect, it } from "vitest";
import { buildModelGroups, filterModelGroups, formatContext, modelLimitsLabel } from "./model-state";
import type { ConfigState } from "./state";

const config = (patch: Partial<ConfigState>): ConfigState => ({
  provider: "openai",
  model: "gpt",
  hasKey: true,
  ...patch,
});

describe("model-state", () => {
  it("formats token limits without losing unknown values", () => {
    expect(formatContext(999)).toBe("999");
    expect(formatContext(128000)).toBe("128k");
    expect(formatContext(1_000_000)).toBe("1M");
    expect(formatContext(1_500_000)).toBe("1.5M");
    expect(modelLimitsLabel({ contextLength: 128000 })).toBe(" · 128k · out -");
    expect(modelLimitsLabel()).toBe(" · - · out -");
  });

  it("sorts provider groups and models while preserving their limits", () => {
    const groups = buildModelGroups(
      config({
        providerModels: [
          { provider: "z", model: "beta", contextLength: 200000 },
          { provider: "a", model: "zeta" },
          { provider: "a", model: "alpha", maxOutputTokens: 8192 },
        ],
      }),
    );
    expect(groups.map((g) => g.provider)).toEqual(["a", "z"]);
    expect(groups[0].models.map((m) => m.model)).toEqual(["alpha", "zeta"]);
    expect(groups[0].models[0].maxOutputTokens).toBe(8192);
  });

  it("keeps failed providers visible and supplies the legacy error fallback", () => {
    const groups = buildModelGroups(
      config({
        providerModels: [{ provider: "a", model: "alpha" }],
        hostModelErrors: [
          { provider: "a", error: "offline" },
          { provider: "b", error: "" },
        ],
      }),
    );
    expect(groups).toEqual([
      {
        provider: "a",
        models: [{ model: "alpha", contextLength: undefined, maxOutputTokens: undefined }],
        error: "offline",
      },
      { provider: "b", models: [], error: "GET /v1/models failed" },
    ]);
  });

  it("keeps a whole provider group on a provider match and filters models otherwise", () => {
    const groups = buildModelGroups(
      config({
        providerModels: [
          { provider: "OpenAI", model: "gpt-4" },
          { provider: "OpenAI", model: "o3" },
          { provider: "Local", model: "gpt-lite" },
          { provider: "Other", model: "claude" },
        ],
      }),
    );
    expect(filterModelGroups(groups, " openai ").map((v) => v.models.map((m) => m.model))).toEqual([["gpt-4", "o3"]]);
    expect(filterModelGroups(groups, "gpt").map((v) => [v.group.provider, v.models.map((m) => m.model)])).toEqual([
      ["Local", ["gpt-lite"]],
      ["OpenAI", ["gpt-4"]],
    ]);
  });

  it("falls back to the flat model list and then the current model", () => {
    expect(buildModelGroups(config({ models: ["z", "a"] }))[0].models.map((m) => m.model)).toEqual(["a", "z"]);
    expect(buildModelGroups(config({ model: "only" }))).toEqual([{ provider: "", models: [{ model: "only" }] }]);
  });
});
