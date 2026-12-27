import { describe, it, expect, vi, beforeEach } from "vitest";
import { buildHarness, resetSharedState, resolveWith, state } from "../../tests/helpers/chat-view-harness";

vi.mock("../logger", () => ({ infoLog: vi.fn(), debugLog: vi.fn() }));
vi.mock("vscode", async () => (await import("../../tests/helpers/chat-view-mock-state")).vscodeModule());

/**
 * The all-sessions manager suite: one manager for every open session, a foreign folder is shown but
 * never resumed, deleting from the list hits the right engine, and a session working in another
 * folder does not steal the panel.
 *
 * Split out of `chat-view.test.ts`. The harness (the vscode mock state, the store, the provider) is
 * shared, see `tests/helpers/chat-view-harness.ts`.
 */
beforeEach(() => resetSharedState());

describe("ChatViewProvider all-sessions manager", () => {
  it("cannot open a session whose folder is missing (nothing runs, no runtime)", async () => {
    const { store, registry, provider } = buildHarness({ currentFolder: () => "/home/me/a" });
    (store.list as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: "gone", name: "Gone", createdAt: 1, updatedAt: 2, messageCount: 1, folder: "/gone", folderMissing: true },
    ]);
    const { handler } = resolveWith(provider);
    await handler({ type: "openSession", id: "gone" });
    expect(registry.listOpenIds()).toHaveLength(0);
  });

  it("opens a session of the CURRENT folder in place (no window switching)", async () => {
    const { store, registry, provider } = buildHarness({ currentFolder: () => "/home/me/a" });
    (store.list as ReturnType<typeof vi.fn>).mockReturnValue([
      {
        id: "x",
        name: "Local",
        createdAt: 1,
        updatedAt: 2,
        messageCount: 0,
        folder: "/home/me/a",
        folderMissing: false,
      },
    ]);
    const { handler, view } = resolveWith(provider);
    await handler({ type: "openSession", id: "x" });
    // The async open + refresh settle on their own: WAIT for the effect.
    await vi.waitFor(() =>
      expect(view.webview.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: "sessionsManager", currentFolder: "/home/me/a" }),
      ),
    );
    expect(registry.listOpenIds()).toContain("x");
  });

  it("getAllSessions replies with EVERY session plus the current folder", async () => {
    const { store, provider } = buildHarness({ currentFolder: () => "/home/me/a" });
    const all = [
      { id: "a", name: "A", createdAt: 1, updatedAt: 3, messageCount: 0, folder: "/home/me/a", folderMissing: false },
      { id: "b", name: "B", createdAt: 1, updatedAt: 2, messageCount: 0, folder: "/home/me/b", folderMissing: true },
    ];
    (store.list as ReturnType<typeof vi.fn>).mockReturnValue(all);
    const { handler, view } = resolveWith(provider);
    await handler({ type: "getAllSessions" });
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "sessionsManager", sessions: all, currentFolder: "/home/me/a" }),
    );
  });

  it("searchSessions replies with the FTS matches (and none without a search hook)", async () => {
    const searchSessions = vi.fn((q: string) => [{ sessionId: "a", snippet: `in [${q}]` }]);
    const { provider } = buildHarness({ currentFolder: () => "/home/me/a", searchSessions });
    const { handler, view } = resolveWith(provider);

    await handler({ type: "searchSessions", query: "rome", scope: "main" });

    expect(searchSessions).toHaveBeenCalledWith("rome");
    // The scope (main list vs modal) is echoed back for the webview to route.
    expect(view.webview.postMessage).toHaveBeenCalledWith({
      type: "sessionsSearchResult",
      query: "rome",
      scope: "main",
      matches: [{ sessionId: "a", snippet: "in [rome]" }],
    });

    // No search hook wired (e.g. a non-SQLite build): an empty result, no throw.
    const plain = buildHarness();
    const { handler: h2, view: v2 } = resolveWith(plain.provider);
    await h2({ type: "searchSessions", query: "x" });
    expect(v2.webview.postMessage).toHaveBeenCalledWith({
      type: "sessionsSearchResult",
      query: "x",
      scope: "modal",
      matches: [],
    });
  });

  it("changeSessionFolder picks a folder, persists it, refreshes the form and OPENS it there", async () => {
    const { store, provider } = buildHarness({ currentFolder: () => "/home/me/a" });
    state.showOpenDialog.mockResolvedValue([{ fsPath: "/home/me/new" }]);
    const { handler, view } = resolveWith(provider);
    await handler({ type: "sessionsManagerChangeFolder", id: "x" });
    expect(store.saveSettings).toHaveBeenCalledWith("x", { folder: "/home/me/new" });
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "sessionsManager", currentFolder: "/home/me/a" }),
    );
    // The pointer was the detour, not the destination: the session is opened where it now lives.
    expect(state.executeCommand).toHaveBeenCalledWith(
      "vscode.openFolder",
      { fsPath: "/home/me/new" },
      { forceReuseWindow: true },
    );
  });

  it("changeSessionFolder followed by a pick into THIS folder opens it here, no reload", async () => {
    // The pick can land on the folder the window is already in: the shortcut in `openSessionAt`
    // must still apply, or "change folder & open" would reload for nothing.
    const pending = { remember: vi.fn(async () => {}), take: vi.fn() };
    const workspace = {
      pick: vi.fn(async () => "/p/here" as string | undefined),
      open: vi.fn(async () => undefined),
      isCurrent: vi.fn(async () => true),
    };
    const { store, provider } = buildHarness({ workspaceReady: () => true, workspace, pending });
    (store.list as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: "x", name: "X", createdAt: 1, updatedAt: 2, messageCount: 0, folder: "/p/gone", folderMissing: true },
    ]);
    const { handler } = resolveWith(provider);
    await handler({ type: "sessionsManagerChangeFolder", id: "x" });
    expect(store.saveSettings).toHaveBeenCalledWith("x", { folder: "/p/here" });
    expect(workspace.open).not.toHaveBeenCalled();
    expect(state.executeCommand).not.toHaveBeenCalledWith("vscode.openFolder", expect.anything(), expect.anything());
    expect(pending.remember).not.toHaveBeenCalled();
  });

  it("changeSessionFolder defaults the picker to the session's folder when it still exists", async () => {
    const { store, provider } = buildHarness({ currentFolder: () => "/home/me/a" });
    (store.list as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: "x", name: "X", createdAt: 1, updatedAt: 2, messageCount: 0, folder: "/home/me/old", folderMissing: false },
    ]);
    state.showOpenDialog.mockResolvedValue(undefined);
    const { handler } = resolveWith(provider);
    await handler({ type: "sessionsManagerChangeFolder", id: "x" });
    expect(state.showOpenDialog).toHaveBeenCalledWith(
      expect.objectContaining({ defaultUri: { fsPath: "/home/me/old" } }),
    );
  });

  it("changeSessionFolder warns then omits the default when the session's folder is gone", async () => {
    const { store, provider } = buildHarness({ currentFolder: () => "/home/me/a" });
    (store.list as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: "x", name: "X", createdAt: 1, updatedAt: 2, messageCount: 0, folder: "/home/me/gone", folderMissing: true },
    ]);
    state.showOpenDialog.mockResolvedValue(undefined);
    const { view, handler } = resolveWith(provider);
    await handler({ type: "sessionsManagerChangeFolder", id: "x" });
    // Warned first (in-panel alert naming the gone folder)…
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "alert", message: expect.stringContaining("/home/me/gone") }),
    );
    // …then opened the picker without a default location.
    const arg = state.showOpenDialog.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(arg).not.toHaveProperty("defaultUri");
  });

  it("changeSessionFolder with a cancelled dialog changes nothing", async () => {
    const { store, provider } = buildHarness({ currentFolder: () => "/home/me/a" });
    state.showOpenDialog.mockResolvedValue(undefined); // user closed the picker
    const { handler, view } = resolveWith(provider);
    await handler({ type: "sessionsManagerChangeFolder", id: "x" });
    expect(store.saveSettings).not.toHaveBeenCalled();
    expect(view.webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "sessionsManager" }));
    // …and the form is left ALONE: the close belongs to the open that actually happens, so backing
    // out of the picker must not take away the list the user is standing on.
    expect(view.webview.postMessage).not.toHaveBeenCalledWith({ type: "sessionsManagerClose" });
  });

  it("sessionsManagerOpenFolder opens the session's folder in VS Code (no picker)", async () => {
    const { store, provider } = buildHarness({ currentFolder: () => "/home/me/a" });
    (store.list as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: "x", name: "X", createdAt: 1, updatedAt: 2, messageCount: 0, folder: "/home/me/b", folderMissing: false },
    ]);
    const { handler } = resolveWith(provider);
    await handler({ type: "sessionsManagerOpenFolder", id: "x" });
    expect(state.executeCommand).toHaveBeenCalledWith(
      "vscode.openFolder",
      { fsPath: "/home/me/b" },
      {
        forceReuseWindow: true,
      },
    );
    expect(state.showOpenDialog).not.toHaveBeenCalled();
  });

  it("sessionsManagerOpenFolder forwards Windows and POSIX paths verbatim", async () => {
    const { store, provider } = buildHarness({ currentFolder: () => "C:\\Users\\Me\\A" });
    (store.list as ReturnType<typeof vi.fn>).mockReturnValue([
      {
        id: "w",
        name: "W",
        createdAt: 1,
        updatedAt: 2,
        messageCount: 0,
        folder: "C:\\Users\\Me\\B",
        folderMissing: false,
      },
      { id: "p", name: "P", createdAt: 1, updatedAt: 1, messageCount: 0, folder: "/home/me/b", folderMissing: false },
    ]);
    const { handler } = resolveWith(provider);
    await handler({ type: "sessionsManagerOpenFolder", id: "w" });
    expect(state.executeCommand).toHaveBeenLastCalledWith(
      "vscode.openFolder",
      { fsPath: "C:\\Users\\Me\\B" },
      {
        forceReuseWindow: true,
      },
    );
    await handler({ type: "sessionsManagerOpenFolder", id: "p" });
    expect(state.executeCommand).toHaveBeenLastCalledWith(
      "vscode.openFolder",
      { fsPath: "/home/me/b" },
      {
        forceReuseWindow: true,
      },
    );
    expect(state.showOpenDialog).not.toHaveBeenCalled();
  });

  it("sessionsManagerOpenFolder falls back to the picker when the folder is gone — and opens what it re-pointed", async () => {
    const { store, provider } = buildHarness({ currentFolder: () => "/home/me/a" });
    (store.list as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: "x", name: "X", createdAt: 1, updatedAt: 2, messageCount: 0, folder: "/home/me/gone", folderMissing: true },
    ]);
    state.showOpenDialog.mockResolvedValue([{ fsPath: "/home/me/new" }]);
    const { handler } = resolveWith(provider);
    await handler({ type: "sessionsManagerOpenFolder", id: "x" });
    expect(store.saveSettings).toHaveBeenCalledWith("x", { folder: "/home/me/new" });
    // One click, one destination: the repair is not a second errand the user has to run.
    expect(state.executeCommand).toHaveBeenCalledWith(
      "vscode.openFolder",
      { fsPath: "/home/me/new" },
      { forceReuseWindow: true },
    );
  });

  it("sessionsManagerOpenFolder on the session's OWN folder resumes it here, with no picker", async () => {
    // The All-sessions row of a session that already lives HERE now has TWO buttons: this message
    // (open, one click, nothing reloads) and `sessionsManagerChangeFolder` (open it somewhere
    // else). Before the split, this row's only action was the picker — so opening a session of
    // the current folder began by choosing that same folder. This is the primary path.
    const workspace = {
      pick: vi.fn(async () => undefined as string | undefined),
      open: vi.fn(async () => undefined),
      isCurrent: vi.fn(async () => true),
    };
    const pending = { remember: vi.fn(async () => {}), take: vi.fn() };
    const { store, provider, registry } = buildHarness({ workspaceReady: () => true, workspace, pending });
    (store.list as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: "x", name: "X", createdAt: 1, updatedAt: 2, messageCount: 3, folder: "/home/me/a", folderMissing: false },
    ]);
    const { handler, view } = resolveWith(provider);

    await handler({ type: "sessionsManagerOpenFolder", id: "x" });

    // No picker, no reload, no marker — and the session really is open in this window.
    expect(state.showOpenDialog).not.toHaveBeenCalled();
    expect(workspace.open).not.toHaveBeenCalled();
    expect(state.executeCommand).not.toHaveBeenCalledWith("vscode.openFolder", expect.anything(), expect.anything());
    expect(pending.remember).not.toHaveBeenCalled();
    expect(registry.listOpenIds()).toContain("x");
    // …and the form steps aside: the list's job ended with the open it launched, whether the open
    // happened here or the window is about to reload for another folder.
    expect(view.webview.postMessage).toHaveBeenCalledWith({ type: "sessionsManagerClose" });
  });

  it("lists an OPEN session of ANOTHER folder too, marked (a tab must never be orphaned)", async () => {
    // The list is the only navigation surface: hiding an open session from it leaves a
    // tab you cannot get back to once you close it — and an empty list next to an open
    // tab reads as "no sessions yet", which is simply false. Switching the workspace
    // folder and the cross-folder Manage form both make it reachable.
    const { store, registry, provider } = buildHarness({ currentFolder: () => "/home/me/a" });
    const local = {
      id: "a1",
      name: "Local",
      createdAt: 1,
      updatedAt: 3,
      messageCount: 0,
      folder: "/home/me/a",
      folderMissing: false,
    };
    const foreign = {
      id: "b1",
      name: "Elsewhere",
      createdAt: 1,
      updatedAt: 2,
      messageCount: 0,
      folder: "/home/me/b",
      folderMissing: false,
    };
    (store.list as ReturnType<typeof vi.fn>).mockReturnValue([local, foreign]);
    const { handler, view } = resolveWith(provider);

    // Nothing open yet: the list is the folder's alone.
    await vi.waitFor(() => expect(view.webview.html).not.toContain('"name":"Elsewhere"'), { timeout: 2000 });

    await handler({ type: "openSession", id: "b1" });
    expect(registry.listOpenIds()).toContain("b1");

    // Now it is open, so it travels with the list — and says it is not from here.
    await vi.waitFor(
      () => {
        const sw = view.webview.postMessage.mock.calls
          .map((c) => c[0])
          .filter((m: any) => m?.type === "switchView" && Array.isArray(m.sessions))
          .slice(-1)[0];
        expect(sw?.sessions).toContainEqual(expect.objectContaining({ id: "b1", foreign: true }));
      },
      { timeout: 2000 },
    );
    const last = view.webview.postMessage.mock.calls
      .map((c) => c[0])
      .filter((m: any) => m?.type === "switchView" && Array.isArray(m.sessions))
      .slice(-1)[0];
    // The folder's own session is NOT marked.
    expect(last.sessions).toContainEqual(expect.objectContaining({ id: "a1" }));
    expect(last.sessions.find((s: any) => s.id === "a1").foreign).toBeUndefined();
  });

  it("still scopes NAME uniqueness to the folder (a foreign session is navigation, not a neighbour)", async () => {
    const { store, registry, provider } = buildHarness({ currentFolder: () => "/home/me/a" });
    (store.list as ReturnType<typeof vi.fn>).mockReturnValue([
      {
        id: "b1",
        name: "Shared",
        createdAt: 1,
        updatedAt: 2,
        messageCount: 0,
        folder: "/home/me/b",
        folderMissing: false,
      },
    ]);
    const { handler, view } = resolveWith(provider);
    const before = registry.listOpenIds().length;
    view.webview.postMessage.mockClear();

    // Creating a session named like another folder's is allowed: uniqueness is scoped to
    // THIS folder, where nobody carries that name. The name arrives from the naming modal
    // and the message is the one the panel really sends: a hand-made `{type:"createNew"}`
    // matched no `case` in the dispatcher, so the flow never ran and this test was green
    // for the wrong reason.
    state.autoName = "Shared";
    await handler({ type: "newSession" });

    expect(view.webview.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: "Name already in use" }),
    );
    // The point of the assertion above: the session was actually created.
    expect(registry.listOpenIds().length).toBe(before + 1);
  });

  it("the MAIN sessions list shows only the current folder's sessions", async () => {
    const { store, provider } = buildHarness({ currentFolder: () => "/home/me/a" });
    (store.list as ReturnType<typeof vi.fn>).mockReturnValue([
      {
        id: "a",
        name: "Local",
        createdAt: 1,
        updatedAt: 3,
        messageCount: 0,
        folder: "/home/me/a",
        folderMissing: false,
      },
      {
        id: "b",
        name: "Foreign",
        createdAt: 1,
        updatedAt: 2,
        messageCount: 0,
        folder: "/home/me/b",
        folderMissing: false,
      },
    ]);
    const { view } = resolveWith(provider);
    await vi.waitFor(() => expect(view.webview.html).toContain('"name":"Local"'), { timeout: 2000 });
    expect(view.webview.html).not.toContain('"name":"Foreign"');
  });
});
