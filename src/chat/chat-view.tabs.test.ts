import { describe, it, expect, vi, beforeEach } from "vitest";
import { buildHarness, resetSharedState, resolveWith, state } from "../../tests/helpers/chat-view-harness";
import { Compactor, DEFAULT_COMPACTION } from "../core/sessions/compactor";
import { ChatMessage } from "../core/history/types";
import { AttachmentService } from "./attachment-service";

vi.mock("../logger", () => ({ infoLog: vi.fn(), debugLog: vi.fn() }));
vi.mock("vscode", async () => (await import("../../tests/helpers/chat-view-mock-state")).vscodeModule());

/**
 * Tabs and what a live session does across them: switchTab, the dragged order replayed without a
 * rebuild, the veil announced before the state, modals queued FIFO, the switchView payload (the whole
 * in-flight turn, out-of-order answers dropped), several working sessions at once with isolated
 * buffers, compaction and usage pushes, an abort-requested sub-agent kept across the switch.
 *
 * Split out of `chat-view.test.ts`. The harness (the vscode mock state, the store, the provider) is
 * shared, see `tests/helpers/chat-view-harness.ts`.
 */
beforeEach(() => resetSharedState());

describe("ChatViewProvider tabs and live sessions", () => {
  it("switchTab message activates a session", async () => {
    const { provider, registry } = buildHarness();
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    await provider.createNew(); // s2
    await handler({ type: "switchTab", id: "s1" });
    expect(registry.isOpen("s1")).toBe(true);
  });

  it("reorderTabs applies the dragged order without rebuilding the transcript", async () => {
    const { provider, registry } = buildHarness();
    const { view, handler } = resolveWith(provider);
    await provider.createNew(); // s1
    await provider.createNew(); // s2
    view.webview.postMessage.mockClear();

    await handler({ type: "reorderTabs", ids: ["s2", "s1"] });

    expect(registry.listOpenIds()).toEqual(["s2", "s1"]);
    // The view already shows the new order: a switchView here would wipe and
    // re-render the transcript for a purely cosmetic change.
    expect(view.webview.postMessage).not.toHaveBeenCalled();
  });

  it("setActive announces the switch BEFORE the state, so the view can veil the wait", async () => {
    const { provider } = buildHarness();
    const { view, handler } = resolveWith(provider);
    await provider.createNew(); // s1
    await provider.createNew(); // s2
    view.webview.postMessage.mockClear();

    await handler({ type: "switchTab", id: "s1" });

    const sent = view.webview.postMessage.mock.calls.map((c: any[]) => c[0]);
    // FIRST message out: the button was pressed and the state is still being built
    // (`buildConfig` awaits). Posting it later would be a spinner for a wait that
    // already happened.
    expect(sent[0]).toMatchObject({ type: "switching", id: "s1" });
    expect(sent.map((m: any) => m?.type)).toContain("switchView");
  });

  it("queues modals FIFO: a second modal is only shown after the first resolves", async () => {
    const { provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    state.noAutoName = true;
    state.noAutoAlert = true;
    try {
      // Name dialog opens (queue head posted).
      const create = provider.createNew();
      // While it is open, a delete confirm arrives: it must QUEUE, not show.
      const del = handler({ type: "deleteSession", id: "s1" });
      const posts = () => view.webview.postMessage.mock.calls.map((c) => c[0] as any).filter((m) => m.type === "modal");
      expect(posts().map((m) => m.kind)).toEqual(["name"]); // alert NOT shown yet

      // Resolve the name modal -> the queued alert is now posted automatically.
      await handler({ type: "modalResponse", id: posts()[0].modalId, value: "New Session" });
      await create;
      const alertPost = posts().find((m) => m.kind === "alert");
      expect(alertPost).toBeTruthy();

      await handler({ type: "modalResponse", id: alertPost.modalId, value: true });
      await del;
    } finally {
      state.noAutoName = false;
      state.noAutoAlert = false;
    }
  });

  it("posts a switchView with the per-session working state when switching tabs", async () => {
    const { registry, provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    await provider.createNew(); // s2
    const rt1 = registry.get("s1")!;
    (rt1.agent as { streaming: boolean }).streaming = true;

    await handler({ type: "switchTab", id: "s2" });
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "switchView", activeId: "s2", streaming: false }),
    );

    await handler({ type: "switchTab", id: "s1" });
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "switchView", activeId: "s1", streaming: true, workingIds: ["s1"] }),
    );
  });

  it("handles several simultaneous working sessions independently", async () => {
    const { registry, provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    await provider.createNew(); // s2
    await provider.createNew(); // s3
    (registry.get("s1")!.agent as { streaming: boolean }).streaming = true;
    (registry.get("s3")!.agent as { streaming: boolean }).streaming = true;

    await handler({ type: "switchTab", id: "s2" });
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "switchView", activeId: "s2", streaming: false, workingIds: ["s1", "s3"] }),
    );
    await handler({ type: "switchTab", id: "s3" });
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "switchView", activeId: "s3", streaming: true }),
    );
  });

  it("keeps per-session live buffers isolated while any session streams", async () => {
    const { registry, provider } = buildHarness({ emitEvents: true });
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    await provider.createNew(); // s2
    const a1: any = registry.get("s1")!.agent;
    const a2: any = registry.get("s2")!.agent;
    a1.streaming = true;

    // s1 streams while the user is on s2 (active tab): its deltas accumulate
    // in s1's OWN buffer and are NOT forwarded to the view.
    await handler({ type: "switchTab", id: "s2" });
    view.webview.postMessage.mockClear();
    a1.emit({ type: "thinking_delta", content: "s1 reasoning" });
    // Nothing reaches the view: a background session's stream is recorded in its own
    // engine and replayed on switch, never painted into the tab you are looking at.
    expect(
      view.webview.postMessage.mock.calls
        .map((c) => c[0])
        .filter((m: any) => m?.type !== "status" && m?.type !== "getConfig"),
    ).toHaveLength(0);

    // Back on s1: the switchView replays ONLY s1's buffer (s2 stays empty).
    await handler({ type: "switchTab", id: "s1" });
    const calls = view.webview.postMessage.mock.calls;
    const last = calls[calls.length - 1][0];
    expect(last.type).toBe("switchView");
    expect(last.streaming).toBe(true);
    expect(last.liveThinking).toContain("s1 reasoning");
    expect(last.liveAnswer).toBe("");

    // s2 accumulates its own text_delta; s1's buffer stays unpolluted.
    await handler({ type: "switchTab", id: "s2" });
    a2.emit({ type: "text_delta", content: "s2 answer" });
    await handler({ type: "switchTab", id: "s1" });
    const calls2 = view.webview.postMessage.mock.calls;
    const last2 = calls2[calls2.length - 1][0];
    expect(last2.liveThinking).toContain("s1 reasoning");
    expect(last2.liveAnswer).toBe("");

    // s2's own switchView carries s2's answer, not s1's.
    await handler({ type: "switchTab", id: "s2" });
    const calls3 = view.webview.postMessage.mock.calls;
    const last3 = calls3[calls3.length - 1][0];
    expect(last3.liveAnswer).toContain("s2 answer");
  });

  it("ships the WHOLE in-flight turn (tool calls + sub-agents) on switchView, not just text", async () => {
    // The history has NOTHING for an in-flight Parallel batch: the assistant turn
    // is committed with ONE addGroup when the whole batch ends. Without liveTurn,
    // returning to a working session showed a bare "Working…" bar until Stop.
    const { registry, provider } = buildHarness({ emitEvents: true });
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    await provider.createNew(); // s2 (active)
    const a1: any = registry.get("s1")!.agent;
    a1.streaming = true;

    a1.emit({ type: "text_delta", content: "Lancio i sub-agent." });
    a1.emit({ type: "tool_call", toolCall: { id: "d1", name: "Delegate", arguments: { id: "api", goal: "g" } } });
    a1.emit({ type: "subagent_start", toolCallId: "d1" });
    a1.emit({ type: "subagent_event", toolCallId: "d1", event: { type: "text_delta", content: "leggo" } });

    await handler({ type: "switchTab", id: "s1" });
    const last = view.webview.postMessage.mock.calls.slice(-1)[0][0];
    expect(last.type).toBe("switchView");
    expect(last.liveTurn).toMatchObject({
      answer: "Lancio i sub-agent.",
      textAfterTools: false, // the preamble stays above the Delegate bubbles
      toolCalls: [{ id: "d1", name: "Delegate", done: false }],
      subAgents: { d1: { status: "running" } },
    });
    expect(last.liveTurn.subAgents.d1.events).toHaveLength(1);

    // The other session's engine is empty: nothing of s1 leaks into it.
    await handler({ type: "switchTab", id: "s2" });
    const last2 = view.webview.postMessage.mock.calls.slice(-1)[0][0];
    expect(last2.liveTurn).toBeUndefined();
  });

  it("drops a switchView that resolves OUT OF ORDER (the newer tab always wins)", async () => {
    // `postSwitchView` awaits the config build, so two clicks can be in flight at
    // once. If the older one lands last it would paint the tab you already left.
    const { provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    await provider.createNew(); // s2

    const p = provider as any;
    const real = p.buildConfig.bind(p);
    const gates: (() => void)[] = [];
    p.buildConfig = () => new Promise((resolve) => gates.push(() => resolve(real())));
    view.webview.postMessage.mockClear();

    const first = handler({ type: "switchTab", id: "s1" });
    await new Promise((r) => setTimeout(r, 0));
    const second = handler({ type: "switchTab", id: "s2" });
    await new Promise((r) => setTimeout(r, 0));
    expect(gates).toHaveLength(2);

    gates[1](); // the NEWEST switch (s2) applies…
    await second;
    gates[0](); // …and the stale one (s1) lands late and must be dropped
    await first;

    const switches = view.webview.postMessage.mock.calls.map((c) => c[0]).filter((m: any) => m?.type === "switchView");
    expect(switches).toHaveLength(1);
    expect(switches[0].activeId).toBe("s2");
  });

  it("reports a session as streaming while its SEND PREAMBLE is still running", async () => {
    // The attachment build and the pre-request auto-compaction run BEFORE
    // `agent.streaming` flips: coming back to such a session must still show the
    // working bar and the locked input, not an idle transcript.
    const { registry, provider, store } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    // A second OPEN tab: switching to the tab that is ALREADY on screen is a no-op now (see
    // `isShowing`), so the switch below has to come from somewhere else.
    const other = store.create("Other");
    provider.openSession(other.id);
    await vi.waitFor(() => expect(registry.listOpenIds()).toContain(other.id));
    // `openSession` is fire-and-forget: its tail (another `switchView`, the manager push) must land
    // BEFORE the clear, or it would show up as the last message of the switch under test.
    await new Promise((r) => setTimeout(r, 30));
    registry.get("s1")!.engine.beginSend();
    view.webview.postMessage.mockClear();

    await handler({ type: "switchTab", id: "s1" });

    const last = view.webview.postMessage.mock.calls.slice(-1)[0][0];
    expect(last.type).toBe("switchView");
    expect(last.streaming).toBe(true);
    registry.get("s1")!.engine.endSend();
  });

  it("compacts session B while session A is ALREADY compacting", async () => {
    // The guard is per session: a global flag made Compact on B a silent no-op
    // (and skipped B's auto-compaction) whenever A was summarizing.
    const summarize = vi.fn(async () => "Summary of past interactions\n---\n## Goal\nx");
    const { provider, registry } = buildHarness({
      compactor: { summarize } as unknown as Compactor,
      compaction: DEFAULT_COMPACTION,
    });
    resolveWith(provider);
    await provider.createNew(); // s1
    await provider.createNew(); // s2
    const msgs: ChatMessage[] = [
      { role: "user", content: "a", timestamp: 1 },
      { role: "assistant", content: "b", timestamp: 2 },
      { role: "user", content: "c", timestamp: 3 },
      { role: "assistant", content: "d", timestamp: 4 },
      { role: "user", content: "e", timestamp: 5 },
      { role: "assistant", content: "f", timestamp: 6 },
      { role: "user", content: "g", timestamp: 7 },
      { role: "assistant", content: "h", timestamp: 8 },
    ];
    registry.get("s1")!.history.replace(msgs);
    registry.get("s2")!.history.replace(msgs);

    registry.get("s1")!.engine.beginCompaction(); // A is busy
    const ok = await provider.compactForOverflow("s2");

    expect(ok).toBe(true);
    expect(summarize).toHaveBeenCalled();
  });

  it("does NOT rebuild the config for the usage of a session you are not watching", async () => {
    // Every session reports usage at every turn: a hidden one must not trigger a
    // config build + post (the numbers on screen are the ACTIVE session's).
    const { registry, provider } = buildHarness({ emitEvents: true });
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    await provider.createNew(); // s2 (active)
    const a1: any = registry.get("s1")!.agent;
    a1.streaming = true;
    view.webview.postMessage.mockClear();

    a1.emit({ type: "usage", usage: { input: 100, output: 10, total: 110 } });

    const configs = view.webview.postMessage.mock.calls.map((c) => c[0]).filter((m: any) => m?.type === "config");
    expect(configs).toHaveLength(0);
    // The value is still recorded, so opening that session shows it.
    expect(registry.get("s1")!.contextTokens).toBe(100);
    void handler;
  });

  it("pushes the config for the ACTIVE session's usage, ONCE for a burst", async () => {
    const { registry, provider } = buildHarness({ emitEvents: true });
    resolveWith(provider);
    await provider.createNew(); // s1 (active)
    const a1: any = registry.get("s1")!.agent;
    a1.streaming = true;
    const view = (provider as unknown as { view: { webview: { postMessage: any } } }).view;
    view.webview.postMessage.mockClear();

    a1.emit({ type: "usage", usage: { input: 42, output: 1, total: 43 } });
    a1.emit({ type: "usage", usage: { input: 43, output: 1, total: 44 } });
    a1.emit({ type: "usage", usage: { input: 44, output: 1, total: 45 } });

    await vi.waitFor(() => {
      const configs = view.webview.postMessage.mock.calls
        .map((c: any[]) => c[0])
        .filter((m: any) => m?.type === "config");
      expect(configs).toHaveLength(1); // three reports, ONE push
    });
  });

  it("refuses to SAVE providers while a session is streaming", async () => {
    // A provider edit rewrites the endpoint/key every open run resolves on its next
    // request: the gears stay usable, this specific save does not.
    const { registry, provider } = buildHarness({ emitEvents: true });
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1 (active)
    (registry.get("s1")!.agent as any).streaming = true;
    view.webview.postMessage.mockClear();

    await handler({ type: "saveProviders", data: { providers: {} } });

    expect(view.webview.postMessage).toHaveBeenCalledWith({ type: "providersSaved", ok: false });
  });

  it("does not re-send the sessions list on a plain tab switch (but does on create)", async () => {
    // `currentFolderSessions()` is a SELECT * on the session table: sending it on
    // every click is pure waste, and the list only changes on create/branch/close.
    const { provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    await provider.createNew(); // s2
    view.webview.postMessage.mockClear();
    const switchViews = () =>
      view.webview.postMessage.mock.calls.map((c) => c[0]).filter((m: any) => m?.type === "switchView");

    await handler({ type: "switchTab", id: "s1" });
    expect(switchViews().slice(-1)[0].sessions).toBeUndefined(); // "keep what you have"

    await provider.createNew(); // the list CHANGED: it must travel
    expect(Array.isArray(switchViews().slice(-1)[0].sessions)).toBe(true);
  });

  it("keeps the ⏹ (abort-requested) state of a sub-agent across a tab switch", async () => {
    const { registry, provider } = buildHarness({ emitEvents: true });
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    await provider.createNew(); // s2 (active)
    const rt = registry.get("s1")!;
    const a1: any = rt.agent;
    a1.streaming = true;
    a1.emit({ type: "tool_call", toolCall: { id: "d1", name: "Delegate", arguments: { id: "api" } } });
    a1.emit({ type: "subagent_start", toolCallId: "d1" });

    await handler({ type: "switchTab", id: "s1" });
    await handler({ type: "abortSubAgent", toolCallId: "d1" });
    expect(a1.abortSubAgent).toHaveBeenCalledWith("d1");

    // Away and back: the projection still carries the request, so the rebuilt
    // bubble does not offer an abort button that was already pressed.
    await handler({ type: "switchTab", id: "s2" });
    await handler({ type: "switchTab", id: "s1" });
    const last = view.webview.postMessage.mock.calls.slice(-1)[0][0];
    expect(last.liveTurn.toolCalls[0]).toMatchObject({ id: "d1", abortRequested: true });
  });

  it("does not push a refresh when the sending session is no longer the active tab", async () => {
    const { provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "m", provider: "p" }); // s1 has a model
    await provider.createNew(); // s2
    await handler({ type: "switchTab", id: "s1" }); // s1 active again
    view.webview.postMessage.mockClear();

    // Start sending on s1; while its agent.send is still pending, switch to s2.
    const sendPromise = handler({ type: "send", text: "hello" });
    await handler({ type: "switchTab", id: "s2" });
    await sendPromise;

    // s1 finished in the background: the view must NOT be rebuilt with s1's
    // transcript (it would clobber s2's UI).
    expect(view.webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "refresh" }));
  });

  it("queues a second send arriving during the async preamble (no overlapping run)", async () => {
    let release!: (v: { text: string; images: string[] }) => void;
    const gate = new Promise<{ text: string; images: string[] }>((r) => (release = r));
    const attachments = {
      pick: vi.fn(async () => []),
      buildContext: vi.fn(() => gate),
    } as unknown as AttachmentService;
    const { registry, provider } = buildHarness({ attachments });
    const { handler, view } = resolveWith(provider);
    await provider.createNew();
    await handler({ type: "setModel", model: "m", provider: "p" });
    const agent = registry.get("s1")!.agent as any;

    // First message: its preamble (attachment build) is in flight.
    const first = handler({
      type: "send",
      text: "first",
      attachments: [{ name: "a.txt", path: "/tmp/a", size: 1, isImage: false }],
    });
    // A second message must be QUEUED (the send lock), not start a second run.
    await handler({ type: "send", text: "second" });
    expect(agent.send).not.toHaveBeenCalled();
    const pending = view.webview.postMessage.mock.calls
      .map((c) => c[0])
      .filter((m) => m.type === "pending")
      .at(-1);
    expect(pending.items.map((i: { text: string }) => i.text)).toContain("second");

    release({ text: "", images: [] });
    await first;
    // Only the first run started; the queued one did not overlap it.
    expect(agent.send).toHaveBeenCalledTimes(1);
  });
});
