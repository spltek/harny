import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ConfigurationMessageHandler, type ConfigurationMessageDeps } from "./configuration-messages";
import { PanelLifecycleMessageHandler, type PanelLifecycleMessageDeps } from "./panel-lifecycle-messages";
import { RunControlMessageHandler, type RunControlMessageDeps } from "./run-control-messages";
import { SessionNavigationMessageHandler, type SessionNavigationMessageDeps } from "./session-navigation-messages";
import { SessionSettingsMessageHandler, type SessionSettingsMessageDeps } from "./session-settings-messages";
import { WorkspaceMessageHandler, type WorkspaceMessageDeps } from "./workspace-messages";
import type { SessionRuntime } from "../session-registry";
import type { HarnyConfig } from "../../core/config/types";

vi.mock("vscode", () => ({
  Uri: { file: (path: string) => ({ fsPath: path }) },
  window: {},
  workspace: { fs: {} },
}));
vi.mock("../../logger", () => ({ infoLog: vi.fn(), debugLog: vi.fn() }));

function runtime(): SessionRuntime {
  return {
    sessionId: "s1",
    engine: {
      send: vi.fn(async () => {}),
      abort: vi.fn(async () => {}),
      live: { markAbortRequested: vi.fn() },
    },
    agent: { abortSubAgent: vi.fn(), setDelegation: vi.fn() },
  } as unknown as SessionRuntime;
}

describe("ConfigurationMessageHandler", () => {
  function setup(working = false) {
    const posts: unknown[] = [];
    const invalidate = vi.fn();
    const saveProvidersEditor = vi.fn(() => true);
    const alert = vi.fn(async () => true);
    const deps = {
      providers: { saveProvidersEditor },
      modelList: { fetchModels: vi.fn(async () => []) },
      registry: {},
      skills: { invalidate },
      post: (message: unknown) => posts.push(message),
      pushConfig: vi.fn(async () => {}),
      skillCatalog: () => [{ name: "review" }],
      mcpEditorData: () => ({}),
      workingIds: () => (working ? ["s1"] : []),
      isWorking: () => working,
      config: () => ({ maxParallelSubAgents: 3 }) as HarnyConfig,
      alert,
    } as unknown as ConfigurationMessageDeps;
    return { handler: new ConfigurationMessageHandler(deps), posts, invalidate, saveProvidersEditor, alert };
  }

  it("invalidates and returns the current skill catalog", async () => {
    const { handler, posts, invalidate } = setup();
    expect(handler.handles("getSkills")).toBe(true);
    await handler.handle({ type: "getSkills" });
    expect(invalidate).toHaveBeenCalledOnce();
    expect(posts).toEqual([{ type: "skills", skills: [{ name: "review" }] }]);
  });

  it("refuses a provider rewrite while a run is active", async () => {
    const { handler, posts, saveProvidersEditor, alert } = setup(true);
    await handler.handle({ type: "saveProviders", data: {} });
    expect(alert).toHaveBeenCalledOnce();
    expect(saveProvidersEditor).not.toHaveBeenCalled();
    expect(posts).toEqual([{ type: "providersSaved", ok: false }]);
  });
});

