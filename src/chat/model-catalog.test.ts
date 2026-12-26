import { describe, expect, it } from "vitest";
import type { ModelInfo } from "../core/llm/model-list";
import type { ModelLimits } from "./model-limit-store";
import { ModelCatalog, type CatalogModel } from "./model-catalog";

/** Fakes that record what the module ASKS FOR, so the wiring (not only the output) is pinned. */
function harness(
  opts: {
    lists?: Record<string, ModelInfo[] | Error>;
    known?: Record<string, ModelLimits>;
    reachable?: boolean;
    noCatalog?: boolean;
  } = {},
) {
  const lists = opts.lists ?? {};
  const known = opts.known ?? {};
  const fetchedNames: string[] = [];
  const remembered: { provider: string; model: string; limits: ModelLimits }[] = [];
  const enriched: CatalogModel[][] = [];
  const catalog = new ModelCatalog({
    hostModels: {
      models: async (name) => {
        fetchedNames.push(name);
        const list = lists[name] ?? [];
        if (list instanceof Error) throw list;
        return list;
      },
    },
    limits: {
      known: (provider, model) => known[`${provider}|${model}`] ?? {},
      remember: (provider, model, limits) => {
        remembered.push({ provider: provider ?? "", model, limits });
        return true;
      },
    },
    modelLimits: {
      enrich: (providerModels) => {
        enriched.push(providerModels);
      },
    },
    ...(opts.noCatalog ? {} : { modelsDev: { isReachable: () => opts.reachable !== false } }),
  });
  return { catalog, fetchedNames, remembered, enriched };
}

