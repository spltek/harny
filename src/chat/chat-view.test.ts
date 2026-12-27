import { describe, it, expect, vi, beforeEach } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { MODAL_STALL_MS } from "./modal-stall-guard";
import { memoryStore } from "../../tests/helpers/webview-bridge.test-utils";
import type { HarnyConfig, ProviderCatalog } from "../core/config/types";
import type { AttachmentService } from "./attachment-service";
import { SessionConflictError } from "../core/sessions/session-conflict";
import type { ChatMessage } from "../core/history/types";
import { promptSwitchToBuild } from "./mode-switch";
import {
  CONFIG,
  state,
  makeStore,
  type FakeView,
  fakeSkillRegistry,
  buildHarness,
  resolveWith,
  initOf,
  flushConfigPush,
  resetSharedState,
} from "../../tests/helpers/chat-view-harness";
import { SESSION_META_CEILING_MS } from "./session-meta-patches";
import { Compactor, DEFAULT_COMPACTION, estimateContextTokens } from "../core/sessions/compactor";
import type { LLMProviderFactory } from "../core/llm/types";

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

  /**
   * THE HOME SCREEN (no single folder open).
   *
   * Harny cannot work without one folder, and the old answer was an alert that named
   * the menu — a dead end that also hid the history. Every flow below now ends in a
   * FOLDER, through one injected object, and never in an opened session (with no root
   * its tools would run in `process.cwd()`).
   */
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

  it("keeps a PASTED image in the MESSAGE: the data URI is the copy, so no file is written", async () => {
    const sessionId = "3f0a1c62-5d4b-4f27-9d3e-0b1a2c3d4e5f";
    const home = mkdtempSync(join(tmpdir(), "harny-attach-"));
    const store = makeStore();
    (store.create as any).mockImplementation((name?: string) => ({
      id: sessionId,
      name: name?.trim() || "New Session",
      createdAt: 1,
      updatedAt: 1,
      messageCount: 0,
    }));
    const buildContext = vi.fn(async () => ({ text: "", images: [] as string[], parts: [] }));
    const attachments = { pick: vi.fn(async () => []), buildContext } as unknown as AttachmentService;
    const { provider } = buildHarness({ store, configHome: home, attachments });
    const { handler } = resolveWith(provider);
    await provider.createNew();
    await handler({ type: "setModel", model: "m", provider: "p" });

    try {
      await handler({
        type: "send",
        text: "look",
        // A clipboard paste: no path, and the bytes live in the data URI — nowhere else.
        attachments: [{ name: "shot.png", path: "", size: 3, isImage: true, dataUri: "data:image/png;base64,aGk=" }],
      });

      // The attachment reaches the service EXACTLY as it arrived: still no path, payload untouched.
      // That URI is what `sessions.db` stores, so it IS the copy — a file beside it would be the
      // same bytes twice, free to disagree with the transcript after the first edit.
      expect(buildContext).toHaveBeenCalledWith([
        expect.objectContaining({ name: "shot.png", path: "", dataUri: "data:image/png;base64,aGk=" }),
      ]);
      expect(existsSync(join(home, "data"))).toBe(false);
      expect(existsSync(join(home, "cache"))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("runVacuum SKIPS (never freezes a live turn) when the chat is still busy", async () => {
    const { store, registry, provider } = buildHarness({ vacuumWaitMs: 20 });
    const { handler, view } = resolveWith(provider);
    await provider.createNew();
    await handler({ type: "setModel", model: "m", provider: "p" });
    (registry.get("s1")!.agent as any).streaming = true; // session busy

    await handler({ type: "runVacuum" });

    expect(store.maintain as unknown as ReturnType<typeof vi.fn>).not.toHaveBeenCalled();
    // The request is QUEUED, not dropped: answered "still working" and forgotten is exactly what
    // made the click cost five minutes of waiting and buy nothing.
    expect(store.queueMaintenance as unknown as ReturnType<typeof vi.fn>).toHaveBeenCalledWith("compact");
    expect(view.webview.postMessage).toHaveBeenCalledWith({ type: "dbVacuumSkipped" });
  });

  it("persists the model selection to the config as the comment-preserving default", async () => {
    const saveModelSelection = vi.fn(() => true);
    const providers = {
      getProvider: vi.fn(() => undefined),
      saveModelSelection,
      readProvidersEditor: vi.fn(() => ({ providers: {} })),
      saveProvidersEditor: vi.fn(() => true),
      readMcpServers: vi.fn(() => ({})),
      saveMcpServers: vi.fn(() => true),
    } as unknown as import("../core/config/types").ProviderCatalog;
    const { provider } = buildHarness({ providers });
    const { handler } = resolveWith(provider);
    await provider.createNew();

    await handler({ type: "setModel", model: "gpt-4o", provider: "openai" });

    // The choice is also written back to config.json (top-level `model`),
    // preserving comments — the documented default for new sessions.
    expect(saveModelSelection).toHaveBeenCalledWith("gpt-4o", "openai");
  });

  it("reports the EFFECTIVE output tokens (config default) for a session with no override", async () => {
    const { provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // fresh session: no output override
    view.webview.postMessage.mockClear();

    await handler({ type: "getConfig" });

    const configMsg = view.webview.postMessage.mock.calls
      .map((c) => c[0])
      .filter((m) => m.type === "config")
      .at(-1);
    // The slider must show what the request really sends (CONFIG.maxTokens=100),
    // not the bare DEFAULT_OUTPUT_TOKENS (16 384).
    expect(configMsg.config.outputTokens).toBe(100);
  });

  it("a config with no maxTokens at all reserves the DEFAULT output budget, and the bar is that much shorter", async () => {
    // The DEFAULT is not only the number the card starts at: `configuredOutputTokens` falls through
    // to it for every session that has not chosen one, and `budgetReserve` subtracts it from the
    // window — so the value and the usable bar have to move together, or the footer would advertise
    // context the request cannot use.
    const noBudget = { ...CONFIG } as Partial<HarnyConfig>;
    delete noBudget.maxTokens;
    const { provider } = buildHarness({ config: noBudget as HarnyConfig });
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // fresh session: no output override, no provider entry
    view.webview.postMessage.mockClear();

    await handler({ type: "getConfig" });

    const config = view.webview.postMessage.mock.calls
      .map((c: unknown[]) => c[0] as { type?: string; config?: Record<string, number> })
      .filter((m: { type?: string }) => m.type === "config")
      .at(-1)!.config!;
    expect(config).toBeDefined();
    expect(config.outputTokens).toBe(16_384);
    expect(config.contextWindow).toBe(128_000);
    expect(config.contextUsable).toBe(128_000 - 16_384);
  });

  it("newSession message creates and activates a session", async () => {
    const { provider, registry } = buildHarness();
    const { handler } = resolveWith(provider);
    await handler({ type: "newSession" });
    expect(registry.listOpenIds().length).toBe(1);
  });

  it("send without a model keeps user message + warning in history (follow-up keeps context)", async () => {
    const { registry, provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1

    expect(registry.get("s1")!.model).toBeUndefined(); // new session: no model yet
    await handler({ type: "send", text: "first message" });

    // both entries persist: refresh/switch re-renders from history, and the
    // next "now do it" (after picking a model) still sees this message.
    const msgs = registry.get("s1")!.agent.getMessages();
    expect(msgs.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(msgs[0].content).toBe("first message");
    expect(msgs[1].content).toContain("Select a model");
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "error", error: expect.stringContaining("Select a model") }),
    );
  });

  it("send with attachments only builds context and sends (no text needed)", async () => {
    const attachments = {
      pick: vi.fn(async () => []),
      buildContext: vi.fn(async () => ({ text: 'Attached file "a.txt":\n```\nhi\n```', images: [] })),
    } as unknown as AttachmentService;
    const { registry, provider } = buildHarness({ attachments });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "m", provider: "p" });
    const agent = registry.get("s1")!.agent as any;

    await handler({
      type: "send",
      text: "",
      attachments: [{ name: "a.txt", path: "/tmp/a.txt", size: 2, isImage: false }],
    });

    expect(attachments.buildContext).toHaveBeenCalled();
    expect(agent.send).toHaveBeenCalledWith(
      expect.stringContaining("Attached file"),
      expect.objectContaining({
        attachments: [{ name: "a.txt", path: "/tmp/a.txt", size: 2, isImage: false }],
        displayText: "",
      }),
    );
  });

  it("pickFiles asks the attachment service and posts the picked files", async () => {
    const picked = [{ name: "a.txt", path: "/tmp/a.txt", size: 2, isImage: false }];
    const attachments = {
      pick: vi.fn(async () => picked),
      buildContext: vi.fn(async () => ({ text: "", images: [] })),
    } as unknown as AttachmentService;
    const { provider } = buildHarness({ attachments });
    const { handler, view } = resolveWith(provider);
    await provider.createNew();
    view.webview.postMessage.mockClear();

    await handler({ type: "pickFiles" });

    expect(attachments.pick).toHaveBeenCalled();
    expect(view.webview.postMessage).toHaveBeenCalledWith({ type: "attachments", files: picked });
  });

  it("pickFiles with the panel GONE does not throw: there is nowhere to put the answer", async () => {
    // The panel can be closed while the request sits on the message queue (VS Code disposes the
    // view). Opening the picker for a panel that is gone would leave an answer with no one to show
    // it to — and, one `this.view.webview` later, a rejected message handler. Driven through
    // `onMessage` (the entry point the webview calls) so no panel has ever been resolved.
    const attachments = {
      pick: vi.fn(async () => [{ name: "a.txt", path: "/tmp/a.txt", size: 2, isImage: false }]),
      buildContext: vi.fn(async () => ({ text: "", images: [] })),
    } as unknown as AttachmentService;
    const { provider } = buildHarness({ attachments });
    const onMessage = (provider as unknown as { onMessage(m: unknown): Promise<void> }).onMessage.bind(provider);

    await expect(onMessage({ type: "pickFiles" })).resolves.toBeUndefined();
    // Nothing was asked of the host: the picker is not even opened.
    expect(attachments.pick).not.toHaveBeenCalled();
  });

  it("attachPath refuses a path it cannot attach, on its own message", async () => {
    // `attachments: []` is ALSO what a cancelled picker sends, and the panel ignores an empty list
    // so a cancel cannot clear a selection — so a refusal travelling on that message was silence.
    const attachments = {
      fromPaths: vi.fn(() => []),
      refusalReason: vi.fn(() => "folder"),
    } as unknown as AttachmentService;
    const { provider } = buildHarness({ attachments });
    const { handler, view } = resolveWith(provider);
    await provider.createNew();
    view.webview.postMessage.mockClear();

    await handler({ type: "attachPath", path: "/tmp/some-folder" });

    expect(view.webview.postMessage).toHaveBeenCalledWith({ type: "attachments", files: [] });
    expect(view.webview.postMessage).toHaveBeenCalledWith({
      type: "attachRefused",
      path: "/tmp/some-folder",
      reason: "folder",
    });
  });

  it("attachPath hands the RAW pasted text back with a refusal, and only for a TEXT gesture", async () => {
    const attachments = {
      fromPaths: vi.fn(() => []),
      refusalReason: vi.fn(() => "missing"),
    } as unknown as AttachmentService;
    const { provider } = buildHarness({ attachments });
    const { handler, view } = resolveWith(provider);
    await provider.createNew();
    view.webview.postMessage.mockClear();

    // A `file://` URI: `path` in the refusal is the DECODED local path, so the panel could not use it
    // to restore what the reader pasted. `text` is the raw string — and it rides along ONLY when the
    // gesture was text (`gesture: "text"`), because only then was something swallowed.
    await handler({ type: "attachPath", path: "file:///tmp/a%20b.txt", gesture: "text" });

    expect(view.webview.postMessage).toHaveBeenCalledWith({
      type: "attachRefused",
      path: "/tmp/a b.txt",
      reason: "missing",
      gesture: "text",
      text: "file:///tmp/a%20b.txt",
    });

    // A DRAG carries no text back: nothing was swallowed, so nothing is given back.
    view.webview.postMessage.mockClear();
    await handler({ type: "attachPath", path: "/tmp/a b.txt" });
    expect(view.webview.postMessage).toHaveBeenCalledWith({
      type: "attachRefused",
      path: "/tmp/a b.txt",
      reason: "missing",
    });
  });

  it("resolves a HOME path and a WORKSPACE-relative one before attaching", async () => {
    const attachments = {
      fromPaths: vi.fn(() => [{ name: "notes.md", path: "/x", size: 1, isImage: false }]),
      refusalReason: vi.fn(() => "missing"),
    } as unknown as AttachmentService;
    const { provider } = buildHarness({ attachments, currentFolder: () => "/work/app" });
    const { handler } = resolveWith(provider);
    await provider.createNew();

    // `~/proj` is how people type a home folder and there is no shell to expand it: the panel is a
    // webview, so the tilde survives all the way here and the path would simply not exist.
    await handler({ type: "attachPath", path: "~/proj/notes.md", gesture: "text" });
    expect(attachments.fromPaths).toHaveBeenCalledWith([join(homedir(), "proj/notes.md")]);

    // `src/chat/view.ts` is how a file is named in a conversation. The workspace is the only base
    // the panel and the host share, and resolving against it is what makes the paste meaningful.
    await handler({ type: "attachPath", path: "src/chat/view.ts", gesture: "text" });
    expect(attachments.fromPaths).toHaveBeenCalledWith([join("/work/app", "src/chat/view.ts")]);

    // An absolute path is left exactly as written — no workspace in front of it.
    await handler({ type: "attachPath", path: "/tmp/a b.txt", gesture: "text" });
    expect(attachments.fromPaths).toHaveBeenCalledWith(["/tmp/a b.txt"]);
  });

  it("leaves a drive path, a UNC path and a bare tilde alone or expands it — never a half-resolved name", async () => {
    const attachments = {
      fromPaths: vi.fn(() => [{ name: "a.txt", path: "/x", size: 1, isImage: false }]),
      refusalReason: vi.fn(() => "missing"),
    } as unknown as AttachmentService;
    const { provider } = buildHarness({ attachments, currentFolder: () => "/work/app" });
    const { handler, view } = resolveWith(provider);
    await provider.createNew();

    // A Windows path on a POSIX host is still ABSOLUTE to the reader: resolving it against the
    // workspace would invent `/work/app/C:\dev\app`, a name that esteems nobody. It fails to
    // attach, and the panel gives the text back.
    await handler({ type: "attachPath", path: "C:\\dev\\app", gesture: "text" });
    expect(attachments.fromPaths).toHaveBeenLastCalledWith(["C:\\dev\\app"]);
    await handler({ type: "attachPath", path: "\\\\server\\share\\x", gesture: "text" });
    expect(attachments.fromPaths).toHaveBeenLastCalledWith(["\\\\server\\share\\x"]);

    // `~` alone is the home folder; `~/x` is inside it.
    await handler({ type: "attachPath", path: "~", gesture: "text" });
    expect(attachments.fromPaths).toHaveBeenLastCalledWith([homedir()]);
    await handler({ type: "attachPath", path: "~/proj", gesture: "text" });
    expect(attachments.fromPaths).toHaveBeenLastCalledWith([join(homedir(), "proj")]);
    // …but only at the START: a `~` in the middle of a real path is a directory called `~user`.
    await handler({ type: "attachPath", path: "/home/~user/x", gesture: "text" });
    expect(attachments.fromPaths).toHaveBeenLastCalledWith(["/home/~user/x"]);

    // …and a WORKSPACE path with a `~` in the middle is a folder called `~`: `notes/~/x` is not
    // `~/x`, and expanding it puts the home folder where the reader typed nothing.
    await handler({ type: "attachPath", path: "notes/~/x.md", gesture: "text" });
    expect(attachments.fromPaths).toHaveBeenLastCalledWith([join("/work/app", "notes/~/x.md")]);

    // A backslash path is WINDOWS-shaped, but on a POSIX host only a LEADING pair is a UNC root:
    // `src\chat\x.md` is workspace-relative, and taking it for an absolute one loses the file.
    await handler({ type: "attachPath", path: "src\\chat\\x.md", gesture: "text" });
    expect(attachments.fromPaths).toHaveBeenLastCalledWith([join("/work/app", "src\\chat\\x.md")]);

    // An EMPTY path is not a gesture at all: nothing to resolve, nothing asked to the service — a
    // `missing` refusal for "" would put an empty line in the prompt.
    view.webview.postMessage.mockClear();
    vi.mocked(attachments.fromPaths).mockClear();
    await handler({ type: "attachPath", path: "", gesture: "text" });
    expect(attachments.fromPaths).not.toHaveBeenCalled();
    expect(view.webview.postMessage).toHaveBeenCalledWith({ type: "attachments", files: [] });

    // A message with no `path` at all is the same nothing, and must not become the string
    // "undefined" asked of the file system.
    view.webview.postMessage.mockClear();
    await handler({ type: "attachPath" });
    expect(attachments.fromPaths).not.toHaveBeenCalled();
    expect(view.webview.postMessage).toHaveBeenCalledWith({ type: "attachments", files: [] });
  });

  it("resolves a workspace-relative path against the WORKSPACE, never against the process", async () => {
    const attachments = {
      fromPaths: vi.fn(() => [{ name: "a.txt", path: "/x", size: 1, isImage: false }]),
      refusalReason: vi.fn(() => "missing"),
    } as unknown as AttachmentService;
    // The root is deliberately NOT drive-qualified (`/work/app` is a fake workspace anywhere): the
    // point is that a base is a BASE. `path.resolve` also consults the process, and on
    // `windows-latest` that put the runner's own drive in front of the reader's path —
    // `D:\work\app\src\chat\view.ts` for a workspace they are standing in (red on 1d5e487,
    // green on macOS and Linux, where the two functions agree). `join` has no cwd to mix in.
    // This pin is PORTABLE on purpose: with `resolve` it fails on every OS, not only on Windows.
    const { provider } = buildHarness({ attachments, currentFolder: () => "rel/app" });
    const { handler } = resolveWith(provider);
    await provider.createNew();

    await handler({ type: "attachPath", path: "src/chat/view.ts", gesture: "text" });
    expect(attachments.fromPaths).toHaveBeenLastCalledWith([join("rel/app", "src/chat/view.ts")]);
  });

  it("attaches nothing, and throws nothing, when the message arrives after the view is gone", async () => {
    const attachments = {
      fromPaths: vi.fn(() => []),
      refusalReason: vi.fn(() => "missing"),
    } as unknown as AttachmentService;
    const { provider } = buildHarness({ attachments });
    const { handler } = resolveWith(provider);
    await provider.createNew();
    // VS Code keeps the panel object alive after the webview goes away, and a message already in
    // flight still arrives: `this.view` is undefined by then. The ANSWER is lost either way — but
    // an unguarded `postMessage` threw instead, on a host that has nothing left to show it to.
    (provider as unknown as { view: undefined }).view = undefined;
    await expect(handler({ type: "attachPath", path: "/tmp/a.txt", gesture: "text" })).resolves.toBeUndefined();
  });

  it("attachPath attaches a real file and says nothing", async () => {
    const file = { name: "a.txt", path: "/tmp/a.txt", size: 2, isImage: false };
    const attachments = {
      fromPaths: vi.fn(() => [file]),
      refusalReason: vi.fn(() => "missing"),
    } as unknown as AttachmentService;
    const { provider } = buildHarness({ attachments });
    const { handler, view } = resolveWith(provider);
    await provider.createNew();
    view.webview.postMessage.mockClear();

    await handler({ type: "attachPath", path: "/tmp/a.txt" });

    expect(view.webview.postMessage).toHaveBeenCalledWith({ type: "attachments", files: [file] });
    expect(view.webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "attachRefused" }));
    expect(attachments.refusalReason).not.toHaveBeenCalled();
  });

  it("renameSession renames via the in-panel modal", async () => {
    const { store, provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    state.autoName = "Refactor auth";
    try {
      await provider.createNew(); // auto-named "Refactor auth"
      view.webview.postMessage.mockClear();
      await handler({ type: "renameSession", id: "s1" });
      expect(view.webview.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: "modal", kind: "name", mode: "rename", id: "s1" }),
      );
      expect(store.rename).toHaveBeenCalledWith("s1", "Refactor auth");
    } finally {
      state.autoName = "New Session";
    }
  });

  it("deleteSession closes the runtime and removes the persisted session", async () => {
    const { store, sessions, registry, provider } = buildHarness();
    const { handler } = resolveWith(provider);
    await provider.createNew();
    await handler({ type: "deleteSession", id: "s1" });
    expect(registry.isOpen("s1")).toBe(false);
    expect(store.remove).toHaveBeenCalledWith("s1");
    expect(sessions.list()).toEqual([]);
  });

  // ── The 🗑 question: delete / rewind / empty ──
  // The trash asks ONE question with three answers. These tests answer it by hand
  // (`state.noAutoAlert`) because the auto-reply can only say true/false.
  const cleanupModal = (view: FakeView) =>
    view.webview.postMessage.mock.calls
      .map((c: any[]) => c[0] as any)
      .filter((m) => m.type === "modal" && m.kind === "alert")
      .pop();

  it("the trash asks delete / rewind / empty in ONE modal, rewind disabled without a summary", async () => {
    const { provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1: never compacted, so there is nothing to rewind to
    state.noAutoAlert = true;
    try {
      const p = handler({ type: "deleteSession", id: "s1" });
      const modal = cleanupModal(view);
      expect(modal.confirmText).toBe("Delete");
      expect(modal.danger).toBe(true);
      expect(modal.extraActions.map((a: any) => a.value)).toEqual(["rewind", "empty"]);
      // Disabled, NOT hidden: the answer set must not move between two sessions.
      expect(modal.extraActions[0].disabled).toBe(true);
      expect(modal.extraActions[1].disabled).toBeFalsy();
      expect(modal.message).toContain("first compaction summary");
      await handler({ type: "modalResponse", id: modal.modalId, value: false });
      await p;
    } finally {
      state.noAutoAlert = false;
    }
  });

  it("the trash can EMPTY a session: the session and its settings stay, the transcript goes", async () => {
    const { store, registry, provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    rt.history.replace([
      { role: "user", content: "q", timestamp: 1 },
      { role: "assistant", content: "a", timestamp: 2 },
    ]);
    rt.contextTokens = 4242;
    rt.cachedTokens = 900;
    state.noAutoAlert = true;
    try {
      const p = handler({ type: "deleteSession", id: "s1" });
      const modal = cleanupModal(view);
      await handler({ type: "modalResponse", id: modal.modalId, value: "empty" });
      await p;
    } finally {
      state.noAutoAlert = false;
    }
    expect(store.remove).not.toHaveBeenCalled();
    expect(registry.isOpen("s1")).toBe(true);
    expect(rt.history.all()).toEqual([]);
    expect(store.saveMessages).toHaveBeenCalledWith("s1", [], { replace: true });
    // The metric belonged to the transcript that was just dropped.
    expect(rt.contextTokens).toBe(0);
    expect(rt.cachedTokens).toBe(0);
    expect(store.saveSettings).toHaveBeenCalledWith("s1", { contextTokens: 0 });
  });

  it("EMPTYING and REWINDING rewrite the transcript and never touch a file", async () => {
    // A file the user attached from disk is THEIRS: it lives where the user put it and Harny only
    // ever recorded its PATH. Dropping the messages that point at it is an edit of the transcript,
    // not a delete of the bytes — the old code deleted on the user's behalf, which is the kind of
    // helpfulness nobody can undo.
    const sessionId = "3f0a1c62-5d4b-4f27-9d3e-0b1a2c3d4e5f";
    const home = mkdtempSync(join(tmpdir(), "harny-trash-"));
    const theirs = mkdtempSync(join(tmpdir(), "harny-userfile-"));
    const shot = join(theirs, "shot.png");
    writeFileSync(shot, "hi");
    const store = makeStore();
    (store.create as any).mockImplementation((name?: string) => ({
      id: sessionId,
      name: name?.trim() || "New Session",
      createdAt: 1,
      updatedAt: 1,
      messageCount: 0,
    }));
    const { provider, registry } = buildHarness({ store, configHome: home });
    const { handler, view } = resolveWith(provider);
    await provider.createNew();
    const rt = registry.get(sessionId)!;
    rt.history.replace([
      { role: "user", content: "old", timestamp: 1, attachments: [{ name: "shot.png", path: shot, size: 2 }] },
      { role: "user", content: "Summary of past interactions", timestamp: 2, synthetic: true },
      { role: "assistant", content: "## Goal\nship", timestamp: 3, synthetic: true },
      { role: "user", content: "after", timestamp: 4 },
    ]);
    state.noAutoAlert = true;
    try {
      // REWIND: the tail goes, the file stays.
      const rewinding = handler({ type: "deleteSession", id: sessionId });
      const first = cleanupModal(view);
      await handler({ type: "modalResponse", id: first.modalId, value: "rewind" });
      await rewinding;
      expect(rt.history.all()).toHaveLength(3);
      expect(readFileSync(shot, "utf8")).toBe("hi");

      // EMPTY: same session, same settings, and still the user's file.
      const emptying = handler({ type: "deleteSession", id: sessionId });
      const second = cleanupModal(view);
      await handler({ type: "modalResponse", id: second.modalId, value: "empty" });
      await emptying;
      expect(store.remove).not.toHaveBeenCalled();
      expect(rt.history.all()).toEqual([]);
      expect(readFileSync(shot, "utf8")).toBe("hi");
      // And nothing was written under the home while doing it: deleting a session needs no folder.
      expect(existsSync(join(home, "data"))).toBe(false);
      expect(existsSync(join(home, "cache"))).toBe(false);
    } finally {
      state.noAutoAlert = false;
      rmSync(home, { recursive: true, force: true });
      rmSync(theirs, { recursive: true, force: true });
    }
  });

  it("the trash can REWIND to the first summary: the summary stays, everything after it goes", async () => {
    const { store, registry, provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    const pair: ChatMessage[] = [
      { role: "user", content: "Summary of past interactions", timestamp: 3, synthetic: true },
      { role: "assistant", content: "## Goal\nship it", timestamp: 4, synthetic: true },
    ];
    const msgs: ChatMessage[] = [
      { role: "user", content: "q", timestamp: 1 },
      { role: "assistant", content: "a", timestamp: 2 },
      ...pair,
      { role: "user", content: "after", timestamp: 5 },
      { role: "assistant", content: "after-a", timestamp: 6 },
    ];
    rt.history.replace(msgs);
    rt.contextTokens = 99999;
    state.noAutoAlert = true;
    try {
      const p = handler({ type: "deleteSession", id: "s1" });
      const modal = cleanupModal(view);
      expect(modal.extraActions[0].disabled).toBe(false);
      await handler({ type: "modalResponse", id: modal.modalId, value: "rewind" });
      await p;
    } finally {
      state.noAutoAlert = false;
    }
    const kept = msgs.slice(0, 4);
    expect(store.remove).not.toHaveBeenCalled();
    expect(registry.isOpen("s1")).toBe(true);
    expect(rt.history.all()).toEqual(kept);
    expect(store.saveMessages).toHaveBeenCalledWith("s1", kept, { replace: true });
    // The window now OPENS on the kept summary: the metric is that state document,
    // not the tail that was dropped.
    expect(rt.contextTokens).toBe(estimateContextTokens(pair));
    expect(store.saveSettings).toHaveBeenCalledWith("s1", { contextTokens: rt.contextTokens });
  });

  it("a rewind without a summary is refused instead of emptying the session", async () => {
    // The answer is sent DISABLED, so a stale or scripted client cannot turn
    // "rewind" into a wipe: no checkpoint means no rewrite at all.
    const { store, registry, provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1: never compacted
    const msgs: ChatMessage[] = [
      { role: "user", content: "q", timestamp: 1 },
      { role: "assistant", content: "a", timestamp: 2 },
    ];
    const rt = registry.get("s1")!;
    rt.history.replace(msgs);
    state.noAutoAlert = true;
    try {
      const p = handler({ type: "deleteSession", id: "s1" });
      const modal = cleanupModal(view);
      await handler({ type: "modalResponse", id: modal.modalId, value: "rewind" });
      await p;
    } finally {
      state.noAutoAlert = false;
    }
    expect(rt.history.all()).toEqual(msgs);
    expect(store.saveMessages).not.toHaveBeenCalled();
    expect(store.remove).not.toHaveBeenCalled();
  });

  it("cancelling the trash question changes nothing", async () => {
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
      const p = handler({ type: "deleteSession", id: "s1" });
      const modal = cleanupModal(view);
      await handler({ type: "modalResponse", id: modal.modalId, value: undefined });
      await p;
    } finally {
      state.noAutoAlert = false;
    }
    expect(store.remove).not.toHaveBeenCalled();
    expect(registry.isOpen("s1")).toBe(true);
    expect(rt.history.all()).toEqual(msgs);
    expect(store.saveMessages).not.toHaveBeenCalled();
  });

  it("refuses to delete and rename a session whose SEND PREAMBLE is still running", async () => {
    // "Working" used to mean `agent.streaming` only: during the preamble (attachment
    // build, pre-request auto-compaction — seconds) the destructive actions looked
    // available and only the host's silent guard stood between them and a runtime
    // that already had a run on the way. `workingIds`/the guards now use `isWorking`.
    const { store, registry, provider } = buildHarness();
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    registry.get("s1")!.engine.beginSend();
    try {
      await handler({ type: "deleteSession", id: "s1" });
      expect(registry.isOpen("s1")).toBe(true);
      expect(store.remove).not.toHaveBeenCalled();

      await handler({ type: "renameSession", id: "s1" });
      expect(store.rename).not.toHaveBeenCalled(); // the name modal never opened
    } finally {
      registry.get("s1")?.engine.endSend();
    }
  });

  it("reports a session as BUSY (workingIds) while its send preamble runs", async () => {
    const { registry, provider, store } = buildHarness();
    const { view } = resolveWith(provider);
    await provider.createNew(); // s1
    // A second OPEN tab, so `setActive("s1")` below is a switch and not the no-op guard.
    const other = store.create("Other");
    provider.openSession(other.id);
    await vi.waitFor(() => expect(registry.listOpenIds()).toContain(other.id));
    await new Promise((r) => setTimeout(r, 30)); // let the other open's tail finish (see above)
    registry.get("s1")!.engine.beginSend();
    try {
      view.webview.postMessage.mockClear();
      await provider.setActive("s1");
      const last = view.webview.postMessage.mock.calls.slice(-1)[0][0];
      expect(last.type).toBe("switchView");
      // The tab × , the row actions and the manager all read workingIds: it must
      // agree with the host about what "busy" means.
      expect(last.workingIds).toContain("s1");
    } finally {
      registry.get("s1")!.engine.endSend();
    }
  });

  it("refuses to delete a session that is still working", async () => {
    const { store, registry, provider } = buildHarness();
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    (rt.agent as { streaming: boolean }).streaming = true;

    await handler({ type: "deleteSession", id: "s1" });

    expect(registry.isOpen("s1")).toBe(true);
    expect(store.remove).not.toHaveBeenCalled();
  });

  it("a turn that starts while the trash dialog is open is NOT deleted (the guard is asked twice)", async () => {
    // The dialog is human time: a parked message resumes, a timer fires, another panel
    // sends — and deleting (or rewinding!) a transcript under a live run is how a deleted
    // session came back with its row recreated by the run that kept writing.
    const { store, registry, provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    state.noAutoAlert = true;
    try {
      const p = handler({ type: "deleteSession", id: "s1" });
      const modal = cleanupModal(view);
      expect(modal).toBeTruthy();
      // The trash is answered by hand; everything AFTER it (the explanation) is auto-answered,
      // and a page waiting behind an unanswered modal defers its rebuilds (#3).
      state.noAutoAlert = false;

      rt.engine.beginSend(); // the session starts working while the question is on screen
      // `true` = the Delete answer (the panel's confirm maps to it; `rewind`/`empty` are the
      // extra actions).
      await handler({ type: "modalResponse", id: modal.modalId, value: true });
      await p;
    } finally {
      registry.get("s1")?.engine.endSend();
      state.noAutoAlert = false;
    }

    expect(store.remove).not.toHaveBeenCalled();
    expect(store.saveMessages).not.toHaveBeenCalled();
    expect(registry.isOpen("s1")).toBe(true);
    // …and the refusal is SAID, not a dead button that appears to have done nothing.
    const alerts = view.webview.postMessage.mock.calls
      .map((c: any[]) => c[0] as any)
      .filter((m) => m.type === "modal" && m.kind === "alert");
    expect(alerts.some((m) => m.title === "Session is working")).toBe(true);
  });

  it("names the session on every session-scoped post (a background compaction cannot hit the wrong tab)", async () => {
    const { provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "compact" });

    const posts = view.webview.postMessage.mock.calls.map((c: any[]) => c[0] as any);
    const start = posts.find((m) => m.type === "compactStart");
    const done = posts.find((m) => m.type === "compactDone");
    expect(start?.sessionId).toBe("s1");
    expect(done?.sessionId).toBe("s1");
  });

  it("refuses to rename a session that is still working", async () => {
    const { store, registry, provider } = buildHarness();
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    (rt.agent as { streaming: boolean }).streaming = true;

    await handler({ type: "renameSession", id: "s1" });

    expect(store.rename).not.toHaveBeenCalled();
  });

  it("setThinkingLevel persists the level, refreshes and pushes config", async () => {
    const { store, provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "gpt-4o", provider: undefined });
    await handler({ type: "setThinkingLevel", level: "high" });
    expect(store.saveSettings).toHaveBeenCalledWith("s1", { thinkingLevel: "high" });
    await flushConfigPush();
    const configPosts = view.webview.postMessage.mock.calls.map((c) => c[0] as any).filter((m) => m.type === "config");
    expect(configPosts[configPosts.length - 1].config.thinkingLevel).toBe("high");
  });

  it("setMode stores the mode on the runtime, propagates it to the agent, persists and pushes config", async () => {
    const { provider, registry, store } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;

    await handler({ type: "setMode", mode: "agent" });
    expect(rt.mode).toBe("agent");
    expect(rt.agent.setMode).toHaveBeenCalledWith("agent");
    expect(store.saveSettings).toHaveBeenCalledWith("s1", { mode: "agent" });

    await handler({ type: "setMode", mode: "analyze" });
    expect(rt.mode).toBe("analyze");
    expect(rt.agent.setMode).toHaveBeenCalledWith("analyze");

    await flushConfigPush();
    const configPosts = view.webview.postMessage.mock.calls.map((c) => c[0] as any).filter((m) => m.type === "config");
    expect(configPosts[configPosts.length - 1].config.mode).toBe("analyze");

    // invalid modes are rejected
    await handler({ type: "setMode", mode: "banana" });
    expect(rt.mode).toBe("analyze");
  });

  it("a BLOCKED build prompt promises NO preview — and its confirm IS the switch", async () => {
    // The CTA of a step Analyze REFUSED: nothing was written and nothing was prepared as a
    // preview. The static note has no button, so this modal is the only action on screen, and
    // its wording is the whole difference between "apply these files" and "go around the wall".
    const { provider, registry } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    await handler({ type: "setMode", mode: "analyze" });
    // `createNew` asks for a NAME through a modal of its own: only the ALERT ones are ours.
    const alertModals = () =>
      view.webview.postMessage.mock.calls
        .map((c) => c[0] as any)
        .filter((m) => m.type === "modal" && m.kind === "alert");

    const pending = promptSwitchToBuild((provider as any).modeSwitchDeps(), "s1", "blocked");
    await vi.waitFor(() => expect(alertModals()).toHaveLength(1));
    const [modal] = alertModals();
    expect(modal.message).toContain("This step needs Build");
    expect(modal.message).not.toContain("prepared as previews");
    expect(modal.confirmText).toBe("Switch to Build");

    await handler({ type: "modalResponse", id: modal.modalId, value: true });
    await pending;
    expect(rt.mode).toBe("agent");
    expect(rt.agent.setMode).toHaveBeenCalledWith("agent");
  });

  it("asks NOTHING about a blocked step once the session is in Build", async () => {
    // The banner is hidden in Build (`currentMode === "agent"`), the modal has to agree: a step
    // that already has the mode it needs must not be asked about, on a note nobody can see.
    const { provider, registry } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setMode", mode: "agent" });
    const rt = registry.get("s1")!;
    (rt.agent as any).setMode.mockClear();

    await promptSwitchToBuild((provider as any).modeSwitchDeps(), "s1", "blocked");
    expect(
      view.webview.postMessage.mock.calls
        .map((c) => c[0] as any)
        .filter((m) => m.type === "modal" && m.kind === "alert"),
    ).toHaveLength(0);
    expect(rt.agent.setMode).not.toHaveBeenCalled();
  });

  it("a blocked switch in Restricted Mode says WHY instead of asking", async () => {
    const { provider, registry } = buildHarness({ workspaceTrusted: () => false });
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    await handler({ type: "setMode", mode: "analyze" });

    await promptSwitchToBuild((provider as any).modeSwitchDeps(), "s1", "blocked");
    // Offering a mode the host will not run is worse than saying no: the answer cannot be
    // honoured, so the user is sent to the trust prompt that CAN change it.
    const posts = view.webview.postMessage.mock.calls.map((c) => c[0] as any);
    expect(posts.filter((m) => m.type === "modal" && m.kind === "alert")).toHaveLength(0);
    expect(posts).toContainEqual(expect.objectContaining({ type: "denied", action: "setMode" }));
    expect(rt.mode).toBe("analyze");
  });

  it("setMode propagates to the agent and persists — while the session works too", async () => {
    // The UI used to lock the Mode button during a run, so a click never arrived; the
    // host itself has no such gate: the change lands in the agent immediately and the
    // agent applies it from the NEXT run (see Agent.runMode) — the Mode/Parallel pills are
    // safety policies, decided once per run.
    const { provider, registry, store } = buildHarness({ compactor: { summarize: vi.fn() } as unknown as Compactor });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    (rt.agent as any).streaming = true; // mid-run

    await handler({ type: "setMode", mode: "agent" });

    expect(rt.mode).toBe("agent");
    expect((rt.agent as any).setMode).toHaveBeenCalledWith("agent");
    expect(store.saveSettings).toHaveBeenCalledWith("s1", expect.objectContaining({ mode: "agent" }));

    // A nonsense value is ignored: no silent mode loss.
    (rt.agent as any).setMode.mockClear();
    await handler({ type: "setMode", mode: "nonsense" });
    expect((rt.agent as any).setMode).not.toHaveBeenCalled();
    expect(rt.mode).toBe("agent");
  });

  it("Restricted Mode (untrusted folder): Build is REFUSED with a reason, never stored", async () => {
    // An untrusted folder outranks the mode toggle. Storing the preference would leave the pill
    // saying "Build" over a run that can only preview: a refusal that is EXPLAINED is honest, a
    // promise that is not kept is not. The reason lands in the transcript (the `denied` contract)
    // and the panel is told the truth on the next config push.
    const { provider, registry, store } = buildHarness({ workspaceTrusted: () => false });
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    (rt.agent as any).setMode.mockClear();
    view.webview.postMessage.mockClear();
    // A FRESH read of the posts: pushConfig is async, so a snapshot taken before a call would
    // simply not contain that call's push (and the assertion would blame the host).
    const postsOf = (): any[] => view.webview.postMessage.mock.calls.map((c: unknown[]) => c[0] as any);

    await handler({ type: "setMode", mode: "agent" });

    expect(rt.mode).not.toBe("agent"); // nothing stored…
    expect(store.saveSettings).not.toHaveBeenCalledWith("s1", expect.objectContaining({ mode: "agent" }));
    expect((rt.agent as any).setMode).not.toHaveBeenCalledWith("agent"); // …and nothing promised
    expect(postsOf().find((m) => m.type === "denied")?.reason).toMatch(/Restricted Mode/);

    // Analyze is still allowed — and that is what the panel is TOLD the session is.
    await handler({ type: "setMode", mode: "analyze" });
    await new Promise((r) => setTimeout(r, 0));
    const configs = postsOf().filter((m) => m.type === "config");
    expect(configs.length).toBeGreaterThan(0);
    expect(configs[configs.length - 1].config.workspaceTrusted).toBe(false);
    expect(configs[configs.length - 1].config.mode).toBe("analyze");
  });

  it("a session that had Build SAVED runs Analyze in Restricted Mode (the preference survives)", async () => {
    // The other direction of the same rule: the stored choice is left alone, so trusting the folder
    // gives Build back without another click — but the agent must never RUN it meanwhile.
    const { provider, registry } = buildHarness({ workspaceTrusted: () => false });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    rt.mode = "agent"; // e.g. saved in a trusted folder, then the window reloaded untrusted
    await handler({ type: "setModel", model: "gpt-4o", provider: undefined });
    (rt.agent as any).setMode.mockClear();
    await handler({ type: "send", text: "do it" });

    expect((rt.agent as any).setMode).toHaveBeenCalledWith("analyze");
    expect(rt.mode).toBe("agent"); // the preference is the user's, not ours to erase
  });

  it("setParallel is PER-SESSION, persists and pushes config", async () => {
    const { provider, registry, store } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;

    await handler({ type: "setParallel", parallel: true });
    expect(rt.parallel).toBe(true);
    expect(rt.agent.setDelegation).toHaveBeenCalledWith(true);
    expect(store.saveSettings).toHaveBeenCalledWith("s1", { parallel: true });
    await flushConfigPush();
    const configPosts = view.webview.postMessage.mock.calls.map((c) => c[0] as any).filter((m) => m.type === "config");
    expect(configPosts[configPosts.length - 1].config.parallel).toBe(true);

    // non-boolean payloads are rejected
    await handler({ type: "setParallel", parallel: "yes" });
    const after = view.webview.postMessage.mock.calls.map((c) => c[0] as any).filter((m) => m.type === "config");
    expect(after[after.length - 1].config.parallel).toBe(true);
  });

  it("Parallel is per-session: a NEW session starts OFF, switching back restores it", async () => {
    const { provider, registry } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setParallel", parallel: true }); // s1 → ON
    expect(registry.get("s1")!.parallel).toBe(true);

    await provider.createNew(); // s2 (active)
    const switchPosts = view.webview.postMessage.mock.calls
      .map((c) => c[0] as any)
      .filter((m) => m.type === "switchView");
    expect(switchPosts[switchPosts.length - 1].config.parallel).toBe(false);

    // Switching back to s1 restores ITS Parallel ON.
    await handler({ type: "switchTab", id: "s1" });
    const back = view.webview.postMessage.mock.calls.map((c) => c[0] as any).filter((m) => m.type === "switchView");
    expect(back[back.length - 1].config.parallel).toBe(true);
  });

  it("reports a CONCRETE mode: a fresh session is analyze even after another was agent", async () => {
    const { provider, registry } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setMode", mode: "agent" });
    expect(registry.get("s1")!.mode).toBe("agent");

    // A brand-new session must report analyze (never a stale/undefined mode).
    const s2 = registry.create("Other");
    await provider.setActive(s2.sessionId);

    const switchPosts = view.webview.postMessage.mock.calls
      .map((c) => c[0] as any)
      .filter((m) => m.type === "switchView");
    expect(switchPosts[switchPosts.length - 1].config.mode).toBe("analyze");
  });

  it("setOutputTokens persists the value to the session and refreshes", async () => {
    const { store, provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "gpt-4o", provider: undefined }); // runtime needs a model
    await handler({ type: "setOutputTokens", value: 16384 });
    expect(store.saveSettings).toHaveBeenCalledWith("s1", { outputTokens: 16384 });
    await flushConfigPush();
    const configPosts = view.webview.postMessage.mock.calls.map((c) => c[0] as any).filter((m) => m.type === "config");
    expect(configPosts[configPosts.length - 1].config.outputTokens).toBe(16384);
  });

  it("setPresencePenalty/setFrequencyPenalty persist and push config", async () => {
    const { store, provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "gpt-4o", provider: undefined });
    await handler({ type: "setPresencePenalty", value: 1.5 });
    await handler({ type: "setFrequencyPenalty", value: 0.5 });
    expect(store.saveSettings).toHaveBeenCalledWith("s1", { presencePenalty: 1.5 });
    expect(store.saveSettings).toHaveBeenCalledWith("s1", { frequencyPenalty: 0.5 });
    await flushConfigPush();
    const configPosts = view.webview.postMessage.mock.calls.map((c) => c[0] as any).filter((m) => m.type === "config");
    const cfg = configPosts[configPosts.length - 1].config;
    expect(cfg.presencePenalty).toBe(1.5);
    expect(cfg.frequencyPenalty).toBe(0.5);
  });

  it("setMaxParallelSubAgents persists on the session, applies to the agent, and pushes the effective cap", async () => {
    const { store, provider, registry } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setMaxParallelSubAgents", value: 6 });
    expect(store.saveSettings).toHaveBeenCalledWith("s1", { maxParallelSubAgents: 6 });
    expect(registry.get("s1")!.agent.setMaxParallelSubAgents).toHaveBeenCalledWith(6);
    await flushConfigPush();
    const configPosts = view.webview.postMessage.mock.calls.map((c) => c[0] as any).filter((m) => m.type === "config");
    expect(configPosts[configPosts.length - 1].config.maxParallelSubAgents).toBe(6);

    // Off = 0 (explicitly no cap), still persisted as a number.
    await handler({ type: "setMaxParallelSubAgents", value: 0 });
    expect(store.saveSettings).toHaveBeenCalledWith("s1", { maxParallelSubAgents: 0 });
    await vi.waitFor(() => {
      const posts = view.webview.postMessage.mock.calls.map((c) => c[0] as any).filter((m) => m.type === "config");
      expect(posts[posts.length - 1].config.maxParallelSubAgents).toBe(0);
    });
  });

  it("setInteractiveHelp lives in the PROCESS, not on disk, and rides back to the next page", async () => {
    // The switch on the Sessions line: OFF by default, then whatever the user last said.
    const { store, provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    const lastConfig = (): any => {
      const posts = view.webview.postMessage.mock.calls.map((c) => c[0] as any).filter((m) => m.type === "config");
      return posts[posts.length - 1].config;
    };
    await handler({ type: "setModel", model: "gpt-4o", provider: undefined });
    await vi.waitFor(() => expect(lastConfig().interactiveHelp).toBe(false));

    // NOTHING is written: no per-session settings, no config file, no globalState. The panel is
    // destroyed every time it is hidden, so the answer has to live in memory here — and nowhere
    // else, because it is a decision about how this run reads, not a preference to keep.
    const writes = vi.mocked(store.saveSettings).mock.calls.length;
    await handler({ type: "setInteractiveHelp", on: true });
    expect(vi.mocked(store.saveSettings).mock.calls.length).toBe(writes);
    // The switch does not re-push anything (the page already applied it optimistically): the flag
    // travels with the NEXT config, which is what a recreated page reads at boot.
    await handler({ type: "setModel", model: "gpt-4o", provider: undefined });
    await vi.waitFor(() => expect(lastConfig().interactiveHelp).toBe(true));

    await handler({ type: "setInteractiveHelp", on: false });
    await handler({ type: "setModel", model: "gpt-4o", provider: undefined });
    await vi.waitFor(() => expect(lastConfig().interactiveHelp).toBe(false));
  });

  it("setLoopGuard persists the knobs, applies them to the agent, and undefined clears", async () => {
    const { store, provider, registry } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setLoopGuard", value: "high" });
    expect(store.saveSettings).toHaveBeenCalledWith("s1", { loopGuard: "high" });
    expect(registry.get("s1")!.agent.setLoopGuardOptions).toHaveBeenCalled();
    await flushConfigPush();
    const configPosts = view.webview.postMessage.mock.calls.map((c) => c[0] as any).filter((m) => m.type === "config");
    expect(configPosts[configPosts.length - 1].config.loopGuard).toBe("high");

    await handler({ type: "setLoopGuard", value: undefined });
    expect(store.saveSettings).toHaveBeenCalledWith("s1", { loopGuard: undefined });
  });

  it("setLoopGuard accepts off, and a legacy 'normal' is stored as 'medium'", async () => {
    const { store, provider, registry } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1

    // OFF reaches the agent as a DISABLED option set (the guard is fully inert).
    const agent = registry.get("s1")!.agent;
    (agent.setLoopGuardOptions as ReturnType<typeof vi.fn>).mockClear();
    await handler({ type: "setLoopGuard", value: "off" });
    expect(store.saveSettings).toHaveBeenCalledWith("s1", { loopGuard: "off" });
    expect(agent.setLoopGuardOptions).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
    await flushConfigPush();
    const configPosts = view.webview.postMessage.mock.calls.map((c) => c[0] as any).filter((m) => m.type === "config");
    expect(configPosts[configPosts.length - 1].config.loopGuard).toBe("off");

    // A client still sending the pre-rename name is migrated, never stored verbatim.
    (agent.setLoopGuardOptions as ReturnType<typeof vi.fn>).mockClear();
    await handler({ type: "setLoopGuard", value: "normal" as never });
    expect(store.saveSettings).toHaveBeenCalledWith("s1", { loopGuard: "medium" });
    expect(agent.setLoopGuardOptions).toHaveBeenCalledWith(expect.objectContaining({ enabled: true }));

    // And a truly unknown value clears the override (undefined = the default).
    await handler({ type: "setLoopGuard", value: "bogus" as never });
    expect(store.saveSettings).toHaveBeenCalledWith("s1", { loopGuard: undefined });

    // The push the webview needs to RENDER all four states: the presets must carry `off`,
    // or the parameter panel would have nothing to fill in when the guard is switched off.
    const last = configPosts[configPosts.length - 1].config;
    expect(Object.keys(last.loopGuardPresets).sort()).toEqual(["high", "low", "medium", "off"]);
    expect(last.loopGuardPresets.off.enabled).toBe(false);
    expect(last.loopGuardPresets.medium.enabled).toBe(true);
  });

  it("setLoopGuardResponse persists the opt-in flag and applies it to the agent", async () => {
    const { store, provider, registry } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setLoopGuardResponse", value: true });
    expect(store.saveSettings).toHaveBeenCalledWith("s1", { loopGuardResponse: true });
    expect(registry.get("s1")!.agent.setLoopGuardOptions).toHaveBeenCalled();
    await vi.waitFor(() => {
      const posts = view.webview.postMessage.mock.calls.map((c) => c[0] as any).filter((m) => m.type === "config");
      expect(posts[posts.length - 1].config.loopGuardResponse).toBe(true);
    });
  });

  it("buildConfig pushes the installed skills catalog", async () => {
    const { provider } = buildHarness({ skills: fakeSkillRegistry([{ name: "pdf", description: "PDFs" }]) });
    const { handler, view } = resolveWith(provider);
    await provider.createNew();
    await handler({ type: "getConfig" });
    const posts = view.webview.postMessage.mock.calls.map((c) => c[0] as any).filter((m) => m.type === "config");
    expect(posts[posts.length - 1].config.skills).toEqual([{ name: "pdf", description: "PDFs" }]);
  });

  it("getSkills replies with the installed skills catalog (no network)", async () => {
    const { provider } = buildHarness({ skills: fakeSkillRegistry([{ name: "pdf", description: "PDFs" }]) });
    const { handler, view } = resolveWith(provider);
    await handler({ type: "getSkills" });
    const msg = view.webview.postMessage.mock.calls.map((c) => c[0] as any).find((m) => m.type === "skills");
    expect(msg.skills).toEqual([{ name: "pdf", description: "PDFs" }]);
  });

  it("getMcpServers replies with the configured MCP servers + statuses", async () => {
    const { provider } = buildHarness({ mcpServers: { test: { command: "node" } } });
    const { handler, view } = resolveWith(provider);
    await handler({ type: "getMcpServers" });
    const msg = view.webview.postMessage.mock.calls.map((c) => c[0] as any).find((m) => m.type === "mcpServers");
    expect(msg.data.servers).toEqual({ test: { command: "node" } });
    expect(msg.data.statuses).toEqual([]);
  });

  it("saveMcpServers persists and replies mcpSaved (ok / failure)", async () => {
    const ok = buildHarness({ mcpSaveOk: true });
    const a = resolveWith(ok.provider);
    await a.handler({ type: "saveMcpServers", servers: { test: { command: "node" } } });
    expect(a.view.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "mcpSaved", ok: true }));

    const bad = buildHarness({ mcpSaveOk: false });
    const b = resolveWith(bad.provider);
    await b.handler({ type: "saveMcpServers", servers: {} });
    expect(b.view.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "mcpSaved", ok: false }));
  });

  it("toggleMcpServer persists the enabled flag and reconnects ONLY that server", async () => {
    const saveMcpServers = vi.fn(() => true);
    const connect = vi.fn(async () => {});
    const { provider } = buildHarness({
      // A full pass here would dispose() every other server: each `npx` process would be
      // killed and respawned just because one row was clicked.
      mcp: { connect, getStatuses: () => [], getTools: () => [] } as any,
      providers: {
        getProvider: vi.fn(),
        saveModelSelection: vi.fn(),
        readMcpServers: vi.fn(() => ({ test: { command: "node" } })),
        saveMcpServers,
      } as unknown as ProviderCatalog,
    });
    const { handler } = resolveWith(provider);
    await handler({ type: "toggleMcpServer", name: "test", enabled: false });
    expect(saveMcpServers).toHaveBeenCalledWith({ test: { command: "node", enabled: false } });
    expect(connect).toHaveBeenCalledWith("test");
  });

  it("setMcpToolSelection writes ONLY the session: the config file and the connection are untouched", async () => {
    // The panel's Save answers "what does THIS conversation do", so it must not decide for the file
    // (one panel would rule every session) and must not reconnect (nothing about the registration
    // changed — the scope is read live at every turn). It used to do both.
    const saveMcpServers = vi.fn(() => true);
    const connect = vi.fn(async () => {});
    const mcp = {
      connect,
      getTools: () => [],
      getStatuses: () => [
        {
          name: "test",
          ok: true,
          enabled: true,
          toolCount: 2,
          tools: [{ name: "echo" }, { name: "drop_table" }],
        },
      ],
    } as any;
    const { provider, registry } = buildHarness({
      mcp,
      providers: {
        getProvider: vi.fn(),
        saveModelSelection: vi.fn(),
        readMcpServers: vi.fn(() => ({ test: { command: "node", analyze: "read-only" } })),
        saveMcpServers,
      } as unknown as ProviderCatalog,
    });
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    saveMcpServers.mockClear();

    await handler({ type: "setMcpToolSelection", server: "test", enabled: ["echo"], analyze: ["echo"] });

    // `mcp` stays EMPTY: a new session starts with every server switched off, and picking tools is
    // not the switch (see the next test).
    expect(registry.get("s1")!.toolScope).toEqual({
      mcp: [],
      off: ["mcp__test__drop_table"],
      analyze: ["mcp__test__echo"],
    });
    expect(saveMcpServers).not.toHaveBeenCalled(); // the file is the user's, not this panel's
    expect(connect).not.toHaveBeenCalled();
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "mcpToolSelectionSaved", server: "test", ok: true }),
    );
  });

  it("a tools save never turns the server ON (or OFF) in the session: that is the card's switch", async () => {
    // The report: "if the mcp was disabled it must stay that way". The tools panel's Save answers
    // "which of this server's tools may the model see"; whether the session USES the server is the
    // card's on/off switch. They used to be one decision — the save pushed the server into the scope
    // as soon as one tool was picked, so editing the tools of a switched-off server turned it back
    // ON behind the user's back (and un-ticking the last tool switched a used one OFF).
    const mcp = {
      connect: vi.fn(async () => {}),
      getTools: () => [],
      getStatuses: () => [
        { name: "test", ok: true, enabled: true, toolCount: 2, tools: [{ name: "echo" }, { name: "ping" }] },
      ],
    } as any;
    const { provider, registry } = buildHarness({
      mcp,
      providers: {
        getProvider: vi.fn(),
        saveModelSelection: vi.fn(),
        readMcpServers: vi.fn(() => ({ test: { command: "node" } })),
        saveMcpServers: vi.fn(() => true),
      } as unknown as ProviderCatalog,
    });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1 — every server starts switched off
    expect(registry.get("s1")!.toolScope?.mcp).toEqual([]);

    // OFF stays OFF, and the choice of tools is still recorded for when it is switched on.
    await handler({ type: "setMcpToolSelection", server: "test", enabled: ["echo"], analyze: [] });
    expect(registry.get("s1")!.toolScope?.mcp).toEqual([]);
    expect(registry.get("s1")!.toolScope?.off).toEqual(["mcp__test__ping"]);

    // ON stays ON — exposing no tool of a server the session IS using drops it from the scope, which
    // is the old, deliberate meaning of "None".
    await handler({ type: "setToolScope", scope: { mcp: ["test"], off: [], analyze: [] } });
    await handler({ type: "setMcpToolSelection", server: "test", enabled: ["echo"], analyze: [] });
    expect(registry.get("s1")!.toolScope?.mcp).toEqual(["test"]);
  });

  it("a server name that needs SANITIZING round-trips: one spelling, on the host's side", async () => {
    // The bug this prevents, found in the wild: the registry registers `my-server` as
    // `mcp__my_server__…`, and a raw-name comparison left that server unswitchable. The panel no
    // longer spells anything — it sends intent — so this pins the seam BOTH ways.
    const mcp = {
      connect: vi.fn(async () => {}),
      getTools: () => [],
      getStatuses: () => [
        { name: "my-server", ok: true, enabled: true, toolCount: 2, tools: [{ name: "read-file" }, { name: "write" }] },
      ],
    } as any;
    const { provider, registry } = buildHarness({
      mcp,
      providers: {
        getProvider: vi.fn(),
        saveModelSelection: vi.fn(),
        readMcpServers: vi.fn(() => ({ "my-server": { command: "node" } })),
        saveMcpServers: vi.fn(() => true),
      } as unknown as ProviderCatalog,
    });
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1

    // The panel wants `write` only.
    await handler({ type: "setMcpToolSelection", server: "my-server", enabled: ["write"] });
    await flushConfigPush();

    // 1. The SCOPE holds the registered spelling. (`mcp` is empty: the session was not using it.)
    expect(registry.get("s1")!.toolScope).toEqual({
      mcp: [],
      off: ["mcp__my_server__read_file"],
      analyze: [],
    });
    // 2. …and the payload tells the panel about it with that same spelling, so the checkbox shows
    //    the truth instead of comparing two different names.
    const configs = view.webview.postMessage.mock.calls.map((c) => c[0] as any).filter((m) => m.type === "config");
    const tools = configs[configs.length - 1].config.mcp.statuses[0].tools;
    expect(tools).toEqual([{ name: "read-file", off: true }, { name: "write" }]);
  });

  it('a MALFORMED setToolScope changes nothing (it must never mean "everything allowed")', async () => {
    // `undefined` is the one value that restricts nothing — the legacy meaning. A garbled message
    // must not be able to grant a session every server.
    const { provider, registry } = buildHarness();
    const { handler } = resolveWith(provider);
    await provider.createNew();
    const rt = registry.get("s1")!;
    rt.toolScope = { mcp: [], off: ["Shell"], analyze: [] };

    for (const payload of [{}, { scope: null }, { scope: "nope" }, { scope: 42 }]) {
      await handler({ type: "setToolScope", ...payload });
      expect(rt.toolScope).toEqual({ mcp: [], off: ["Shell"], analyze: [] }); // untouched
    }
  });

  it("refuses to REMOVE a server a RUNNING session is using — and only then", async () => {
    // The window this closes: the turn already has the server's tools in its list, the user deletes
    // the server, and the very next tool call comes back as "Unknown tool". Blocking is precise:
    // a server nobody is using (or used by an IDLE session) is removed without friction.
    const saveMcpServers = vi.fn(() => true);
    const connect = vi.fn(async () => {});
    const { provider, registry } = buildHarness({
      mcp: { connect, getStatuses: () => [], getTools: () => [] } as any,
      providers: {
        getProvider: vi.fn(),
        saveModelSelection: vi.fn(),
        readMcpServers: vi.fn(() => ({ used: { command: "node" }, idle: { command: "node" } })),
        saveMcpServers,
      } as unknown as ProviderCatalog,
    });
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    rt.toolScope = { mcp: ["used"], off: [], analyze: [] };
    const working = vi.spyOn(provider as unknown as { isWorking: (id: string) => boolean }, "isWorking");
    working.mockReturnValue(true);
    (rt.agent as any).streaming = true;

    // 1. A session is RUNNING with `used` ON: the removal is refused, and says why.
    await handler({ type: "saveMcpServers", servers: { idle: { command: "node" } } });
    expect(saveMcpServers).not.toHaveBeenCalled();
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "mcpSaved", ok: false, reason: expect.stringContaining('"used"') }),
    );

    // 2. The same removal passes for a server NOBODY is using.
    await handler({ type: "saveMcpServers", servers: { used: { command: "node" } } });
    expect(saveMcpServers).toHaveBeenCalledWith({ used: { command: "node" } });

    // 3. …and for the busy server once its session is IDLE (a change lands next turn, no loss).
    working.mockReturnValue(false);
    saveMcpServers.mockClear();
    await handler({ type: "saveMcpServers", servers: { idle: { command: "node" } } });
    expect(saveMcpServers).toHaveBeenCalledWith({ idle: { command: "node" } });
  });

  it("the brake also holds for a session with NO scope declared (that means every server is allowed)", async () => {
    // `undefined` is the LEGACY meaning: nothing restricted, so that session may be using this very
    // server right now. Reading `scope?.mcp.includes(…)` skipped it — the brake would have been
    // missing exactly where the risk is highest.
    const saveMcpServers = vi.fn(() => true);
    const { provider, registry } = buildHarness({
      providers: {
        getProvider: vi.fn(),
        saveModelSelection: vi.fn(),
        readMcpServers: vi.fn(() => ({ any: { command: "node" } })),
        saveMcpServers,
      } as unknown as ProviderCatalog,
    });
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    registry.get("s1")!.toolScope = undefined; // a session from before the feature
    vi.spyOn(provider as unknown as { isWorking: (id: string) => boolean }, "isWorking").mockReturnValue(true);

    await handler({ type: "saveMcpServers", servers: {} });
    expect(saveMcpServers).not.toHaveBeenCalled();
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "mcpSaved", ok: false, reason: expect.stringContaining('"any"') }),
    );
  });

  it("a server removed from the config is dropped from the sessions that named it — and only those", async () => {
    // The read path already filters a vanished server, so behaviour is right without this; what is
    // pinned here is that the ROW stops carrying a decision about something that no longer exists,
    // without rewriting the sessions that never named it.
    let servers: Record<string, { command: string }> = { files: { command: "node" }, git: { command: "node" } };
    const store = memoryStore();
    const { provider, registry } = buildHarness({
      store,
      providers: {
        getProvider: vi.fn(),
        saveModelSelection: vi.fn(),
        readMcpServers: vi.fn(() => servers),
        saveMcpServers: vi.fn(() => true),
      } as unknown as ProviderCatalog,
    });
    const a = store.create("a");
    const b = store.create("b");
    store.saveSettings(a.id, { toolScope: { mcp: ["files", "git"], off: [], analyze: ["mcp__git__status"] } });
    store.saveSettings(b.id, { toolScope: { mcp: [], off: ["Shell"], analyze: [] } });

    // Session `a` is OPEN: the in-memory runtime must not keep the stale value either.
    provider.openSession(a.id);
    await vi.waitFor(() => expect(registry.get(a.id)).toBeDefined());

    servers = { files: { command: "node" } }; // `git` was uninstalled
    expect(provider.reconcileToolScopes()).toBe(1); // ONE row changed, not both
    // The declaration about the uninstalled server goes with it: it must not revive on reinstall.
    expect(store.summary(a.id)?.toolScope).toEqual({ mcp: ["files"], off: [], analyze: [] });
    expect(registry.get(a.id)?.toolScope).toEqual({ mcp: ["files"], off: [], analyze: [] });
    expect(store.summary(b.id)?.toolScope).toEqual({ mcp: [], off: ["Shell"], analyze: [] });

    // Running it again writes nothing: a config edit must not rewrite every session.
    expect(provider.reconcileToolScopes()).toBe(0);
  });

  it("setToolScope persists the SESSION's scope (not the config) and echoes it back", async () => {
    // Installing an MCP server is a machine fact (config.json); USING it is this conversation's
    // decision, so the write lands on the session row and the panel gets the host's truth back.
    const { provider, registry, store } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;

    await handler({ type: "setToolScope", scope: { mcp: ["files"], off: ["Shell"] } });

    expect(rt.toolScope).toEqual({ mcp: ["files"], off: ["Shell"], analyze: [] });
    expect(store.saveSettings).toHaveBeenCalledWith("s1", {
      toolScope: { mcp: ["files"], off: ["Shell"], analyze: [] },
    });
    // The panel learns it from the CONFIG push it already receives (one message, no ordering
    // hazard with the switch view).
    await flushConfigPush();
    const configPosts = view.webview.postMessage.mock.calls.map((c) => c[0] as any).filter((m) => m.type === "config");
    expect(configPosts[configPosts.length - 1].config.toolScope).toEqual({
      mcp: ["files"],
      off: ["Shell"],
      analyze: [],
    });

    // Junk is normalized on the way in — the agent must never read a malformed scope.
    await handler({ type: "setToolScope", scope: { mcp: [" files "], off: "nope" } });
    expect(rt.toolScope).toEqual({ mcp: ["files"], off: [], analyze: [] });
  });

  it("the ⌘F keybinding's command opens find INSIDE the panel (the chord is ours, not VS Code's)", () => {
    // Inside a webview the key also reaches VS Code's own find, which opens its widget and takes
    // the focus out of the panel. The contributed keybinding (scoped to our view) runs this
    // command instead, and the panel puts the caret where you were typing.
    const { provider } = buildHarness({});
    const posted: unknown[] = [];
    (provider as unknown as { view: unknown }).view = {
      webview: { postMessage: (m: unknown) => (posted.push(m), Promise.resolve(true)) },
    };
    provider.openFind();
    expect(posted).toEqual([{ type: "openFind" }]);

    // …and with no view attached it is a no-op, not a crash (the command can fire before the
    // panel has ever been revealed).
    (provider as unknown as { view: unknown }).view = undefined;
    expect(() => provider.openFind()).not.toThrow();
  });

  it("the per-tool Analyze declaration is the SESSION's: two conversations can disagree", async () => {
    // `excludeTools` is what the MODEL must not see; the Analyze declaration is what THIS
    // conversation allows read-only — an INCLUDE list, because Analyze is denied by default. Both
    // live in the same row now, so the same tool can be allowed in one tab and refused in the next.
    const saveMcpServers = vi.fn(() => true);
    const mcp = {
      connect: vi.fn(async () => {}),
      getTools: () => [],
      getStatuses: () => [
        {
          name: "sqlite",
          ok: true,
          enabled: true,
          toolCount: 2,
          tools: [{ name: "read_query" }, { name: "drop_table" }],
        },
      ],
    } as any;
    const { provider, registry } = buildHarness({
      mcp,
      providers: {
        getProvider: vi.fn(),
        saveModelSelection: vi.fn(),
        readMcpServers: vi.fn(() => ({ sqlite: { command: "node", analyze: "trusted" } })),
        saveMcpServers,
      } as unknown as ProviderCatalog,
    });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    saveMcpServers.mockClear();

    await handler({
      type: "setMcpToolSelection",
      server: "sqlite",
      enabled: ["read_query", "drop_table"],
      // Deduplicated and trimmed by `strings`, then spelled with the sanitized prefix by the host.
      analyze: ["read_query", "read_query", ""],
    });
    expect(registry.get("s1")!.toolScope?.analyze).toEqual(["mcp__sqlite__read_query"]);
    expect(saveMcpServers).not.toHaveBeenCalled(); // the file keeps only its role as a SEED

    // Taking it back puts the tool in the empty state — the strict answer, not "allowed by default".
    await handler({ type: "setMcpToolSelection", server: "sqlite", enabled: ["read_query"], analyze: [] });
    expect(registry.get("s1")!.toolScope?.analyze).toEqual([]);
    // …and the OTHER tools of the server are untouched by a save that does not name them.
    expect(registry.get("s1")!.toolScope?.off).toEqual(["mcp__sqlite__drop_table"]);
  });

  it("the seed keys in the file are never written by the panel's Save", async () => {
    // `excludeTools` / `analyzeTools` mean "the default a NEW session starts from". A route that
    // wrote them would decide for every conversation — the exact bug this change removes — so the
    // file must come out of a save byte-identical.
    const saveMcpServers = vi.fn(() => true);
    const { provider } = buildHarness({
      mcp: {
        connect: vi.fn(async () => {}),
        getTools: () => [],
        getStatuses: () => [
          { name: "test", ok: true, enabled: true, toolCount: 1, tools: [{ name: "echo" }, { name: "ping" }] },
        ],
      } as any,
      providers: {
        getProvider: vi.fn(),
        saveModelSelection: vi.fn(),
        readMcpServers: vi.fn(() => ({
          test: { command: "node", excludeTools: ["ping"], analyzeTools: ["echo"] },
        })),
        saveMcpServers,
      } as unknown as ProviderCatalog,
    });
    const { handler } = resolveWith(provider);
    await provider.createNew();
    saveMcpServers.mockClear();

    await handler({ type: "setMcpToolSelection", server: "test", enabled: ["ping"], analyze: [] });
    expect(saveMcpServers).not.toHaveBeenCalled();
  });

  it("setMcpToolSelection ignores an unknown server and a scope-less session, and drops junk names", async () => {
    const saveMcpServers = vi.fn(() => true);
    const mcp = {
      connect: vi.fn(async () => {}),
      getTools: () => [],
      getStatuses: () => [
        {
          name: "test",
          ok: true,
          enabled: true,
          toolCount: 1,
          tools: [{ name: "a" }, { name: "b" }],
        },
      ],
    } as any;
    const { provider, registry } = buildHarness({
      mcp,
      providers: {
        getProvider: vi.fn(),
        saveModelSelection: vi.fn(),
        readMcpServers: vi.fn(() => ({ test: { command: "node" } })),
        saveMcpServers,
      } as unknown as ProviderCatalog,
    });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    const before = registry.get("s1")!.toolScope;

    // A server nobody installed: nothing to decide, nothing written.
    await handler({ type: "setMcpToolSelection", server: "nope", enabled: ["a"], analyze: ["a"] });
    expect(registry.get("s1")!.toolScope).toEqual(before);

    // Junk in the payload is dropped, and a name the server does not offer is refused: a
    // declaration about a tool that is gone would revive on a rename.
    await handler({
      type: "setMcpToolSelection",
      server: "test",
      enabled: ["a", 42, "", null],
      analyze: ["a", 7, "  ", "ghost"],
    });
    expect(registry.get("s1")!.toolScope).toEqual({
      mcp: [], // the session was not using the server, and picking tools is not the switch
      off: ["mcp__test__b"],
      analyze: ["mcp__test__a"],
    });
    expect(saveMcpServers).not.toHaveBeenCalled();
  });

  it("testMcpServer rejects a server with neither command nor url", async () => {
    const { provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await handler({ type: "testMcpServer", server: {} });
    expect(view.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "mcpTested", ok: false }));
  });

  it("/skill <name> injects the skill instructions and keeps the command as display text", async () => {
    const { provider, registry } = buildHarness({
      skills: fakeSkillRegistry([{ name: "pdf", description: "PDFs", body: "USE PDFTOTEXT" }]),
    });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "gpt-4o", provider: undefined });

    await handler({ type: "send", text: "/skill pdf extract the table" });

    const agent = registry.get("s1")!.agent as any;
    const [text, opts] = agent.send.mock.calls[0];
    expect(text).toContain("USE PDFTOTEXT");
    expect(text).toContain("extract the table");
    expect(opts.displayText).toBe("/skill pdf extract the table");
  });

  it("/skills lists the installed skills as an assistant bubble", async () => {
    const { provider, registry } = buildHarness({ skills: fakeSkillRegistry([{ name: "pdf", description: "PDFs" }]) });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "gpt-4o", provider: undefined });

    await handler({ type: "send", text: "/skills" });

    const msgs = registry.get("s1")!.agent.getMessages();
    expect(msgs.some((m: any) => m.role === "assistant" && /Skills/.test(m.content) && m.content.includes("pdf"))).toBe(
      true,
    );
  });

  it("/skill with an unknown name answers with the installed list (no agent run)", async () => {
    const { provider, registry } = buildHarness({ skills: fakeSkillRegistry([{ name: "pdf", description: "PDFs" }]) });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "gpt-4o", provider: undefined });

    await handler({ type: "send", text: "/skill nope" });

    const msgs = registry.get("s1")!.agent.getMessages();
    expect(msgs.some((m: any) => m.role === "assistant" && /Unknown skill/.test(m.content))).toBe(true);
    expect((registry.get("s1")!.agent as any).send).not.toHaveBeenCalled();
  });

  it("send re-asserts the per-session cap + Loop Guard on the agent", async () => {
    const { provider, registry } = buildHarness();
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "gpt-4o", provider: undefined });
    await handler({ type: "setMaxParallelSubAgents", value: 3 });
    await handler({ type: "setLoopGuard", value: "low" });
    await handler({ type: "setLoopGuardResponse", value: true });
    const agent = registry.get("s1")!.agent;
    (agent.setMaxParallelSubAgents as ReturnType<typeof vi.fn>).mockClear();
    (agent.setLoopGuardOptions as ReturnType<typeof vi.fn>).mockClear();

    await handler({ type: "send", text: "hi" });

    expect(agent.setMaxParallelSubAgents).toHaveBeenCalledWith(3);
    // The response guard flag is folded into the resolved options at send time.
    expect(agent.setLoopGuardOptions).toHaveBeenCalledWith(
      expect.objectContaining({ guardResponse: true, reasoningThreshold: 0.65 }),
    );
  });

  it("Loop Guard field overrides apply live and are SAVED on the session", async () => {
    const { store, provider, registry } = buildHarness();
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "gpt-4o", provider: undefined });
    await handler({ type: "setLoopGuard", value: "low" });
    const agent = registry.get("s1")!.agent;
    (agent.setLoopGuardOptions as ReturnType<typeof vi.fn>).mockClear();
    (store.saveSettings as ReturnType<typeof vi.fn>).mockClear();

    // The overrides are clamped to the editable ranges and applied live.
    await handler({ type: "setLoopGuardOverrides", overrides: { maxNudges: 5, reasoningThreshold: 999 } });
    expect(agent.setLoopGuardOptions).toHaveBeenCalledWith(
      expect.objectContaining({ maxNudges: 5, reasoningThreshold: 1, crossTurnSimilarity: 0.92 }),
    );
    // ...and PERSISTED on the session (per-session settings).
    expect(store.saveSettings).toHaveBeenCalledWith("s1", { loopGuardParams: { maxNudges: 5, reasoningThreshold: 1 } });

    // They survive a turn: send re-asserts the SAME overrides.
    (agent.setLoopGuardOptions as ReturnType<typeof vi.fn>).mockClear();
    await handler({ type: "send", text: "hi" });
    expect(agent.setLoopGuardOptions).toHaveBeenCalledWith(expect.objectContaining({ maxNudges: 5 }));

    // Picking a sensitivity level DROPS them (the preset is the new baseline).
    (agent.setLoopGuardOptions as ReturnType<typeof vi.fn>).mockClear();
    await handler({ type: "setLoopGuard", value: "high" });
    expect(agent.setLoopGuardOptions).toHaveBeenCalledWith(expect.objectContaining({ maxNudges: 3 }));
  });

  it("sampler value persists on the active field and switching mode clears both to Auto", async () => {
    const { store, agentConfig, provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "gpt-4o", provider: undefined });
    // Temperature (default): the shared value lands on temperature, 0 is valid.
    await handler({ type: "setSamplerValue", value: 0 });
    expect(store.saveSettings).toHaveBeenCalledWith("s1", { temperature: 0 });
    expect(agentConfig("s1")).toMatchObject({ temperature: 0 });

    // Switch to Top-P: mode persists AND both stored values reset to Auto.
    await handler({ type: "setSamplerMode", mode: "topP" });
    // temperature was set (0), so it is cleared to Auto in the same patch.
    expect(store.saveSettings).toHaveBeenCalledWith("s1", { sampler: "topP", temperature: undefined });
    // Only the ACTIVE sampler carries a value. The session stopped overriding temperature,
    // so the derived config falls back to the CHAIN's value (that is what "Auto" means after
    // the session's own value is gone) and has no topP of its own yet.
    expect(agentConfig("s1").temperature).toBe(CONFIG.temperature);
    expect(agentConfig("s1")).not.toHaveProperty("topP");

    // Now the shared value lands on topP (0.9 valid on the 0–1 scale).
    await handler({ type: "setSamplerValue", value: 0.9 });
    expect(store.saveSettings).toHaveBeenCalledWith("s1", { topP: 0.9 });
    await flushConfigPush();
    const configPosts = view.webview.postMessage.mock.calls.map((c) => c[0] as any).filter((m) => m.type === "config");
    const cfg = configPosts[configPosts.length - 1].config;
    expect(cfg.sampler).toBe("topP");
    expect(cfg.topP).toBe(0.9);
    expect(cfg.temperature).toBeUndefined(); // inactive sampler never sent
  });

  it("closeTab falls back to the last open tab when closing the active one", async () => {
    const { provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    await provider.createNew(); // s2 (active)
    await handler({ type: "closeTab", id: "s2" });
    // The switchView (with the new active tab) is still posted — the later
    // sessionsManager refresh only re-renders the manage form.
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "switchView", activeId: "s1" }),
    );
  });

  it("closeTab on an inactive session leaves the active one untouched", async () => {
    const { provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    await provider.createNew(); // s2 (active)
    await handler({ type: "closeTab", id: "s1" });
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "switchView", activeId: "s2" }),
    );
  });

  it("refuses to close the tab of a session that is still working", async () => {
    const { registry, provider } = buildHarness();
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    (rt.agent as { streaming: boolean }).streaming = true;

    await handler({ type: "closeTab", id: "s1" });

    // The runtime stays open: the close was refused (defense-in-depth; the UI
    // already disables the ×). Closing VS Code still kills everything.
    expect(registry.isOpen("s1")).toBe(true);
  });

  it("asks ONCE to switch to Build when Analyze prepared previews (with a restart tip)", async () => {
    const { registry, provider, store } = buildHarness({ emitEvents: true });
    const { view } = resolveWith(provider);
    await provider.createNew(); // s1 (active; Analyze by default)
    const rt = registry.get("s1")!;

    (rt.agent as unknown as { emit: (e: unknown) => void }).emit({ type: "preview_ready" });
    // Flush the auto-replied modal + the async mode switch.
    await new Promise((r) => setTimeout(r, 0));

    // The confirm modal is shown, with the sensible "restart the chat" tip.
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "modal",
        kind: "alert",
        alertKind: "confirm",
        title: "Switch to Build?",
        message: expect.stringContaining("restart the chat"),
      }),
    );
    // Confirmed (auto-reply true) → the session switched to Build AND persists it
    // (same single path as the mode toggle).
    expect(rt.mode).toBe("agent");
    expect((rt.agent as unknown as { setMode: ReturnType<typeof vi.fn> }).setMode).toHaveBeenCalledWith("agent");
    expect(store.saveSettings).toHaveBeenCalledWith("s1", { mode: "agent" });
  });

  it("tags config pushes with a configSeq (stale-drop support)", async () => {
    const { provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew();
    view.webview.postMessage.mockClear();

    await handler({ type: "setMode", mode: "agent" });
    await new Promise((r) => setTimeout(r, 0));

    const configs = view.webview.postMessage.mock.calls
      .map((c: unknown[]) => c[0] as { type?: string; configSeq?: unknown })
      .filter((m) => m.type === "config");

    expect(configs.length).toBeGreaterThan(0);
    expect(configs.every((m) => typeof m.configSeq === "number")).toBe(true);
  });

  it("refreshConfig pushes config WITHOUT rebuilding the page (prompt preserved)", async () => {
    const { provider } = buildHarness();
    const { view } = resolveWith(provider);
    await provider.createNew();
    view.webview.html = "ORIGINAL";
    view.webview.postMessage.mockClear();

    provider.refreshConfig();
    await new Promise((r) => setTimeout(r, 0));

    // No full HTML rebuild: a typed prompt / scroll survive.
    expect(view.webview.html).toBe("ORIGINAL");
    expect(view.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "config" }));
  });

  it("a config push swallows a buildConfig failure (no unhandled rejection)", async () => {
    const { provider } = buildHarness();
    const { view } = resolveWith(provider);
    const p = provider as unknown as { buildConfig: () => Promise<unknown> };
    p.buildConfig = vi.fn().mockRejectedValue(new Error("boom"));

    provider.refreshConfig();
    await new Promise((r) => setTimeout(r, 0));

    expect(view.webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "config" }));
  });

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

  it("refuses to branch with a name already in use", async () => {
    const { store, provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1 named "New Session"
    (store.list as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: "s1", name: "New Session", createdAt: 1, updatedAt: 2, messageCount: 0 },
    ]);
    (store.load as ReturnType<typeof vi.fn>).mockReturnValue({
      summary: { id: "s1", name: "New Session", createdAt: 1, updatedAt: 2, messageCount: 0 },
      messages: [],
    });
    state.autoName = "New Session"; // duplicates the source name
    await handler({ type: "branchSession", id: "s1" });
    expect(store.create).toHaveBeenCalledTimes(1); // only the original creation
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "modal",
        kind: "alert",
        alertKind: "error",
        message: expect.stringContaining("already exists"),
      }),
    );
  });

  it("createNew refuses a name already used in this workspace", async () => {
    const { store, provider } = buildHarness();
    (store.list as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: "x9", name: "New Session", createdAt: 1, updatedAt: 1, messageCount: 0 },
    ]);
    state.autoName = "New Session"; // collides with x9
    const { handler, view } = resolveWith(provider);
    await handler({ type: "newSession" });
    expect(store.create).not.toHaveBeenCalled();
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "modal",
        kind: "alert",
        alertKind: "error",
        message: expect.stringContaining("already exists"),
      }),
    );
  });

  it("renameSession refuses a name already used by another session", async () => {
    const { store, provider } = buildHarness();
    await provider.createNew(); // s1
    await provider.createNew(); // s2
    (store.list as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: "s1", name: "Refactor", createdAt: 1, updatedAt: 2, messageCount: 0 },
      { id: "s2", name: "Debug", createdAt: 1, updatedAt: 2, messageCount: 0 },
    ]);
    state.autoName = "Debug"; // s2's name
    const { handler, view } = resolveWith(provider);
    await handler({ type: "renameSession", id: "s1" });
    expect(store.rename).not.toHaveBeenCalled();
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "modal",
        kind: "alert",
        alertKind: "error",
        message: expect.stringContaining("already exists"),
      }),
    );
  });

  it("usage events update the session context tokens and persist them", async () => {
    const { store, registry, provider } = buildHarness({ emitEvents: true });
    void resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    (rt.agent as any).emit({ type: "usage", usage: { input: 50, output: 4, total: 54 } });
    expect(rt.contextTokens).toBe(50); // in memory at once: that is what the UI reads

    // NOT on every report: the write is coalesced (see persistContextTokensSoon), and
    // closing the tab is one of the moments that flushes it while `rt` still exists.
    await provider.closeTab("s1");
    expect(store.saveSettings).toHaveBeenCalledWith("s1", { contextTokens: 50 });
  });

  it("coalesces the token metric: a burst of usage reports costs ONE write, of the LAST value", async () => {
    const { store, registry, provider } = buildHarness({ emitEvents: true });
    void resolveWith(provider);
    await provider.createNew(); // s1
    vi.mocked(store.saveSettings).mockClear();
    const rt = registry.get("s1")!;
    const tokenWrites = () =>
      vi.mocked(store.saveSettings).mock.calls.filter(([, patch]) => "contextTokens" in (patch as object));

    for (const input of [100, 200, 300]) {
      (rt.agent as any).emit({ type: "usage", usage: { input, output: 1, total: input + 1 } });
    }
    expect(rt.contextTokens).toBe(300);
    expect(tokenWrites()).toEqual([]); // no transaction per turn

    await vi.waitFor(() => expect(tokenWrites()).toEqual([["s1", { contextTokens: 300 }]]), { timeout: 3000 });
  });

  it("dispose() flushes the last metric, so nothing is lost when the panel goes away", async () => {
    const { store, registry, provider } = buildHarness({ emitEvents: true });
    void resolveWith(provider);
    await provider.createNew(); // s1
    vi.mocked(store.saveSettings).mockClear();
    const rt = registry.get("s1")!;
    (rt.agent as any).emit({ type: "usage", usage: { input: 77, output: 2, total: 79 } });

    provider.dispose();
    expect(store.saveSettings).toHaveBeenCalledWith("s1", { contextTokens: 77 });
  });

  it("setModel with a named provider applies its overrides", async () => {
    const { provider, agentConfig } = buildHarness({
      providerEntry: {
        name: "opencode-go",
        baseUrl: "https://x/v1",
        apiKey: "sk",
        enableThinking: true,
        thinkingMode: "effort",
        maxTokens: 123,
        models: [{ id: "m1", input: ["text", "image"] }],
      },
    });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "m1", provider: "opencode-go" });
    // The config THIS session's agent reads at the next turn.
    expect(agentConfig("s1")).toMatchObject({
      activeProvider: "opencode-go",
      baseUrl: "https://x/v1",
      maxTokens: 123,
      thinkingMode: "effort",
      availableModels: ["m1"],
    });
  });

  it("setModel defaults thinking to medium on reasoning-capable providers", async () => {
    const { provider, agentConfig, store } = buildHarness({
      providerEntry: {
        name: "opencode-go",
        baseUrl: "https://x/v1",
        apiKey: "sk",
        thinkingMode: "effort",
        models: [{ id: "m1" }],
      },
    });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "m1", provider: "opencode-go" });
    // Medium is saved as the session default for the new model selection.
    expect(store.saveSettings).toHaveBeenCalledWith(
      "s1",
      expect.objectContaining({ model: "m1", modelProvider: "opencode-go", thinkingLevel: "medium" }),
    );
    // The runtime overrides carry the default so requests send reasoning_effort.
    expect(agentConfig("s1")).toMatchObject({ thinkingLevel: "medium" });
  });

  it("setModel keeps an explicit session thinking level (no default overwrite)", async () => {
    const { provider, agentConfig, store } = buildHarness({
      providerEntry: {
        name: "opencode-go",
        baseUrl: "https://x/v1",
        apiKey: "sk",
        thinkingMode: "effort",
        models: [{ id: "m1" }],
      },
    });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    await provider.createNew(); // s2 (s1 now inactive? no: s2 active)
    // Set an explicit level on the active session first, then pick a model.
    await handler({ type: "setThinkingLevel", level: "high" });
    await handler({ type: "setModel", model: "m1", provider: "opencode-go" });
    expect(agentConfig("s2")).toMatchObject({ thinkingLevel: "high" });
    expect(store.saveSettings).not.toHaveBeenCalledWith(
      "s2",
      expect.objectContaining({ model: "m1", thinkingLevel: "medium" }),
    );
  });

  it("setModel on a provider without reasoning leaves no thinking default", async () => {
    const { provider, agentConfig, store } = buildHarness({
      providerEntry: {
        name: "plain",
        baseUrl: "https://x/v1",
        apiKey: "sk",
        thinkingMode: "unspecified",
        models: [{ id: "m1" }],
      },
    });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "m1", provider: "plain" });
    // `thinkingLevel: undefined` DELETES the key: a non-reasoning provider must not
    // receive a stale level (it would be sent as an unsupported param).
    expect(agentConfig("s1")).toMatchObject({ thinkingMode: "unspecified" });
    expect(agentConfig("s1")).not.toHaveProperty("thinkingLevel");
    expect(store.saveSettings).toHaveBeenCalledWith(
      "s1",
      expect.objectContaining({ model: "m1", modelProvider: "plain" }),
    );
  });

  it("buildConfig fetches and caches the host model list", async () => {
    const fetchModels = vi.fn(async () => ["h1", "h2"]);
    const { provider } = buildHarness({
      config: { ...CONFIG, hostModelProviders: ["opencode-go"] },
      providerEntry: { name: "opencode-go", baseUrl: "https://x/v1", apiKey: "k", models: [] },
      fetchModels,
    });
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "getConfig" });
    await handler({ type: "getConfig" });
    const configPosts = view.webview.postMessage.mock.calls.map((c) => c[0] as any).filter((m) => m.type === "config");
    const cfg = configPosts[configPosts.length - 1].config;
    expect(cfg.providerModels).toContainEqual({ provider: "opencode-go", model: "h1" });
    expect(fetchModels).toHaveBeenCalledTimes(1); // cached (HOST_CACHE_TTL)
  });

  it("buildConfig fetches EVERY provider (declared models included) and shows only live lists", async () => {
    const fetchModels = vi.fn(async () => ["d1", "d2"]);
    const { provider } = buildHarness({
      // "opencode-go" declares a model in the config; "host-only" does not.
      // getProvider is mocked to the SAME entry for any name, so both must
      // be fetched (2 calls) and the stale declared list must NOT show.
      config: {
        ...CONFIG,
        providerModels: [{ provider: "opencode-go", model: "stale-declared" }],
        hostModelProviders: ["host-only"],
      },
      providerEntry: {
        name: "opencode-go",
        baseUrl: "https://declared/v1",
        apiKey: "k",
        models: [{ id: "stale-declared" }],
      },
      fetchModels,
    });
    const { handler, view } = resolveWith(provider);
    await handler({ type: "getConfig" });
    const configPosts = view.webview.postMessage.mock.calls.map((c) => c[0] as any).filter((m) => m.type === "config");
    const cfg = configPosts[configPosts.length - 1].config;
    // The stale declared list is NOT shown: only the fetched live lists are.
    expect(cfg.providerModels).not.toContainEqual({ provider: "opencode-go", model: "stale-declared" });
    expect(cfg.providerModels).toContainEqual({ provider: "opencode-go", model: "d1" });
    // The DECLARED provider got fetched like any other (before the fix it was
    // never fetched: only hostModelProviders were).
    expect(fetchModels).toHaveBeenCalledWith(expect.objectContaining({ baseUrl: "https://declared/v1" }));
  });

  it("buildConfig reports a red error for a provider without baseUrl", async () => {
    const { provider } = buildHarness({
      config: { ...CONFIG, hostModelProviders: ["no-base"] },
      providerEntry: undefined, // getProvider returns nothing
      fetchModels: vi.fn(async () => []),
    });
    const { handler, view } = resolveWith(provider);
    await handler({ type: "getConfig" });
    const configPosts = view.webview.postMessage.mock.calls.map((c) => c[0] as any).filter((m) => m.type === "config");
    const cfg = configPosts[configPosts.length - 1].config;
    expect(cfg.hostModelErrors).toContainEqual({ provider: "no-base", error: "no baseUrl configured" });
  });

  it("getProvidersEditor posts the raw provider map from the config file", async () => {
    const { provider } = buildHarness({
      providers: {
        getProvider: vi.fn(),
        saveModelSelection: vi.fn(),
        readProvidersEditor: vi.fn(() => ({
          activeProvider: "llamacpp",
          providers: { llamacpp: { baseUrl: "http://localhost:8090/v1" } },
        })),
        saveProvidersEditor: vi.fn(() => true),
      } as unknown as ProviderCatalog,
    });
    const { handler, view } = resolveWith(provider);
    await handler({ type: "getProvidersEditor" });
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "providersEditor",
        data: expect.objectContaining({ activeProvider: "llamacpp" }),
      }),
    );
  });

  it("saveProviders persists the editor data and refreshes the config", async () => {
    const saveProvidersEditor = vi.fn(() => true);
    const { provider } = buildHarness({
      providers: {
        getProvider: vi.fn(),
        saveModelSelection: vi.fn(),
        readProvidersEditor: vi.fn(() => ({ providers: {} })),
        saveProvidersEditor,
      } as unknown as ProviderCatalog,
    });
    const { handler, view } = resolveWith(provider);
    await handler({
      type: "saveProviders",
      data: { activeProvider: "x", providers: { x: { baseUrl: "http://x/v1" } } },
    });
    expect(saveProvidersEditor).toHaveBeenCalledWith({
      activeProvider: "x",
      providers: { x: { baseUrl: "http://x/v1" } },
    });
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "providersSaved", ok: true }),
    );
  });

  it("saveProviders failure replies providersSaved ok:false", async () => {
    const { provider } = buildHarness({
      providers: {
        getProvider: vi.fn(),
        saveModelSelection: vi.fn(),
        readProvidersEditor: vi.fn(() => ({ providers: {} })),
        saveProvidersEditor: vi.fn(() => false),
      } as unknown as ProviderCatalog,
    });
    const { handler, view } = resolveWith(provider);
    await handler({ type: "saveProviders", data: { providers: {} } });
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "providersSaved", ok: false }),
    );
  });

  it("exportProviders writes the config to the chosen file", async () => {
    const exportProviders = vi.fn(() => ({ providers: { a: { baseUrl: "http://a/v1" } }, provider: "a" }));
    const { provider } = buildHarness({
      providers: { getProvider: vi.fn(), saveModelSelection: vi.fn(), exportProviders } as unknown as ProviderCatalog,
    });
    const { handler, view } = resolveWith(provider);
    state.showSaveDialog.mockResolvedValue({ fsPath: "/tmp/out.json" });
    state.fsWriteFile.mockClear();
    await handler({ type: "exportProviders" });
    expect(exportProviders).toHaveBeenCalled();
    expect(state.fsWriteFile).toHaveBeenCalled();
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "providersExported", ok: true }),
    );
  });

  it("exportProviders cancelled writes nothing", async () => {
    const exportProviders = vi.fn(() => ({ providers: { a: { baseUrl: "http://a/v1" } } }));
    const { provider } = buildHarness({
      providers: { getProvider: vi.fn(), saveModelSelection: vi.fn(), exportProviders } as unknown as ProviderCatalog,
    });
    const { handler } = resolveWith(provider);
    state.showSaveDialog.mockResolvedValue(undefined);
    state.fsWriteFile.mockClear();
    await handler({ type: "exportProviders" });
    expect(state.fsWriteFile).not.toHaveBeenCalled();
  });

  it("importProviders reads the file and MERGES it into the config", async () => {
    const importProviders = vi.fn(() => true);
    const readProvidersEditor = vi.fn(() => ({ providers: { a: { baseUrl: "http://a/v1" } } }));
    const { provider } = buildHarness({
      providers: {
        getProvider: vi.fn(),
        saveModelSelection: vi.fn(),
        importProviders,
        readProvidersEditor,
      } as unknown as ProviderCatalog,
    });
    const { handler, view } = resolveWith(provider);
    state.showOpenDialog.mockResolvedValue([{ fsPath: "/tmp/in.json" }]);
    state.fsReadFile.mockResolvedValue(new TextEncoder().encode('{"providers":{"a":{"baseUrl":"http://a/v1"}}}'));
    await handler({ type: "importProviders" });
    expect(importProviders).toHaveBeenCalledWith(expect.anything(), "merge");
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "providersImported", ok: true }),
    );
    expect(view.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "providersEditor" }));
  });

  it("importProviders reports an invalid file", async () => {
    const importProviders = vi.fn(() => false);
    const { provider } = buildHarness({
      providers: {
        getProvider: vi.fn(),
        saveModelSelection: vi.fn(),
        importProviders,
        readProvidersEditor: vi.fn(() => ({ providers: {} })),
      } as unknown as ProviderCatalog,
    });
    const { handler, view } = resolveWith(provider);
    state.showOpenDialog.mockResolvedValue([{ fsPath: "/tmp/in.json" }]);
    state.fsReadFile.mockResolvedValue(new TextEncoder().encode('{"nope":true}'));
    await handler({ type: "importProviders" });
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "providersImported", ok: false }),
    );
  });

  it("testProvider fetches live models and posts the outcome", async () => {
    const fetchModels = vi.fn(async () => ["m1", "m2"]);
    const { provider } = buildHarness({ fetchModels });
    const { handler, view } = resolveWith(provider);
    await handler({ type: "testProvider", data: { baseUrl: "http://localhost:8090/v1", apiKey: "k" } });
    expect(fetchModels).toHaveBeenCalledWith({ baseUrl: "http://localhost:8090/v1", apiKey: "k" });
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "providersTested", ok: true, models: ["m1", "m2"] }),
    );
  });

  it("testProvider failure posts the error", async () => {
    const { provider } = buildHarness({
      fetchModels: vi.fn(async () => {
        throw new Error("HTTP 500");
      }),
    });
    const { handler, view } = resolveWith(provider);
    await handler({ type: "testProvider", data: { baseUrl: "http://x/v1" } });
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "providersTested", ok: false, error: "HTTP 500" }),
    );
  });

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

