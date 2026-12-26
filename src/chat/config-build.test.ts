import { describe, expect, it, vi } from "vitest";
import { configPayload, type ConfigBuildDeps } from "./config-build";
import type { HarnyConfig } from "../core/config/types";
import type { ModelCatalogResult } from "./model-catalog";
import type { SessionRuntime } from "./session-registry";

const cfg = (over: Partial<HarnyConfig> = {}): HarnyConfig =>
  ({
    provider: "openai",
    apiKey: "sk-test",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o",
    maxTokens: 4096,
    availableModels: ["gpt-4o"],
    thinkingMode: "bool",
    thinkingLevel: "low",
    ...over,
  }) as HarnyConfig;

const catalog = (over: Partial<ModelCatalogResult> = {}): ModelCatalogResult => ({
  providerModels: [{ provider: "openai", model: "gpt-4o", contextLength: 128000 }],
  hostModelErrors: [],
  fetched: new Map([["openai", [{ id: "gpt-4o" }]]]),
  modelsDevError: false,
  ...over,
});

const rt = (over: Record<string, unknown> = {}): SessionRuntime =>
  ({ sessionId: "s1", agent: { streaming: false }, ...over }) as unknown as SessionRuntime;

function makeDeps(over: Partial<ConfigBuildDeps> = {}, catalogResult: Partial<ModelCatalogResult> = {}) {
  const list = vi.fn(async () => catalog(catalogResult));
  const deps: ConfigBuildDeps = {
    effective: () => cfg(),
    catalog: { list },
    active: () => undefined,
    limits: {
      ceilingsFor: () => ({ ctx: 100000, out: 8000 }),
      budgetWindow: () => 100000,
      budgetReserve: () => 8000,
    },
    workspace: { reporters: {}, interactiveHelp: false, configHome: "/cfg" },
    flags: { trusted: true, parallelCap: 3, targetPercent: () => 25 },
    skills: () => [{ name: "pdf", description: "Read PDFs" }],
    mcp: () => ({ servers: {}, statuses: [] }) as unknown as ConfigBuildDeps["mcp"] extends () => infer R ? R : never,
    ...over,
  };
  return { deps, list };
}

describe("configPayload — which providers are asked for their live lists", () => {
  it("asks the host-only providers AND the declared ones, once each", async () => {
    const { deps, list } = makeDeps({
      effective: () =>
        cfg({
          hostModelProviders: ["ollama", "openai"],
          providerModels: [
            { provider: "openai", model: "gpt-4o" },
            { provider: "anthropic", model: "claude" },
          ],
        }),
    });
    await configPayload(deps);
    expect(list).toHaveBeenCalledTimes(1);
    expect((list.mock.calls[0] as unknown[])[0]).toEqual(["ollama", "openai", "anthropic"]);
  });

  it("asks nobody when the config names no provider at all", async () => {
    const { deps, list } = makeDeps();
    await configPayload(deps);
    expect((list.mock.calls[0] as unknown[])[0]).toEqual([]);
  });

  it("hands the fetchHosts switch straight to the catalog (the first paint's no-network build)", async () => {
    const { deps, list } = makeDeps();
    await configPayload(deps, { fetchHosts: false });
    expect((list.mock.calls[0] as unknown[])[1]).toEqual({ fetchHosts: false });
    await configPayload(deps);
    expect((list.mock.calls[1] as unknown[])[1]).toEqual({});
  });
});

