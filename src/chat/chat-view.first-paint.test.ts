import { describe, it, expect, vi, beforeEach } from "vitest";
import { CONFIG, buildHarness, initOf, resetSharedState, resolveWith } from "../../tests/helpers/chat-view-harness";

vi.mock("../logger", () => ({ infoLog: vi.fn(), debugLog: vi.fn() }));
vi.mock("vscode", async () => (await import("../../tests/helpers/chat-view-mock-state")).vscodeModule());

/**
 * The first-paint suite: the page is handed over with the veil up instead of waiting for a host that
 * never answers, the ready handshake delivers what that paint skipped, and a later refresh is a full
 * build. Plus the re-pick rule: picking the session already on screen rebuilds nothing.
 *
 * Split out of `chat-view.test.ts`. The harness (the vscode mock state, the store, the provider) is
 * shared, see `tests/helpers/chat-view-harness.ts`.
 */
beforeEach(() => resetSharedState());

describe("ChatViewProvider first paint", () => {
  it("hands the page over without waiting for a host that never answers, with the veil up", async () => {
    const { provider } = buildHarness({
      config: { ...CONFIG, hostModelProviders: ["slow"] },
      providerEntry: { name: "slow", baseUrl: "http://slow.example/v1", apiKey: "k", models: [] },
      // Connected, then silent — the proxy case that costs the full 5 s abort. This promise NEVER
      // settles: a build that awaited it would leave `webview.html` empty and the waitFor below
      // would time out. That is the whole point of the first paint.
      fetchModelInfos: () => new Promise(() => undefined),
    });
    const { view } = resolveWith(provider);

    await vi.waitFor(() => expect(view.webview.html).toContain('id="harny-view-init"'), { timeout: 800 });
    const init = initOf(view.webview.html);
    // The page says, in its own state, that the rest is still coming: the client puts the veil up
    // before it says hello, and the `switchView` that answers takes it down.
    expect(init.veil).toBe(true);
    // …and it is honest about what it does NOT have: no live list, no error either — the hosts
    // were not asked yet, so nothing can be red.
    expect(init.config.providerModels).toEqual([]);
    expect(init.config.hostModelErrors ?? []).toEqual([]);
  });

  it("the ready handshake delivers what the first paint skipped", async () => {
    const { provider } = buildHarness({
      config: { ...CONFIG, hostModelProviders: ["live"] },
      providerEntry: { name: "live", baseUrl: "http://live.example/v1", apiKey: "k", models: [] },
      fetchModelInfos: async () => [{ id: "live-model" }],
    });
    const { view, handler } = resolveWith(provider);
    await vi.waitFor(() => expect(view.webview.html).toContain('id="harny-view-init"'));
    expect(initOf(view.webview.html).config.providerModels).toEqual([]);

    await handler({ type: "ready" });

    const switches = view.webview.postMessage.mock.calls
      .map((c: unknown[]) => c[0] as { type?: string; config?: { providerModels?: { model: string }[] } })
      .filter((m) => m?.type === "switchView");
    expect(switches.at(-1)?.config?.providerModels?.map((m) => m.model)).toContain("live-model");
  });

  it("a LATER refresh is a full build: the veil belongs to the first paint only", async () => {
    const { provider } = buildHarness({
      config: { ...CONFIG, hostModelProviders: ["live"] },
      providerEntry: { name: "live", baseUrl: "http://live.example/v1", apiKey: "k", models: [] },
      fetchModelInfos: async () => [{ id: "live-model" }],
    });
    const { view } = resolveWith(provider);
    await vi.waitFor(() => expect(view.webview.html).toContain('id="harny-view-init"'));
    expect(initOf(view.webview.html).veil).toBe(true);

    // Any host-side refresh now replaces the page (a reload is how it has always worked): it asks
    // the hosts, and it does NOT raise the veil again — a veil on every rebuild would flash on
    // every setting change.
    await provider.refresh();
    const init = initOf(view.webview.html);
    expect(init.veil).toBeUndefined();
    expect(init.config.providerModels?.map((m) => m.model)).toContain("live-model");
  });
});

describe("Re-picking the session already on screen", () => {
  it("does not rebuild it: no `switching`, no `switchView`, and no new page", async () => {
    const { provider } = buildHarness();
    const { view } = resolveWith(provider);
    await provider.createNew(); // s1, active and on screen
    const html = view.webview.html;
    view.webview.postMessage.mockClear();

    provider.openSession("s1");
    await new Promise((r) => setTimeout(r, 20));

    const posts = (view.webview.postMessage.mock.calls as unknown[][]).map((c) => c[0] as { type?: string });
    // `switching` is what raises the veil in the view: re-opening the session you are reading used
    // to put a spinner over the log and then rebuild it under the spinner.
    expect(posts.some((m) => m?.type === "switching")).toBe(false);
    expect(posts.some((m) => m?.type === "switchView")).toBe(false);
    // And it is not a reload either: the page on screen is the same one.
    expect(view.webview.html).toBe(html);
  });

  it("`setActive` on the active tab is a no-op, while another OPEN tab still switches", async () => {
    const { provider } = buildHarness();
    const { view } = resolveWith(provider);
    await provider.createNew(); // s1
    await provider.createNew(); // s2, active
    view.webview.postMessage.mockClear();

    await provider.setActive("s2");
    expect(view.webview.postMessage).not.toHaveBeenCalled();

    // The guard is about the session ALREADY showing, not about refusing switches: s1 is open and
    // must come back on screen with its own transcript.
    await provider.setActive("s1");
    const posts = (view.webview.postMessage.mock.calls as unknown[][]).map(
      (c) => c[0] as { type?: string; id?: string },
    );
    expect(posts).toContainEqual({ type: "switching", id: "s1" });
    expect(posts.some((m) => m?.type === "switchView")).toBe(true);
  });

  it("opens it again once its runtime is GONE (a closed tab is not 'showing')", async () => {
    const { provider, registry } = buildHarness();
    const { view } = resolveWith(provider);
    await provider.createNew(); // s1, active
    await provider.closeTab("s1");
    expect(registry.get("s1")).toBeUndefined();
    view.webview.postMessage.mockClear();

    provider.openSession("s1");
    await vi.waitFor(() => expect(registry.get("s1")).toBeDefined());
    // The switchView carries a built config, so it lands a few microtasks after the runtime exists.
    await vi.waitFor(() => {
      const posts = (view.webview.postMessage.mock.calls as unknown[][]).map((c) => c[0] as { type?: string });
      expect(posts.some((m) => m?.type === "switchView")).toBe(true);
    });
  });
});