describe("ChatViewProvider per-session model", () => {
  it("setModel stores and persists the selection on the active session", async () => {
    const { store, registry, provider } = buildHarness();
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "gemma.gguf", provider: "llamacpp" });

    const rt = registry.get("s1")!;
    expect(rt.model).toBe("gemma.gguf");
    expect(rt.modelProvider).toBe("llamacpp");
    expect(store.saveSettings).toHaveBeenCalledWith(
      "s1",
      expect.objectContaining({ model: "gemma.gguf", modelProvider: "llamacpp" }),
    );
  });

  it("setModel carries the stable session id + the provider's declared session/static headers into the runtime config", async () => {
    const { provider, agentConfig } = buildHarness({
      providerEntry: {
        baseUrl: "https://opencode.ai/go/v1",
        apiKey: "go-key",
        maxTokens: 16384,
        sessionHeader: "x-opencode-session",
        extraHeaders: { "X-Origin": "harny" },
        models: [{ id: "deepseek-v4-pro" }],
      } as any,
    });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1 (active runtime with a session id)
    await handler({ type: "setModel", model: "deepseek-v4-pro", provider: "opencode-go" });
    expect(agentConfig("s1")).toMatchObject({
      // Not `expect.any(String)`: the id must be THIS session's, which is exactly what
      // the old shared layer could not promise (it held whichever tab was visible).
      sessionId: "s1",
      sessionHeader: "x-opencode-session",
      extraHeaders: { "X-Origin": "harny" },
    });
  });

  it("gives every session its OWN override layer: a switch never rewrites another session's config", async () => {
    const { registry, provider, agentConfig } = buildHarness();
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1: no model
    // A session with no model leaves its layer EMPTY: the config chain owns everything.
    expect(agentConfig("s1")).toEqual(CONFIG);

    registry.create(); // s2
    await handler({ type: "switchTab", id: "s2" }); // s2 active, no model
    await handler({ type: "setModel", model: "deepseek-v4-pro", provider: "opencode-go" }); // on s2
    expect(registry.get("s2")!.model).toBe("deepseek-v4-pro");
    expect(agentConfig("s2")).toMatchObject({ model: "deepseek-v4-pro" });

    // THE REGRESSION: switching away must not touch s2. The layer used to be one
    // shared object, so activating a session with no model CLEARED it — and the
    // next turn of a run in s2 went out with the config file's model and no
    // `x-opencode-session` (400 MissingSessionID), or, switching to another
    // session WITH a model, under that session's model and id.
    await handler({ type: "switchTab", id: "s1" });
    expect(agentConfig("s2")).toMatchObject({ model: "deepseek-v4-pro", sessionId: "s2" });
    expect(agentConfig("s1")).toEqual(CONFIG);

    // …and switching back re-derives s2 from its own runtime, unchanged.
    await handler({ type: "switchTab", id: "s2" });
    expect(agentConfig("s2")).toMatchObject({ model: "deepseek-v4-pro", sessionId: "s2" });
  });

  it("opening a NEW session never touches an OPEN session's request identity (the MissingSessionID bug)", async () => {
    const { provider, agentConfig } = buildHarness({
      providerEntry: {
        name: "opencode-go",
        baseUrl: "https://opencode.ai/go/v1",
        apiKey: "go-key",
        sessionHeader: "x-opencode-session",
        models: [{ id: "deepseek-v4-pro" }],
      } as any,
    });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "deepseek-v4-pro", provider: "opencode-go" });
    const before = agentConfig("s1");
    expect(before).toMatchObject({
      sessionId: "s1",
      sessionHeader: "x-opencode-session",
      model: "deepseek-v4-pro",
    });

    // The reported bug, exactly: a session is RUNNING (it reads its config at every
    // turn) and the user opens a new one. The runtime layer used to be one shared
    // object, and activating a session with no model CLEARED it — so the running
    // session's next request went out with the config-file model and NO
    // `x-opencode-session` (OpenCode Go: 400 MissingSessionID). Reopening the session
    // restored the layer, which is why it "worked again" after a close and a reopen.
    await provider.createNew(); // s2: brand new, no model
    expect(agentConfig("s1")).toEqual(before);
    expect(agentConfig("s2")).toEqual(CONFIG);
  });

  it("keeps two sessions' models apart, whichever tab is visible", async () => {
    const { provider, agentConfig } = buildHarness({
      providerEntry: { name: "p", baseUrl: "https://x/v1", models: [{ id: "m1" }, { id: "m2" }] },
    });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "m1", provider: "p" });
    await provider.createNew(); // s2 (now active)
    await handler({ type: "setModel", model: "m2", provider: "p" });

    // Switching to a session WITH a model used to write ITS model into the shared
    // layer, so the other session's next turn silently ran on the wrong model (and
    // under the wrong session id) — valid, accepted, and wrong.
    await handler({ type: "switchTab", id: "s1" });
    expect(agentConfig("s1")).toMatchObject({ model: "m1", sessionId: "s1" });
    expect(agentConfig("s2")).toMatchObject({ model: "m2", sessionId: "s2" });
    await handler({ type: "switchTab", id: "s2" });
    expect(agentConfig("s1")).toMatchObject({ model: "m1", sessionId: "s1" });
    expect(agentConfig("s2")).toMatchObject({ model: "m2", sessionId: "s2" });
    expect(agentConfig("s1")).not.toEqual(agentConfig("s2"));
  });

  it("closing a tab leaves the OTHER session's config untouched, and repairs the next active one", async () => {
    // The reported sequence also included CLOSING/DELETING sessions while a run was going.
    // Two things must hold: the surviving session keeps its layer, and the session that
    // becomes active is DERIVED (the removal path changes the active id without a
    // setActive() call, so nothing else would re-derive it).
    const { registry, provider, agentConfig } = buildHarness({
      providerEntry: { name: "p", baseUrl: "https://x/v1", models: [{ id: "m1" }, { id: "m2" }] },
    });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "m1", provider: "p" });
    await provider.createNew(); // s2 (active)
    await handler({ type: "setModel", model: "m2", provider: "p" });
    const s1Before = agentConfig("s1");

    // Close the tab that is ACTIVE: s1 becomes active again, and its config must be its
    // own — derived, so there is nothing to inherit or to re-derive.
    await handler({ type: "closeTab", id: "s2" });

    expect(registry.get("s2")).toBeUndefined();
    expect(agentConfig("s1")).toEqual(s1Before);
    expect(agentConfig("s1")).toMatchObject({ model: "m1", sessionId: "s1" });
  });

  it("deleting a session does not touch the one that is running", async () => {
    const { registry, provider, agentConfig } = buildHarness({
      providerEntry: { name: "p", baseUrl: "https://x/v1", models: [{ id: "m1" }] },
    });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1: the one that keeps working
    await handler({ type: "setModel", model: "m1", provider: "p" });
    const running = agentConfig("s1");
    await provider.createNew(); // s2: the one that gets deleted
    await provider.createNew(); // s3

    await handler({ type: "closeTab", id: "s2" });
    expect(agentConfig("s1")).toEqual(running);
    expect(registry.isOpen("s2")).toBe(false);
  });
});

