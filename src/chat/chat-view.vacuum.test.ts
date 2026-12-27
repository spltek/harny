import { describe, it, expect, vi, beforeEach } from "vitest";
import { buildHarness, makeStore, resetSharedState, resolveWith, state } from "../../tests/helpers/chat-view-harness";

vi.mock("../logger", () => ({ infoLog: vi.fn(), debugLog: vi.fn() }));
vi.mock("vscode", async () => (await import("../../tests/helpers/chat-view-mock-state")).vscodeModule());

/**
 * The database-vacuum suite: the suggestion after a delete or a cut, the modal, the re-ask and the
 * clamping — split out of `chat-view.test.ts` so the vacuum rules have a file of their own.
 *
 * The harness (the vscode mock state, the store, the provider) is shared, see
 * `tests/helpers/chat-view-harness.ts`.
 */
beforeEach(() => resetSharedState());

describe("ChatViewProvider DB vacuum suggestion", () => {
  const stats = (freeMB: number, totalMB = 1000) => ({
    pageCount: Math.round((totalMB * 1024 * 1024) / 4096),
    freePages: Math.round((freeMB * 1024 * 1024) / 4096),
    pageSize: 4096,
    bytesFree: Math.round(freeMB * 1024 * 1024),
    bytesTotal: Math.round(totalMB * 1024 * 1024),
    ratio: freeMB / totalMB,
  });
  const openedVacuum = (view: any) =>
    view.webview.postMessage.mock.calls.some((c: any[]) => c[0]?.type === "modal" && c[0]?.kind === "dbVacuum");

  it("suggests compaction after a session delete when the free ratio exceeds the threshold", async () => {
    const { store, provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    (store.dbVacuumStats as any).mockReturnValue(stats(500)); // 50% >= 20% and 500 MB >= 128 MB
    await handler({ type: "deleteSession", id: "s1" });
    await vi.waitFor(() => expect(openedVacuum(view)).toBe(true));
  });

  it("does NOT suggest when below the threshold", async () => {
    const { store, provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew();
    (store.dbVacuumStats as any).mockReturnValue(stats(50)); // 5% < 20%
    await handler({ type: "deleteSession", id: "s1" });
    await new Promise((r) => setTimeout(r, 30));
    expect(openedVacuum(view)).toBe(false);
  });

  it("does NOT suggest below the minimum RECLAIMABLE size (even at a high ratio)", async () => {
    const { store, provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew();
    // 90% free but only 90 MB reclaimable (< 128 MB minimum) -> no nagging.
    (store.dbVacuumStats as any).mockReturnValue(stats(90, 100));
    await handler({ type: "deleteSession", id: "s1" });
    await new Promise((r) => setTimeout(r, 30));
    expect(openedVacuum(view)).toBe(false);
  });

  it("suggests after a ✂ cut too", async () => {
    const { store, registry, provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew();
    const rt = registry.get("s1")!;
    rt.history.replace([
      { role: "user", content: "q", timestamp: 1 },
      { role: "assistant", content: "a", timestamp: 2 },
    ]);
    (store.dbVacuumStats as any).mockReturnValue(stats(500));
    await handler({ type: "truncateAt", index: 1 });
    await vi.waitFor(() => expect(openedVacuum(view)).toBe(true));
  });

  it("the manual button opens the SAME modal", async () => {
    const { store, provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    (store.dbVacuumStats as any).mockReturnValue(stats(500));
    await handler({ type: "openVacuumModal" });
    await vi.waitFor(() => expect(openedVacuum(view)).toBe(true));
  });

  it("runVacuum FORCES a compaction and reports the result", async () => {
    const { store, provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    (store.maintain as any).mockReturnValue({ vacuumed: true, before: stats(500), after: stats(0), durationMs: 42 });
    await handler({ type: "runVacuum" });
    expect(store.maintain).toHaveBeenCalledWith({ freeRatioThreshold: 0 });
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "dbVacuumResult", result: expect.objectContaining({ vacuumed: true }) }),
    );
  });

  it("pays a compaction the store still owes at the next quiet moment — nobody clicks twice", async () => {
    const store = makeStore();
    // The store refused a pass earlier because another window was reading: the debt is now
    // OBSERVABLE, and a delete (one of the four quiet moments: cut, delete, rewind, startup) is
    // what pays it.
    const pendingMaintenance = vi.fn(() => "copy" as const);
    const settlePending = vi.fn(() => ({
      vacuumed: false,
      before: stats(0),
      after: stats(0),
      durationMs: 3,
      copied: true,
    }));
    Object.assign(store, { pendingMaintenance, settlePending });
    const { provider } = buildHarness({ store });
    const { handler, view } = resolveWith(provider);
    await provider.createNew();
    (store.dbVacuumStats as any).mockReturnValue(stats(0)); // nothing to suggest: only the debt moves

    await handler({ type: "deleteSession", id: "s1" });

    expect(settlePending).toHaveBeenCalled();
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "dbVacuumResult", result: expect.objectContaining({ copied: true }) }),
    );
  });

  it("does NOT pay it over a live turn: a VACUUM is synchronous and would freeze every session", async () => {
    const store = makeStore();
    const pendingMaintenance = vi.fn(() => "compact" as const);
    const settlePending = vi.fn(() => undefined);
    Object.assign(store, { pendingMaintenance, settlePending });
    const { registry, provider } = buildHarness({ store });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    await provider.createNew(); // s2
    await handler({ type: "setModel", model: "m", provider: "p" });
    (registry.get("s2")!.agent as any).streaming = true; // the OTHER session keeps working
    (store.dbVacuumStats as any).mockReturnValue(stats(0));

    // A quiet moment for s1, but the database is NOT quiet: s2 is mid-turn.
    await handler({ type: "deleteSession", id: "s1" });

    expect(pendingMaintenance).toHaveBeenCalled(); // the debt was consulted…
    expect(settlePending).not.toHaveBeenCalled(); // …and left alone until the turn ends
  });

  it("setVacuumThreshold persists the global VS Code setting", async () => {
    const { provider } = buildHarness();
    const { handler } = resolveWith(provider);
    await handler({ type: "setVacuumThreshold", percent: 35 });
    expect(state.updateConfiguration).toHaveBeenCalledWith("dbVacuumThresholdPercent", 35, true);
  });

  it("setVacuumMinFreeMB persists the global VS Code setting", async () => {
    const { provider } = buildHarness();
    const { handler } = resolveWith(provider);
    await handler({ type: "setVacuumMinFreeMB", mb: 25 });
    expect(state.updateConfiguration).toHaveBeenCalledWith("dbVacuumMinFreeMB", 25, true);
  });
});

