import { describe, expect, it, vi } from "vitest";
import { viewHtml, type ViewPageDeps } from "./view-page";
import type { ConfigPayload } from "./config-payload";
import type { SessionRow } from "./session-list";
import type { SessionRuntime } from "./session-registry";

interface Fakes {
  active: ReturnType<typeof vi.fn>;
  config: ReturnType<typeof vi.fn>;
  sessions: ReturnType<typeof vi.fn>;
  compacting: ReturnType<typeof vi.fn>;
  pending: ReturnType<typeof vi.fn>;
  deps: ViewPageDeps;
}

function make(over: { active?: boolean; live?: boolean; working?: boolean; listed?: boolean } = {}): Fakes {
  const active = vi.fn((): SessionRuntime | undefined =>
    over.active === false
      ? undefined
      : ({
          sessionId: "s1",
          agent: { getMessages: () => [{ role: "user", content: "hi" }] },
          engine: {
            working: over.working ?? true,
            projection: () => (over.live === false ? undefined : { thinking: "hmm", answer: "42" }),
          },
        } as unknown as SessionRuntime),
  );
  const config = vi.fn(async () => ({ theme: "dark" }) as unknown as ConfigPayload);
  const sessions = vi.fn((): SessionRow[] => [
    { id: "s0", name: "other" } as SessionRow,
    ...(over.listed === false ? [] : [{ id: "s1", name: "Mine" } as SessionRow]),
  ]);
  const compacting = vi.fn(() => true);
  const pending = vi.fn(() => [{ id: "p1" } as never]);
  const deps: ViewPageDeps = {
    active,
    config,
    meta: () => ({
      cspSource: "vscode-webview:",
      scriptUri: "vscode-webview://view.js?v=1",
      logoUri: "vscode-webview://harny.svg?v=2",
      version: "1.2.3",
      brand: { name: "SPLTek", url: undefined },
    }),
    look: () => ({ editorFontSizePx: 15, theme: "dark" }),
    sessions,
    tabs: () => ({ openIds: ["s0", "s1"], activeId: "s1", workingIds: ["s1"] }),
    compacting,
    pending,
  };
  return { active, config, sessions, compacting, pending, deps };
}

/** The state the page was handed, dug out of the HTML the facade rendered. */
function stateOf(html: string): Record<string, unknown> {
  const match = /<script id="harny-view-init" type="application\/json">(.*?)<\/script>/s.exec(html);
  expect(match).not.toBeNull();
  return JSON.parse(match![1]) as Record<string, unknown>;
}

describe("viewHtml", () => {
  it("hands the page the whole state of the active session", async () => {
    const f = make();
    const state = stateOf(await viewHtml(f.deps));
    expect(state).toMatchObject({
      sessions: [{ id: "s0" }, { id: "s1" }],
      openIds: ["s0", "s1"],
      activeId: "s1",
      messages: [{ role: "user", content: "hi" }],
      config: { theme: "dark" },
      version: "1.2.3",
      logoUri: "vscode-webview://harny.svg?v=2",
      brand: { name: "SPLTek" },
      workingIds: ["s1"],
      streaming: true,
      compacting: true,
      pending: [{ id: "p1" }],
      liveThinking: "hmm",
      liveAnswer: "42",
      liveTurn: { thinking: "hmm", answer: "42" },
    });
    expect(state).not.toHaveProperty("veil");
  });

  it("carries the look and the assets into the shell", async () => {
    const f = make();
    const html = await viewHtml(f.deps);
    expect(html).toContain("vscode-webview://view.js?v=1");
    expect(html).toContain("--font-size: 15px");
  });

  it("skips the host fetches and names the session on the FIRST paint", async () => {
    const f = make();
    const state = stateOf(await viewHtml(f.deps, { firstPaint: true }));
    expect(f.config).toHaveBeenCalledWith(true);
    expect(state).toMatchObject({ veil: true, veilName: "Mine" });
  });

  it("asks for the host fetches on a later paint, and raises no veil", async () => {
    const f = make();
    const state = stateOf(await viewHtml(f.deps));
    expect(f.config).toHaveBeenCalledWith(false);
    expect(state).not.toHaveProperty("veil");
    expect(state).not.toHaveProperty("veilName");
  });

  it("veils without a name when there is no session in front yet", async () => {
    const f = make({ active: false });
    const state = stateOf(await viewHtml(f.deps, { firstPaint: true }));
    expect(state).toMatchObject({ veil: true });
    expect(state).not.toHaveProperty("veilName");
  });

  it("veils without a name when the list does not carry the session yet", async () => {
    const f = make({ listed: false });
    const state = stateOf(await viewHtml(f.deps, { firstPaint: true }));
    expect(state).toMatchObject({ veil: true });
    expect(state).not.toHaveProperty("veilName");
  });

  it("draws an empty, idle page with no session in front", async () => {
    const f = make({ active: false });
    const state = stateOf(await viewHtml(f.deps));
    expect(state).toMatchObject({
      messages: [],
      streaming: false,
      compacting: false,
      pending: [],
      liveThinking: "",
      liveAnswer: "",
    });
    expect(state).not.toHaveProperty("liveTurn");
    expect(f.compacting).not.toHaveBeenCalled();
    expect(f.pending).not.toHaveBeenCalled();
  });

  it("an IDLE session is not streaming; one preparing a send is", async () => {
    const idle = make({ working: false });
    expect(stateOf(await viewHtml(idle.deps))).toMatchObject({ streaming: false });
    const preparing = make({ live: false });
    const state = stateOf(await viewHtml(preparing.deps));
    expect(state).toMatchObject({ streaming: true, liveThinking: "", liveAnswer: "" });
    expect(state).not.toHaveProperty("liveTurn");
  });
});