describe("ChatViewProvider context window", () => {
  it("setContextWindow persists on the session and clamps", async () => {
    const { store, registry, provider } = buildHarness();
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setContextWindow", value: 200000 });
    expect(registry.get("s1")!.contextWindow).toBe(200000);
    expect(store.saveSettings).toHaveBeenCalledWith("s1", { contextWindow: 200000 });
  });

  it("compacts BEFORE the request a session already past what its context can read", async () => {
    // A fill over the threshold is not refused, it is COMPACTED — an over-full session above
    // all, since the compaction is the way out. The decision is taken per turn: read the fill,
    // read the thresholds, compact when it is over one.
    const summarizer = {
      create: vi.fn(() => ({
        protocol: "chat" as const,
        async *stream() {
          yield { type: "text", content: "## Goal\nConsolidated summary" };
        },
      })),
    } as unknown as LLMProviderFactory;
    const options = { compactor: new Compactor(summarizer), compaction: DEFAULT_COMPACTION };
    const { registry, provider } = buildHarness(options);
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "m", provider: "p" });
    const rt = registry.get("s1")!;
    // 183.6k usable against a REPORTED 190k: the session holds more than its context can read,
    // because what the provider counts is far heavier than the text (images, tool schemas).
    rt.contextWindow = 200_000;
    rt.contextTokens = 190_000;
    rt.history.replace([
      { role: "user", content: "let's go ".repeat(1_400), timestamp: 1 },
      { role: "assistant", content: "ok", timestamp: 2 },
      { role: "user", content: "then", timestamp: 3 },
      { role: "assistant", content: "done", timestamp: 4 },
    ]);
    const send = (rt.agent as any).send;

    await handler({ type: "send", text: "one more thing" });

    const conv = registry.get("s1")!.history.conversation();
    expect(conv[0].role).toBe("user");
    expect(String(conv[1].content)).toContain("## Goal");
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "compactStart", sessionId: "s1" }),
    );
    expect(send).toHaveBeenCalled(); // the run goes out once the window has room again
    expect(view.webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "denied" }));
  });

  it("refuses the send when the compaction makes no room, and says the numbers", async () => {
    // Nothing to compact with (no compactor configured), so the window cannot hold another
    // message and the compaction cannot change that: the provider would refuse the request, so
    // the refusal happens here — TYPED, and the run never starts.
    const { registry, provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "m", provider: "p" });
    const rt = registry.get("s1")!;
    rt.contextWindow = 64_000; // 47.6k usable
    rt.contextTokens = 120_000;
    const send = (rt.agent as any).send;

    await handler({ type: "send", text: "one more thing" });

    expect(send).not.toHaveBeenCalled();
    const denied = view.webview.postMessage.mock.calls.find(
      (c: unknown[]) => (c[0] as { type?: string }).type === "denied",
    )?.[0] as { action?: string; reason?: string };
    expect(denied?.action).toBe("send");
    expect(denied?.reason).toContain("120k");
    expect(denied?.reason).toContain("47.6k");
    expect(denied?.reason).toContain("not sent");
  });
});