describe("ChatViewProvider DB vacuum — re-ask + clamping", () => {
  const stats = (freeMB: number, totalMB = 1000) => ({
    pageCount: Math.round((totalMB * 1024 * 1024) / 4096),
    freePages: Math.round((freeMB * 1024 * 1024) / 4096),
    pageSize: 4096,
    bytesFree: Math.round(freeMB * 1024 * 1024),
    bytesTotal: Math.round(totalMB * 1024 * 1024),
    ratio: freeMB / totalMB,
  });
  const openedVacuum = (view: any) =>
    view.webview.postMessage.mock.calls.some((c: any[]) => c[0]?.type === "modal" && c[0]?.kind === "dbVacuum");

  it("re-suggests on the NEXT trigger after the prompt was closed", async () => {
    const { store, provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    await provider.createNew(); // s2
    (store.dbVacuumStats as any).mockReturnValue(stats(500));
    await handler({ type: "deleteSession", id: "s1" });
    await vi.waitFor(() => expect(openedVacuum(view)).toBe(true));
    const first = view.webview.postMessage.mock.calls.map((c: any[]) => c[0]).find((m: any) => m?.kind === "dbVacuum");
    await handler({ type: "modalResponse", id: first.modalId, value: true });
    view.webview.postMessage.mockClear();
    await handler({ type: "openVacuumModal" });
    await vi.waitFor(() => expect(openedVacuum(view)).toBe(true));
  });

  it("clamps the threshold to 1..100 and the min MB to 0..10240", async () => {
    const { provider } = buildHarness();
    const { handler } = resolveWith(provider);
    await handler({ type: "setVacuumThreshold", percent: 0 });
    expect(state.updateConfiguration).toHaveBeenCalledWith("dbVacuumThresholdPercent", 1, true);
    await handler({ type: "setVacuumThreshold", percent: 999 });
    expect(state.updateConfiguration).toHaveBeenCalledWith("dbVacuumThresholdPercent", 100, true);
    await handler({ type: "setVacuumMinFreeMB", mb: -5 });
    expect(state.updateConfiguration).toHaveBeenCalledWith("dbVacuumMinFreeMB", 0, true);
    await handler({ type: "setVacuumMinFreeMB", mb: 999999 });
    expect(state.updateConfiguration).toHaveBeenCalledWith("dbVacuumMinFreeMB", 10240, true);
  });
});

describe("ChatViewProvider DB vacuum — a bocce ferme", () => {
  it("runVacuum WAITS while a session streams, then compacts once idle", async () => {
    const { store, registry, provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    (rt.agent as any).streaming = true; // a live turn: a synchronous VACUUM would freeze it
    (store.maintain as any).mockReturnValue({
      vacuumed: true,
      before: { pageCount: 1, freePages: 1, pageSize: 4096, bytesFree: 4096, bytesTotal: 4096, ratio: 1 },
      after: { pageCount: 1, freePages: 0, pageSize: 4096, bytesFree: 0, bytesTotal: 4096, ratio: 0 },
      durationMs: 1,
    });

    const pending = handler({ type: "runVacuum" });
    await new Promise((r) => setTimeout(r, 50));
    // Still streaming: nothing ran yet, and the UI was told we are waiting.
    expect(store.maintain).not.toHaveBeenCalled();
    expect(view.webview.postMessage).toHaveBeenCalledWith({ type: "dbVacuumRunning" });

    (rt.agent as any).streaming = false;
    await pending; // the 1s poll fires, the session is idle -> compact
    expect(store.maintain).toHaveBeenCalledWith({ freeRatioThreshold: 0 });
    expect(view.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "dbVacuumResult" }));
  }, 10_000);
});
