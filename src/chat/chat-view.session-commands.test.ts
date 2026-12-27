import { describe, it, expect, vi, beforeEach } from "vitest";
import { buildHarness, flushConfigPush, resetSharedState, resolveWith } from "../../tests/helpers/chat-view-harness";
import { promptSwitchToBuild } from "./mode-switch";
import { Compactor } from "../core/sessions/compactor";

vi.mock("../logger", () => ({ infoLog: vi.fn(), debugLog: vi.fn() }));
vi.mock("vscode", async () => (await import("../../tests/helpers/chat-view-mock-state")).vscodeModule());

/**
 * The per-session commands: New session, send without a model (history keeps the context), thinking
 * level, mode (Build blocked, Build refused in Restricted Mode, the saved preference surviving it),
 * Parallel per-session, output tokens, the penalty sliders, the sub-agent cap and Loop Guard knobs,
 * and Interactive Help living in the process.
 *
 * Split out of `chat-view.test.ts`. The harness (the vscode mock state, the store, the provider) is
 * shared, see `tests/helpers/chat-view-harness.ts`.
 */
beforeEach(() => resetSharedState());

describe("ChatViewProvider session commands", () => {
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
});