describe("ChatViewProvider token ceilings", () => {
  it("a value the slider can REACH survives the host: the MODEL's limit, not the fallback", async () => {
    // The panel that reported it: a 4.2M model. `buildConfig` scaled both sliders to 4 194 304
    // (the tracks read "1k → 4.2M" and "8 → 4.2M"), while the setters clamped what came back with
    // the GLOBAL FALLBACK — 2 000 000 for the window, 524 288 for the output. Everything picked
    // above the fallback was answered with the fallback, so the top of both tracks was dead and the
    // output budget, just adopted at 4.2M, snapped to 524 288 the first time it was touched.
    const { store, registry, provider } = buildHarness({
      providerEntry: { name: "subq", baseUrl: "http://x/v1", models: [] },
      fetchModelInfos: async () => [{ id: "savant", contextLength: 4_194_304, maxOutputTokens: 4_194_304 }],
    });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "savant", provider: "subq" });
    const rt = registry.get("s1")!;
    expect(rt.contextWindow).toBe(4_194_304);
    expect(rt.outputTokens).toBe(4_194_304);

    await handler({ type: "setContextWindow", value: 3_000_000 });
    expect(rt.contextWindow).toBe(3_000_000);
    expect(store.saveSettings).toHaveBeenCalledWith("s1", { contextWindow: 3_000_000 });
    await handler({ type: "setOutputTokens", value: 1_000_000 });
    expect(rt.outputTokens).toBe(1_000_000);
    expect(store.saveSettings).toHaveBeenCalledWith("s1", { outputTokens: 1_000_000 });

    // The model's OWN limit is still the wall: the ceiling moved, it was not removed.
    await handler({ type: "setOutputTokens", value: 9_000_000 });
    expect(rt.outputTokens).toBe(4_194_304);
  });

  it("…while an unidentified model keeps the fallback ceiling", async () => {
    const { registry, provider } = buildHarness({
      providerEntry: { name: "p", baseUrl: "http://x/v1", models: [] },
      fetchModelInfos: async () => [{ id: "plain" }], // no limits reported, none in models.dev
    });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "plain", provider: "p" });
    const rt = registry.get("s1")!;
    await handler({ type: "setContextWindow", value: 9_000_000 });
    expect(rt.contextWindow).toBe(5_000_000);
    await handler({ type: "setOutputTokens", value: 9_000_000 });
    expect(rt.outputTokens).toBe(5_000_000);
  });
});

