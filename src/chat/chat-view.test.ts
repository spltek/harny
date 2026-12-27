import { MODAL_STALL_MS } from "./modal-stall-guard";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { buildHarness, makeStore, resetSharedState, resolveWith, state } from "../../tests/helpers/chat-view-harness";

vi.mock("../logger", () => ({ infoLog: vi.fn(), debugLog: vi.fn() }));
vi.mock("vscode", async () => (await import("../../tests/helpers/chat-view-mock-state")).vscodeModule());

beforeEach(() => resetSharedState());

describe("ChatViewProvider", () => {
  it("resolveWebviewView renders the unified layout", async () => {
    const { provider } = buildHarness();
    const { view } = resolveWith(provider);
    // buildHtml() is async: WAIT for the HTML instead of a fixed delay.
    await vi.waitFor(() => expect(view.webview.html).toContain('id="sessions"'), { timeout: 2000 });
    expect(view.webview.html).toContain('id="tabs"');
    expect(view.webview.html).toContain('id="user-input"');
  });

  it("createNew prompts for a name and opens a new session runtime", async () => {
    const { provider, registry } = buildHarness();
    await provider.createNew();
    expect(registry.listOpenIds().length).toBe(1);
  });

  it("renders the credit as PLAIN TEXT by default (no dead link)", async () => {
    const { provider } = buildHarness();
    const { view } = resolveWith(provider);
    await vi.waitFor(() => expect(view.webview.html).toContain('id="sessions"'), { timeout: 2000 });
    expect(view.webview.html).toContain('"brand":{"name":"SPLTek"}');
  });

  it("never links to `repository`: a private repo would hand out a 404", async () => {
    const { provider } = buildHarness();
    provider.setContext({
      extensionUri: { fsPath: "/ext" },
      subscriptions: [],
      extension: { packageJSON: { repository: "git+https://github.com/spltek/harny.git" } },
    } as any);
    const { view } = resolveWith(provider);
    await vi.waitFor(() => expect(view.webview.html).toContain('id="sessions"'), { timeout: 2000 });
    expect(view.webview.html).toContain('"brand":{"name":"SPLTek"}');
    expect(view.webview.html).not.toContain("github.com/spltek");
  });

  it("links the credit when `homepage` is set explicitly", async () => {
    const { provider } = buildHarness();
    provider.setContext({
      extensionUri: { fsPath: "/ext" },
      subscriptions: [],
      extension: {
        packageJSON: {
          homepage: "https://spltek.example/harny",
          repository: "git+https://github.com/spltek/harny.git",
        },
      },
    } as any);
    const { view } = resolveWith(provider);
    await vi.waitFor(() => expect(view.webview.html).toContain('id="sessions"'), { timeout: 2000 });
    expect(view.webview.html).toContain('"name":"SPLTek","url":"https://spltek.example/harny"');
    // `repository` must stay out of the output entirely.
    expect(view.webview.html).not.toContain("github.com/spltek");
  });

  it("createNew asks for a name via the in-panel modal (New Session default)", async () => {
    const { provider } = buildHarness();
    const { view } = resolveWith(provider);
    await provider.createNew();
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "modal", kind: "name", mode: "create", current: undefined }),
    );
    // the resolved session is named with the modal's answer (auto-replied)
    expect(state.showInputBox).not.toHaveBeenCalled(); // no native box: modal instead
  });

  it("play on a dead folder brings the DIALOG back (play → openSessionFolder → alert)", async () => {
    // The whole point of the send gate: the panel posts `openSessionFolder` instead of `send`,
    // and the host answers with the SAME dialog the red row opens — the way forward is always
    // one gesture away, and nothing ever paints a "Working…" that cannot be cleared.
    const store = makeStore();
    (store.list as ReturnType<typeof vi.fn>).mockReturnValue([
      {
        id: "s1",
        name: "Dead session",
        createdAt: 1,
        updatedAt: 2,
        messageCount: 3,
        folder: "/p/gone",
        folderMissing: true,
      },
    ]);
    const { provider } = buildHarness({ store, workspaceReady: () => false });
    const { handler, view } = resolveWith(provider);

    await handler({ type: "openSessionFolder", id: "s1" });

    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "modal",
        kind: "alert",
        title: "Folder no longer available",
        message: expect.stringContaining("no longer exists. Pick a new one."),
      }),
    );
  });

  it("warnLostFolder says nothing when no session is on screen (the home IS the picker)", async () => {
    const { provider } = buildHarness({ workspaceReady: () => false });
    const { view } = resolveWith(provider);

    await provider.warnLostFolder();

    // No session to re-point: the picker is already the screen, so there is nothing to ask.
    expect(view.webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "modal" }));
  });

  it("never ENTERS working without a usable root: the send is refused in-panel", async () => {
    // The hole this closes: the panel hides the prompt in the home state, but a session that is
    // OPEN with a dead folder is the chat — and the host used to hand any message to the engine.
    const { provider } = buildHarness({ workspaceReady: () => false });
    const { handler, view } = resolveWith(provider);

    await handler({ type: "send", text: "hello" });

    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "denied",
        action: "send",
        reason: expect.stringContaining("cannot work here"),
      }),
    );
    // …and NOT a dialog: the refusal is said in the transcript, where the message would have
    // gone (no modal on top of the panel for something the panel can say itself).
    expect(view.webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "modal" }));
  });

  it("a refresh that was SUPERSEDED while building does not install its stale page", async () => {
    // The PAGE build is async (config, skills, MCP status — hundreds of ms), so two refreshes can
    // overlap, and the one that finishes LAST is not necessarily the newer truth. Installing it
    // would put state from before the change that triggered the other one on screen, and the
    // user's next click would act on it.
    const { provider } = buildHarness();
    const { view } = resolveWith(provider);
    const gates: Array<() => void> = [];
    let n = 0;
    const spy = vi
      .spyOn(provider as unknown as { buildConfig: () => Promise<unknown> }, "buildConfig")
      .mockImplementation(
        () =>
          new Promise((resolve) => {
            const k = ++n;
            gates.push(() => resolve({ models: [`build ${k}`] }));
          }),
      );
    try {
      const older = provider.refresh();
      const newer = provider.refresh();
      expect(gates).toHaveLength(2);

      gates[1](); // the newer build finishes first…
      await newer;
      expect(view.webview.html).toContain("build 2");

      gates[0](); // …so the older one, finishing late, must not undo it.
      await older;
      expect(view.webview.html).toContain("build 2");
      expect(view.webview.html).not.toContain("build 1");
    } finally {
      spy.mockRestore();
    }
  });

  it("a rebuild that lands while a modal OPENED does not wipe it (that froze the panel)", async () => {
    // `buildHtml()` is async (config, skills, MCP status): a modal can open in the middle.
    // Wiping the page then would leave its answer never arriving, the queue non-empty for
    // ever and EVERY later refresh deferred behind it — a dialog nobody can answer and a
    // panel that no longer updates.
    const { provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    const before = view.webview.html;
    state.noAutoName = true; // the modal stays open, like a user reading it
    try {
      const rebuilding = provider.refresh();
      const answered = handler({ type: "newSession" });
      await rebuilding;

      expect(view.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "modal", kind: "name" }));
      // The page was NOT replaced under the open modal…
      expect(view.webview.html).toBe(before);

      // …and answering it lets the deferred rebuild through: the panel comes back to life.
      const modalPost = view.webview.postMessage.mock.calls.map((c) => c[0] as any).find((m) => m.type === "modal");
      await handler({ type: "modalResponse", id: modalPost.modalId, value: "Home" });
      await answered;
      expect(view.webview.html).not.toBe(before);
    } finally {
      state.noAutoName = false;
    }
  });

  it("a rebuild stuck behind an unanswered modal RECOVERS by itself (no reload needed)", async () => {
    // The rescue net: the modal is cancelled and the page rebuilt, with a line in the log.
    // Only the TIMER is faked; the rest of the provider keeps its real timing.
    const { store, provider } = buildHarness();
    const { view } = resolveWith(provider);
    state.noAutoName = true;
    const before = view.webview.html;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = provider.createNew(); // a modal nobody answers
      provider.refresh(); // …and a rebuild that must wait behind it
      expect(view.webview.html).toBe(before);

      vi.advanceTimersByTime(MODAL_STALL_MS + 1);
      vi.useRealTimers(); // back to real time before awaiting anything

      // The dialog was cancelled (so the flow ends) and the page was rebuilt.
      await expect(pending).resolves.toBeUndefined();
      expect(store.create).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(view.webview.html).not.toBe(before), { timeout: 2000 });
    } finally {
      vi.useRealTimers();
      state.noAutoName = false;
    }
  });

  it("dispose() cancels a pending modal instead of leaving the flow hanging", async () => {
    const { store, provider } = buildHarness();
    resolveWith(provider);
    state.noAutoName = true;
    try {
      const pending = provider.createNew(); // nobody will answer: the host is going away
      provider.dispose();
      await expect(pending).resolves.toBeUndefined();
      expect(store.create).not.toHaveBeenCalled();
    } finally {
      state.noAutoName = false;
    }
  });

  it("cancelling the in-panel name prompt creates nothing", async () => {
    const { provider, registry } = buildHarness();
    const { handler, view } = resolveWith(provider);
    state.noAutoName = true;
    try {
      const pending = provider.createNew();
      const modalPost = view.webview.postMessage.mock.calls.map((c) => c[0] as any).find((m) => m.type === "modal");
      await handler({ type: "modalResponse", id: modalPost.modalId, value: undefined });
      await pending;
      expect(registry.listOpenIds().length).toBe(0);
    } finally {
      state.noAutoName = false;
    }
  });
});
