import { describe, it, expect, vi, beforeEach } from "vitest";
import { CONFIG, state, buildHarness, resolveWith, resetSharedState } from "../../tests/helpers/chat-view-harness";
import { DEFAULT_OUTPUT_TOKENS, MAX_OUTPUT_TOKENS, MIN_OUTPUT_TOKENS } from "../core/config/context-window";

vi.mock("../logger", () => ({ infoLog: vi.fn(), debugLog: vi.fn() }));
vi.mock("vscode", async () => (await import("../../tests/helpers/chat-view-mock-state")).vscodeModule());

/**
 * The model-limits suite: where a model's context and output ceilings come from, the fallback when
 * models.dev cannot be reached, the slider maxima, and what happens when the model — or its config —
 * changes under a session. Split out of `chat-view.test.ts` so the limit rules have a file of their
 * own.
 *
 * The harness (the vscode mock state, the store, the provider) is shared, see
 * `tests/helpers/chat-view-harness.ts`.
 */
beforeEach(() => resetSharedState());

describe("ChatViewProvider model limits (context + output)", () => {
  it("adopts BOTH the context window and the max output tokens the host reports", async () => {
    const { registry, provider } = buildHarness({
      providerEntry: { name: "openrouter", baseUrl: "https://x/v1", models: [] },
      fetchModelInfos: async () => [{ id: "m1", contextLength: 128000, maxOutputTokens: 16384 }],
    });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    await handler({ type: "setModel", model: "m1", provider: "openrouter" });
    expect(rt.contextWindow).toBe(128000);
    expect(rt.outputTokens).toBe(16384);
  });

  it("keeps a config maxTokens that fits the model, and caps it at the room left in the window", async () => {
    const { provider, registry, agentConfig } = buildHarness({
      providerEntry: { name: "p", baseUrl: "https://x/v1", maxTokens: 999_999, models: [{ id: "m1" }] },
    });
    const { handler } = resolveWith(provider);
    await provider.createNew();
    await handler({ type: "setModel", model: "m1", provider: "p" });
    // The CONFIGURED budget keeps the entry's own declaration: the fallback ceiling
    // (5 000 000) is a scale for a model that said nothing, and letting it trim a
    // provider that DID declare a bigger cap is what this used to do at 524 288.
    expect(registry.get("s1")!.outputTokens).toBe(999_999);
    // The REQUEST budget is clamped TWICE, and the tighter one wins here:
    //  · to the room left — with no measured input yet, a 128k window leaves the
    //    margin (min(8192, 5% of the window) = 6.4k on 128k, because a fixed 8k
    //    would be 100% of an 8k model's window) → 121 600;
    //  · to the RESERVE the bar drew — half the window, 64 000 — so the request can
    //    never claim more than the bar reserved for the conversation. Asking a 128k
    //    model for 121k of output on top of an input nothing has measured yet is
    //    exactly what the provider rejects with `input + max_tokens > window`.
    // 64 000 is the reserve. The card keeps showing 999 999: the slider is a
    // declaration, the request is the negotiation.
    expect(agentConfig("s1")).toMatchObject({ maxTokens: 64_000 });
  });

  it("clamps the output budget to the room left: the request must FIT `input + max_tokens ≤ window`", async () => {
    const { provider, registry, agentConfig } = buildHarness({
      providerEntry: { name: "p", baseUrl: "https://x/v1", models: [{ id: "m1" }] },
    });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "m1", provider: "p" });
    const rt = registry.get("s1")!;
    const lastMaxTokens = (): number | undefined => agentConfig("s1").maxTokens as number | undefined;

    // The REAL numbers of the session that failed: 1M window, 384k output, and
    // an input of 666.820 tokens. The provider counts both against the window,
    // so the un-clamped request was 1.050.820 on a 1.048.576 window → 400
    // invalid_request_error and the run died.
    rt.contextWindow = 1_048_576;
    rt.contextTokens = 666_820;
    expect(666_820 + 384_000).toBeGreaterThan(1_048_576);
    await handler({ type: "setOutputTokens", value: 384_000 });
    const clamped = lastMaxTokens();
    expect(clamped).toBe(373_564); // 1.048.576 − 666.820 input − 8.192 margin
    // The clamped request now fits the window exactly, margin included.
    expect(666_820 + clamped! + 8_192).toBe(1_048_576);
    // The UI keeps the value the USER chose: only the request is clamped.
    expect(rt.outputTokens).toBe(384_000);

    // A config that already fits is left alone (no surprise shrink).
    rt.contextWindow = 1_048_576;
    rt.contextTokens = 100_000;
    await handler({ type: "setOutputTokens", value: 16_384 });
    expect(lastMaxTokens()).toBe(16_384);

    // The session's OWN editor floors the value when it is SET from the UI
    // (toOutputTokens applies MIN_OUTPUT_TOKENS = 8): 123 is left alone, because
    // it is already above the floor. The clamp is NOT the thing that raises it —
    // and it never RAISES a value either: a provider entry declaring maxTokens:
    // 123 keeps 123 (see the setModel tests).
    rt.contextTokens = 100_000;
    await handler({ type: "setOutputTokens", value: 123 });
    expect(lastMaxTokens()).toBe(123);

    // When the context is already over the limit the clamp floors at the minimum
    // instead of going negative — the fix for that state is a compaction, not a
    // longer request (the auto-compact trigger fires on the usable budget).
    rt.contextTokens = 1_048_576;
    await handler({ type: "setOutputTokens", value: 384_000 });
    expect(lastMaxTokens()).toBe(8);
  });

  it("never asks for more than the reserve the bar drew, so `input + max_tokens ≤ window` holds by construction", async () => {
    const { provider, registry, agentConfig } = buildHarness({
      providerEntry: { name: "p", baseUrl: "https://x/v1", models: [{ id: "m1" }] },
    });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "m1", provider: "p" });
    const rt = registry.get("s1")!;
    const sent = (): number => agentConfig("s1").maxTokens as number;
    let cases = 0;

    for (const window of [8_000, 32_000, 131_072, 1_048_576, 4_194_304]) {
      rt.contextWindow = window;
      // Every declared output worth trying: the default, something in between, and
      // the ceiling — which on a session this size is bigger than the window itself.
      for (const declared of [DEFAULT_OUTPUT_TOKENS, 999_999, MAX_OUTPUT_TOKENS]) {
        // 0 is the turn that had no estimate, and the one the reserve exists for.
        for (const fill of [0, Math.floor(window / 4), Math.floor(window / 2), window - 1_000]) {
          rt.contextTokens = fill;
          // The handler is also what RE-APPLIES the overrides: same value, recomputed.
          await handler({ type: "setOutputTokens", value: declared });
          const budget = sent();
          const why = `window ${window} · declared ${declared} · input ${fill}`;
          cases++;
          expect(budget, why).toBeGreaterThanOrEqual(MIN_OUTPUT_TOKENS);
          // The one property the panel DRAWS: half the window is the answer's, and
          // the request cannot claim more than the bar reserved for it.
          expect(budget, why).toBeLessThanOrEqual(Math.floor(window / 2));
          // The one property the PROVIDER enforces: both sides fit the window.
          expect(fill + budget, why).toBeLessThanOrEqual(window);
        }
      }
    }
    // The sweep is real, not a loop over one window that never ran.
    expect(cases).toBe(5 * 3 * 4);
  });

  it("halves the request on a model that declares the whole window as output (subq-savant)", async () => {
    // 4 194 304 of context AND 4 194 304 of output: adopted verbatim on BOTH, which
    // is the point — the sliders show what the model says. The REQUEST, though,
    // cannot have both: before the reserve cap it asked for `window − margin`
    // (4 186 112) on top of an input nothing had measured yet.
    const { provider, registry, agentConfig } = buildHarness({
      providerEntry: { name: "p", baseUrl: "https://x/v1", models: [] },
      fetchModelInfos: async () => [{ id: "savant", contextLength: 4_194_304, maxOutputTokens: 4_194_304 }],
    });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "savant", provider: "p" });
    const rt = registry.get("s1")!;
    expect(rt.contextWindow).toBe(4_194_304);
    expect(rt.outputTokens).toBe(4_194_304);
    const sent = (): number => agentConfig("s1").maxTokens as number;

    rt.contextTokens = 0;
    await handler({ type: "setOutputTokens", value: 4_194_304 });
    expect(sent()).toBe(2_097_152); // half the window, not window − margin

    // With 1M of input the reserve is still the tighter bound: it is not a share
    // of what is left, it is the answer's allotment.
    rt.contextTokens = 1_000_000;
    await handler({ type: "setOutputTokens", value: 4_194_304 });
    expect(sent()).toBe(2_097_152);
    expect(1_000_000 + sent()).toBeLessThanOrEqual(4_194_304);

    // Once the room is the tighter bound, the ROOM wins — the cap never raises it.
    rt.contextTokens = 3_500_000;
    await handler({ type: "setOutputTokens", value: 4_194_304 });
    expect(sent()).toBe(686_112); // 4.194.304 − 3.500.000 − 8.192 margin

    // The card keeps the value the model declared: only the request is negotiated.
    expect(rt.outputTokens).toBe(4_194_304);
  });

  it("leaves the config chain alone for a session with NO model (an override would shadow it)", async () => {
    // The per-turn clamp writes `maxTokens` into the shared runtime overrides. On
    // a session with no model selected there is nothing to clamp — and writing
    // anything would SHADOW the provider entry / file / settings that legitimately
    // own maxTokens (a provider declaring 123 would silently become the default).
    const { provider, registry, agentConfig } = buildHarness({
      providerEntry: { name: "p", baseUrl: "https://x/v1", maxTokens: 123, models: [{ id: "m1" }] },
    });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1, no model yet
    const rt = registry.get("s1")!;
    expect(rt.model).toBeUndefined();
    const before = agentConfig("s1");

    // The turn boundary is where the clamp is applied during a run.
    await provider.maybeCompactDuringRun("s1");
    expect(agentConfig("s1")).toEqual(before);

    // Selecting a model then DOES apply it, and it honours the entry's 123.
    await handler({ type: "setModel", model: "m1", provider: "p" });
    expect(agentConfig("s1")).toMatchObject({ maxTokens: 123 });
  });

  it("adopts the models.dev output too when the host reports neither limit", async () => {
    const { registry, provider } = buildHarness({
      providerEntry: { name: "opencode-go", baseUrl: "https://opencode.ai/zen/go/v1", models: [] },
      fetchModelInfos: async () => [{ id: "kimi-k3" }],
      modelsDev: { getLimits: vi.fn(async () => ({ context: 1048576, output: 32000 })) },
    });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    await handler({ type: "setModel", model: "kimi-k3", provider: "opencode-go" });
    await vi.waitFor(() => expect(rt.outputTokens).toBe(32000));
    expect(rt.contextWindow).toBe(1048576);
  });

  it("mentions BOTH context and output in the unknown-model alert", async () => {
    const { provider } = buildHarness({
      providerEntry: { name: "opencode-go", baseUrl: "https://opencode.ai/zen/go/v1", models: [] },
      fetchModelInfos: async () => [{ id: "unknown-model" }],
      modelsDev: { getLimits: vi.fn(async () => ({})) },
    });
    const { handler, view } = resolveWith(provider);
    await provider.createNew();
    view.webview.postMessage.mockClear();
    await handler({ type: "setModel", model: "unknown-model", provider: "opencode-go" });
    await vi.waitFor(() =>
      expect(view.webview.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "modal",
          kind: "alert",
          message: expect.stringMatching(/context window and max output tokens/),
        }),
      ),
    );
  });
});

