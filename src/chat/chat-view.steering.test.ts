import { describe, it, expect, vi, beforeEach } from "vitest";
import { buildHarness, resetSharedState, resolveWith } from "../../tests/helpers/chat-view-harness";
import { AttachmentService } from "./attachment-service";
import { Compactor, DEFAULT_COMPACTION } from "../core/sessions/compactor";

vi.mock("../logger", () => ({ infoLog: vi.fn(), debugLog: vi.fn() }));
vi.mock("vscode", async () => (await import("../../tests/helpers/chat-view-mock-state")).vscodeModule());

/**
 * The soft-steering suite: a message typed while working is queued (or steers the run), the
 * transcript shows a queued bubble the moment it runs, the queue survives a tab switch and dies
 * with Stop, a closed tab and an applied steer. Plus the context window the provider STATES and
 * the live answer a mid-run refresh must not eat.
 *
 * Split out of `chat-view.test.ts`. The harness (the vscode mock state, the store, the provider) is
 * shared, see `tests/helpers/chat-view-harness.ts`.
 */
beforeEach(() => resetSharedState());

describe("ChatViewProvider soft steering + queue", () => {
  async function setupStreaming(opts: Record<string, unknown> = {}) {
    const harness = buildHarness({ ...opts, emitEvents: true });
    const { handler, view } = resolveWith(harness.provider);
    await harness.provider.createNew(); // s1
    await handler({ type: "setModel", model: "m", provider: "p" });
    const rt = harness.registry.get("s1")!;
    (rt.agent as any).streaming = true; // the session is working
    // The pending state now lives in the extracted PendingInputQueue.
    const queue = (harness.provider as unknown as { pendingQueue: { items(id: string): any[] } }).pendingQueue;
    return { ...harness, handler, view, rt, agent: rt.agent as any, pending: () => queue.items(rt.sessionId) };
  }

  it("queues a message typed while working (no send, pending pushed)", async () => {
    const { handler, view, agent, pending } = await setupStreaming();
    agent.send.mockClear();
    view.webview.postMessage.mockClear();

    await handler({ type: "send", mode: "queue", id: "q1", text: "later" });

    expect(agent.send).not.toHaveBeenCalled();
    expect(pending().map((p) => p.id)).toEqual(["q1"]);
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "pending",
        items: [expect.objectContaining({ id: "q1", mode: "queue", text: "later" })],
      }),
    );
  });

  it("shows a QUEUED message in the transcript the moment it starts running", async () => {
    const attachments = {
      pick: vi.fn(async () => []),
      buildContext: vi.fn(async () => ({
        text: "FILE CONTENTS",
        images: ["data:image/png;base64,iVBORw0KGgo="],
        parts: [],
      })),
    } as unknown as AttachmentService;
    const { handler, agent, view } = await setupStreaming({ attachments });
    // Its turn has come: the previous run is over and the queued message starts.
    agent.streaming = false;
    view.webview.postMessage.mockClear();

    // The view did NOT append a bubble when this was typed (it waited in the
    // pending footer) and the host owns that list, so without this post the row
    // vanished and the transcript stayed empty until the end-of-run refresh.
    await handler({
      type: "send",
      mode: "queue",
      text: "look here",
      attachments: [{ name: "relazione.pdf", path: "/tmp/relazione.pdf", size: 42, isImage: false }],
    });

    expect(view.webview.postMessage).toHaveBeenCalledWith({
      type: "userMessage",
      sessionId: "s1",
      content: "look here",
      attachments: [{ name: "relazione.pdf", path: "/tmp/relazione.pdf", size: 42, isImage: false }],
      images: ["data:image/png;base64,iVBORw0KGgo="],
    });
  });

  it("does NOT re-post the bubble for a direct send (the view already showed it)", async () => {
    const { handler, agent, view } = await setupStreaming();
    agent.streaming = false;
    view.webview.postMessage.mockClear();

    await handler({ type: "send", text: "hello" });

    expect(view.webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "userMessage" }));
  });

  it("steers a message typed while working (agent.steer, not a new send)", async () => {
    const { handler, agent, pending } = await setupStreaming();
    agent.send.mockClear();

    await handler({ type: "send", mode: "steer", id: "s1x", text: "actually Rome" });
    // applySteer is async: WAIT for it to hand the draft to the agent.
    await vi.waitFor(() =>
      expect(agent.steer).toHaveBeenCalledWith("s1x", "actually Rome", expect.objectContaining({})),
    );

    expect(agent.send).not.toHaveBeenCalled();
    expect(pending().map((p) => p.id)).toEqual(["s1x"]);
  });

  it("ignores the mode when idle: a normal send runs immediately", async () => {
    const { registry, provider } = buildHarness();
    const { handler } = resolveWith(provider);
    await provider.createNew();
    await handler({ type: "setModel", model: "m", provider: "p" });
    const rt = registry.get("s1")!;
    const agent = rt.agent as any;
    agent.send.mockClear();

    await handler({ type: "send", mode: "steer", id: "x", text: "hi" });

    expect(agent.send).toHaveBeenCalled();
    expect(
      (provider as unknown as { pendingQueue: { items(id: string): unknown[] } }).pendingQueue.items("s1"),
    ).toEqual([]);
    expect(agent.steer).not.toHaveBeenCalled();
  });

  it("adopts the context window the provider STATES, so the budget math stops guessing", async () => {
    // An unknown (local) model falls back to the 128k default, which is OPTIMISTIC:
    // the compaction threshold never fires and every request risks a rejection. The
    // rejection itself names the truth, so the session adopts it — before compacting,
    // so the compaction math below already uses the real window.
    const { provider, registry, store } = buildHarness({
      providerEntry: { name: "p", baseUrl: "https://x/v1", models: [{ id: "m1" }] },
    });
    const { handler } = resolveWith(provider);
    await provider.createNew();
    await handler({ type: "setModel", model: "m1", provider: "p" });
    const rt = registry.get("s1")!;
    expect(rt.contextWindow).toBe(128000); // the fallback

    const compacted = await provider.compactForOverflow("s1", undefined, { limitTokens: 8192, signature: "llama.cpp" });

    expect(rt.contextWindow).toBe(8192);
    // Persisted: it is a property of the MODEL, so the next session with it starts
    // from the truth instead of from the fallback.
    expect(store.saveSettings).toHaveBeenCalledWith("s1", expect.objectContaining({ contextWindow: 8192 }));
    // Nothing to summarize here, so the agent is told not to retry.
    expect(compacted).toBe(false);
  });

  it("adopts a LARGER stated window too, and ignores a redundant one", async () => {
    const { provider, registry, store } = buildHarness({
      providerEntry: { name: "p", baseUrl: "https://x/v1", models: [{ id: "m1" }] },
    });
    const { handler } = resolveWith(provider);
    await provider.createNew();
    await handler({ type: "setModel", model: "m1", provider: "p" });
    const rt = registry.get("s1")!;

    await provider.compactForOverflow("s1", undefined, { limitTokens: 200000 });
    expect(rt.contextWindow).toBe(200000); // the model really is bigger: use it
    vi.mocked(store.saveSettings).mockClear();

    await provider.compactForOverflow("s1", undefined, { limitTokens: 200000 });
    expect(store.saveSettings).not.toHaveBeenCalled(); // no redundant write
  });

  it("does NOT touch the window when the rejection stated no limit", async () => {
    const { provider, registry, store } = buildHarness({
      providerEntry: { name: "p", baseUrl: "https://x/v1", models: [{ id: "m1" }] },
    });
    const { handler } = resolveWith(provider);
    await provider.createNew();
    await handler({ type: "setModel", model: "m1", provider: "p" });
    const rt = registry.get("s1")!;
    vi.mocked(store.saveSettings).mockClear();

    // Unrecognised wording: we compact (the caller decided it was an overflow) but we
    // do not invent a window we were not told.
    await provider.compactForOverflow("s1", undefined, { signature: "generic" });

    expect(rt.contextWindow).toBe(128000);
    expect(store.saveSettings).not.toHaveBeenCalledWith(
      "s1",
      expect.objectContaining({ contextWindow: expect.anything() }),
    );
  });

  it("compacts with NO panel open (a tree action while the chat view was never resolved)", async () => {
    // `this.view` is undefined until a panel resolves — and these flows also run from the
    // Sessions tree, i.e. with the chat view closed or never opened in this window. The
    // transcript refresh is the one place that has to survive it: posting to
    // `this.view.webview` throws, and the throw is swallowed by the compaction's own catch
    // as "overflow compaction failed" — a compaction that reports failure because nobody is
    // watching. Hence the `?.` (and this test: the mutation run mutated it away).
    const summarize = vi.fn(async () => "Summary of past interactions\n---\n## Goal\nx");
    const { provider, registry } = buildHarness({
      compactor: { summarize } as unknown as Compactor,
      compaction: DEFAULT_COMPACTION,
    });
    await provider.createNew(); // s1 — no resolveWith on purpose
    const rt = registry.get("s1")!;
    rt.history.replace([
      { role: "user", content: "a", timestamp: 1 },
      { role: "assistant", content: "b", timestamp: 2 },
      { role: "user", content: "c", timestamp: 3 },
      { role: "assistant", content: "d", timestamp: 4 },
      { role: "user", content: "e", timestamp: 5 },
      { role: "assistant", content: "f", timestamp: 6 },
      { role: "user", content: "g", timestamp: 7 },
      { role: "assistant", content: "h", timestamp: 8 },
    ]);

    expect(await provider.compactForOverflow("s1")).toBe(true);
  });

  it("a MID-RUN refresh carries the live answer (a rebuild must not eat it)", async () => {
    // Reported bug: a response began mid-word. The host was fine (the text is in the
    // session DB) and the streaming path is fine (see the webview tests); what lost it
    // was a refresh landing mid-run: the view rebuilds from committed messages, and
    // the in-flight turn is not committed. It now travels with the refresh.
    const summarize = vi.fn(async () => "Summary of past interactions\n---\n## Goal\nx");
    const { provider, registry } = buildHarness({
      compactor: { summarize } as unknown as Compactor,
      compaction: DEFAULT_COMPACTION,
      emitEvents: true,
    });
    const { view } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    const agent: any = rt.agent;
    rt.history.replace([
      { role: "user", content: "a", timestamp: 1 },
      { role: "assistant", content: "b", timestamp: 2 },
      { role: "user", content: "c", timestamp: 3 },
      { role: "assistant", content: "d", timestamp: 4 },
      { role: "user", content: "e", timestamp: 5 },
      { role: "assistant", content: "f", timestamp: 6 },
      { role: "user", content: "g", timestamp: 7 },
      { role: "assistant", content: "h", timestamp: 8 },
    ]);
    const sentence = "I have everything to describe them without inventing anything. Writing the section";
    agent.streaming = true;
    agent.emit({ type: "text_delta", content: sentence }); // the StreamTee accumulates it
    view.webview.postMessage.mockClear();

    const compacted = await provider.compactForOverflow("s1");

    expect(compacted).toBe(true);
    const refresh = view.webview.postMessage.mock.calls.map((c) => c[0]).find((m: any) => m?.type === "refresh");
    expect(refresh).toMatchObject({ streaming: true, liveAnswer: sentence });
  });

  it("does NOT ship a live buffer on a refresh when nothing is running", async () => {
    // The live text belongs to a RUN. A refresh at rest (a ✂ cut, a skill, the end
    // of a run) must not resurrect a bubble that is no longer being written.
    const summarize = vi.fn(async () => "Summary of past interactions\n---\n## Goal\nx");
    const { provider, registry } = buildHarness({
      compactor: { summarize } as unknown as Compactor,
      compaction: DEFAULT_COMPACTION,
      emitEvents: true,
    });
    const { view } = resolveWith(provider);
    await provider.createNew();
    const rt = registry.get("s1")!;
    rt.history.replace([
      { role: "user", content: "a", timestamp: 1 },
      { role: "assistant", content: "b", timestamp: 2 },
      { role: "user", content: "c", timestamp: 3 },
      { role: "assistant", content: "d", timestamp: 4 },
      { role: "user", content: "e", timestamp: 5 },
      { role: "assistant", content: "f", timestamp: 6 },
      { role: "user", content: "g", timestamp: 7 },
      { role: "assistant", content: "h", timestamp: 8 },
    ]);
    (rt.agent as any).streaming = false;

    await provider.compactForOverflow("s1");

    const refresh = view.webview.postMessage.mock.calls.map((c) => c[0]).find((m: any) => m?.type === "refresh");
    expect(refresh).toBeTruthy();
    expect(refresh).not.toHaveProperty("liveAnswer");
  });

  it("cancels a queued message without touching the agent", async () => {
    const { handler, agent, view, pending } = await setupStreaming();
    await handler({ type: "send", mode: "queue", id: "q1", text: "later" });
    view.webview.postMessage.mockClear();

    await handler({ type: "cancelPending", id: "q1" });

    expect(pending()).toEqual([]);
    expect(agent.cancelSteer).not.toHaveBeenCalled();
    expect(view.webview.postMessage).toHaveBeenCalledWith({ type: "pending", items: [] });
  });

  it("cancels a queued steer through the agent too", async () => {
    const { handler, agent, pending } = await setupStreaming();
    await handler({ type: "send", mode: "steer", id: "s1x", text: "hmm" });
    await vi.waitFor(() => expect(agent.steer).toHaveBeenCalled());

    await handler({ type: "cancelPending", id: "s1x" });

    expect(pending()).toEqual([]);
    expect(agent.cancelSteer).toHaveBeenCalledWith("s1x");
  });

  it("routes a conversion to the queue: a queued message becomes a real steer", async () => {
    const { handler, agent, pending, view } = await setupStreaming();
    await handler({ type: "send", mode: "queue", id: "q1", text: "hurry" });
    expect(agent.steer).not.toHaveBeenCalled();
    view.webview.postMessage.mockClear();

    await handler({ type: "setPendingMode", id: "q1", mode: "steer" });

    // The agent now holds it as a steer draft…
    await vi.waitFor(() => expect(agent.steer).toHaveBeenCalledWith("q1", "hurry", expect.objectContaining({})));
    // …and the view is told, so the badge flips.
    expect(view.webview.postMessage).toHaveBeenCalledWith({
      type: "pending",
      items: [expect.objectContaining({ id: "q1", mode: "steer" })],
    });
    expect(pending()).toEqual([expect.objectContaining({ id: "q1", mode: "steer" })]);
  });

  it("routes a conversion to the queue: a steer is WITHDRAWN from the agent", async () => {
    const { handler, agent, pending } = await setupStreaming();
    await handler({ type: "send", mode: "steer", id: "s1x", text: "wait" });
    await vi.waitFor(() => expect(agent.steer).toHaveBeenCalled());

    await handler({ type: "setPendingMode", id: "s1x", mode: "queue" });

    expect(agent.cancelSteer).toHaveBeenCalledWith("s1x");
    expect(pending()).toEqual([expect.objectContaining({ id: "s1x", mode: "queue" })]);
  });

  it("ignores a conversion with an unknown mode or id (no crash, no state change)", async () => {
    const { handler, agent, pending } = await setupStreaming();
    await handler({ type: "send", mode: "queue", id: "q1", text: "later" });

    await handler({ type: "setPendingMode", id: "q1", mode: "sideways" });
    await handler({ type: "setPendingMode", id: "ghost", mode: "steer" });

    expect(pending()).toEqual([expect.objectContaining({ id: "q1", mode: "queue" })]);
    expect(agent.steer).not.toHaveBeenCalled();
    expect(agent.cancelSteer).not.toHaveBeenCalled();
  });

  it("ignores a conversion when NO session is active (the queue is never reached with undefined)", async () => {
    // The runtime is the ACTIVE session's: with none there is nothing to convert, and
    // `PendingInputQueue.setMode` reads `rt.sessionId` on its first line — reaching it would not
    // be a silent no-op but a rejected message handler.
    const { provider } = buildHarness();
    const { handler } = resolveWith(provider);
    await expect(handler({ type: "setPendingMode", id: "q1", mode: "steer" })).resolves.toBeUndefined();
    await expect(handler({ type: "setPendingMode", id: "q1", mode: "queue" })).resolves.toBeUndefined();
  });

  it("a steer with attachments builds the context and forwards it", async () => {
    const attachments = {
      pick: vi.fn(async () => []),
      buildContext: vi.fn(async () => ({ text: 'Attached file "a.txt":\n```\nhi\n```', images: [] })),
    } as unknown as AttachmentService;
    const { handler, agent } = await setupStreaming({ attachments });

    await handler({
      type: "send",
      mode: "steer",
      id: "s1x",
      text: "use THIS instead",
      attachments: [{ name: "a.txt", path: "/tmp/a.txt", size: 2, isImage: false }],
    });
    await vi.waitFor(() =>
      expect(agent.steer).toHaveBeenCalledWith(
        "s1x",
        expect.stringContaining("Attached file"),
        expect.objectContaining({
          displayText: "use THIS instead",
          attachments: [expect.objectContaining({ name: "a.txt" })],
        }),
      ),
    );
  });

  it("does NOT deliver a steer whose run ended while the context was building", async () => {
    const attachments = {
      pick: vi.fn(async () => []),
      buildContext: vi.fn(async () => {
        (rt.agent as { streaming: boolean }).streaming = false; // the run ended mid-build
        return { text: "ctx", images: [] };
      }),
    } as unknown as AttachmentService;
    const { handler, rt, agent, pending } = await setupStreaming({ attachments });

    await handler({
      type: "send",
      mode: "steer",
      id: "s1x",
      text: "too late",
      attachments: [{ name: "a.txt", path: "/tmp/a.txt", size: 2, isImage: false }],
    });
    await new Promise((r) => setTimeout(r, 0));

    expect(agent.steer).not.toHaveBeenCalled();
    // It stays pending, so the drain can still run it as a normal send.
    expect(pending().map((p) => p.id)).toEqual(["s1x"]);
  });

  it("removes a pending steer when the agent reports it applied", async () => {
    const { handler, agent, view, pending } = await setupStreaming();
    await handler({ type: "send", mode: "steer", id: "s1x", text: "x" });
    await vi.waitFor(() => expect(agent.steer).toHaveBeenCalled());
    view.webview.postMessage.mockClear();

    agent.emit({ type: "steer_applied", ids: ["s1x"], content: "x" });

    expect(pending()).toEqual([]);
    expect(view.webview.postMessage).toHaveBeenCalledWith({
      type: "steerApplied",
      ids: ["s1x"],
      content: "x",
      sessionId: "s1",
    });
  });

  it("a run that STOPPED on a ready dry run hands the parked steers back and drains nothing", async () => {
    // The run ends by policy (the modal is asking for the switch), and `drain` dispatches leftover
    // STEERS first: without this, the correction typed during the run would fire as a fresh
    // Analyze run underneath the prompt. It goes back to the composer instead — the queue's list
    // drops it and the panel is told what to put in the box.
    const { handler, view, agent, pending } = await setupStreaming();
    await handler({ type: "send", mode: "steer", id: "s1x", text: "use tabs, not spaces" });
    await vi.waitFor(() => expect(agent.steer).toHaveBeenCalled());
    agent.streaming = false;
    agent.stoppedOnPreviews = true;
    agent.send.mockClear();
    view.webview.postMessage.mockClear();

    await handler({ type: "send", mode: "send", text: "next request" });

    expect(view.webview.postMessage).toHaveBeenCalledWith({
      type: "steerReturned",
      sessionId: "s1",
      text: "use tabs, not spaces",
    });
    expect(pending()).toEqual([]); // nothing left for a drain to pick up
    expect(agent.cancelSteer).toHaveBeenCalledWith("s1x");
    // Exactly ONE send: the new message. The steer did not become a second run.
    expect(agent.send).toHaveBeenCalledTimes(1);
  });

  it("Stop clears the pending queue so the run does not silently restart", async () => {
    const { handler, agent, view, pending } = await setupStreaming();
    await handler({ type: "send", mode: "queue", id: "q1", text: "later" });
    await handler({ type: "send", mode: "steer", id: "s1x", text: "hmm" });
    await vi.waitFor(() => expect(agent.steer).toHaveBeenCalled());
    view.webview.postMessage.mockClear();

    await handler({ type: "abort" });

    expect(pending()).toEqual([]);
    expect(agent.cancelSteer).toHaveBeenCalledWith("s1x");
    expect(view.webview.postMessage).toHaveBeenCalledWith({ type: "pending", items: [] });
  });

  it("closing a tab drops its pending queue (no stale bubbles on reopen)", async () => {
    const { handler, agent, pending } = await setupStreaming();
    await handler({ type: "send", mode: "queue", id: "q1", text: "later" });
    expect(pending()).toHaveLength(1);

    agent.streaming = false; // the tab can be closed
    await handler({ type: "closeTab", id: "s1" });

    expect(pending()).toEqual([]);
  });

  it("clears ALL pending steers when the merged steer_applied arrives", async () => {
    const { handler, agent, view, pending } = await setupStreaming();
    await handler({ type: "send", mode: "steer", id: "sA", text: "one" });
    await handler({ type: "send", mode: "steer", id: "sB", text: "two" });
    await vi.waitFor(() => expect(agent.steer).toHaveBeenCalledTimes(2));
    expect(pending().filter((p) => p.mode === "steer").length).toBe(2);
    view.webview.postMessage.mockClear();

    agent.emit({ type: "steer_applied", ids: ["sA", "sB"], content: "one\n\ntwo" });

    expect(pending().filter((p) => p.mode === "steer").length).toBe(0);
    expect(view.webview.postMessage).toHaveBeenCalledWith({
      type: "steerApplied",
      ids: ["sA", "sB"],
      content: "one\n\ntwo",
      sessionId: "s1",
    });
  });

  it("includes the pending list in switchView so a tab switch restores it", async () => {
    const { handler, view, provider, store, registry } = await setupStreaming();
    await handler({ type: "send", mode: "queue", id: "q1", text: "later" });
    // A second OPEN tab: switching to the tab you are ALREADY on is a no-op now.
    const other = store.create("Other");
    provider.openSession(other.id);
    await vi.waitFor(() => expect(registry.listOpenIds()).toContain(other.id));
    await new Promise((r) => setTimeout(r, 30)); // let the other open's tail finish (see above)
    view.webview.postMessage.mockClear();

    await handler({ type: "switchTab", id: "s1" });

    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "switchView", pending: [expect.objectContaining({ id: "q1" })] }),
    );
  });
});