describe("configPayload — the header's verdicts", () => {
  it("flags a model the provider no longer lists", async () => {
    const { deps } = makeDeps({ active: () => rt({ model: "gpt-3.5", modelProvider: "openai" }) });
    const p = await configPayload(deps);
    expect(p.model).toBe("gpt-3.5");
    expect(p.activeProvider).toBe("openai");
    expect(p.modelMissing).toBe(true);
    expect(p.noModels).toBe(false);
  });

  it("leaves a live model alone and reports the config's provider when no session chose one", async () => {
    const { deps } = makeDeps(
      {
        active: () => rt({ model: "gpt-4o" }),
        effective: () => cfg({ activeProvider: "anthropic", availableModels: [] }),
      },
      { providerModels: [] },
    );
    const p = await configPayload(deps);
    expect(p.activeProvider).toBe("anthropic");
    expect(p.modelMissing).toBe(false);
    // Nothing to pick from: no host answered AND the config declares no models.
    expect(p.noModels).toBe(true);
  });
});

describe("configPayload — the sections it stitches together", () => {
  it("carries the workspace section (trust, folder, help, config folder)", async () => {
    const { deps } = makeDeps({
      workspace: { reporters: {}, interactiveHelp: true, configHome: "/data/config" },
    });
    const p = await configPayload(deps);
    expect(p.workspaceTrusted).toBe(true);
    expect(p.interactiveHelp).toBe(true);
    expect(p.configHome).toBe("/data/config");
  });

  it("carries the token-slider maxima and the output budget the request will send", async () => {
    const { deps } = makeDeps({ active: () => rt({ model: "gpt-4o", outputTokens: 2000 }) });
    const p = await configPayload(deps);
    expect(p.contextWindow).toBe(100000);
    expect(p.contextUsable).toBe(92000);
    expect(p.maxContextWindow).toBe(100000);
    expect(p.outputTokens).toBe(2000);
    expect(p.maxOutputTokens).toBe(8000);
  });

  it("carries the session's switches, the skills catalog and the MCP view", async () => {
    const mcp = { servers: { fs: { command: "x" } }, statuses: [{ name: "fs", ok: true, toolCount: 2 }] };
    const { deps } = makeDeps({
      active: () => rt({ mode: "agent" }),
      mcp: () => mcp as unknown as ReturnType<ConfigBuildDeps["mcp"]>,
    });
    const p = await configPayload(deps);
    expect(p.mode).toBe("agent");
    expect(p.maxParallelSubAgents).toBe(3);
    expect(p.skills).toEqual([{ name: "pdf", description: "Read PDFs" }]);
    expect(p.mcp).toBe(mcp);
  });

  it("reports the config it was built from: provider, models, thinking", async () => {
    const { deps } = makeDeps();
    const p = await configPayload(deps);
    expect(p.provider).toBe("openai");
    expect(p.models).toEqual(["gpt-4o"]);
    expect(p.thinkingMode).toBe("bool");
    expect(p.thinkingLevel).toBe("low");
    expect(p.hostModelErrors).toEqual([]);
    expect(p.providerModels).toEqual([{ provider: "openai", model: "gpt-4o", contextLength: 128000 }]);
  });

  it("shows an empty model list when the config declares none", async () => {
    const { deps } = makeDeps({ effective: () => cfg({ availableModels: undefined }) });
    expect((await configPayload(deps)).models).toEqual([]);
  });

  it("has a key when the provider needs none (a local endpoint)", async () => {
    const { deps } = makeDeps({
      effective: () => cfg({ apiKey: "", baseUrl: "http://localhost:11434/v1" }),
    });
    expect((await configPayload(deps)).hasKey).toBe(true);
  });

  it("has NO key when the provider needs one and none is set", async () => {
    const { deps } = makeDeps({ effective: () => cfg({ apiKey: "" }) });
    expect((await configPayload(deps)).hasKey).toBe(false);
  });

  it("warns about models.dev ONLY when it is unreachable and a limit is missing", async () => {
    const { deps } = makeDeps({}, { modelsDevError: true });
    expect((await configPayload(deps)).modelsDevError).toBe(true);
    const quiet = makeDeps({}, { modelsDevError: false });
    // Absent, not false: the panel shows the warning on the key, not on its value.
    expect("modelsDevError" in (await configPayload(quiet.deps))).toBe(false);
  });
});