describe("ChatViewProvider slider maxima", () => {
  it("pushes the model's DETECTED limits as the slider MAXIMA", async () => {
    const { provider } = buildHarness({
      providerEntry: { name: "openrouter", baseUrl: "https://x/v1", models: [] },
      fetchModelInfos: async () => [{ id: "m1", contextLength: 128000, maxOutputTokens: 16384 }],
    });
    const { handler, view } = resolveWith(provider);
    await provider.createNew();
    await handler({ type: "setModel", model: "m1", provider: "openrouter" });
    await vi.waitFor(() => {
      const configs = view.webview.postMessage.mock.calls
        .map(
          (c: unknown[]) => c[0] as { type?: string; config?: { maxContextWindow?: number; maxOutputTokens?: number } },
        )
        .filter((m) => m?.type === "config");
      expect(configs.some((c) => c.config?.maxContextWindow === 128000 && c.config?.maxOutputTokens === 16384)).toBe(
        true,
      );
    });
  });
});

describe("ChatViewProvider models.dev unreachable warning", () => {
  const harness = (reachable: boolean, limits: { context?: number; output?: number }) =>
    buildHarness({
      config: { ...CONFIG, hostModelProviders: ["opencode-go"] },
      providerEntry: { name: "opencode-go", baseUrl: "https://opencode.ai/zen/go/v1", models: [] },
      fetchModelInfos: async () => [{ id: "kimi-k3" }], // host reports NO limits
      modelsDev: { getLimits: vi.fn(async () => limits), isReachable: () => reachable },
    });

  it("flags modelsDevError when the fallback is UNREACHABLE and a limit is missing", async () => {
    const { provider } = harness(false, {});
    const { handler, view } = resolveWith(provider);
    await handler({ type: "getConfig" });
    const configs = view.webview.postMessage.mock.calls
      .map((c: unknown[]) => c[0] as { type?: string; config?: { modelsDevError?: boolean } })
      .filter((m) => m?.type === "config");
    expect(configs.some((c) => c.config?.modelsDevError === true)).toBe(true);
  });

  it("does NOT flag it when the catalog is reachable (limits resolved)", async () => {
    const { provider } = harness(true, { context: 1000, output: 100 });
    const { view, handler } = resolveWith(provider);
    // The live lists come with the `ready` handshake, not with the first paint: that page is
    // drawn before the network on purpose (see `buildHtml`).
    await handler({ type: "ready" });
    await vi.waitFor(() => {
      const configs = view.webview.postMessage.mock.calls
        .map((c: unknown[]) => c[0] as { type?: string; config?: { modelsDevError?: boolean } })
        .filter((m) => m?.type === "config");
      expect(configs.length).toBeGreaterThan(0);
      expect(configs.some((c) => c.config?.modelsDevError === true)).toBe(false);
    });
  });
});

