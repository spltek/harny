import { describe, expect, it } from "vitest";
import { modelVerdicts } from "./config-payload";

const cfg = (over: Partial<{ activeProvider: string; availableModels: string[] }> = {}) => ({
  activeProvider: "openai",
  availableModels: ["gpt-4o"],
  ...over,
});

const fetched = (entries: [string, { id: string }[]][] = [["openai", [{ id: "gpt-4o" }]]]) =>
  new Map<string, readonly { id: string }[]>(entries);

describe("modelVerdicts", () => {
  it("takes the model and the provider from the session when it has them", () => {
    const v = modelVerdicts({
      cfg: cfg(),
      rt: { model: "gpt-4o", modelProvider: "anthropic" },
      providerModels: [{}],
      fetched: fetched(),
    });
    expect(v.model).toBe("gpt-4o");
    expect(v.provider).toBe("anthropic");
  });

  it("falls back to the config's active provider and to an empty model", () => {
    const v = modelVerdicts({ cfg: cfg(), rt: undefined, providerModels: [{}], fetched: fetched() });
    expect(v.model).toBe("");
    expect(v.provider).toBe("openai");
  });

  it("keeps the session's provider even when it is an empty string, and has no live list then", () => {
    const v = modelVerdicts({
      cfg: cfg(),
      rt: { model: "m", modelProvider: "" },
      providerModels: [{}],
      fetched: fetched(),
    });
    expect(v.provider).toBe("");
    expect(v.modelMissing).toBe(false);
  });

  it("has no live list either when nothing names a provider", () => {
    const v = modelVerdicts({
      cfg: { availableModels: ["gpt-4o"] } as never,
      rt: { model: "m", modelProvider: undefined } as never,
      providerModels: [{}],
      fetched: fetched(),
    });
    expect(v.provider).toBeUndefined();
    expect(v.modelMissing).toBe(false);
  });

  it("does not flag a model the live list of its provider contains", () => {
    const v = modelVerdicts({
      cfg: cfg(),
      rt: { model: "gpt-4o", modelProvider: "openai" },
      providerModels: [{}],
      fetched: fetched([["openai", [{ id: "gpt-4o" }, { id: "o3" }]]]),
    });
    expect(v.modelMissing).toBe(false);
  });

  it("flags a model the live list no longer contains", () => {
    const v = modelVerdicts({
      cfg: cfg(),
      rt: { model: "gone", modelProvider: "openai" },
      providerModels: [{}],
      fetched: fetched([["openai", [{ id: "gpt-4o" }]]]),
    });
    expect(v.modelMissing).toBe(true);
  });

  it("says nothing when the provider answered with an empty list", () => {
    const v = modelVerdicts({
      cfg: cfg(),
      rt: { model: "gone", modelProvider: "openai" },
      providerModels: [{}],
      fetched: fetched([["openai", []]]),
    });
    expect(v.modelMissing).toBe(false);
  });

  it("says nothing when the provider did not answer at all", () => {
    const v = modelVerdicts({
      cfg: cfg(),
      rt: { model: "gone", modelProvider: "missing-host" },
      providerModels: [{}],
      fetched: fetched([["openai", [{ id: "gpt-4o" }]]]),
    });
    expect(v.modelMissing).toBe(false);
  });

  it("says nothing when the session has no model", () => {
    const v = modelVerdicts({
      cfg: cfg(),
      rt: { model: "", modelProvider: "openai" },
      providerModels: [{}],
      fetched: fetched([["openai", [{ id: "gpt-4o" }]]]),
    });
    expect(v.modelMissing).toBe(false);
  });

  it("reads the list of the SESSION's provider, not of the config's", () => {
    const v = modelVerdicts({
      cfg: cfg({ activeProvider: "openai" }),
      rt: { model: "claude", modelProvider: "anthropic" },
      providerModels: [{}],
      fetched: fetched([
        ["openai", [{ id: "gpt-4o" }]],
        ["anthropic", [{ id: "claude" }]],
      ]),
    });
    expect(v.modelMissing).toBe(false);
  });

  it("has nothing to pick from with no live model and no configured one", () => {
    const v = modelVerdicts({
      cfg: cfg({ availableModels: [] }),
      rt: undefined,
      providerModels: [],
      fetched: fetched([["openai", []]]),
    });
    expect(v.noModels).toBe(true);
  });

  it("has something to pick from as soon as a host answered", () => {
    const v = modelVerdicts({
      cfg: cfg({ availableModels: [] }),
      rt: undefined,
      providerModels: [{}],
      fetched: fetched([["openai", [{ id: "gpt-4o" }]]]),
    });
    expect(v.noModels).toBe(false);
  });

  it("has something to pick from with only the configured models", () => {
    const v = modelVerdicts({
      cfg: cfg({ availableModels: ["gpt-4o"] }),
      rt: undefined,
      providerModels: [],
      fetched: fetched(),
    });
    expect(v.noModels).toBe(false);
  });

  it("treats a config without a model list as empty", () => {
    const v = modelVerdicts({
      cfg: { activeProvider: "openai", availableModels: undefined } as never,
      rt: undefined,
      providerModels: [],
      fetched: fetched(),
    });
    expect(v.noModels).toBe(true);
  });
});