describe("SessionSettingsMessageHandler", () => {
  function setup(rt: SessionRuntime | undefined, trusted = true) {
    const posts: unknown[] = [];
    const saveSettings = vi.fn();
    const setSessionMode = vi.fn();
    const setDelegation = rt?.agent.setDelegation as ReturnType<typeof vi.fn> | undefined;
    const deps = {
      providers: {},
      sessions: { saveSettings },
      sessionConfig: { ceilingsFor: () => ({ ctx: 200000, out: 8192 }) },
      activeRuntime: () => rt,
      post: (message: unknown) => posts.push(message),
      pushConfig: vi.fn(async () => {}),
      fetchHostModels: vi.fn(async () => []),
      ensureModelLimits: vi.fn(async () => {}),
      userLimitsFor: () => undefined,
      rememberContext: vi.fn(),
      rememberOutput: vi.fn(),
      commitSetting: (persist: () => void) => persist(),
      workspaceTrusted: () => trusted,
      setSessionMode,
      applyLoopGuard: vi.fn(),
      isCompacting: () => false,
      alert: vi.fn(async () => true),
      compactNow: vi.fn(async () => {}),
      targetFloorFor: () => 0,
      compactionSettings: () => ({ thresholdPercent: 80 }),
      postCompactionPreview: vi.fn(),
      setInteractiveHelp: vi.fn(),
    } as unknown as SessionSettingsMessageDeps;
    return { handler: new SessionSettingsMessageHandler(deps), posts, saveSettings, setSessionMode, setDelegation };
  }

  it("answers a mode click that raced a session close", async () => {
    const { handler, posts } = setup(undefined);
    await handler.handle({ type: "setMode", mode: "agent" });
    expect(posts[0]).toMatchObject({ type: "denied", action: "setMode" });
  });

  it("does not store Build while the workspace is untrusted", async () => {
    const rt = runtime();
    const { handler, posts, setSessionMode, saveSettings } = setup(rt, false);
    await handler.handle({ type: "setMode", mode: "agent" });
    expect(posts[0]).toMatchObject({ type: "denied", action: "setMode" });
    expect(setSessionMode).not.toHaveBeenCalled();
    expect(saveSettings).not.toHaveBeenCalled();
  });

  it("applies and persists a per-session Parallel switch", async () => {
    const rt = runtime();
    const { handler, saveSettings, setDelegation } = setup(rt);
    await handler.handle({ type: "setParallel", parallel: true });
    expect(rt.parallel).toBe(true);
    expect(setDelegation).toHaveBeenCalledWith(true);
    expect(saveSettings).toHaveBeenCalledWith("s1", { parallel: true });
  });
});