describe("ModelCatalog", () => {
  it("turns the live host lists into dropdown rows", async () => {
    const { catalog } = harness({
      lists: {
        openai: [{ id: "gpt-5", contextLength: 400_000, maxOutputTokens: 128_000 }, { id: "gpt-5-mini" }],
        ollama: [{ id: "llama3" }],
      },
    });

    const res = await catalog.list(["openai", "ollama"]);

    expect(res.providerModels).toEqual([
      { provider: "openai", model: "gpt-5", contextLength: 400_000, maxOutputTokens: 128_000 },
      // A limit the host does NOT report is ABSENT, not 0: the panel shows "unknown".
      { provider: "openai", model: "gpt-5-mini" },
      { provider: "ollama", model: "llama3" },
    ]);
    expect(res.hostModelErrors).toEqual([]);
  });

  it("reports a provider whose fetch failed, and keeps the others", async () => {
    const { catalog } = harness({
      lists: { dead: new Error("connection refused"), live: [{ id: "m1" }] },
    });

    const res = await catalog.list(["dead", "live"]);

    expect(res.hostModelErrors).toEqual([{ provider: "dead", error: "connection refused" }]);
    expect(res.providerModels).toEqual([{ provider: "live", model: "m1" }]);
    // The failed provider is absent from the raw map too: there is nothing to check against.
    expect([...res.fetched.keys()]).toEqual(["live"]);
  });

  it("prints a rejection that is not an Error", async () => {
    const { catalog } = harness({ lists: { weird: new Error("x") } });
    // A bare string rejection (`Promise.reject("boom")`) still has to read as a message.
    const res = await new ModelCatalog({
      hostModels: { models: () => Promise.reject("boom") },
      limits: { known: () => ({}), remember: () => true },
      modelLimits: { enrich: () => {} },
    }).list(["weird"]);

    expect(res.hostModelErrors).toEqual([{ provider: "weird", error: "boom" }]);
    expect((await catalog.list(["weird"])).hostModelErrors[0].error).toBe("x");
  });

  it("asks nothing when the build says not to fetch (first paint)", async () => {
    const { catalog, fetchedNames } = harness({ lists: { openai: [{ id: "gpt-5" }] } });

    const res = await catalog.list(["openai"], { fetchHosts: false });

    expect(fetchedNames).toEqual([]);
    expect(res.providerModels).toEqual([]);
    expect(res.hostModelErrors).toEqual([]);
  });

  it("fetches by default, when opts are omitted", async () => {
    const { catalog, fetchedNames } = harness({ lists: { openai: [{ id: "gpt-5" }] } });

    await catalog.list(["openai"]);

    expect(fetchedNames).toEqual(["openai"]);
  });

  it("asks nothing when there is no provider to ask", async () => {
    const { catalog, fetchedNames } = harness();

    const res = await catalog.list([]);

    expect(fetchedNames).toEqual([]);
    expect(res.providerModels).toEqual([]);
  });

  it("fills a limit the host did not report from the cache", async () => {
    const { catalog } = harness({
      lists: { openrouter: [{ id: "m1" }] },
      known: { "openrouter|m1": { context: 200_000, output: 64_000 } },
    });

    const res = await catalog.list(["openrouter"]);

    expect(res.providerModels).toEqual([
      { provider: "openrouter", model: "m1", contextLength: 200_000, maxOutputTokens: 64_000 },
    ]);
  });

  it("never lets the cache override what the host DID report", async () => {
    const { catalog } = harness({
      lists: { openrouter: [{ id: "m1", contextLength: 1_000_000, maxOutputTokens: 32_000 }] },
      known: { "openrouter|m1": { context: 200_000, output: 64_000 } },
    });

    const res = await catalog.list(["openrouter"]);

    expect(res.providerModels).toEqual([
      { provider: "openrouter", model: "m1", contextLength: 1_000_000, maxOutputTokens: 32_000 },
    ]);
  });

  it("fills only the side that is missing", async () => {
    const { catalog } = harness({
      lists: { openrouter: [{ id: "m1", contextLength: 1_000_000 }] },
      known: { "openrouter|m1": { context: 200_000, output: 64_000 } },
    });

    const res = await catalog.list(["openrouter"]);

    expect(res.providerModels).toEqual([
      { provider: "openrouter", model: "m1", contextLength: 1_000_000, maxOutputTokens: 64_000 },
    ]);
  });

  it("ignores a cached limit of 0 (unknown, not a real ceiling)", async () => {
    const { catalog } = harness({
      lists: { openrouter: [{ id: "m1" }] },
      known: { "openrouter|m1": { context: 0, output: 0 } },
    });

    const res = await catalog.list(["openrouter"]);

    expect(res.providerModels).toEqual([{ provider: "openrouter", model: "m1" }]);
  });

  it("remembers what the list RESOLVED to, so the next build reuses it", async () => {
    const { catalog, remembered } = harness({
      lists: { openrouter: [{ id: "reported", contextLength: 500_000 }], plain: [{ id: "bare" }] },
      known: { "plain|bare": { context: 111_111 } },
    });

    await catalog.list(["openrouter", "plain"]);

    expect(remembered).toEqual([
      { provider: "openrouter", model: "reported", limits: { context: 500_000, output: undefined } },
      { provider: "plain", model: "bare", limits: { context: 111_111, output: undefined } },
    ]);
  });

  it("hands the finished list to models.dev for the still-missing limits", async () => {
    const { catalog, enriched } = harness({ lists: { openrouter: [{ id: "m1" }] } });

    const res = await catalog.list(["openrouter"]);

    expect(enriched).toEqual([[{ provider: "openrouter", model: "m1" }]]);
    // The same rows the caller receives: the background pass fills THIS list, not a copy.
    expect(enriched[0]).toEqual(res.providerModels);
  });

  it("warns only when the catalog is unreachable AND a limit is missing", async () => {
    const unreachable = harness({ lists: { p: [{ id: "m1" }] }, reachable: false });

    expect((await unreachable.catalog.list(["p"])).modelsDevError).toBe(true);
  });

  it("stays quiet when the catalog is reachable", async () => {
    const { catalog } = harness({ lists: { p: [{ id: "m1" }] }, reachable: true });

    expect((await catalog.list(["p"])).modelsDevError).toBe(false);
  });

  it("stays quiet when the catalog is unreachable but nothing is missing", async () => {
    const { catalog } = harness({
      lists: { p: [{ id: "m1", contextLength: 1, maxOutputTokens: 2 }] },
      reachable: false,
    });

    expect((await catalog.list(["p"])).modelsDevError).toBe(false);
  });

  it("warns when only the OUTPUT limit is missing", async () => {
    const { catalog } = harness({
      lists: { p: [{ id: "m1", contextLength: 1 }] },
      reachable: false,
    });

    expect((await catalog.list(["p"])).modelsDevError).toBe(true);
  });

  it("warns when only the CONTEXT limit is missing", async () => {
    const { catalog } = harness({
      lists: { p: [{ id: "m1", maxOutputTokens: 2 }] },
      reachable: false,
    });

    expect((await catalog.list(["p"])).modelsDevError).toBe(true);
  });

  it("warns when ONE model of the list is incomplete and the others are fine", async () => {
    // `some`, not `every`: a single row missing a limit is what the warning is about.
    const { catalog } = harness({
      lists: { p: [{ id: "complete", contextLength: 1, maxOutputTokens: 2 }, { id: "bare" }] },
      reachable: false,
    });

    expect((await catalog.list(["p"])).modelsDevError).toBe(true);
  });

  it("stays quiet when no catalog is configured at all", async () => {
    const { catalog } = harness({ lists: { p: [{ id: "m1" }] }, noCatalog: true });

    expect((await catalog.list(["p"])).modelsDevError).toBe(false);
  });

  it("returns the raw lists so the caller can check the session's model", async () => {
    const { catalog } = harness({ lists: { openai: [{ id: "gpt-5" }, { id: "gpt-4" }] } });

    const res = await catalog.list(["openai"]);

    expect(res.fetched.get("openai")?.map((m) => m.id)).toEqual(["gpt-5", "gpt-4"]);
    // The error of one provider is recorded BEFORE the rows of the next: no cross-talk.
    expect(res.providerModels.filter((m) => m.provider === "openai")).toHaveLength(2);
  });
});
