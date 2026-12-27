import { describe, it, expect, vi, beforeEach } from "vitest";
import { buildHarness, resetSharedState, resolveWith, state } from "../../tests/helpers/chat-view-harness";

vi.mock("../logger", () => ({ infoLog: vi.fn(), debugLog: vi.fn() }));
vi.mock("vscode", async () => (await import("../../tests/helpers/chat-view-mock-state")).vscodeModule());

/**
 * Branching a session: branchSession copies messages + the whole settings row and OPENS the branch,
 * branchAt copies the transcript up to the reply TURN (the whole turn when it called tools, never a
 * damaged one), and a mid-run refresh carries the policies the run is enforcing.
 *
 * Split out of `chat-view.test.ts`. The harness (the vscode mock state, the store, the provider) is
 * shared, see `tests/helpers/chat-view-harness.ts`.
 */
beforeEach(() => resetSharedState());

describe("ChatViewProvider branching", () => {
  it("openSession opens an existing session", async () => {
    const { provider, registry } = buildHarness();
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    await provider.createNew(); // s2 (active)
    await handler({ type: "openSession", id: "s1" });
    expect(registry.isOpen("s1")).toBe(true);
  });

  it("branchSession copies messages + settings and activates the branch", async () => {
    const { store, provider, registry } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "gpt-4o", provider: undefined });
    await handler({ type: "setOutputTokens", value: 16384 });
    // A source row that has DECIDED something everywhere: a branch is "the same conversation, from
    // here", so none of it may come back as a default on the other side.
    const source = {
      id: "s1",
      name: "New Session",
      createdAt: 1,
      updatedAt: 2,
      messageCount: 2,
      folder: "/w",
      model: "gpt-4o",
      modelProvider: "openai",
      thinkingLevel: "high" as const,
      contextWindow: 400000,
      compactionThresholdPercent: 60,
      compactionTargetPercent: 20,
      keepTranscript: true,
      contextTokens: 1234,
      outputTokens: 16384,
      temperature: 0.7,
      presencePenalty: 0.2,
      frequencyPenalty: 0.3,
      sampler: "temperature" as const,
      maxParallelSubAgents: 6,
      loopGuard: "high" as const,
      loopGuardResponse: true,
      loopGuardParams: { maxNudges: 4 },
      mode: "agent" as const,
      parallel: true,
      toolScope: { mcp: ["jira"], off: ["delete_file"], analyze: ["mcp__jira__get_issue"] },
    };
    (store.list as ReturnType<typeof vi.fn>).mockReturnValue([source]);
    const branchMessages = [
      { role: "user", content: "hi", timestamp: 1 },
      { role: "assistant", content: "hello", timestamp: 2 },
    ];
    (store.load as ReturnType<typeof vi.fn>).mockImplementation((id: string) => {
      if (id === "s1") return { summary: source, messages: branchMessages };
      // What the REAL store answers after the copy: the branch row carries the source's settings.
      if (id === "s2") {
        return { summary: { ...source, id: "s2", name: "Branch copy" }, messages: branchMessages };
      }
      return { summary: { id, name: "S", createdAt: 1, updatedAt: 1, messageCount: 0 }, messages: [] };
    });
    state.autoName = "Branch copy"; // must differ from the source name
    await handler({ type: "branchSession", id: "s1" });

    // create() returned s1 on the original session, so the branch is s2.
    expect(store.create).toHaveBeenCalledWith("Branch copy");
    // …and it is OPEN: a branch that only writes a row leaves the panel empty, with no tab and
    // nothing that can send (the row used to come back only when the user clicked it again).
    expect(registry.get("s2")).toBeDefined();
    expect(store.saveMessages).toHaveBeenCalledWith("s2", branchMessages);
    // EVERY per-session setting is copied — the compaction policy, the samplers, the Loop Guard
    // values, the mode, the MCP scope and the folder included. A subset is how a branch used to
    // come back at 80% / prune / default sampler from a session that was none of those.
    const { id: _id, name: _name, createdAt: _c, updatedAt: _u, messageCount: _m, ...copied } = source;
    expect(store.saveSettings).toHaveBeenCalledWith("s2", copied);
    const switchPosts = view.webview.postMessage.mock.calls
      .map((c) => c[0] as any)
      .filter((m) => m.type === "switchView");
    expect(switchPosts[switchPosts.length - 1].activeId).toBe("s2");

    // …and the OPEN runtime agrees, without a close-and-reopen: `create()` spawned it BEFORE the
    // row was written, so the settings have to be applied to it explicitly (they used to show up
    // only after a reload — the branch would run on the host's default model until then).
    // The switchView carries the config it was built with, so this is what the panel shows NOW.
    const config = switchPosts[switchPosts.length - 1].config;
    expect(config).toMatchObject({
      model: "gpt-4o",
      mode: "agent",
      parallel: true,
      toolScope: source.toolScope,
      loopGuardParams: { maxNudges: 4 },
      compactionThresholdPercent: 60,
      compactionTargetAuto: false,
      keepTranscript: true,
    });
  });

  it("branchAt copies the transcript up to (and including) the given reply's TURN", async () => {
    const { store, provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1 (active)
    const msgs = [
      { role: "user", content: "q1", timestamp: 1 },
      { role: "assistant", content: "a1", timestamp: 2 },
      { role: "user", content: "q2", timestamp: 3 },
      { role: "assistant", content: "a2", timestamp: 4 },
      { role: "user", content: "q3", timestamp: 5 },
      { role: "assistant", content: "a3", timestamp: 6 },
    ];
    (store.list as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: "s1", name: "New Session", createdAt: 1, updatedAt: 2, messageCount: 6, model: "gpt-4o" },
    ]);
    (store.load as ReturnType<typeof vi.fn>).mockImplementation((id: string) =>
      id === "s1"
        ? {
            summary: { id: "s1", name: "New Session", createdAt: 1, updatedAt: 2, messageCount: 6, model: "gpt-4o" },
            messages: msgs,
          }
        : { summary: { id, name: "S", createdAt: 1, updatedAt: 1, messageCount: 0 }, messages: [] },
    );
    state.autoName = "Branch copy";
    // Nothing is cut in the middle of a turn: the copy ends at the LAST message
    // of the clicked reply's group (q2 → a2), never inside it.
    await handler({ type: "branchAt", index: 3 });
    expect(store.create).toHaveBeenCalledWith("Branch copy");
    expect(store.saveMessages).toHaveBeenCalledWith("s2", [msgs[0], msgs[1], msgs[2], msgs[3]]);
    const switchPosts = view.webview.postMessage.mock.calls
      .map((c) => c[0] as any)
      .filter((m) => m.type === "switchView");
    expect(switchPosts[switchPosts.length - 1].activeId).toBe("s2");
  });

  it("branchAt on a reply that ALSO called tools copies the WHOLE turn (results + final answer)", async () => {
    const { store, provider } = buildHarness();
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1 (active)
    // The reply the user clicks ⎇ on carries text AND a tool call (a preamble):
    // copying "up to and including this reply" without the rest of the turn would
    // make a session that cannot send anything — the turn continues with the tool
    // results and the final answer.
    const msgs = [
      { role: "user", content: "q1", timestamp: 1 },
      {
        role: "assistant",
        content: "let me check",
        toolCalls: [{ id: "c1", name: "Shell", arguments: {} }],
        timestamp: 2,
      },
      { role: "tool", content: "out", toolCallId: "c1", timestamp: 3 },
      { role: "assistant", content: "all good", timestamp: 4 },
    ];
    (store.list as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: "s1", name: "New Session", createdAt: 1, updatedAt: 2, messageCount: 4, model: "gpt-4o" },
    ]);
    (store.load as ReturnType<typeof vi.fn>).mockImplementation((id: string) =>
      id === "s1"
        ? {
            summary: { id: "s1", name: "New Session", createdAt: 1, updatedAt: 2, messageCount: 4, model: "gpt-4o" },
            messages: msgs,
          }
        : { summary: { id, name: "S", createdAt: 1, updatedAt: 1, messageCount: 0 }, messages: [] },
    );
    state.autoName = "Branch copy";
    await handler({ type: "branchAt", index: 1 }); // the preamble of the turn
    expect(store.saveMessages).toHaveBeenCalledWith("s2", [msgs[0], msgs[1], msgs[2], msgs[3]]);
  });

  it("branchAt never copies a DAMAGED turn: the copy stops before it", async () => {
    const { store, provider } = buildHarness();
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1 (active)
    // A turn whose call was never answered (a history damaged before this fix):
    // copying it would create a session that cannot send anything, so the copy
    // stops at the last valid boundary instead.
    const msgs = [
      { role: "user", content: "q1", timestamp: 1 },
      { role: "assistant", content: "a1", timestamp: 2 },
      { role: "user", content: "q2", timestamp: 3 },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "Shell", arguments: {} }], timestamp: 4 },
      { role: "assistant", content: "interrupted", timestamp: 5 },
    ];
    (store.list as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: "s1", name: "New Session", createdAt: 1, updatedAt: 2, messageCount: 5, model: "gpt-4o" },
    ]);
    (store.load as ReturnType<typeof vi.fn>).mockImplementation((id: string) =>
      id === "s1"
        ? {
            summary: { id: "s1", name: "New Session", createdAt: 1, updatedAt: 2, messageCount: 5, model: "gpt-4o" },
            messages: msgs,
          }
        : { summary: { id, name: "S", createdAt: 1, updatedAt: 1, messageCount: 0 }, messages: [] },
    );
    state.autoName = "Branch copy";
    await handler({ type: "branchAt", index: 3 });
    // The damaged group (q2 → …) is left out entirely: what is copied is the last
    // COMPLETE turn (q1 → a1).
    expect(store.saveMessages).toHaveBeenCalledWith("s2", [msgs[0], msgs[1]]);
  });

  it("branchAt ignores out-of-range or invalid indexes", async () => {
    const { store, provider } = buildHarness();
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    (store.load as ReturnType<typeof vi.fn>).mockReturnValue({
      summary: { id: "s1", name: "New Session", createdAt: 1, updatedAt: 2, messageCount: 2 },
      messages: [
        { role: "user", content: "q", timestamp: 1 },
        { role: "assistant", content: "a", timestamp: 2 },
      ],
    });
    state.autoName = "X";
    await handler({ type: "branchAt", index: 99 }); // stale bubble
    expect(store.create).toHaveBeenCalledTimes(1); // only the original
    await handler({ type: "branchAt", index: -1 });
    expect(store.create).toHaveBeenCalledTimes(1);
    await handler({ type: "branchAt", index: "x" });
    expect(store.create).toHaveBeenCalledTimes(1);
  });
});
