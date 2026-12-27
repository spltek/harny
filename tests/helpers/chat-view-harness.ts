import { vi } from "vitest";
import type { ConfigProvider, HarnyConfig, ProviderCatalog } from "../../src/core/config/types";
import { CompositeConfigProvider } from "../../src/core/config/composite-config-provider";
import type { WebviewView } from "vscode";
import type { ModelListProvider } from "../../src/core/llm/model-list";
import type { AttachmentService } from "../../src/chat/attachment-service";
import { SessionManager } from "../../src/core/sessions/session-manager";
import type { SessionStore } from "../../src/core/sessions/types";
import { SessionRegistry } from "../../src/chat/session-registry";
import type { ChatController } from "../../src/core/agent/chat-controller";
import type { ChatHistory } from "../../src/core/history/chat-history";
import { ChatViewProvider } from "../../src/chat/chat-view";

import { state } from "./chat-view-mock-state";

/** The shared mock state, re-exported so a suite has one import for the whole harness. */
export { state };

export const CONFIG: HarnyConfig = {
  provider: "openai",
  apiKey: "sk",
  baseUrl: "https://api.openai.com",
  model: "gpt-4o",
  maxTokens: 100,
  temperature: 0,
  autoOpen: false,
};

export function makeStore(): SessionStore {
  let c = 0;
  return {
    list: vi.fn(() => []),
    create: vi.fn((name?: string) => ({
      id: `s${++c}`,
      name: name?.trim() || "New Session",
      createdAt: 1,
      updatedAt: 1,
      messageCount: 0,
    })),
    load: vi.fn((id: string) => ({
      summary: { id, name: "S", createdAt: 1, updatedAt: 1, messageCount: 0 },
      messages: [],
    })),
    // One session's METADATA without its messages (the interface requires it; the cast
    // above used to hide the gap, and `resumeSession` reads it).
    summary: vi.fn((id: string) => ({ id, name: "S", createdAt: 1, updatedAt: 1, messageCount: 0 })),
    saveMessages: vi.fn((id: string, messages) => ({
      id,
      name: "S",
      createdAt: 1,
      updatedAt: 2,
      messageCount: messages.length,
    })),
    saveSettings: vi.fn((id, patch) => ({
      id,
      name: "New Session",
      createdAt: 1,
      updatedAt: 2,
      messageCount: 0,
      ...patch,
    })),
    rename: vi.fn((id, name) => ({ id, name, createdAt: 1, updatedAt: 2, messageCount: 0 })),
    remove: vi.fn(() => true),
    // What `runVacuum` does with a request the panel is too busy to honour.
    queueMaintenance: vi.fn(),
    dbVacuumStats: vi.fn(() => ({
      pageCount: 100,
      freePages: 0,
      pageSize: 4096,
      bytesFree: 0,
      bytesTotal: 409600,
      ratio: 0,
    })),
    maintain: vi.fn(() => ({
      vacuumed: false,
      before: { pageCount: 100, freePages: 0, pageSize: 4096, bytesFree: 0, bytesTotal: 409600, ratio: 0 },
      after: { pageCount: 100, freePages: 0, pageSize: 4096, bytesFree: 0, bytesTotal: 409600, ratio: 0 },
      durationMs: 0,
    })),
  } as unknown as SessionStore;
}

export function makeView() {
  let handler: ((m: any) => unknown) | undefined;
  const onDidReceiveMessage = vi.fn((fn: (m: any) => unknown) => {
    handler = fn;
  });
  const postMessage = vi.fn((m: any) => {
    // In-panel name modal: auto-answer so `await createNew()` etc. resolve.
    if (m.type === "modal") {
      if (m.kind === "name" && !state.noAutoName) {
        queueMicrotask(() => {
          handler?.({ type: "modalResponse", id: m.modalId, value: state.autoName ?? "New Session" });
        });
      }
      if (m.kind === "alert" && !state.noAutoAlert) {
        queueMicrotask(() => {
          handler?.({ type: "modalResponse", id: m.modalId, value: state.alertOk ?? true });
        });
      }
    }
  });
  // Deliberately typed, not `any`: the 250-odd assertions below read `postMessage.mock.calls`
  // and walk the payloads, and an untyped view turns every one of those callbacks into an
  // implicit `any`. The payloads stay `any` — the host posts untyped messages on purpose.
  const view = {
    webview: {
      html: "",
      cspSource: "vscode-webview://test",
      onDidReceiveMessage,
      asWebviewUri: vi.fn(() => ({
        with: (opts: any) => ({ toString: () => "https://r/view.js?" + opts.query }),
        toString: () => "https://r/view.js",
      })),
      postMessage,
      options: {},
    },
  };
  return { view, onDidReceiveMessage, postMessage };
}

