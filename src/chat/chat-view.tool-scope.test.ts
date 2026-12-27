import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  CONFIG,
  buildHarness,
  fakeSkillRegistry,
  flushConfigPush,
  resetSharedState,
  resolveWith,
} from "../../tests/helpers/chat-view-harness";
import { ProviderCatalog } from "../core/config/types";

vi.mock("../logger", () => ({ infoLog: vi.fn(), debugLog: vi.fn() }));
vi.mock("vscode", async () => (await import("../../tests/helpers/chat-view-mock-state")).vscodeModule());

/**
 * The per-session tool scope: the per-tool Analyze declaration, the seed keys Save must not write,
 * the malformed scope that never means "everything", and the Loop Guard knobs — level, response
 * opt-in, the field overrides applied live and saved, and the sampler value a mode switch clears.
 *
 * Split out of `chat-view.test.ts`. The harness (the vscode mock state, the store, the provider) is
 * shared, see `tests/helpers/chat-view-harness.ts`.
 */
beforeEach(() => resetSharedState());

describe("ChatViewProvider tool scope and loop guard", () => {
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
});