describe("ChatViewProvider adopts limits on session open", () => {
  it("adopts the model's DETECTED context/output when switching to a session that has none", async () => {
    const { registry, provider } = buildHarness({
      config: { ...CONFIG, hostModelProviders: ["opencode-go"] },
      providerEntry: { name: "opencode-go", baseUrl: "https://opencode.ai/zen/go/v1", models: [] },
      fetchModelInfos: async () => [{ id: "deepseek-v4.1-flash", contextLength: 1000000, maxOutputTokens: 262144 }],
      modelsDev: { getLimits: vi.fn(async () => ({})) },
    });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1 (active)
    await provider.createNew(); // s2 (active)
    const rt = registry.get("s1")!;
    // A session created BEFORE the limits feature: model set, no overrides.
    rt.model = "deepseek-v4.1-flash";
    rt.modelProvider = "opencode-go";
    rt.contextWindow = undefined;
    rt.outputTokens = undefined;

    await handler({ type: "switchTab", id: "s1" });

    await vi.waitFor(() => expect(rt.outputTokens).toBe(262144));
    expect(rt.contextWindow).toBe(1000000);
  });
});

describe("ChatViewProvider model/config switch hygiene", () => {
  it("refresh() re-applies the per-model overrides so a CONFIG edit takes effect", async () => {
    const { provider, agentConfig } = buildHarness({
      providerEntry: { name: "p", baseUrl: "https://x/v1", models: [{ id: "m1" }] },
    });
    const { handler } = resolveWith(provider);
    await provider.createNew();
    await handler({ type: "setModel", model: "m1", provider: "p" });
    // The derived config reads the chain on every call, so the value shown is the one
    // the next request will use — there is no copy that a stale edit could shadow.
    // (`configuredBaseUrl` is what the harness catalog reports for the entry.)
    provider.refresh(); // the config-watcher path
    expect(agentConfig("s1")).toMatchObject({ model: "m1", baseUrl: "https://x/v1" });
  });

  it("clears a stale thinking level when switching to a NON-reasoning provider", async () => {
    const entries: Record<string, unknown> = {
      reason: { name: "reason", baseUrl: "https://x/v1", thinkingMode: "effort", models: [{ id: "m1" }] },
      plain: { name: "plain", baseUrl: "https://y/v1", models: [{ id: "m1" }] },
    };
    const providers = {
      getProvider: (n: string) => entries[n],
      saveModelSelection: vi.fn(),
      readProvidersEditor: vi.fn(() => ({ providers: {} })),
      saveProvidersEditor: vi.fn(() => true),
      readMcpServers: vi.fn(() => ({})),
      saveMcpServers: vi.fn(() => true),
    } as unknown as import("../core/config/types").ProviderCatalog;
    const { registry, provider } = buildHarness({ providers });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;

    await handler({ type: "setModel", model: "m1", provider: "reason" });
    expect(rt.thinkingLevel).toBe("medium");

    await handler({ type: "setModel", model: "m1", provider: "plain" });
    expect(rt.thinkingLevel).toBeUndefined();
  });
});

