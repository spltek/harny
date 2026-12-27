import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  CONFIG,
  buildHarness,
  flushConfigPush,
  resetSharedState,
  resolveWith,
} from "../../tests/helpers/chat-view-harness";
import { LLMProviderFactory } from "../core/llm/types";
import { Compactor, DEFAULT_COMPACTION } from "../core/sessions/compactor";

vi.mock("../logger", () => ({ infoLog: vi.fn(), debugLog: vi.fn() }));
vi.mock("vscode", async () => (await import("../../tests/helpers/chat-view-mock-state")).vscodeModule());

/**
 * The config-knobs suites: a per-session model (and where it persists), the context window the
 * provider states, the token ceilings it clamps, and the live reload of output tokens and
 * temperature when settings change under an open panel.
 *
 * Split out of `chat-view.test.ts`. The harness (the vscode mock state, the store, the provider) is
 * shared, see `tests/helpers/chat-view-harness.ts`.
 */
beforeEach(() => resetSharedState());

describe("ChatViewProvider per-session model", () => {
  it("setModel stores and persists the selection on the active session", async () => {
    const { store, registry, provider } = buildHarness();
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "gemma.gguf", provider: "llamacpp" });

    const rt = registry.get("s1")!;
    expect(rt.model).toBe("gemma.gguf");
    expect(rt.modelProvider).toBe("llamacpp");
    expect(store.saveSettings).toHaveBeenCalledWith(
      "s1",
      expect.objectContaining({ model: "gemma.gguf", modelProvider: "llamacpp" }),
    );
  });

  it("setModel carries the stable session id + the provider's declared session/static headers into the runtime config", async () => {
    const { provider, agentConfig } = buildHarness({
      providerEntry: {
        baseUrl: "https://opencode.ai/go/v1",
        apiKey: "go-key",
        maxTokens: 16384,
        sessionHeader: "x-opencode-session",
        extraHeaders: { "X-Origin": "harny" },
        models: [{ id: "deepseek-v4-pro" }],
      } as any,
    });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1 (active runtime with a session id)
    await handler({ type: "setModel", model: "deepseek-v4-pro", provider: "opencode-go" });
    expect(agentConfig("s1")).toMatchObject({
      // Not `expect.any(String)`: the id must be THIS session's, which is exactly what
      // the old shared layer could not promise (it held whichever tab was visible).
      sessionId: "s1",
      sessionHeader: "x-opencode-session",
      extraHeaders: { "X-Origin": "harny" },
    });
  });

  it("gives every session its OWN override layer: a switch never rewrites another session's config", async () => {
    const { registry, provider, agentConfig } = buildHarness();
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1: no model
    // A session with no model leaves its layer EMPTY: the config chain owns everything.
    expect(agentConfig("s1")).toEqual(CONFIG);

    registry.create(); // s2
    await handler({ type: "switchTab", id: "s2" }); // s2 active, no model
    await handler({ type: "setModel", model: "deepseek-v4-pro", provider: "opencode-go" }); // on s2
    expect(registry.get("s2")!.model).toBe("deepseek-v4-pro");
    expect(agentConfig("s2")).toMatchObject({ model: "deepseek-v4-pro" });

    // THE REGRESSION: switching away must not touch s2. The layer used to be one
    // shared object, so activating a session with no model CLEARED it — and the
    // next turn of a run in s2 went out with the config file's model and no
    // `x-opencode-session` (400 MissingSessionID), or, switching to another
    // session WITH a model, under that session's model and id.
    await handler({ type: "switchTab", id: "s1" });
    expect(agentConfig("s2")).toMatchObject({ model: "deepseek-v4-pro", sessionId: "s2" });
    expect(agentConfig("s1")).toEqual(CONFIG);

    // …and switching back re-derives s2 from its own runtime, unchanged.
    await handler({ type: "switchTab", id: "s2" });
    expect(agentConfig("s2")).toMatchObject({ model: "deepseek-v4-pro", sessionId: "s2" });
  });

  it("opening a NEW session never touches an OPEN session's request identity (the MissingSessionID bug)", async () => {
    const { provider, agentConfig } = buildHarness({
      providerEntry: {
        name: "opencode-go",
        baseUrl: "https://opencode.ai/go/v1",
        apiKey: "go-key",
        sessionHeader: "x-opencode-session",
        models: [{ id: "deepseek-v4-pro" }],
      } as any,
    });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "deepseek-v4-pro", provider: "opencode-go" });
    const before = agentConfig("s1");
    expect(before).toMatchObject({
      sessionId: "s1",
      sessionHeader: "x-opencode-session",
      model: "deepseek-v4-pro",
    });

    // The reported bug, exactly: a session is RUNNING (it reads its config at every
    // turn) and the user opens a new one. The runtime layer used to be one shared
    // object, and activating a session with no model CLEARED it — so the running
    // session's next request went out with the config-file model and NO
    // `x-opencode-session` (OpenCode Go: 400 MissingSessionID). Reopening the session
    // restored the layer, which is why it "worked again" after a close and a reopen.
    await provider.createNew(); // s2: brand new, no model
    expect(agentConfig("s1")).toEqual(before);
    expect(agentConfig("s2")).toEqual(CONFIG);
  });

  it("keeps two sessions' models apart, whichever tab is visible", async () => {
    const { provider, agentConfig } = buildHarness({
      providerEntry: { name: "p", baseUrl: "https://x/v1", models: [{ id: "m1" }, { id: "m2" }] },
    });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "m1", provider: "p" });
    await provider.createNew(); // s2 (now active)
    await handler({ type: "setModel", model: "m2", provider: "p" });

    // Switching to a session WITH a model used to write ITS model into the shared
    // layer, so the other session's next turn silently ran on the wrong model (and
    // under the wrong session id) — valid, accepted, and wrong.
    await handler({ type: "switchTab", id: "s1" });
    expect(agentConfig("s1")).toMatchObject({ model: "m1", sessionId: "s1" });
    expect(agentConfig("s2")).toMatchObject({ model: "m2", sessionId: "s2" });
    await handler({ type: "switchTab", id: "s2" });
    expect(agentConfig("s1")).toMatchObject({ model: "m1", sessionId: "s1" });
    expect(agentConfig("s2")).toMatchObject({ model: "m2", sessionId: "s2" });
    expect(agentConfig("s1")).not.toEqual(agentConfig("s2"));
  });

  it("closing a tab leaves the OTHER session's config untouched, and repairs the next active one", async () => {
    // The reported sequence also included CLOSING/DELETING sessions while a run was going.
    // Two things must hold: the surviving session keeps its layer, and the session that
    // becomes active is DERIVED (the removal path changes the active id without a
    // setActive() call, so nothing else would re-derive it).
    const { registry, provider, agentConfig } = buildHarness({
      providerEntry: { name: "p", baseUrl: "https://x/v1", models: [{ id: "m1" }, { id: "m2" }] },
    });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "m1", provider: "p" });
    await provider.createNew(); // s2 (active)
    await handler({ type: "setModel", model: "m2", provider: "p" });
    const s1Before = agentConfig("s1");

    // Close the tab that is ACTIVE: s1 becomes active again, and its config must be its
    // own — derived, so there is nothing to inherit or to re-derive.
    await handler({ type: "closeTab", id: "s2" });

    expect(registry.get("s2")).toBeUndefined();
    expect(agentConfig("s1")).toEqual(s1Before);
    expect(agentConfig("s1")).toMatchObject({ model: "m1", sessionId: "s1" });
  });

  it("deleting a session does not touch the one that is running", async () => {
    const { registry, provider, agentConfig } = buildHarness({
      providerEntry: { name: "p", baseUrl: "https://x/v1", models: [{ id: "m1" }] },
    });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1: the one that keeps working
    await handler({ type: "setModel", model: "m1", provider: "p" });
    const running = agentConfig("s1");
    await provider.createNew(); // s2: the one that gets deleted
    await provider.createNew(); // s3

    await handler({ type: "closeTab", id: "s2" });
    expect(agentConfig("s1")).toEqual(running);
    expect(registry.isOpen("s2")).toBe(false);
  });
});

