import { describe, it, expect, vi, beforeEach } from "vitest";
import { CONFIG, buildHarness, resetSharedState, resolveWith, state } from "../../tests/helpers/chat-view-harness";
import { ProviderCatalog } from "../core/config/types";

vi.mock("../logger", () => ({ infoLog: vi.fn(), debugLog: vi.fn() }));
vi.mock("vscode", async () => (await import("../../tests/helpers/chat-view-mock-state")).vscodeModule());

/**
 * The provider editor: the host model list is fetched once and cached, a provider without a baseUrl is
 * reported red, the editor posts and saves the raw map, export/import round-trip through a file, and a
 * test fires a live fetch — plus the model-selection rules (named overrides, the thinking default on
 * reasoning models, an explicit session level kept).
 *
 * Split out of `chat-view.test.ts`. The harness (the vscode mock state, the store, the provider) is
 * shared, see `tests/helpers/chat-view-harness.ts`.
 */
beforeEach(() => resetSharedState());

describe("ChatViewProvider providers and model list", () => {
  it("setModel with a named provider applies its overrides", async () => {
    const { provider, agentConfig } = buildHarness({
      providerEntry: {
        name: "opencode-go",
        baseUrl: "https://x/v1",
        apiKey: "sk",
        enableThinking: true,
        thinkingMode: "effort",
        maxTokens: 123,
        models: [{ id: "m1", input: ["text", "image"] }],
      },
    });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "m1", provider: "opencode-go" });
    // The config THIS session's agent reads at the next turn.
    expect(agentConfig("s1")).toMatchObject({
      activeProvider: "opencode-go",
      baseUrl: "https://x/v1",
      maxTokens: 123,
      thinkingMode: "effort",
      availableModels: ["m1"],
    });
  });

  it("setModel defaults thinking to medium on reasoning-capable providers", async () => {
    const { provider, agentConfig, store } = buildHarness({
      providerEntry: {
        name: "opencode-go",
        baseUrl: "https://x/v1",
        apiKey: "sk",
        thinkingMode: "effort",
        models: [{ id: "m1" }],
      },
    });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "m1", provider: "opencode-go" });
    // Medium is saved as the session default for the new model selection.
    expect(store.saveSettings).toHaveBeenCalledWith(
      "s1",
      expect.objectContaining({ model: "m1", modelProvider: "opencode-go", thinkingLevel: "medium" }),
    );
    // The runtime overrides carry the default so requests send reasoning_effort.
    expect(agentConfig("s1")).toMatchObject({ thinkingLevel: "medium" });
  });

  it("setModel keeps an explicit session thinking level (no default overwrite)", async () => {
    const { provider, agentConfig, store } = buildHarness({
      providerEntry: {
        name: "opencode-go",
        baseUrl: "https://x/v1",
        apiKey: "sk",
        thinkingMode: "effort",
        models: [{ id: "m1" }],
      },
    });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    await provider.createNew(); // s2 (s1 now inactive? no: s2 active)
    // Set an explicit level on the active session first, then pick a model.
    await handler({ type: "setThinkingLevel", level: "high" });
    await handler({ type: "setModel", model: "m1", provider: "opencode-go" });
    expect(agentConfig("s2")).toMatchObject({ thinkingLevel: "high" });
    expect(store.saveSettings).not.toHaveBeenCalledWith(
      "s2",
      expect.objectContaining({ model: "m1", thinkingLevel: "medium" }),
    );
  });

  it("setModel on a provider without reasoning leaves no thinking default", async () => {
    const { provider, agentConfig, store } = buildHarness({
      providerEntry: {
        name: "plain",
        baseUrl: "https://x/v1",
        apiKey: "sk",
        thinkingMode: "unspecified",
        models: [{ id: "m1" }],
      },
    });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "m1", provider: "plain" });
    // `thinkingLevel: undefined` DELETES the key: a non-reasoning provider must not
    // receive a stale level (it would be sent as an unsupported param).
    expect(agentConfig("s1")).toMatchObject({ thinkingMode: "unspecified" });
    expect(agentConfig("s1")).not.toHaveProperty("thinkingLevel");
    expect(store.saveSettings).toHaveBeenCalledWith(
      "s1",
      expect.objectContaining({ model: "m1", modelProvider: "plain" }),
    );
  });

  it("buildConfig fetches and caches the host model list", async () => {
    const fetchModels = vi.fn(async () => ["h1", "h2"]);
    const { provider } = buildHarness({
      config: { ...CONFIG, hostModelProviders: ["opencode-go"] },
      providerEntry: { name: "opencode-go", baseUrl: "https://x/v1", apiKey: "k", models: [] },
      fetchModels,
    });
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "getConfig" });
    await handler({ type: "getConfig" });
    const configPosts = view.webview.postMessage.mock.calls.map((c) => c[0] as any).filter((m) => m.type === "config");
    const cfg = configPosts[configPosts.length - 1].config;
    expect(cfg.providerModels).toContainEqual({ provider: "opencode-go", model: "h1" });
    expect(fetchModels).toHaveBeenCalledTimes(1); // cached (HOST_CACHE_TTL)
  });

  it("buildConfig fetches EVERY provider (declared models included) and shows only live lists", async () => {
    const fetchModels = vi.fn(async () => ["d1", "d2"]);
    const { provider } = buildHarness({
      // "opencode-go" declares a model in the config; "host-only" does not.
      // getProvider is mocked to the SAME entry for any name, so both must
      // be fetched (2 calls) and the stale declared list must NOT show.
      config: {
        ...CONFIG,
        providerModels: [{ provider: "opencode-go", model: "stale-declared" }],
        hostModelProviders: ["host-only"],
      },
      providerEntry: {
        name: "opencode-go",
        baseUrl: "https://declared/v1",
        apiKey: "k",
        models: [{ id: "stale-declared" }],
      },
      fetchModels,
    });
    const { handler, view } = resolveWith(provider);
    await handler({ type: "getConfig" });
    const configPosts = view.webview.postMessage.mock.calls.map((c) => c[0] as any).filter((m) => m.type === "config");
    const cfg = configPosts[configPosts.length - 1].config;
    // The stale declared list is NOT shown: only the fetched live lists are.
    expect(cfg.providerModels).not.toContainEqual({ provider: "opencode-go", model: "stale-declared" });
    expect(cfg.providerModels).toContainEqual({ provider: "opencode-go", model: "d1" });
    // The DECLARED provider got fetched like any other (before the fix it was
    // never fetched: only hostModelProviders were).
    expect(fetchModels).toHaveBeenCalledWith(expect.objectContaining({ baseUrl: "https://declared/v1" }));
  });

  it("buildConfig reports a red error for a provider without baseUrl", async () => {
    const { provider } = buildHarness({
      config: { ...CONFIG, hostModelProviders: ["no-base"] },
      providerEntry: undefined, // getProvider returns nothing
      fetchModels: vi.fn(async () => []),
    });
    const { handler, view } = resolveWith(provider);
    await handler({ type: "getConfig" });
    const configPosts = view.webview.postMessage.mock.calls.map((c) => c[0] as any).filter((m) => m.type === "config");
    const cfg = configPosts[configPosts.length - 1].config;
    expect(cfg.hostModelErrors).toContainEqual({ provider: "no-base", error: "no baseUrl configured" });
  });

  it("getProvidersEditor posts the raw provider map from the config file", async () => {
    const { provider } = buildHarness({
      providers: {
        getProvider: vi.fn(),
        saveModelSelection: vi.fn(),
        readProvidersEditor: vi.fn(() => ({
          activeProvider: "llamacpp",
          providers: { llamacpp: { baseUrl: "http://localhost:8090/v1" } },
        })),
        saveProvidersEditor: vi.fn(() => true),
      } as unknown as ProviderCatalog,
    });
    const { handler, view } = resolveWith(provider);
    await handler({ type: "getProvidersEditor" });
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "providersEditor",
        data: expect.objectContaining({ activeProvider: "llamacpp" }),
      }),
    );
  });

  it("saveProviders persists the editor data and refreshes the config", async () => {
    const saveProvidersEditor = vi.fn(() => true);
    const { provider } = buildHarness({
      providers: {
        getProvider: vi.fn(),
        saveModelSelection: vi.fn(),
        readProvidersEditor: vi.fn(() => ({ providers: {} })),
        saveProvidersEditor,
      } as unknown as ProviderCatalog,
    });
    const { handler, view } = resolveWith(provider);
    await handler({
      type: "saveProviders",
      data: { activeProvider: "x", providers: { x: { baseUrl: "http://x/v1" } } },
    });
    expect(saveProvidersEditor).toHaveBeenCalledWith({
      activeProvider: "x",
      providers: { x: { baseUrl: "http://x/v1" } },
    });
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "providersSaved", ok: true }),
    );
  });

  it("saveProviders failure replies providersSaved ok:false", async () => {
    const { provider } = buildHarness({
      providers: {
        getProvider: vi.fn(),
        saveModelSelection: vi.fn(),
        readProvidersEditor: vi.fn(() => ({ providers: {} })),
        saveProvidersEditor: vi.fn(() => false),
      } as unknown as ProviderCatalog,
    });
    const { handler, view } = resolveWith(provider);
    await handler({ type: "saveProviders", data: { providers: {} } });
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "providersSaved", ok: false }),
    );
  });

  it("exportProviders writes the config to the chosen file", async () => {
    const exportProviders = vi.fn(() => ({ providers: { a: { baseUrl: "http://a/v1" } }, provider: "a" }));
    const { provider } = buildHarness({
      providers: { getProvider: vi.fn(), saveModelSelection: vi.fn(), exportProviders } as unknown as ProviderCatalog,
    });
    const { handler, view } = resolveWith(provider);
    state.showSaveDialog.mockResolvedValue({ fsPath: "/tmp/out.json" });
    state.fsWriteFile.mockClear();
    await handler({ type: "exportProviders" });
    expect(exportProviders).toHaveBeenCalled();
    expect(state.fsWriteFile).toHaveBeenCalled();
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "providersExported", ok: true }),
    );
  });

  it("exportProviders cancelled writes nothing", async () => {
    const exportProviders = vi.fn(() => ({ providers: { a: { baseUrl: "http://a/v1" } } }));
    const { provider } = buildHarness({
      providers: { getProvider: vi.fn(), saveModelSelection: vi.fn(), exportProviders } as unknown as ProviderCatalog,
    });
    const { handler } = resolveWith(provider);
    state.showSaveDialog.mockResolvedValue(undefined);
    state.fsWriteFile.mockClear();
    await handler({ type: "exportProviders" });
    expect(state.fsWriteFile).not.toHaveBeenCalled();
  });

  it("importProviders reads the file and MERGES it into the config", async () => {
    const importProviders = vi.fn(() => true);
    const readProvidersEditor = vi.fn(() => ({ providers: { a: { baseUrl: "http://a/v1" } } }));
    const { provider } = buildHarness({
      providers: {
        getProvider: vi.fn(),
        saveModelSelection: vi.fn(),
        importProviders,
        readProvidersEditor,
      } as unknown as ProviderCatalog,
    });
    const { handler, view } = resolveWith(provider);
    state.showOpenDialog.mockResolvedValue([{ fsPath: "/tmp/in.json" }]);
    state.fsReadFile.mockResolvedValue(new TextEncoder().encode('{"providers":{"a":{"baseUrl":"http://a/v1"}}}'));
    await handler({ type: "importProviders" });
    expect(importProviders).toHaveBeenCalledWith(expect.anything(), "merge");
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "providersImported", ok: true }),
    );
    expect(view.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "providersEditor" }));
  });

  it("importProviders reports an invalid file", async () => {
    const importProviders = vi.fn(() => false);
    const { provider } = buildHarness({
      providers: {
        getProvider: vi.fn(),
        saveModelSelection: vi.fn(),
        importProviders,
        readProvidersEditor: vi.fn(() => ({ providers: {} })),
      } as unknown as ProviderCatalog,
    });
    const { handler, view } = resolveWith(provider);
    state.showOpenDialog.mockResolvedValue([{ fsPath: "/tmp/in.json" }]);
    state.fsReadFile.mockResolvedValue(new TextEncoder().encode('{"nope":true}'));
    await handler({ type: "importProviders" });
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "providersImported", ok: false }),
    );
  });

  it("testProvider fetches live models and posts the outcome", async () => {
    const fetchModels = vi.fn(async () => ["m1", "m2"]);
    const { provider } = buildHarness({ fetchModels });
    const { handler, view } = resolveWith(provider);
    await handler({ type: "testProvider", data: { baseUrl: "http://localhost:8090/v1", apiKey: "k" } });
    expect(fetchModels).toHaveBeenCalledWith({ baseUrl: "http://localhost:8090/v1", apiKey: "k" });
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "providersTested", ok: true, models: ["m1", "m2"] }),
    );
  });

  it("testProvider failure posts the error", async () => {
    const { provider } = buildHarness({
      fetchModels: vi.fn(async () => {
        throw new Error("HTTP 500");
      }),
    });
    const { handler, view } = resolveWith(provider);
    await handler({ type: "testProvider", data: { baseUrl: "http://x/v1" } });
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "providersTested", ok: false, error: "HTTP 500" }),
    );
  });
});