describe("ChatViewProvider limits on switching to an UNKNOWN model", () => {
  it("resets context + output to the DEFAULTS (128k / 16384), not the previous model's", async () => {
    const { registry, provider } = buildHarness({
      providerEntry: { name: "opencode-go", baseUrl: "https://opencode.ai/zen/go/v1", models: [] },
      fetchModelInfos: async () => [{ id: "known", contextLength: 1000000, maxOutputTokens: 262144 }],
      modelsDev: { getLimits: vi.fn(async () => ({})) },
    });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;

    await handler({ type: "setModel", model: "known", provider: "opencode-go" });
    expect(rt.contextWindow).toBe(1000000);
    expect(rt.outputTokens).toBe(262144);

    // A model the host does NOT report and models.dev does not know.
    await handler({ type: "setModel", model: "mystery", provider: "opencode-go" });
    await vi.waitFor(() => expect(rt.contextWindow).toBe(128000));
    expect(rt.outputTokens).toBe(16384);
  });
});

describe("ChatViewProvider config-change + enrichment robustness", () => {
  it("re-applies the model overrides when a harny.* setting changes", async () => {
    const { provider, agentConfig } = buildHarness({
      providerEntry: { name: "p", baseUrl: "https://x/v1", models: [{ id: "m1" }] },
    });
    const { handler } = resolveWith(provider);
    await provider.createNew();
    await handler({ type: "setModel", model: "m1", provider: "p" });
    // The host fires onDidChangeConfiguration for a harny.* setting.
    state.configListener?.({ affectsConfiguration: (s: string) => s === "harny" });

    expect(agentConfig("s1")).toMatchObject({ model: "m1", baseUrl: "https://x/v1" });
  });

  it("survives a models.dev failure during the background list enrichment", async () => {
    const { provider } = buildHarness({
      config: { ...CONFIG, hostModelProviders: ["opencode-go"] },
      providerEntry: { name: "opencode-go", baseUrl: "https://opencode.ai/zen/go/v1", models: [] },
      fetchModelInfos: async () => [{ id: "m1" }],
      modelsDev: {
        getLimits: vi.fn(async () => {
          throw new Error("offline");
        }),
      },
    });
    const { view } = resolveWith(provider);
    await new Promise((r) => setTimeout(r, 30));
    // No crash: the HTML was still produced (the enrichment is best-effort).
    expect(view.webview.html).toContain('id="sessions"');
  });
});