describe("ChatViewProvider output tokens reload", () => {
  it("reapplies the persisted session output tokens to the active config on reopen", async () => {
    const { store, provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    // Simulate a session persisted on disk with both model and outputTokens.
    (store.load as ReturnType<typeof vi.fn>).mockReturnValue({
      summary: {
        id: "s9",
        name: "S",
        createdAt: 1,
        updatedAt: 1,
        messageCount: 0,
        model: "gpt-4o",
        outputTokens: 16384,
      },
      messages: [],
    });
    await handler({ type: "openSession", id: "s9" });
    await handler({ type: "switchTab", id: "s9" }); // makes it the active runtime
    await handler({ type: "getConfig" });
    await flushConfigPush();
    // Either shape carries the config the page draws: a `config` push, or the `switchView` of a
    // tab change (the newer build wins the seq race, so only ONE of the two lands).
    const configs = view.webview.postMessage.mock.calls
      .map((c) => c[0] as any)
      .filter((m) => m?.type === "config" || m?.type === "switchView");
    expect(configs[configs.length - 1].config.outputTokens).toBe(16384);
  });
});

describe("ChatViewProvider temperature reload", () => {
  it("reapplies the persisted session temperature to the active config on reopen", async () => {
    const { store, provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    // Simulate a session persisted on disk with both model and temperature.
    (store.load as ReturnType<typeof vi.fn>).mockReturnValue({
      summary: { id: "s9", name: "S", createdAt: 1, updatedAt: 1, messageCount: 0, model: "gpt-4o", temperature: 0.3 },
      messages: [],
    });
    await handler({ type: "openSession", id: "s9" });
    await handler({ type: "switchTab", id: "s9" }); // makes it the active runtime
    await handler({ type: "getConfig" });
    await flushConfigPush();
    const configs = view.webview.postMessage.mock.calls
      .map((c) => c[0] as any)
      .filter((m) => m?.type === "config" || m?.type === "switchView");
    expect(configs[configs.length - 1].config.temperature).toBe(0.3);
  });
});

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

describe("ChatViewProvider first paint", () => {
  it("hands the page over without waiting for a host that never answers, with the veil up", async () => {
    const { provider } = buildHarness({
      config: { ...CONFIG, hostModelProviders: ["slow"] },
      providerEntry: { name: "slow", baseUrl: "http://slow.example/v1", apiKey: "k", models: [] },
      // Connected, then silent — the proxy case that costs the full 5 s abort. This promise NEVER
      // settles: a build that awaited it would leave `webview.html` empty and the waitFor below
      // would time out. That is the whole point of the first paint.
      fetchModelInfos: () => new Promise(() => undefined),
    });
    const { view } = resolveWith(provider);

    await vi.waitFor(() => expect(view.webview.html).toContain('id="harny-view-init"'), { timeout: 800 });
    const init = initOf(view.webview.html);
    // The page says, in its own state, that the rest is still coming: the client puts the veil up
    // before it says hello, and the `switchView` that answers takes it down.
    expect(init.veil).toBe(true);
    // …and it is honest about what it does NOT have: no live list, no error either — the hosts
    // were not asked yet, so nothing can be red.
    expect(init.config.providerModels).toEqual([]);
    expect(init.config.hostModelErrors ?? []).toEqual([]);
  });

  it("the ready handshake delivers what the first paint skipped", async () => {
    const { provider } = buildHarness({
      config: { ...CONFIG, hostModelProviders: ["live"] },
      providerEntry: { name: "live", baseUrl: "http://live.example/v1", apiKey: "k", models: [] },
      fetchModelInfos: async () => [{ id: "live-model" }],
    });
    const { view, handler } = resolveWith(provider);
    await vi.waitFor(() => expect(view.webview.html).toContain('id="harny-view-init"'));
    expect(initOf(view.webview.html).config.providerModels).toEqual([]);

    await handler({ type: "ready" });

    const switches = view.webview.postMessage.mock.calls
      .map((c: unknown[]) => c[0] as { type?: string; config?: { providerModels?: { model: string }[] } })
      .filter((m) => m?.type === "switchView");
    expect(switches.at(-1)?.config?.providerModels?.map((m) => m.model)).toContain("live-model");
  });

  it("a LATER refresh is a full build: the veil belongs to the first paint only", async () => {
    const { provider } = buildHarness({
      config: { ...CONFIG, hostModelProviders: ["live"] },
      providerEntry: { name: "live", baseUrl: "http://live.example/v1", apiKey: "k", models: [] },
      fetchModelInfos: async () => [{ id: "live-model" }],
    });
    const { view } = resolveWith(provider);
    await vi.waitFor(() => expect(view.webview.html).toContain('id="harny-view-init"'));
    expect(initOf(view.webview.html).veil).toBe(true);

    // Any host-side refresh now replaces the page (a reload is how it has always worked): it asks
    // the hosts, and it does NOT raise the veil again — a veil on every rebuild would flash on
    // every setting change.
    await provider.refresh();
    const init = initOf(view.webview.html);
    expect(init.veil).toBeUndefined();
    expect(init.config.providerModels?.map((m) => m.model)).toContain("live-model");
  });
});

describe("Re-picking the session already on screen", () => {
  it("does not rebuild it: no `switching`, no `switchView`, and no new page", async () => {
    const { provider } = buildHarness();
    const { view } = resolveWith(provider);
    await provider.createNew(); // s1, active and on screen
    const html = view.webview.html;
    view.webview.postMessage.mockClear();

    provider.openSession("s1");
    await new Promise((r) => setTimeout(r, 20));

    const posts = (view.webview.postMessage.mock.calls as unknown[][]).map((c) => c[0] as { type?: string });
    // `switching` is what raises the veil in the view: re-opening the session you are reading used
    // to put a spinner over the log and then rebuild it under the spinner.
    expect(posts.some((m) => m?.type === "switching")).toBe(false);
    expect(posts.some((m) => m?.type === "switchView")).toBe(false);
    // And it is not a reload either: the page on screen is the same one.
    expect(view.webview.html).toBe(html);
  });

  it("`setActive` on the active tab is a no-op, while another OPEN tab still switches", async () => {
    const { provider } = buildHarness();
    const { view } = resolveWith(provider);
    await provider.createNew(); // s1
    await provider.createNew(); // s2, active
    view.webview.postMessage.mockClear();

    await provider.setActive("s2");
    expect(view.webview.postMessage).not.toHaveBeenCalled();

    // The guard is about the session ALREADY showing, not about refusing switches: s1 is open and
    // must come back on screen with its own transcript.
    await provider.setActive("s1");
    const posts = (view.webview.postMessage.mock.calls as unknown[][]).map(
      (c) => c[0] as { type?: string; id?: string },
    );
    expect(posts).toContainEqual({ type: "switching", id: "s1" });
    expect(posts.some((m) => m?.type === "switchView")).toBe(true);
  });

  it("opens it again once its runtime is GONE (a closed tab is not 'showing')", async () => {
    const { provider, registry } = buildHarness();
    const { view } = resolveWith(provider);
    await provider.createNew(); // s1, active
    await provider.closeTab("s1");
    expect(registry.get("s1")).toBeUndefined();
    view.webview.postMessage.mockClear();

    provider.openSession("s1");
    await vi.waitFor(() => expect(registry.get("s1")).toBeDefined());
    // The switchView carries a built config, so it lands a few microtasks after the runtime exists.
    await vi.waitFor(() => {
      const posts = (view.webview.postMessage.mock.calls as unknown[][]).map((c) => c[0] as { type?: string });
      expect(posts.some((m) => m?.type === "switchView")).toBe(true);
    });
  });
});
