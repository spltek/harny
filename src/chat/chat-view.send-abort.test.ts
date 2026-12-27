import { describe, it, expect, vi, beforeEach } from "vitest";
import { buildHarness, resetSharedState, resolveWith } from "../../tests/helpers/chat-view-harness";

vi.mock("../logger", () => ({ infoLog: vi.fn(), debugLog: vi.fn() }));
vi.mock("vscode", async () => (await import("../../tests/helpers/chat-view-mock-state")).vscodeModule());

/**
 * Sending and stopping: a send reaches the active runtime agent, a send with no model is refused, and
 * an abort mid-stream posts the interrupted notice it persists as uiOnly (a stop with nothing running
 * does nothing). Sub-agent aborts route by tool-call id and ignore a junk one.
 *
 * Split out of `chat-view.test.ts`. The harness (the vscode mock state, the store, the provider) is
 * shared, see `tests/helpers/chat-view-harness.ts`.
 */
beforeEach(() => resetSharedState());

describe("ChatViewProvider send and abort", () => {
  it("send routes to the active runtime agent", async () => {
    const { registry, provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew();
    // New sessions start with no model: pick one before sending.
    await handler({ type: "setModel", model: "deepseek-v4-flash", provider: "opencode-go" });
    await handler({ type: "send", text: "hello" });
    const rt = registry.get("s1")!;
    expect(rt.agent.send).toHaveBeenCalledWith("hello", expect.any(Object));
    // The status posted when the stream starts must ALREADY carry the session
    // id in workingIds — otherwise the row never locks (regression guard for
    // the postStatus-after-send timing).
    const statusPosts = view.webview.postMessage.mock.calls.map((c) => c[0]);
    expect(statusPosts).toContainEqual(expect.objectContaining({ type: "status", workingIds: ["s1"] }));
  });

  it("abort while streaming posts an interrupted notice and persists it as uiOnly", async () => {
    const { registry, provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    (rt.agent as { streaming: boolean }).streaming = true;
    await handler({ type: "abort" });
    expect(rt.agent.abort).toHaveBeenCalled();
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "interrupted", sessionId: "s1" }),
    );
    // Stored (so it survives a reload and shows in the transcript) but uiOnly, so
    // it is NOT part of the request. This is the fix for a wedged session: an
    // assistant message written here sits between a turn's `tool_calls` and its
    // results — the agent appends the two together at its own pace — and every
    // provider then rejects every later request with a 400.
    const notice = rt.history.all().find((m) => /Processing interrupted/.test(m.content ?? ""));
    expect(notice).toBeTruthy();
    expect(notice!.uiOnly).toBe(true);
    // The model still learns about the interruption: from the aborted tool
    // results, which are what the provider actually sees.
    expect(rt.history.conversation().some((m) => /Processing interrupted/.test(m.content ?? ""))).toBe(false);
  });

  it("abort without streaming does nothing", async () => {
    const { registry, provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    (rt.agent as { streaming: boolean }).streaming = false;
    await handler({ type: "abort" });
    expect(rt.agent.abort).not.toHaveBeenCalled();
    expect(view.webview.postMessage).not.toHaveBeenCalledWith({ type: "interrupted" });
  });

  it("abortSubAgent routes to the active agent with the sub-agent's tool-call id", async () => {
    const { registry, provider } = buildHarness();
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    await handler({ type: "abortSubAgent", toolCallId: "d1" });
    // Targets ONE sub-agent; the whole run is left alone.
    expect(rt.agent.abortSubAgent).toHaveBeenCalledWith("d1");
    expect(rt.agent.abort).not.toHaveBeenCalled();
  });

  it("abortSubAgent ignores a missing/non-string tool-call id", async () => {
    const { registry, provider } = buildHarness();
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    await handler({ type: "abortSubAgent" });
    await handler({ type: "abortSubAgent", toolCallId: 42 });
    expect(rt.agent.abortSubAgent).not.toHaveBeenCalled();
  });

  it("blocks send when the active session has no model", async () => {
    const { registry, provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew();
    await handler({ type: "send", text: "hello" });
    const rt = registry.get("s1")!;
    expect(rt.agent.send).not.toHaveBeenCalled();
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "error", error: expect.stringContaining("Select a model") }),
    );
  });
});