describe("RunControlMessageHandler", () => {
  function setup(
    rt: SessionRuntime | undefined,
    ready = true,
    facts: { used: number; window: number; reserve: number; usable: number } | undefined = undefined,
  ) {
    const posts: unknown[] = [];
    const port = { send: true };
    const alert = vi.fn();
    const deps = {
      pendingQueue: { cancel: vi.fn(), setMode: vi.fn() },
      activeRuntime: () => rt,
      workspaceReady: () => ready,
      currentFolder: () => "/gone",
      contextFacts: () => facts,
      contextAlert: alert,
      enginePort: () => port,
      post: (message: unknown) => posts.push(message),
    } as unknown as RunControlMessageDeps;
    return { handler: new RunControlMessageHandler(deps), deps, posts, port, alert };
  }

  it("denies a send without entering the engine when no workspace is usable", async () => {
    const rt = runtime();
    const { handler, posts } = setup(rt, false);
    await handler.handle({ type: "send", text: "hello" });
    expect(rt.engine.send).not.toHaveBeenCalled();
    expect(posts[0]).toMatchObject({ type: "denied", action: "send" });
  });

  it("forwards the original send intent and session port", async () => {
    const rt = runtime();
    const { handler, port } = setup(rt);
    const intent = { type: "send", text: "hello" };
    await handler.handle(intent);
    expect(rt.engine.send).toHaveBeenCalledWith(intent, port);
  });

  it("records a sub-agent abort before forwarding it", async () => {
    const rt = runtime();
    const order: string[] = [];
    (rt.engine.live.markAbortRequested as ReturnType<typeof vi.fn>).mockImplementation(() => order.push("mark"));
    (rt.agent.abortSubAgent as ReturnType<typeof vi.fn>).mockImplementation(() => order.push("abort"));
    const { handler } = setup(rt);
    await handler.handle({ type: "abortSubAgent", toolCallId: "call1" });
    expect(order).toEqual(["mark", "abort"]);
  });

  it("refuses a send when the session holds more than its context can read", async () => {
    // The state a smaller window leaves behind: 400k of transcript against 128k of usable
    // context. No request can be accepted, so the engine must never be entered — and the
    // refusal is TYPED, carrying the numbers, exactly like the dead-workspace one.
    const rt = runtime();
    const blocked = { used: 400_000, window: 144_000, reserve: 16_000, usable: 128_000 };
    const { handler, posts } = setup(rt, true, blocked);
    await handler.handle({ type: "send", text: "one more thing" });
    expect(rt.engine.send).not.toHaveBeenCalled();
    expect(posts[0]).toMatchObject({ type: "denied", action: "send" });
    const reason = (posts[0] as { reason: string }).reason;
    expect(reason).toContain("400k");
    expect(reason).toContain("128k");
  });

  it("forwards the send when the fill sits exactly ON the usable ceiling", async () => {
    // `used > usable`, not `>=`: the usable budget already has the reply reserve taken out,
    // so at the ceiling the request still fits the window.
    const rt = runtime();
    const { handler, posts } = setup(rt, true, { used: 128_000, window: 144_000, reserve: 16_000, usable: 128_000 });
    const intent = { type: "send", text: "still fits" };
    await handler.handle(intent);
    expect(rt.engine.send).toHaveBeenCalledWith(intent, { send: true });
    expect(posts).toEqual([]);
  });

  it("guards nothing until a first usage has landed", async () => {
    // `contextFacts` is undefined before any usage is recorded: there is nothing to compare.
    const rt = runtime();
    const { handler } = setup(rt, true, undefined);
    const intent = { type: "send", text: "first" };
    await handler.handle(intent);
    expect(rt.engine.send).toHaveBeenCalledWith(intent, { send: true });
  });

  it("answers the play key with the dialog instead of a send", async () => {
    const rt = runtime();
    const blocked = { used: 400_000, window: 144_000, reserve: 16_000, usable: 128_000 };
    const { handler, posts, alert } = setup(rt, true, blocked);
    await handler.handle({ type: "contextBlocked" });
    expect(alert).toHaveBeenCalledWith(blocked);
    expect(rt.engine.send).not.toHaveBeenCalled();
    // The dialog IS the answer: nothing is written into the transcript.
    expect(posts).toEqual([]);
  });

  it("stays quiet on contextBlocked when the session fits again", async () => {
    // The webview can be a paint behind; the host re-checks before it opens a dialog.
    const rt = runtime();
    const { handler, alert } = setup(rt, true, { used: 20_000, window: 144_000, reserve: 16_000, usable: 128_000 });
    await handler.handle({ type: "contextBlocked" });
    expect(alert).not.toHaveBeenCalled();
  });

  it("stays quiet on contextBlocked when no usage has landed", async () => {
    const rt = runtime();
    const { handler, alert } = setup(rt, true, undefined);
    await handler.handle({ type: "contextBlocked" });
    expect(alert).not.toHaveBeenCalled();
  });
});