describe("ChatViewProvider context window", () => {
  it("setContextWindow persists on the session and clamps", async () => {
    const { store, registry, provider } = buildHarness();
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setContextWindow", value: 200000 });
    expect(registry.get("s1")!.contextWindow).toBe(200000);
    expect(store.saveSettings).toHaveBeenCalledWith("s1", { contextWindow: 200000 });
  });

  it("compacts BEFORE the request a session already past what its context can read", async () => {
    // A fill over the threshold is not refused, it is COMPACTED — an over-full session above
    // all, since the compaction is the way out. The decision is taken per turn: read the fill,
    // read the thresholds, compact when it is over one.
    const summarizer = {
      create: vi.fn(() => ({
        protocol: "chat" as const,
        async *stream() {
          yield { type: "text", content: "## Goal\nConsolidated summary" };
        },
      })),
    } as unknown as LLMProviderFactory;
    const options = { compactor: new Compactor(summarizer), compaction: DEFAULT_COMPACTION };
    const { registry, provider } = buildHarness(options);
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "m", provider: "p" });
    const rt = registry.get("s1")!;
    // 183.6k usable against a REPORTED 190k: the session holds more than its context can read,
    // because what the provider counts is far heavier than the text (images, tool schemas).
    rt.contextWindow = 200_000;
    rt.contextTokens = 190_000;
    rt.history.replace([
      { role: "user", content: "let's go ".repeat(1_400), timestamp: 1 },
      { role: "assistant", content: "ok", timestamp: 2 },
      { role: "user", content: "then", timestamp: 3 },
      { role: "assistant", content: "done", timestamp: 4 },
    ]);
    const send = (rt.agent as any).send;

    await handler({ type: "send", text: "one more thing" });

    const conv = registry.get("s1")!.history.conversation();
    expect(conv[0].role).toBe("user");
    expect(String(conv[1].content)).toContain("## Goal");
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "compactStart", sessionId: "s1" }),
    );
    expect(send).toHaveBeenCalled(); // the run goes out once the window has room again
    expect(view.webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "denied" }));
  });

  it("refuses the send when the compaction makes no room, and says the numbers", async () => {
    // Nothing to compact with (no compactor configured), so the window cannot hold another
    // message and the compaction cannot change that: the provider would refuse the request, so
    // the refusal happens here — TYPED, and the run never starts.
    const { registry, provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "m", provider: "p" });
    const rt = registry.get("s1")!;
    rt.contextWindow = 64_000; // 47.6k usable
    rt.contextTokens = 120_000;
    const send = (rt.agent as any).send;

    await handler({ type: "send", text: "one more thing" });

    expect(send).not.toHaveBeenCalled();
    const denied = view.webview.postMessage.mock.calls.find(
      (c: unknown[]) => (c[0] as { type?: string }).type === "denied",
    )?.[0] as { action?: string; reason?: string };
    expect(denied?.action).toBe("send");
    expect(denied?.reason).toContain("120k");
    expect(denied?.reason).toContain("47.6k");
    expect(denied?.reason).toContain("not sent");
  });
});

