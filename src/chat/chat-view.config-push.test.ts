import { describe, it, expect, vi, beforeEach } from "vitest";
import { buildHarness, resetSharedState, resolveWith } from "../../tests/helpers/chat-view-harness";

vi.mock("../logger", () => ({ infoLog: vi.fn(), debugLog: vi.fn() }));
vi.mock("vscode", async () => (await import("../../tests/helpers/chat-view-mock-state")).vscodeModule());

/**
 * Closing tabs (falling back to the last one open, never a working session), the one-time Build
 * switch asked after Analyze produced previews, and the config push itself: tagged with a configSeq,
 * pushed without rebuilding the page, and swallowing a buildConfig failure.
 *
 * Split out of `chat-view.test.ts`. The harness (the vscode mock state, the store, the provider) is
 * shared, see `tests/helpers/chat-view-harness.ts`.
 */
beforeEach(() => resetSharedState());

describe("ChatViewProvider tab close and config push", () => {
  it("closeTab falls back to the last open tab when closing the active one", async () => {
    const { provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    await provider.createNew(); // s2 (active)
    await handler({ type: "closeTab", id: "s2" });
    // The switchView (with the new active tab) is still posted — the later
    // sessionsManager refresh only re-renders the manage form.
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "switchView", activeId: "s1" }),
    );
  });

  it("closeTab on an inactive session leaves the active one untouched", async () => {
    const { provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    await provider.createNew(); // s2 (active)
    await handler({ type: "closeTab", id: "s1" });
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "switchView", activeId: "s2" }),
    );
  });

  it("refuses to close the tab of a session that is still working", async () => {
    const { registry, provider } = buildHarness();
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    (rt.agent as { streaming: boolean }).streaming = true;

    await handler({ type: "closeTab", id: "s1" });

    // The runtime stays open: the close was refused (defense-in-depth; the UI
    // already disables the ×). Closing VS Code still kills everything.
    expect(registry.isOpen("s1")).toBe(true);
  });

  it("asks ONCE to switch to Build when Analyze prepared previews (with a restart tip)", async () => {
    const { registry, provider, store } = buildHarness({ emitEvents: true });
    const { view } = resolveWith(provider);
    await provider.createNew(); // s1 (active; Analyze by default)
    const rt = registry.get("s1")!;

    (rt.agent as unknown as { emit: (e: unknown) => void }).emit({ type: "preview_ready" });
    // Flush the auto-replied modal + the async mode switch.
    await new Promise((r) => setTimeout(r, 0));

    // The confirm modal is shown, with the sensible "restart the chat" tip.
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "modal",
        kind: "alert",
        alertKind: "confirm",
        title: "Switch to Build?",
        message: expect.stringContaining("restart the chat"),
      }),
    );
    // Confirmed (auto-reply true) → the session switched to Build AND persists it
    // (same single path as the mode toggle).
    expect(rt.mode).toBe("agent");
    expect((rt.agent as unknown as { setMode: ReturnType<typeof vi.fn> }).setMode).toHaveBeenCalledWith("agent");
    expect(store.saveSettings).toHaveBeenCalledWith("s1", { mode: "agent" });
  });

  it("tags config pushes with a configSeq (stale-drop support)", async () => {
    const { provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew();
    view.webview.postMessage.mockClear();

    await handler({ type: "setMode", mode: "agent" });
    await new Promise((r) => setTimeout(r, 0));

    const configs = view.webview.postMessage.mock.calls
      .map((c: unknown[]) => c[0] as { type?: string; configSeq?: unknown })
      .filter((m) => m.type === "config");

    expect(configs.length).toBeGreaterThan(0);
    expect(configs.every((m) => typeof m.configSeq === "number")).toBe(true);
  });

  it("refreshConfig pushes config WITHOUT rebuilding the page (prompt preserved)", async () => {
    const { provider } = buildHarness();
    const { view } = resolveWith(provider);
    await provider.createNew();
    view.webview.html = "ORIGINAL";
    view.webview.postMessage.mockClear();

    provider.refreshConfig();
    await new Promise((r) => setTimeout(r, 0));

    // No full HTML rebuild: a typed prompt / scroll survive.
    expect(view.webview.html).toBe("ORIGINAL");
    expect(view.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "config" }));
  });

  it("a config push swallows a buildConfig failure (no unhandled rejection)", async () => {
    const { provider } = buildHarness();
    const { view } = resolveWith(provider);
    const p = provider as unknown as { buildConfig: () => Promise<unknown> };
    p.buildConfig = vi.fn().mockRejectedValue(new Error("boom"));

    provider.refreshConfig();
    await new Promise((r) => setTimeout(r, 0));

    expect(view.webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "config" }));
  });
});
