import { describe, it, expect, vi, beforeEach } from "vitest";
import { buildHarness, resetSharedState, resolveWith } from "../../tests/helpers/chat-view-harness";
import { SESSION_META_CEILING_MS } from "./session-meta-patches";

vi.mock("../logger", () => ({ infoLog: vi.fn(), debugLog: vi.fn() }));
vi.mock("vscode", async () => (await import("../../tests/helpers/chat-view-mock-state")).vscodeModule());

/**
 * The session-row-dates suite: a history write moves `updatedAt`, the patch is accumulated (latest
 * wins), published at the turn end or at the ceiling — one message, never two — and dropped when
 * the panel is gone or a full list goes out instead.
 *
 * Split out of `chat-view.test.ts`. The harness (the vscode mock state, the store, the provider) is
 * shared, see `tests/helpers/chat-view-harness.ts`.
 */
beforeEach(() => resetSharedState());

describe("ChatViewProvider session row dates (live updated)", () => {
  const summary = (id: string, updatedAt: number) => ({
    id,
    name: id,
    createdAt: 1,
    updatedAt,
    messageCount: 1,
  });

  it("pushes a row patch when a history write moves updatedAt (accumulated, latest wins)", async () => {
    const { provider } = buildHarness();
    const { view } = resolveWith(provider);
    view.webview.postMessage.mockClear();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      // One turn writes several times (the user message, then a tool batch): the
      // rows only need the LAST value, so the burst must not become a burst of posts.
      provider.noteSessionActivity(summary("a", 10));
      provider.noteSessionActivity(summary("a", 20));
      provider.noteSessionActivity(summary("b", 30));
      expect(view.webview.postMessage).not.toHaveBeenCalled();

      // The CEILING (a turn that never ends) still publishes: same content, one message.
      vi.advanceTimersByTime(SESSION_META_CEILING_MS + 1);

      const patches = view.webview.postMessage.mock.calls
        .map((c: any[]) => c[0])
        .filter((m) => m.type === "sessionMeta");
      expect(patches).toHaveLength(1);
      expect(patches[0].meta).toEqual([
        { id: "a", createdAt: 1, updatedAt: 20 },
        { id: "b", createdAt: 1, updatedAt: 30 },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("the TURN END publishes immediately — no waiting for the ceiling", async () => {
    // The point of the whole design: the turn is what moved `updatedAt`, so the turn
    // is when the list hears about it. Waiting a minute would show the previous
    // minute's date on a session that has finished its work.
    const { provider } = buildHarness();
    const { view } = resolveWith(provider);
    view.webview.postMessage.mockClear();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      provider.noteSessionActivity(summary("a", 7));
      expect(view.webview.postMessage).not.toHaveBeenCalled();

      provider.flushSessionMeta();

      const patches = view.webview.postMessage.mock.calls
        .map((c: any[]) => c[0])
        .filter((m) => m.type === "sessionMeta");
      expect(patches).toHaveLength(1);
      expect(patches[0].meta).toEqual([{ id: "a", createdAt: 1, updatedAt: 7 }]);

      // The flush DISARMED the ceiling: the same write must not be published twice.
      vi.advanceTimersByTime(SESSION_META_CEILING_MS * 2);
      expect(
        view.webview.postMessage.mock.calls.map((c: any[]) => c[0]).filter((m) => m.type === "sessionMeta"),
      ).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ONE patch per turn, whatever the number of writes (10 writes, 1 message)", async () => {
    // The reason D exists: a turn with ten tool batches used to cost ten-ish messages
    // spread over the turn. The list renders `dd/mm hh:mm`, so all ten were invisible.
    const { provider } = buildHarness();
    const { view } = resolveWith(provider);
    view.webview.postMessage.mockClear();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      for (let i = 1; i <= 10; i++) {
        provider.noteSessionActivity(summary("a", i * 1_000));
        // A tool batch every 5 s: all of it inside the ceiling, so nothing leaves early.
        vi.advanceTimersByTime(5_000);
      }
      expect(view.webview.postMessage).not.toHaveBeenCalled();

      provider.flushSessionMeta();

      const patches = view.webview.postMessage.mock.calls
        .map((c: any[]) => c[0])
        .filter((m) => m.type === "sessionMeta");
      expect(patches).toHaveLength(1);
      expect(patches[0].meta).toEqual([{ id: "a", createdAt: 1, updatedAt: 10_000 }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a flush with nothing pending posts NOTHING (a turn that did not write)", async () => {
    // `onRunFinished` fires for every started run, including the ones that only
    // reported an error. An empty flush must stay silent, or the panel would receive
    // a message per finished turn for no reason at all.
    const { provider } = buildHarness();
    const { view } = resolveWith(provider);
    view.webview.postMessage.mockClear();

    provider.flushSessionMeta();

    expect(view.webview.postMessage.mock.calls.map((c: any[]) => c[0]).filter((m) => m.type === "sessionMeta")).toEqual(
      [],
    );
  });

  it("a FULL list going out drops the pending patch (one message, not two)", async () => {
    // `refreshSessions` answers with every row and its dates: the patch still pending
    // is already in that answer. Sending it afterwards would be a second message for
    // the same pixels — and on a slow turn it would land AFTER the list, i.e. undo the
    // fresher of the two with the older value.
    const { provider } = buildHarness();
    const { view, handler } = resolveWith(provider);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      provider.noteSessionActivity(summary("a", 10));
      await handler({ type: "refreshSessions" });

      provider.flushSessionMeta();
      vi.advanceTimersByTime(SESSION_META_CEILING_MS + 1);

      const posted = view.webview.postMessage.mock.calls.map((c: any[]) => c[0]);
      expect(posted.filter((m) => m.type === "sessions")).toHaveLength(1);
      expect(posted.filter((m) => m.type === "sessionMeta")).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a REAL history write reaches the list (registry → store → row patch)", async () => {
    // The whole chain, not the seam: the registry builds the history, the history writes
    // through the store, the store's summary travels back and the panel is told. This is
    // the test that fails if the hook is dropped anywhere along the wiring.
    const { provider, registry, histories } = buildHarness();
    const { view } = resolveWith(provider);
    const rt = registry.create("Live");
    view.webview.postMessage.mockClear();

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      histories.get(rt.sessionId)!.add({ role: "user", content: "hi", timestamp: 5 });
      vi.advanceTimersByTime(SESSION_META_CEILING_MS + 1);
    } finally {
      vi.useRealTimers();
    }

    const patch = view.webview.postMessage.mock.calls.map((c: any[]) => c[0]).find((m) => m.type === "sessionMeta");
    expect(patch?.meta).toEqual([{ id: rt.sessionId, createdAt: 1, updatedAt: 2 }]);
  });

  it("a SECOND burst after the window posts again (the timer is re-armed, not one-shot)", async () => {
    const { provider } = buildHarness();
    const { view } = resolveWith(provider);
    view.webview.postMessage.mockClear();

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      provider.noteSessionActivity(summary("a", 10));
      vi.advanceTimersByTime(SESSION_META_CEILING_MS + 1);
      // A long turn writes again minutes later: that burst must not be swallowed by the
      // burst that came before it.
      provider.noteSessionActivity(summary("a", 40));
      vi.advanceTimersByTime(SESSION_META_CEILING_MS + 1);
    } finally {
      vi.useRealTimers();
    }

    const patches = view.webview.postMessage.mock.calls
      .map((c: any[]) => c[0])
      .filter((m) => m.type === "sessionMeta")
      .map((m) => m.meta[0].updatedAt);
    expect(patches).toEqual([10, 40]);
  });

  it("a write with NO view open stays silent (and does not throw)", async () => {
    const { provider } = buildHarness();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      expect(() => provider.noteSessionActivity(summary("a", 10))).not.toThrow();
      expect(() => vi.advanceTimersByTime(SESSION_META_CEILING_MS + 1)).not.toThrow();
    } finally {
      vi.useRealTimers();
    }
  });

  it("dispose() drops a pending patch instead of posting to a dead webview", async () => {
    const { provider } = buildHarness();
    const { view } = resolveWith(provider);
    view.webview.postMessage.mockClear();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      provider.noteSessionActivity(summary("a", 10));
      provider.dispose();
      vi.advanceTimersByTime(SESSION_META_CEILING_MS + 1);
      expect(
        view.webview.postMessage.mock.calls.map((c: any[]) => c[0]).filter((m) => m.type === "sessionMeta"),
      ).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("`refreshSessions` re-reads the list, so OPENING the section gets the current order", async () => {
    // The order is the host's to own (`SessionManager.list()` sorts most recent first):
    // a live date patch never moves a row, so the rows on screen can be ranked by dates
    // that have since changed. Opening the section asks again, and the answer is a new
    // READ of the store — not the array the view already had.
    const { store, provider } = buildHarness({ currentFolder: () => "/p/a" });
    const { view, handler } = resolveWith(provider);
    (store.list as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: "a", name: "A", createdAt: 1, updatedAt: 2, messageCount: 1, folder: "/p/a" },
      { id: "b", name: "B", createdAt: 1, updatedAt: 9, messageCount: 1, folder: "/p/a" },
      { id: "c", name: "C", createdAt: 1, updatedAt: 99, messageCount: 1, folder: "/p/other" },
    ]);
    view.webview.postMessage.mockClear();

    await handler({ type: "refreshSessions" });

    expect(store.list).toHaveBeenCalled();
    const posted = view.webview.postMessage.mock.calls.map((c: any[]) => c[0]).find((m) => m.type === "sessions");
    // This folder's sessions, most recently touched first — and `c` is NOT here: the main
    // list is scoped to the workspace folder (only an OPEN session of another folder is
    // ever appended).
    expect(posted?.sessions.map((s: { id: string }) => s.id)).toEqual(["b", "a"]);
  });
});