describe("ChatViewProvider token ceilings", () => {
  it("a value the slider can REACH survives the host: the MODEL's limit, not the fallback", async () => {
    // The panel that reported it: a 4.2M model. `buildConfig` scaled both sliders to 4 194 304
    // (the tracks read "1k → 4.2M" and "8 → 4.2M"), while the setters clamped what came back with
    // the GLOBAL FALLBACK — 2 000 000 for the window, 524 288 for the output. Everything picked
    // above the fallback was answered with the fallback, so the top of both tracks was dead and the
    // output budget, just adopted at 4.2M, snapped to 524 288 the first time it was touched.
    const { store, registry, provider } = buildHarness({
      providerEntry: { name: "subq", baseUrl: "http://x/v1", models: [] },
      fetchModelInfos: async () => [{ id: "savant", contextLength: 4_194_304, maxOutputTokens: 4_194_304 }],
    });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "savant", provider: "subq" });
    const rt = registry.get("s1")!;
    expect(rt.contextWindow).toBe(4_194_304);
    expect(rt.outputTokens).toBe(4_194_304);

    await handler({ type: "setContextWindow", value: 3_000_000 });
    expect(rt.contextWindow).toBe(3_000_000);
    expect(store.saveSettings).toHaveBeenCalledWith("s1", { contextWindow: 3_000_000 });
    await handler({ type: "setOutputTokens", value: 1_000_000 });
    expect(rt.outputTokens).toBe(1_000_000);
    expect(store.saveSettings).toHaveBeenCalledWith("s1", { outputTokens: 1_000_000 });

    // The model's OWN limit is still the wall: the ceiling moved, it was not removed.
    await handler({ type: "setOutputTokens", value: 9_000_000 });
    expect(rt.outputTokens).toBe(4_194_304);
  });

  it("…while an unidentified model keeps the fallback ceiling", async () => {
    const { registry, provider } = buildHarness({
      providerEntry: { name: "p", baseUrl: "http://x/v1", models: [] },
      fetchModelInfos: async () => [{ id: "plain" }], // no limits reported, none in models.dev
    });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "plain", provider: "p" });
    const rt = registry.get("s1")!;
    await handler({ type: "setContextWindow", value: 9_000_000 });
    expect(rt.contextWindow).toBe(5_000_000);
    await handler({ type: "setOutputTokens", value: 9_000_000 });
    expect(rt.outputTokens).toBe(5_000_000);
  });
});

