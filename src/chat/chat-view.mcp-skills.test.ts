import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  buildHarness,
  fakeSkillRegistry,
  flushConfigPush,
  resetSharedState,
  resolveWith,
} from "../../tests/helpers/chat-view-harness";
import { ProviderCatalog } from "../core/config/types";
import { memoryStore } from "../../tests/helpers/webview-bridge.test-utils";

vi.mock("../logger", () => ({ infoLog: vi.fn(), debugLog: vi.fn() }));
vi.mock("vscode", async () => (await import("../../tests/helpers/chat-view-mock-state")).vscodeModule());

/**
 * The installed skills catalog, the MCP server list and its save/toggle/reconnect round trips, the
 * per-session tool selection with its brake (a server a RUNNING session uses cannot be removed), the
 * sanitized server name that round-trips, and the ⌘F chord that opens find inside the panel.
 *
 * Split out of `chat-view.test.ts`. The harness (the vscode mock state, the store, the provider) is
 * shared, see `tests/helpers/chat-view-harness.ts`.
 */
beforeEach(() => resetSharedState());

describe("ChatViewProvider skills and MCP servers", () => {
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
});