describe("SessionNavigationMessageHandler", () => {
  function setup() {
    const posts: unknown[] = [];
    const reorder = vi.fn();
    const dropPendingSessionMeta = vi.fn();
    const deps = {
      registry: { reorder },
      setActive: vi.fn(async () => {}),
      closeTab: vi.fn(async () => {}),
      createNew: vi.fn(async () => {}),
      openSession: vi.fn(),
      renameSession: vi.fn(async () => {}),
      branchSession: vi.fn(async () => {}),
      branchAt: vi.fn(async () => {}),
      truncateAt: vi.fn(async () => {}),
      deleteSession: vi.fn(async () => {}),
      sessionsManagerPayload: (show: boolean) => ({ type: "allSessions", show }),
      dropPendingSessionMeta,
      sessionsForView: () => [{ id: "s1" }],
      searchSessions: (query: string) => [{ sessionId: query, snippet: "match" }],
      post: (message: unknown) => posts.push(message),
    } as SessionNavigationMessageDeps;
    return { handler: new SessionNavigationMessageHandler(deps), posts, reorder, dropPendingSessionMeta };
  }

  it("filters malformed tab ids without repainting", async () => {
    const { handler, posts, reorder } = setup();
    await handler.handle({ type: "reorderTabs", ids: ["s2", 2, null, "s1"] });
    expect(reorder).toHaveBeenCalledWith(["s2", "s1"]);
    expect(posts).toEqual([]);
  });

  it("returns scoped search results", async () => {
    const { handler, posts } = setup();
    await handler.handle({ type: "searchSessions", query: "s1", scope: "main" });
    expect(posts).toEqual([
      { type: "sessionsSearchResult", query: "s1", scope: "main", matches: [{ sessionId: "s1", snippet: "match" }] },
    ]);
  });

  it("drops stale row patches before a full sessions refresh", async () => {
    const { handler, posts, dropPendingSessionMeta } = setup();
    await handler.handle({ type: "refreshSessions" });
    expect(dropPendingSessionMeta).toHaveBeenCalledOnce();
    expect(posts).toEqual([{ type: "sessions", sessions: [{ id: "s1" }] }]);
  });
});

describe("PanelLifecycleMessageHandler", () => {
  it("performs the ready handshake synchronously through the first await", async () => {
    const order: string[] = [];
    let finishPaint!: () => void;
    const deps = {
      pageReplaced: () => order.push("replace"),
      flushModals: () => order.push("flush"),
      postSwitchView: vi.fn(() => {
        order.push("paint");
        return new Promise<void>((resolve) => (finishPaint = resolve));
      }),
      modalResponse: vi.fn(),
      runVacuum: vi.fn(async () => {}),
      vacuumStats: vi.fn(),
      openVacuumModal: vi.fn(async () => {}),
      setVacuumThreshold: vi.fn(async () => {}),
      setVacuumMinFreeMB: vi.fn(async () => {}),
    } as unknown as PanelLifecycleMessageDeps;
    const handler = new PanelLifecycleMessageHandler(deps);
    const done = handler.handle({ type: "ready" });
    expect(order).toEqual(["replace", "flush", "paint"]);
    expect(deps.postSwitchView).toHaveBeenCalledWith(true);
    finishPaint();
    await done;
  });
});

describe("WorkspaceMessageHandler", () => {
  function setup(hasView = true) {
    const posts: unknown[] = [];
    const attachments = {
      pick: vi.fn(async () => [{ name: "a.ts", path: "/work/a.ts", size: 1, isImage: false }]),
      fromPaths: vi.fn(() => []),
      refusalReason: vi.fn(() => "missing" as const),
    };
    const deps = {
      attachments,
      currentFolder: () => "/work",
      hasView: () => hasView,
      openWorkspace: vi.fn(async () => {}),
      openSessionFolder: vi.fn(async () => {}),
      changeSessionFolder: vi.fn(async () => {}),
      post: (message: unknown) => posts.push(message),
    } as WorkspaceMessageDeps;
    return { handler: new WorkspaceMessageHandler(deps), posts, attachments };
  }

  it("resolves a workspace-relative pasted path and returns refused raw text", async () => {
    const { handler, posts, attachments } = setup();
    const resolved = join("/work", "src/a.ts");
    await handler.handle({ type: "attachPath", path: " src/a.ts ", gesture: "text" });
    expect(attachments.fromPaths).toHaveBeenCalledWith([resolved]);
    expect(posts).toEqual([
      { type: "attachments", files: [] },
      { type: "attachRefused", path: resolved, reason: "missing", gesture: "text", text: " src/a.ts " },
    ]);
  });

  it("does not open the file picker after the view has gone away", async () => {
    const { handler, posts, attachments } = setup(false);
    await handler.handle({ type: "pickFiles" });
    expect(attachments.pick).not.toHaveBeenCalled();
    expect(posts).toEqual([]);
  });
});