describe("ChatViewProvider output tokens reload", () => {
  it("reapplies the persisted session output tokens to the active config on reopen", async () => {
    const { store, provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    // Simulate a session persisted on disk with both model and outputTokens.
    (store.load as ReturnType<typeof vi.fn>).mockReturnValue({
      summary: {
        id: "s9",
        name: "S",
        createdAt: 1,
        updatedAt: 1,
        messageCount: 0,
        model: "gpt-4o",
        outputTokens: 16384,
      },
      messages: [],
    });
    await handler({ type: "openSession", id: "s9" });
    await handler({ type: "switchTab", id: "s9" }); // makes it the active runtime
    await handler({ type: "getConfig" });
    await flushConfigPush();
    // Either shape carries the config the page draws: a `config` push, or the `switchView` of a
    // tab change (the newer build wins the seq race, so only ONE of the two lands).
    const configs = view.webview.postMessage.mock.calls
      .map((c) => c[0] as any)
      .filter((m) => m?.type === "config" || m?.type === "switchView");
    expect(configs[configs.length - 1].config.outputTokens).toBe(16384);
  });
});

describe("ChatViewProvider temperature reload", () => {
  it("reapplies the persisted session temperature to the active config on reopen", async () => {
    const { store, provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    // Simulate a session persisted on disk with both model and temperature.
    (store.load as ReturnType<typeof vi.fn>).mockReturnValue({
      summary: { id: "s9", name: "S", createdAt: 1, updatedAt: 1, messageCount: 0, model: "gpt-4o", temperature: 0.3 },
      messages: [],
    });
    await handler({ type: "openSession", id: "s9" });
    await handler({ type: "switchTab", id: "s9" }); // makes it the active runtime
    await handler({ type: "getConfig" });
    await flushConfigPush();
    const configs = view.webview.postMessage.mock.calls
      .map((c) => c[0] as any)
      .filter((m) => m?.type === "config" || m?.type === "switchView");
    expect(configs[configs.length - 1].config.temperature).toBe(0.3);
  });
});
