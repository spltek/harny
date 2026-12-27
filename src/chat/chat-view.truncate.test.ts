import { describe, it, expect, vi, beforeEach } from "vitest";
import { buildHarness, resetSharedState, resolveWith, state } from "../../tests/helpers/chat-view-harness";
import { ChatMessage } from "../core/history/types";
import { estimateContextTokens } from "../core/sessions/compactor";

vi.mock("../logger", () => ({ infoLog: vi.fn(), debugLog: vi.fn() }));
vi.mock("vscode", async () => (await import("../../tests/helpers/chat-view-mock-state")).vscodeModule());

/**
 * Cutting the transcript: truncateAt drops the reply downward and persists, recomputes the context
 * tokens from the KEPT messages (down to 0 when everything goes), respects the confirmation, refuses a
 * working session and ignores a junk index.
 *
 * Split out of `chat-view.test.ts`. The harness (the vscode mock state, the store, the provider) is
 * shared, see `tests/helpers/chat-view-harness.ts`.
 */
beforeEach(() => resetSharedState());

describe("ChatViewProvider truncateAt", () => {
  it("truncateAt cuts the transcript from the reply downward and persists it", async () => {
    const { store, registry, provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1 (active)
    const msgs: ChatMessage[] = [
      { role: "user", content: "q1", timestamp: 1 },
      { role: "assistant", content: "a1", timestamp: 2 },
      { role: "user", content: "q2", timestamp: 3 },
      { role: "assistant", content: "a2", timestamp: 4 },
    ];
    const rt = registry.get("s1")!;
    rt.history.replace(msgs);

    await handler({ type: "truncateAt", index: 2 }); // cut the q2 prompt -> [q1, a1]

    const kept = [msgs[0], msgs[1]];
    expect(store.saveMessages).toHaveBeenCalledWith("s1", kept, { replace: true });
    expect(rt.history.all()).toEqual(kept);
    expect(rt.agent.getMessages()).toEqual(kept);
    // Asked for confirmation (danger) and re-rendered the cut conversation.
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "modal", kind: "alert", alertKind: "confirm", danger: true }),
    );
    expect(view.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "refresh", messages: kept }));
    // The cut re-renders WITH the skill catalog: the payload is built by spreading it in
    // (`...(withSkills ? { skills } : {})`), so an empty object there is a valid payload
    // that silently drops it — the mutation run found exactly that surviving.
    const refreshes = view.webview.postMessage.mock.calls.map((c: any[]) => c[0]).filter((m) => m.type === "refresh");
    const refresh = refreshes[refreshes.length - 1];
    expect(refresh).toHaveProperty("skills");
    expect(Array.isArray(refresh.skills)).toBe(true);
  });

  it("a mid-run refresh carries the policies the RUN is enforcing — the rebuilt panel paints its pill from these", async () => {
    // A panel rebuilt mid-run (a reopened tab, a switch back, a reload) has no memory of the run it
    // is joining: it reads `streaming`, and the two policies ride along WITH it because that is the
    // fact they qualify. Without them the pill falls back to the choice on screen and says "Build"
    // over a turn that can only read — the same lie the tooltip mechanism exists to kill, in the
    // one path where no status message ever arrives to correct it. (The mutation run found the
    // spread surviving: a refresh that omitted them was indistinguishable from a correct one.)
    const { registry, provider } = buildHarness();
    resolveWith(provider);
    await provider.createNew(); // s1 (active)
    const rt = registry.get("s1")!;
    rt.history.replace([{ role: "user", content: "q1", timestamp: 1 }]);
    // A run in flight, in Analyze, orchestrating: the two getters read what the turn is enforcing.
    Object.defineProperty(rt.agent, "streaming", { value: true, configurable: true });
    Object.defineProperty(rt.agent, "runMode", { value: "analyze", configurable: true });
    Object.defineProperty(rt.agent, "runParallel", { value: true, configurable: true });

    // The payload builder itself: every mid-run rebuild (a compaction, a reopened tab) goes through
    // it, and the run's own guards make the CUT below impossible while it streams — which is why
    // the assertion is here and not behind a handler.
    (provider as unknown as { refreshTranscript: (rt: unknown, withSkills?: boolean) => void }).refreshTranscript(rt);

    const post = (): Record<string, unknown> => {
      const sent = (
        provider as unknown as { view: { webview: { postMessage: { mock: { calls: unknown[][] } } } } }
      ).view.webview.postMessage.mock.calls.map((c) => c[0] as Record<string, unknown>);
      return sent[sent.length - 1];
    };
    expect(post()).toMatchObject({ type: "refresh", streaming: true, runMode: "analyze", runParallel: true });

    // Off the clock the two fields are ABSENT, not defaulted: a panel that reads `runParallel: false`
    // as a fact about a run that does not exist would pin a pill nothing is holding. Absent means
    // "no run to describe", which is the only honest answer and the one the fallback is written for.
    Object.defineProperty(rt.agent, "streaming", { value: false, configurable: true });
    (provider as unknown as { refreshTranscript: (rt: unknown, withSkills?: boolean) => void }).refreshTranscript(rt);
    expect(post()).toMatchObject({ type: "refresh" });
    expect(post()).not.toHaveProperty("runMode");
    expect(post()).not.toHaveProperty("runParallel");
  });

  it("truncateAt recomputes AND persists the context tokens from the KEPT messages", async () => {
    const { store, registry, provider } = buildHarness();
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    const kept: ChatMessage[] = [
      { role: "user", content: "q1", timestamp: 1 },
      { role: "assistant", content: "a1", timestamp: 2 },
    ];
    rt.history.replace([...kept, { role: "user", content: "q2", timestamp: 3 }]);
    rt.contextTokens = 99999; // stale provider count from before the cut
    store.saveSettings("s1", { contextTokens: 99999 });
    (store.saveSettings as any).mockClear();

    await handler({ type: "truncateAt", index: 2 }); // keep [q1, a1]

    // Subtracting the removed interaction: the fill is the KEPT sum, not 0.
    const expected = estimateContextTokens(kept as never);
    expect(expected).toBeLessThan(99999);
    expect(rt.contextTokens).toBe(expected);
    // PERSISTED: a reload (tab switch / panel reload / restart) must NOT restore
    // the pre-cut count (saveMessages carries the old one over).
    expect(store.saveSettings).toHaveBeenCalledWith("s1", { contextTokens: expected });
  });

  it("truncateAt to EMPTY leaves 0 context tokens", async () => {
    const { store, registry, provider } = buildHarness();
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    rt.history.replace([
      { role: "user", content: "q1", timestamp: 1 },
      { role: "assistant", content: "a1", timestamp: 2 },
    ]);
    rt.contextTokens = 99999;

    await handler({ type: "truncateAt", index: 0 });

    expect(rt.contextTokens).toBe(0);
    expect(store.saveSettings).toHaveBeenCalledWith("s1", { contextTokens: 0 });
  });

  it("truncateAt does nothing when the confirmation is cancelled", async () => {
    const { store, registry, provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    const msgs: ChatMessage[] = [
      { role: "user", content: "q", timestamp: 1 },
      { role: "assistant", content: "a", timestamp: 2 },
    ];
    const rt = registry.get("s1")!;
    rt.history.replace(msgs);
    state.noAutoAlert = true;
    try {
      const p = handler({ type: "truncateAt", index: 1 });
      const modal = view.webview.postMessage.mock.calls
        .map((c) => c[0] as any)
        .find((m) => m.type === "modal" && m.kind === "alert");
      await handler({ type: "modalResponse", id: modal.modalId, value: false });
      await p;
    } finally {
      state.noAutoAlert = false;
    }
    expect(store.saveMessages).not.toHaveBeenCalled();
    expect(rt.history.all()).toEqual(msgs);
  });

  it("truncateAt can cut the whole conversation down to empty (index 0)", async () => {
    const { store, registry, provider } = buildHarness();
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    rt.history.replace([
      { role: "user", content: "q", timestamp: 1 },
      { role: "assistant", content: "a", timestamp: 2 },
    ]);

    await handler({ type: "truncateAt", index: 0 });

    expect(store.saveMessages).toHaveBeenCalledWith("s1", [], { replace: true });
    expect(rt.history.all()).toEqual([]);
  });

  it("refuses to cut while the session is working", async () => {
    const { store, registry, provider } = buildHarness();
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    rt.history.replace([
      { role: "user", content: "q", timestamp: 1 },
      { role: "assistant", content: "a", timestamp: 2 },
    ]);
    (rt.agent as { streaming: boolean }).streaming = true;

    await handler({ type: "truncateAt", index: 1 });

    expect(store.saveMessages).not.toHaveBeenCalled();
  });

  it("truncateAt ignores out-of-range or invalid indexes", async () => {
    const { store, registry, provider } = buildHarness();
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    rt.history.replace([
      { role: "user", content: "q", timestamp: 1 },
      { role: "assistant", content: "a", timestamp: 2 },
    ]);

    await handler({ type: "truncateAt", index: 99 }); // stale bubble
    await handler({ type: "truncateAt", index: -1 });
    await handler({ type: "truncateAt", index: "x" });

    expect(store.saveMessages).not.toHaveBeenCalled();
  });

  it("a branch of a session that decided NOTHING writes no settings at all", async () => {
    // Absent stays absent: the copy must not turn "never chose" into an explicit default (that is
    // the whole bug, seen from the other side). The only write left is the scope seeding that
    // every opened session gets.
    const { store, provider } = buildHarness();
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1, nothing set
    const row = { id: "s1", name: "New Session", createdAt: 1, updatedAt: 2, messageCount: 0 };
    (store.list as ReturnType<typeof vi.fn>).mockReturnValue([row]);
    (store.load as ReturnType<typeof vi.fn>).mockImplementation((id: string) =>
      id === "s1"
        ? { summary: row, messages: [{ role: "user", content: "hi", timestamp: 1 }] }
        : { summary: { ...row, id }, messages: [] },
    );
    state.autoName = "Branch copy";
    await handler({ type: "branchSession", id: "s1" });

    const patches = (store.saveSettings as ReturnType<typeof vi.fn>).mock.calls
      .filter((c) => c[0] === "s2")
      .map((c) => c[1]);
    expect(patches).toEqual([{ toolScope: { mcp: [], off: [], analyze: [] } }]);
  });
});