/** The fake view {@link makeView} builds: only `webview.{html,onDidReceiveMessage,postMessage}`. */
export type FakeView = ReturnType<typeof makeView>["view"];

/** Stub SkillRegistry for the manual-activation tests. */
export function fakeSkillRegistry(skills: { name: string; description: string; body?: string }[] = []) {
  const loaded = skills.map((s) => ({
    name: s.name,
    description: s.description,
    dir: `/w/.agents/skills/${s.name}`,
    path: `/w/.agents/skills/${s.name}/SKILL.md`,
    body: s.body ?? `BODY ${s.name}`,
  }));
  return {
    list: () => loaded,
    get: (n: string) => loaded.find((s) => s.name === n),
    invalidate: () => {},
  } as any;
}

export function buildHarness(opts: Record<string, unknown> = {}) {
  // New sessions are named via a native prompt; default the mock so createNew
  // resolves unless a specific test overrides it.
  state.showInputBox.mockResolvedValue("New Session");
  const store = (opts.store as SessionStore | undefined) ?? makeStore();
  const sessions = new SessionManager(store);
  /**
   * The history each session's agent was spawned with: the REAL `PersistentChatHistory`
   * the registry builds (bound to the store), so a test can WRITE like a turn does and
   * see what the panel is told.
   */
  const histories = new Map<string, ChatHistory>();
  const createAgent = vi.fn((h: ChatHistory, sessionId?: string): ChatController => {
    const history = h;
    if (sessionId) histories.set(sessionId, h);
    const handlers: ((e: any) => void)[] = [];
    const agent: any = {
      streaming: false,
      // Faithful to the real Agent: `getMessages()` exposes the WHOLE stored
      // history (`all()`), not the window the model sees (`conversation()`). The
      // two differ as soon as a summary checkpoint exists — and the host uses
      // this for the transcript, the ✂ cut and the ⎇ branch, which must all see
      // the preserved past.
      getMessages: vi.fn(() => history.all()),
      addUserMessage: vi.fn(),
      send: vi.fn(async () => {
        // Mirrors the real Agent: streaming flips synchronously on send start.
        agent.streaming = true;
      }),
      abort: vi.fn(),
      abortSubAgent: vi.fn(),
      steer: vi.fn(),
      cancelSteer: vi.fn(),
      setMode: vi.fn(),
      setDelegation: vi.fn(),
      setMaxParallelSubAgents: vi.fn(),
      setLoopGuardOptions: vi.fn(),
      onEvent: vi.fn((fn: (e: any) => void) => {
        handlers.push(fn);
        return () => {
          const i = handlers.indexOf(fn);
          if (i >= 0) handlers.splice(i, 1);
        };
      }),
    };
    // emitEvents: used by the live-buffer tests to push real agent events.
    if (opts.emitEvents) {
      agent.emit = (e: any) => handlers.forEach((fn) => fn(e));
    }
    return agent as unknown as ChatController;
  });
  // Same wiring as the composition root: the registry asks the VIEW for each session's
  // config, lazily (a session can only be spawned after the provider exists).
  const registry: SessionRegistry = new SessionRegistry({
    sessions,
    store,
    createAgent,
    configFor: (id: string) => provider.sessionConfigFor(id),
  });
  // Faithful config chain, like the composition root in extension.ts:
  // base + a REAL memory-override provider wrapped in spies (keeps behaviour
  // for the provider and lets tests assert on set/clear calls).
  const base: ConfigProvider = { get: () => (opts.config as HarnyConfig | undefined) ?? CONFIG };
  const config = new CompositeConfigProvider(base, []);
  const attachments =
    (opts.attachments as AttachmentService | undefined) ??
    ({
      pick: vi.fn(async () => []),
      buildContext: vi.fn(async () => ({ text: "", images: [] })),
    } as unknown as AttachmentService);
  const providers =
    (opts.providers as ProviderCatalog | undefined) ??
    ({
      getProvider: vi.fn(
        () => opts.providerEntry as import("../../src/core/config/types").ResolvedNamedProvider | undefined,
      ),
      saveModelSelection: vi.fn(),
      readProvidersEditor: vi.fn(() => ({ providers: {} })),
      saveProvidersEditor: vi.fn(() => true),
      readMcpServers: vi.fn(() => (opts.mcpServers as Record<string, unknown> | undefined) ?? {}),
      saveMcpServers: vi.fn(() => (opts.mcpSaveOk as boolean | undefined) ?? true),
    } as unknown as ProviderCatalog);
  const modelList = {
    fetchModels: vi.fn((opts.fetchModels as (() => Promise<unknown[]>) | undefined) ?? (async () => [])),
    ...(opts.fetchModelInfos ? { fetchModelInfos: vi.fn(opts.fetchModelInfos as () => Promise<unknown[]>) } : {}),
  } as unknown as ModelListProvider;

  const provider = new ChatViewProvider(config, attachments, providers, modelList, sessions, registry, opts);
  provider.setContext({ extensionUri: { fsPath: "/ext" }, subscriptions: [] } as any);
  /**
   * The config the session's agent will actually read: the host chain with THAT
   * session's own override layer on top — the same shape extension.ts builds.
   *
   * Assert on this, not on a shared store: the overrides are per session now, so
   * "which session got the value" is half of what a test has to pin down (see the
   * tab-switch regressions at the bottom of `session switch keeps every run its own`).
   */
  const agentConfig = (sessionId: string): Record<string, unknown> =>
    provider.sessionConfigFor(sessionId).get() as unknown as Record<string, unknown>;
  return { store, sessions, registry, createAgent, histories, provider, agentConfig };
}

