import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { CONFIG, buildHarness, makeStore, resetSharedState, resolveWith } from "../../tests/helpers/chat-view-harness";
import { AttachmentService } from "./attachment-service";
import { HarnyConfig } from "../core/config/types";

vi.mock("../logger", () => ({ infoLog: vi.fn(), debugLog: vi.fn() }));
vi.mock("vscode", async () => (await import("../../tests/helpers/chat-view-mock-state")).vscodeModule());

/**
 * A pasted image travels in the message (the data URI is the copy), runVacuum skips instead of
 * freezing a live turn, the model selection is persisted as the comment-preserving default, and the
 * effective output tokens — declared, defaulted, or the fallback budget on a model that declares
 * nothing.
 *
 * Split out of `chat-view.test.ts`. The harness (the vscode mock state, the store, the provider) is
 * shared, see `tests/helpers/chat-view-harness.ts`.
 */
beforeEach(() => resetSharedState());

describe("ChatViewProvider attachments, vacuum and output budget", () => {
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
});
