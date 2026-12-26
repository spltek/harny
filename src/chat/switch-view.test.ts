import { describe, expect, it, vi } from "vitest";
import { SwitchView, type SwitchTarget, type SwitchViewDeps } from "./switch-view";
import type { ConfigPayload } from "./config-payload";
import type { SessionRow } from "./session-list";
import type { SessionRuntime } from "./session-registry";

interface Fakes {
  view: SwitchView;
  post: ReturnType<typeof vi.fn>;
  target: ReturnType<typeof vi.fn>;
  active: ReturnType<typeof vi.fn>;
  config: ReturnType<typeof vi.fn>;
  configSeq: ReturnType<typeof vi.fn>;
  rows: ReturnType<typeof vi.fn>;
  dropped: ReturnType<typeof vi.fn>;
  panel: ReturnType<typeof vi.fn>;
  tab: ReturnType<typeof vi.fn>;
  log: ReturnType<typeof vi.fn>;
}

function make(over: { view?: boolean; active?: boolean; live?: boolean; working?: boolean } = {}): Fakes {
  const post = vi.fn();
  const target = vi.fn((): SwitchTarget | undefined => (over.view === false ? undefined : { postMessage: post }));
  const runtime = {
    sessionId: "s1",
    agent: { getMessages: () => [{ role: "user", content: "hi" }] },
    engine: {
      working: over.working ?? true,
      projection: () => (over.live === false ? undefined : { thinking: "hmm", answer: "42", toolCalls: [] }),
    },
  };
  const active = vi.fn((): SessionRuntime | undefined =>
    over.active === false ? undefined : (runtime as unknown as SessionRuntime),
  );
  const config = vi.fn(async () => ({ theme: "dark" }) as unknown as ConfigPayload);
  const configSeq = vi.fn(() => 7);
  const rows = vi.fn((): SessionRow[] => [{ id: "s1" } as SessionRow]);
  const dropped = vi.fn();
  const panel = vi.fn(() => ({ activeId: "s1", openIds: ["s1", "s2"], workingIds: ["s1"] }));
  const tab = vi.fn(() => ({ compacting: true, pending: [{ id: "p1", text: "queued" } as never] }));
  const log = vi.fn();
  const deps: SwitchViewDeps = {
    target,
    active,
    config,
    configSeq,
    list: () => ({ rows: rows(), dropped }),
    panel,
    tab,
    log,
  };
  return { view: new SwitchView(deps), post, target, active, config, configSeq, rows, dropped, panel, tab, log };
}

const sent = (f: Fakes) => f.post.mock.calls[0][0] as Record<string, unknown>;

describe("SwitchView.post", () => {
  it("posts nothing at all without a view", async () => {
    const f = make({ view: false });
    await f.view.post();
    expect(f.config).not.toHaveBeenCalled();
    expect(f.post).not.toHaveBeenCalled();
  });

  it("carries the active session, its live turn and the panel's tab facts", async () => {
    const f = make();
    await f.view.post();
    expect(sent(f)).toMatchObject({
      type: "switchView",
      activeId: "s1",
      openIds: ["s1", "s2"],
      workingIds: ["s1"],
      messages: [{ role: "user", content: "hi" }],
      config: { theme: "dark" },
      configSeq: 7,
      switchSeq: 1,
      streaming: true,
      compacting: true,
      pending: [{ id: "p1", text: "queued" }],
      liveThinking: "hmm",
      liveAnswer: "42",
      liveTurn: { thinking: "hmm", answer: "42", toolCalls: [] },
    });
  });

  it("sends the rows and drops the pending dates by default, and keeps the page's list when told to", async () => {
    const full = make();
    await full.view.post();
    expect(sent(full)).toHaveProperty("sessions", [{ id: "s1" }]);
    expect(full.rows).toHaveBeenCalledTimes(1);
    expect(full.dropped).toHaveBeenCalledTimes(1);

    const plain = make();
    await plain.view.post(false);
    expect(sent(plain)).toHaveProperty("sessions", undefined);
    expect(plain.rows).not.toHaveBeenCalled();
    expect(plain.dropped).not.toHaveBeenCalled();
  });

  it("posts an empty turn when there is no session in front", async () => {
    const f = make({ active: false });
    await f.view.post();
    expect(sent(f)).toMatchObject({
      messages: [],
      streaming: false,
      compacting: false,
      pending: [],
      liveThinking: "",
      liveAnswer: "",
    });
    expect(sent(f)).not.toHaveProperty("liveTurn");
    expect(f.tab).not.toHaveBeenCalled();
  });

  it("a session that is only PREPARING a send is still busy, without a live turn", async () => {
    const f = make({ live: false });
    await f.view.post();
    expect(sent(f)).toMatchObject({ streaming: true, liveThinking: "", liveAnswer: "" });
    expect(sent(f)).not.toHaveProperty("liveTurn");
  });

  it("an IDLE session with a live turn is not streaming", async () => {
    const f = make({ working: false });
    await f.view.post();
    expect(sent(f)).toMatchObject({ streaming: false, liveThinking: "hmm", liveAnswer: "42" });
    expect(sent(f)).toHaveProperty("liveTurn");
  });

  it("numbers the switches and drops the one that lost the race", async () => {
    const f = make();
    let release: (() => void) | undefined;
    f.config.mockImplementationOnce(
      () =>
        new Promise<ConfigPayload>((resolve) => {
          release = () => resolve({ theme: "first" } as unknown as ConfigPayload);
        }),
    );
    const first = f.view.post();
    const second = f.view.post();
    await second;
    release!();
    await first;
    expect(f.post).toHaveBeenCalledTimes(1);
    expect(sent(f)).toMatchObject({ config: { theme: "dark" }, switchSeq: 2 });
  });

  it("logs a failed post instead of throwing", async () => {
    const f = make();
    f.config.mockRejectedValueOnce(new Error("no config"));
    await f.view.post();
    expect(f.log).toHaveBeenCalledWith("postSwitchView failed", new Error("no config"));
    expect(f.post).not.toHaveBeenCalled();
  });
});
