import { describe, it, expect, vi, beforeEach } from "vitest";
import { buildHarness, resetSharedState, resolveWith } from "../../tests/helpers/chat-view-harness";

vi.mock("../logger", () => ({ infoLog: vi.fn(), debugLog: vi.fn() }));
vi.mock("vscode", async () => (await import("../../tests/helpers/chat-view-mock-state")).vscodeModule());

/**
 * The context metric: a usage event updates the session tokens and persists them, a burst of reports
 * costs ONE write of the LAST value, and dispose flushes the one still pending.
 *
 * Split out of `chat-view.test.ts`. The harness (the vscode mock state, the store, the provider) is
 * shared, see `tests/helpers/chat-view-harness.ts`.
 */
beforeEach(() => resetSharedState());

describe("ChatViewProvider usage metrics", () => {
  it("usage events update the session context tokens and persist them", async () => {
    const { store, registry, provider } = buildHarness({ emitEvents: true });
    void resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    (rt.agent as any).emit({ type: "usage", usage: { input: 50, output: 4, total: 54 } });
    expect(rt.contextTokens).toBe(50); // in memory at once: that is what the UI reads

    // NOT on every report: the write is coalesced (see persistContextTokensSoon), and
    // closing the tab is one of the moments that flushes it while `rt` still exists.
    await provider.closeTab("s1");
    expect(store.saveSettings).toHaveBeenCalledWith("s1", { contextTokens: 50 });
  });

  it("coalesces the token metric: a burst of usage reports costs ONE write, of the LAST value", async () => {
    const { store, registry, provider } = buildHarness({ emitEvents: true });
    void resolveWith(provider);
    await provider.createNew(); // s1
    vi.mocked(store.saveSettings).mockClear();
    const rt = registry.get("s1")!;
    const tokenWrites = () =>
      vi.mocked(store.saveSettings).mock.calls.filter(([, patch]) => "contextTokens" in (patch as object));

    for (const input of [100, 200, 300]) {
      (rt.agent as any).emit({ type: "usage", usage: { input, output: 1, total: input + 1 } });
    }
    expect(rt.contextTokens).toBe(300);
    expect(tokenWrites()).toEqual([]); // no transaction per turn

    await vi.waitFor(() => expect(tokenWrites()).toEqual([["s1", { contextTokens: 300 }]]), { timeout: 3000 });
  });

  it("dispose() flushes the last metric, so nothing is lost when the panel goes away", async () => {
    const { store, registry, provider } = buildHarness({ emitEvents: true });
    void resolveWith(provider);
    await provider.createNew(); // s1
    vi.mocked(store.saveSettings).mockClear();
    const rt = registry.get("s1")!;
    (rt.agent as any).emit({ type: "usage", usage: { input: 77, output: 2, total: 79 } });

    provider.dispose();
    expect(store.saveSettings).toHaveBeenCalledWith("s1", { contextTokens: 77 });
  });
});