export function resolveWith(provider: ChatViewProvider): {
  view: FakeView;
  handler: (msg: any) => Promise<void>;
} {
  const { view } = makeView();
  // Only the three members the panel touches are faked; the rest of the VS Code view is absent
  // by design, so the cast is the boundary between the fake and the real interface.
  provider.resolveWebviewView(view as unknown as WebviewView, {} as any, {});
  return { view, handler: view.webview.onDidReceiveMessage.mock.calls[0][0] as (m: any) => Promise<void> };
}

/** The state the page was DRAWN with, read back out of the HTML the host assigned. */
export function initOf(html: string): {
  messages: { role?: string }[];
  activeId?: string;
  veil?: boolean;
  veilName?: string;
  config: { providerModels?: { provider: string; model: string }[]; hostModelErrors?: { provider: string }[] };
} {
  const m = /<script id="harny-view-init" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
  if (!m) throw new Error("the page carries no harny-view-init state");
  return JSON.parse(m[1]);
}

/**
 * Let a fire-and-forget config push LAND (`void configPush.now()`): its build is async, so the
 * post arrives a few microtasks after the message handler that started it has returned. A test
 * that reads the posts must wait for the loop to drain, not count the ticks.
 */
export async function flushConfigPush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}
/**
 * The prerequisites EVERY `chat-view` suite shares, in ONE place: the vscode mocks cleared and the
 * state they read reset to its defaults, so a test never starts from the previous test's values.
 *
 * Called from a `beforeEach` in each suite; the state it resets is the one exported above.
 */
export function resetSharedState(): void {
  vi.clearAllMocks();
  state.noAutoName = false;
  state.autoName = "New Session";
  state.dbVacuumThreshold = undefined;
}
