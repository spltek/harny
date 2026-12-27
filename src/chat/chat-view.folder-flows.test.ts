import { describe, it, expect, vi, beforeEach } from "vitest";
import { buildHarness, resetSharedState, resolveWith, state } from "../../tests/helpers/chat-view-harness";
import { SessionConflictError } from "../core/sessions/session-conflict";

vi.mock("../logger", () => ({ infoLog: vi.fn(), debugLog: vi.fn() }));
vi.mock("vscode", async () => (await import("../../tests/helpers/chat-view-mock-state")).vscodeModule());

/**
 * THE HOME SCREEN (no single folder open).
 *
 * Harny cannot work without one folder, and the old answer was an alert that named the menu — a
 * dead end that also hid the history. Every flow below ends in a FOLDER, through one injected
 * object, and never in an opened session (with no root its tools would run in `process.cwd()`).
 *
 * Split out of `chat-view.test.ts` so the folder rules have a file of their own. The harness (the
 * vscode mock state, the store, the provider) is shared, see `tests/helpers/chat-view-harness.ts`.
 */
beforeEach(() => resetSharedState());

describe("folder flows (home screen: no single folder open)", () => {
  /** The last config the provider pushed (it pushes more than one while resolving). */
  function lastConfig(view: any): any {
    const posts = view.webview.postMessage.mock.calls
      .map((c: unknown[]) => c[0] as any)
      .filter((m: any) => m.type === "config");
    return posts[posts.length - 1].config;
  }

  it("createNew opens the PICKER for a folder and creates nothing", async () => {
    const { store, provider } = buildHarness({ workspaceReady: () => false });
    const { handler, view } = resolveWith(provider);
    state.showOpenDialog.mockResolvedValue([{ fsPath: "/home/me/new" }]);
    await handler({ type: "newSession" });
    expect(store.create).not.toHaveBeenCalled();
    expect(state.showOpenDialog).toHaveBeenCalledWith(
      expect.objectContaining({ canSelectFiles: false, canSelectFolders: true, canSelectMany: false }),
    );
    expect(state.executeCommand).toHaveBeenCalledWith(
      "vscode.openFolder",
      { fsPath: "/home/me/new" },
      {
        forceReuseWindow: true,
      },
    );
    // No more "exactly one open folder" alert: the folder IS the answer.
    expect(view.webview.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "modal", kind: "alert" }),
    );
  });

  it("…and a cancelled dialog changes nothing at all", async () => {
    const { store, provider } = buildHarness({ workspaceReady: () => false });
    const { handler } = resolveWith(provider);
    state.showOpenDialog.mockResolvedValue(undefined);
    await handler({ type: "newSession" });
    expect(store.create).not.toHaveBeenCalled();
    // A cancelled picker must not reload the window.
    expect(state.executeCommand).not.toHaveBeenCalled();
  });

  it("openWorkspace (the home screen's CTA) opens the chosen folder as the workspace", async () => {
    const { provider } = buildHarness({ workspaceReady: () => false });
    const { handler } = resolveWith(provider);
    state.showOpenDialog.mockResolvedValue([{ fsPath: "/p/chosen" }]);
    await handler({ type: "openWorkspace" });
    expect(state.executeCommand).toHaveBeenCalledWith(
      "vscode.openFolder",
      { fsPath: "/p/chosen" },
      {
        forceReuseWindow: true,
      },
    );
  });

  it("a row whose folder is ALREADY this window's workspace resumes the session, with no reload", async () => {
    // The field report, from the Extension Development Host: the same folder the main window has
    // open was also this window's, so "open that folder" was a no-op that VS Code answered by
    // bringing the OTHER window forward. Nothing to open, so nothing is asked: the click meant
    // "open that session", and it does exactly that, here.
    const pending = { remember: vi.fn(async () => {}), take: vi.fn() };
    const workspace = {
      pick: vi.fn(async () => undefined as string | undefined),
      open: vi.fn(async () => undefined),
      isCurrent: vi.fn(async () => true),
    };
    const { store, provider, registry } = buildHarness({ workspaceReady: () => true, workspace, pending });
    (store.list as ReturnType<typeof vi.fn>).mockReturnValue([
      {
        id: "x",
        name: "Home",
        createdAt: 1,
        updatedAt: 2,
        messageCount: 3,
        folder: "/p/harny",
        folderMissing: false,
      },
    ]);
    const { handler } = resolveWith(provider);
    await handler({ type: "openSessionFolder", id: "x" });

    expect(workspace.open).not.toHaveBeenCalled();
    expect(state.executeCommand).not.toHaveBeenCalledWith("vscode.openFolder", expect.anything(), expect.anything());
    // No marker either: there is no reload to survive, so a marker would only be debris that the
    // next window to activate would have to discard.
    expect(pending.remember).not.toHaveBeenCalled();
    // …and the session IS open here, in this window: the gesture finished, it did not evaporate.
    expect(registry.listOpenIds()).toContain("x");
  });

  it("openSessionFolder (a HOME row) opens that session's folder and NOT the session", async () => {
    const { store, provider, registry } = buildHarness({ workspaceReady: () => false });
    (store.list as ReturnType<typeof vi.fn>).mockReturnValue([
      {
        id: "x",
        name: "Home",
        createdAt: 1,
        updatedAt: 2,
        messageCount: 3,
        folder: "/p/harny",
        folderMissing: false,
      },
    ]);
    const { handler } = resolveWith(provider);
    await handler({ type: "openSessionFolder", id: "x" });
    expect(state.executeCommand).toHaveBeenCalledWith(
      "vscode.openFolder",
      { fsPath: "/p/harny" },
      {
        forceReuseWindow: true,
      },
    );
    expect(state.showOpenDialog).not.toHaveBeenCalled();
    // Opening a session with no root would leave its tools in `process.cwd()`.
    expect(registry.listOpenIds()).toEqual([]);
  });

  it("routes every folder flow through the injected WorkspaceActions (one implementation)", async () => {
    // The provider must not keep its own copy of "ask and open": this is what makes the
    // gesture identical from the CTA, from New session and from a row.
    const workspace = {
      pick: vi.fn(async () => "/p/picked" as string | undefined),
      open: vi.fn(async () => undefined),
      isCurrent: vi.fn(async () => false),
    };
    const { store, provider } = buildHarness({ workspaceReady: () => false, workspace });
    const { handler } = resolveWith(provider);

    await handler({ type: "openWorkspace" });
    expect(workspace.pick).toHaveBeenCalledTimes(1);
    expect(workspace.open).toHaveBeenCalledWith("/p/picked");

    workspace.pick.mockClear();
    (store.list as ReturnType<typeof vi.fn>).mockReturnValue([
      {
        id: "s",
        name: "S",
        createdAt: 1,
        updatedAt: 2,
        messageCount: 0,
        folder: "/p/old",
        folderMissing: false,
      },
    ]);
    await handler({ type: "sessionsManagerChangeFolder", id: "s" });
    expect(workspace.pick).toHaveBeenCalledWith(expect.objectContaining({ defaultFolder: "/p/old" }));
    // Re-pointing a session SAVES the pointer…
    expect(store.saveSettings).toHaveBeenCalledWith("s", { folder: "/p/picked" });
    // …and then opens the session there: the folder is how you reach it, never the goal.
    expect(workspace.open).toHaveBeenLastCalledWith("/p/picked");

    // …and the provider never reached for `vscode` to do any of it.
    expect(state.showOpenDialog).not.toHaveBeenCalled();
    expect(state.executeCommand).not.toHaveBeenCalled();
  });

  it("remembers the session to reopen BEFORE the folder opens (the reload is the interruption)", async () => {
    // The marker has to be on disk when the process goes away: the ORDER is the test.
    const order: string[] = [];
    const pending = { remember: vi.fn(async () => void order.push("remember")), take: vi.fn() };
    const workspace = {
      pick: vi.fn(async () => undefined as string | undefined),
      open: vi.fn(async () => void order.push("open")),
      isCurrent: vi.fn(async () => false),
    };
    const { store, provider } = buildHarness({ workspaceReady: () => false, workspace, pending });
    (store.list as ReturnType<typeof vi.fn>).mockReturnValue([
      {
        id: "x",
        name: "Home",
        createdAt: 1,
        updatedAt: 2,
        messageCount: 3,
        folder: "/p/harny",
        folderMissing: false,
      },
    ]);
    const { handler } = resolveWith(provider);
    await handler({ type: "openSessionFolder", id: "x" });
    expect(pending.remember).toHaveBeenCalledWith("/p/harny", { kind: "session", sessionId: "x" });
    expect(order).toEqual(["remember", "open"]);
  });

  it("New session with no folder remembers 'create' for the folder it opens", async () => {
    const pending = { remember: vi.fn(async () => {}), take: vi.fn() };
    const workspace = {
      pick: vi.fn(async () => "/p/new"),
      open: vi.fn(async () => undefined),
      isCurrent: vi.fn(async () => false),
    };
    const { provider } = buildHarness({ workspaceReady: () => false, workspace, pending });
    const { handler } = resolveWith(provider);
    await handler({ type: "newSession" });
    expect(pending.remember).toHaveBeenCalledWith("/p/new", { kind: "create" });
    expect(workspace.open).toHaveBeenCalledWith("/p/new");
  });

  it("the home CTA opens a folder and remembers NOTHING (it is not a session)", async () => {
    const pending = { remember: vi.fn(async () => {}), take: vi.fn() };
    const workspace = {
      pick: vi.fn(async () => "/p/x"),
      open: vi.fn(async () => undefined),
      isCurrent: vi.fn(async () => false),
    };
    const { provider } = buildHarness({ workspaceReady: () => false, workspace, pending });
    const { handler } = resolveWith(provider);
    await handler({ type: "openWorkspace" });
    expect(workspace.open).toHaveBeenCalledWith("/p/x");
    expect(pending.remember).not.toHaveBeenCalled();
  });

  it("a cancelled picker remembers nothing and reloads nothing", async () => {
    const pending = { remember: vi.fn(async () => {}), take: vi.fn() };
    const { provider } = buildHarness({ workspaceReady: () => false, pending });
    const { handler } = resolveWith(provider);
    state.showOpenDialog.mockResolvedValue(undefined);
    await handler({ type: "newSession" });
    await handler({ type: "openWorkspace" });
    expect(pending.remember).not.toHaveBeenCalled();
    expect(state.executeCommand).not.toHaveBeenCalled();
  });

  it("resumeSession finishes the gesture — as soon as the panel can show it", async () => {
    const { store, provider, registry } = buildHarness();
    (store.list as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: "x", name: "Home", createdAt: 1, updatedAt: 2, messageCount: 3, folder: "/p/harny" },
    ]);
    // The reload finished, the panel did not exist yet: the action must WAIT, or its
    // `switchView` would be posted into a page that is not there.
    provider.resumeSession("x");
    expect(registry.isOpen("x")).toBe(false);

    resolveWith(provider);
    await vi.waitFor(() => expect(registry.isOpen("x")).toBe(true));
  });

  it("a page that comes up late is told AGAIN what to show (the transcript it missed)", async () => {
    // The reported bug, end to end: "Open session" from a session of ANOTHER folder → the
    // window reloads → the tab is there and the existing messages are MISSING. Closing and
    // reopening the view shows them.
    //
    // Two half-failures at once, and the second one is invisible here unless it is asked for
    // explicitly: the page HTML was built BEFORE the session became active, and the
    // `switchView` that carried the messages was posted into a document that did not exist
    // yet — VS Code DROPS it. Nothing sent it again, so the panel stayed empty.
    //
    // Now the page announces itself and the host answers with the CURRENT state, whatever
    // landed nowhere before. This test asserts the answer, because the drop cannot be
    // simulated: the mock records what the real webview would have thrown away.
    const { store, provider, registry } = buildHarness();
    (store.list as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: "x", name: "Home", createdAt: 1, updatedAt: 2, messageCount: 2, folder: "/p/harny" },
    ]);
    (store.load as ReturnType<typeof vi.fn>).mockImplementation((id: string) => ({
      summary: { id, name: "Home", createdAt: 1, updatedAt: 2, messageCount: 2, folder: "/p/harny" },
      messages: [
        { role: "user", content: "first", timestamp: 1 },
        { role: "assistant", content: "second", timestamp: 2 },
      ],
    }));

    const { handler, view } = resolveWith(provider);
    // Exactly the reload: the gesture runs while the page is still loading.
    provider.resumeSession("x");
    await vi.waitFor(() => expect(registry.isOpen("x")).toBe(true));

    const switches = () =>
      view.webview.postMessage.mock.calls.map((c: any[]) => c[0]).filter((m: any) => m?.type === "switchView");
    const before = switches().length;

    // The page finally comes up and says so.
    await handler({ type: "ready" });

    const after = switches();
    expect(after.length).toBeGreaterThan(before);
    const last = after[after.length - 1];
    expect(last.activeId).toBe("x");
    expect(last.messages.map((m: any) => m.content)).toEqual(["first", "second"]);
  });

  it("the answer to a fresh page carries the session LIST too", async () => {
    // `postSwitchView(false)` means "keep the list you have", which is right for a tab click
    // and wrong here: this HTML may have been built before the opened session became visible
    // in the main list, and the row for another folder's session is exactly what the gesture
    // was for.
    const { provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    view.webview.postMessage.mockClear();

    await handler({ type: "ready" });

    const sent = view.webview.postMessage.mock.calls
      .map((c: any[]) => c[0])
      .filter((m: any) => m?.type === "switchView");
    expect(sent).toHaveLength(1);
    expect(sent[0].sessions).toBeDefined();
  });

  it("resumeSession ignores a session that is gone (deleted while the window reloaded)", async () => {
    const { store, provider, registry } = buildHarness();
    (store.summary as ReturnType<typeof vi.fn>).mockReturnValue(undefined);
    resolveWith(provider);
    provider.resumeSession("gone");
    // The marker is an intent, not a promise that the row still exists.
    expect(registry.isOpen("gone")).toBe(false);
  });

  it("shows the recovery notice ONCE when a salvaged session is opened", async () => {
    // A load that had to drop a damaged tail (`session-recovery.ts`) must SAY SO. A
    // silently shortened transcript is a data loss nobody saw; a notice that repeats
    // every open is noise. The flag is consumed here, on the panel side.
    const { store, provider, registry } = buildHarness();
    (store.list as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: "x", name: "Hurt", createdAt: 1, updatedAt: 2, messageCount: 1 },
    ]);
    (store.load as ReturnType<typeof vi.fn>).mockImplementation((id: string) => ({
      summary: { id, name: "Hurt", createdAt: 1, updatedAt: 2, messageCount: 1 },
      messages: [{ role: "user", content: "kept", timestamp: 1 }],
      repaired: { dropped: 3, reason: "invalid_tail" },
    }));
    const { view } = resolveWith(provider);
    provider.resumeSession("x");
    await vi.waitFor(() => expect(registry.isOpen("x")).toBe(true));

    const notices = () =>
      view.webview.postMessage.mock.calls
        .map((c: any[]) => c[0])
        .filter((m) => m.kind === "alert" && m.title === "Session recovered");
    await vi.waitFor(() => expect(notices()).toHaveLength(1));
    expect(notices()[0].message).toContain("3 message(s)");
    expect(notices()[0].message).toContain("tool call without its results");

    // Re-opening the SAME session is quiet: the salvage already happened once.
    provider.resumeSession("x");
    await vi.waitFor(() => expect(registry.isOpen("x")).toBe(true));
    await new Promise((r) => setTimeout(r, 20));
    expect(notices()).toHaveLength(1);
  });

  it("says so when ANOTHER WINDOW took the session (a refused write is not silent)", async () => {
    // Two windows on one database: the store refuses this window's save rather than deleting the
    // other window's turns. Refusing in silence would mean "my messages stopped being saved" with
    // the user none the wiser, so the panel has to say it — once, because the history blocks
    // itself after the first refusal instead of retrying.
    const { store, provider, registry } = buildHarness();
    (store.list as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: "x", name: "Home", createdAt: 1, updatedAt: 2, messageCount: 1, revision: 5 },
    ]);
    (store.load as ReturnType<typeof vi.fn>).mockImplementation((id: string) => ({
      summary: { id, name: "Home", createdAt: 1, updatedAt: 2, messageCount: 1, revision: 5 },
      messages: [{ role: "user", content: "kept", timestamp: 1 }],
    }));
    const { view } = resolveWith(provider);
    provider.resumeSession("x");
    await vi.waitFor(() => expect(registry.isOpen("x")).toBe(true));

    (store.saveMessages as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new SessionConflictError("x", 7);
    });
    // The alert names the session it is talking about: `setTimeout` aside, this is the row the
    // panel reads the title from.
    (store.summary as ReturnType<typeof vi.fn>).mockReturnValue({
      id: "x",
      name: "Home",
      createdAt: 1,
      updatedAt: 2,
      messageCount: 1,
      revision: 7,
    });
    registry.get("x")!.history.add({ role: "user", content: "mine", timestamp: 3 });

    const notices = () =>
      view.webview.postMessage.mock.calls
        .map((c: any[]) => c[0])
        .filter((m) => m.kind === "alert" && m.title === "Session changed in another window");
    await vi.waitFor(() => expect(notices()).toHaveLength(1));
    const message = notices()[0].message;
    expect(message).toContain("Home");
    expect(message).toContain("NOT written");
    expect(message).toContain("revision 7");
    // Nothing is closed on the user's behalf: the messages on screen are the only copy left.
    expect(registry.isOpen("x")).toBe(true);

    // A second write does not nag: the history is blocked, so it never reaches the store.
    registry.get("x")!.history.add({ role: "assistant", content: "more", timestamp: 4 });
    await new Promise((r) => setTimeout(r, 20));
    expect(notices()).toHaveLength(1);
    expect((store.saveMessages as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);
  });

  it("says nothing when the session loaded CLEAN (the common case)", async () => {
    const { store, provider } = buildHarness();
    (store.list as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: "x", name: "Fine", createdAt: 1, updatedAt: 2, messageCount: 1 },
    ]);
    const { view } = resolveWith(provider);
    provider.resumeSession("x");
    await new Promise((r) => setTimeout(r, 20));
    expect(
      view.webview.postMessage.mock.calls
        .map((c: any[]) => c[0])
        .filter((m) => m.kind === "alert" && m.title === "Session recovered"),
    ).toEqual([]);
  });

  it("reports HOW MANY folders are open (a multi-root must not be told 'none is open')", async () => {
    const { provider } = buildHarness({ workspaceReady: () => false, workspaceFolderCount: () => 3 });
    const { handler, view } = resolveWith(provider);
    await handler({ type: "getConfig" });
    const config = lastConfig(view);
    expect(config.workspaceFolderCount).toBe(3);
    expect(config.workspaceReady).toBe(false);
  });

  it("a workspace folder that is GONE is not ready, and the list opens to every folder", async () => {
    // VS Code keeps the workspace open when its folder is deleted on disk. The panel must
    // stop treating it as usable (every tool would fail) AND stop filtering by it: the
    // list becomes the workspace picker, which is the way out.
    const { store, provider } = buildHarness({
      workspaceReady: () => false,
      workspaceFolderCount: () => 1,
      currentFolder: () => "/p/gone",
    });
    (store.list as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: "a", name: "A", createdAt: 1, updatedAt: 2, messageCount: 0, folder: "/p/a" },
      { id: "b", name: "B", createdAt: 1, updatedAt: 1, messageCount: 0, folder: "/p/b" },
    ]);
    const { view } = resolveWith(provider);
    await vi.waitFor(() => expect(view.webview.html).toContain('id="harny-view-init"'), { timeout: 2000 });
    const raw = view.webview.html.match(/id="harny-view-init" type="application\/json">([\s\S]*?)<\/script>/);
    const init = JSON.parse(raw![1] as string);
    // Both folders' sessions, in the order the store returned them.
    expect(init.sessions.map((s: { id: string }) => s.id)).toEqual(["a", "b"]);
    expect(init.config.workspaceReady).toBe(false);
    expect(init.config.workspaceFolderCount).toBe(1);
    // …and the hero can NAME the folder it is complaining about.
    expect(init.config.workspaceFolder).toBe("/p/gone");
  });

  it("an embedder that never reports the count still gets a coherent number", async () => {
    const { provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await handler({ type: "getConfig" });
    expect(lastConfig(view).workspaceFolderCount).toBe(1);
  });

  it("refresh() before the panel exists is a no-op (activation comes first)", async () => {
    // The composition root can ask for a rebuild before anyone has ever shown the view.
    const { provider } = buildHarness();
    await expect(provider.refresh()).resolves.toBeUndefined();
  });

  it("a deferred action that throws neither breaks the page nor the actions after it", async () => {
    const { store, provider, registry } = buildHarness();
    (store.list as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: "x", name: "Home", createdAt: 1, updatedAt: 2, messageCount: 3, folder: "/p/harny" },
    ]);
    provider.runWhenReady(() => {
      throw new Error("boom");
    });
    provider.resumeSession("x");
    resolveWith(provider);
    // The throwing one is swallowed; the queue keeps going.
    await vi.waitFor(() => expect(registry.isOpen("x")).toBe(true));
  });
});
