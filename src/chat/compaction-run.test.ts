import { describe, expect, it, vi } from "vitest";
import type { SessionRuntime } from "./session-registry";
import { CompactionRuns, type CompactionRunDeps } from "./compaction-run";

interface Fakes {
  runs: CompactionRuns;
  deps: {
    perform: ReturnType<typeof vi.fn>;
    isActive: ReturnType<typeof vi.fn>;
    post: ReturnType<typeof vi.fn>;
    refreshTranscript: ReturnType<typeof vi.fn>;
    configPush: ReturnType<typeof vi.fn>;
    resume: ReturnType<typeof vi.fn>;
    log: ReturnType<typeof vi.fn>;
  };
  rt: {
    sessionId: string;
    engine: { beginCompaction: ReturnType<typeof vi.fn>; endCompaction: ReturnType<typeof vi.fn> };
    agent: { streaming: boolean };
  };
}

function make(over: { active?: boolean; streaming?: boolean; perform?: () => Promise<boolean> } = {}): Fakes {
  const deps = {
    perform: vi.fn(over.perform ?? (async () => true)),
    isActive: vi.fn(() => over.active ?? true),
    post: vi.fn(),
    refreshTranscript: vi.fn(),
    configPush: vi.fn(),
    resume: vi.fn(async () => undefined),
    log: vi.fn(),
  };
  const rt = {
    sessionId: "s1",
    engine: { beginCompaction: vi.fn(), endCompaction: vi.fn() },
    agent: { streaming: over.streaming ?? false },
  };
  const runs = new CompactionRuns(deps as unknown as CompactionRunDeps);
  return { runs, deps, rt };
}

const asRt = (f: Fakes | { rt: Fakes["rt"] }) => f.rt as unknown as SessionRuntime;

describe("CompactionRuns.run", () => {
  it("marks the engine compacting for the whole call and unmarks it after", async () => {
    let sawDuring = false;
    const f = make({
      perform: async () => {
        sawDuring =
          f.rt.engine.beginCompaction.mock.calls.length === 1 && f.rt.engine.endCompaction.mock.calls.length === 0;
        return true;
      },
    });
    await f.runs.run(asRt(f));
    expect(sawDuring).toBe(true);
    expect(f.rt.engine.endCompaction).toHaveBeenCalledTimes(1);
  });

  it("announces the start and the working status to the panel on screen", async () => {
    const f = make();
    await f.runs.run(asRt(f));
    expect(f.deps.post).toHaveBeenNthCalledWith(1, { type: "compactStart", sessionId: "s1" });
    expect(f.deps.post).toHaveBeenNthCalledWith(2, { type: "status", active: true, message: "Compacting…" });
  });

  it("paints NOTHING for a session that is not on screen — but still compacts it", async () => {
    const f = make({ active: false });
    await f.runs.run(asRt(f));
    expect(f.deps.post).not.toHaveBeenCalled();
    expect(f.deps.refreshTranscript).not.toHaveBeenCalled();
    expect(f.deps.configPush).not.toHaveBeenCalled();
    expect(f.deps.perform).toHaveBeenCalledTimes(1);
    expect(f.rt.engine.endCompaction).toHaveBeenCalledTimes(1);
    expect(f.deps.resume).toHaveBeenCalledWith(f.rt);
  });

  it("re-reads who is on screen AFTER the await: a tab switch mid-summary paints nothing", async () => {
    const f = make();
    let active = true;
    f.deps.isActive.mockImplementation(() => active);
    f.deps.perform.mockImplementation(async () => {
      active = false; // the user switched away while the model was answering
      return true;
    });
    await f.runs.run(asRt(f));
    expect(f.deps.post).toHaveBeenCalledWith({ type: "compactStart", sessionId: "s1" });
    expect(f.deps.post).not.toHaveBeenCalledWith(expect.objectContaining({ type: "compactDone" }));
    expect(f.deps.refreshTranscript).not.toHaveBeenCalled();
    expect(f.deps.configPush).not.toHaveBeenCalled();
  });

  it("paints the done bubble with the outcome the compaction reported", async () => {
    const f = make({ perform: async () => false });
    await f.runs.run(asRt(f));
    expect(f.deps.post).toHaveBeenCalledWith({ type: "compactDone", ok: false, sessionId: "s1" });
    expect(f.deps.refreshTranscript).toHaveBeenCalledWith(f.rt);
  });

  it("reports a success too", async () => {
    const f = make({ perform: async () => true });
    await f.runs.run(asRt(f));
    expect(f.deps.post).toHaveBeenCalledWith({ type: "compactDone", ok: true, sessionId: "s1" });
  });

  it("clears the working status only when nothing is streaming", async () => {
    const quiet = make();
    await quiet.runs.run(asRt(quiet));
    expect(quiet.deps.post).toHaveBeenCalledWith({ type: "status", active: false });

    const running = make({ streaming: true });
    await running.runs.run(asRt(running));
    expect(running.deps.post).not.toHaveBeenCalledWith({ type: "status", active: false });
  });

  it("pushes the config AFTER the repaint, so the numbers match the new history", async () => {
    const f = make();
    await f.runs.run(asRt(f));
    const order = f.deps.post.mock.invocationCallOrder;
    expect(f.deps.configPush.mock.invocationCallOrder[0]).toBeGreaterThan(order.at(-1)!);
    expect(f.deps.resume.mock.invocationCallOrder[0]).toBeGreaterThan(f.deps.configPush.mock.invocationCallOrder[0]);
  });

  it("forwards a signal that is ALREADY aborted into the run's own controller", async () => {
    const f = make();
    const caller = new AbortController();
    caller.abort();
    let abortedInPerform: boolean | undefined;
    f.deps.perform.mockImplementation(async (_rt: SessionRuntime, signal: AbortSignal) => {
      abortedInPerform = signal.aborted;
      return false;
    });
    await f.runs.run(asRt(f), caller.signal);
    expect(abortedInPerform).toBe(true);
  });

  it("leaves its own controller OPEN when the caller's signal is not aborted", async () => {
    const f = make();
    let abortedInPerform: boolean | undefined;
    f.deps.perform.mockImplementation(async (_rt: SessionRuntime, signal: AbortSignal) => {
      abortedInPerform = signal.aborted;
      return true;
    });
    await f.runs.run(asRt(f), new AbortController().signal);
    expect(abortedInPerform).toBe(false);
  });

  it("subscribes to the caller's signal ONCE, so a fired forwarder is dropped", async () => {
    const f = make();
    const added: { type: string; opts: unknown }[] = [];
    const fake = {
      aborted: false,
      addEventListener: (type: string, _fn: unknown, opts: unknown) => added.push({ type, opts }),
    };
    await f.runs.run(asRt(f), fake as unknown as AbortSignal);
    expect(added).toEqual([{ type: "abort", opts: { once: true } }]);
  });

  it("forwards a signal aborted WHILE the summary runs", async () => {
    const f = make();
    const caller = new AbortController();
    let abortedInPerform: boolean | undefined;
    f.deps.perform.mockImplementation(async (_rt: SessionRuntime, signal: AbortSignal) => {
      caller.abort();
      await new Promise((r) => setTimeout(r, 0));
      abortedInPerform = signal.aborted;
      return false;
    });
    await f.runs.run(asRt(f), caller.signal);
    expect(abortedInPerform).toBe(true);
  });

  it("stops the summary itself when the Stop button cancels it", async () => {
    const f = make();
    let abortedInPerform: boolean | undefined;
    f.deps.perform.mockImplementation(async (_rt: SessionRuntime, signal: AbortSignal) => {
      f.runs.cancel("s1");
      await new Promise((r) => setTimeout(r, 0));
      abortedInPerform = signal.aborted;
      return false;
    });
    await f.runs.run(asRt(f));
    expect(abortedInPerform).toBe(true);
  });

  it("logs a failed compaction (a Stop is NOT a failure)", async () => {
    const f = make({
      perform: async () => {
        throw new Error("disk is full");
      },
    });
    await f.runs.run(asRt(f));
    expect(f.deps.log).toHaveBeenCalledWith("compaction failed; nothing was rewritten:", "disk is full");
    expect(f.deps.post).toHaveBeenCalledWith({ type: "compactDone", ok: false, sessionId: "s1" });
    expect(f.deps.refreshTranscript).toHaveBeenCalled();
  });

  it("stringifies a thrown value that is not an Error", async () => {
    const f = make({
      perform: async () => {
        throw "boom";
      },
    });
    await f.runs.run(asRt(f));
    expect(f.deps.log).toHaveBeenCalledWith("compaction failed; nothing was rewritten:", "boom");
  });

  it("keeps quiet when the write failed BECAUSE the user stopped it", async () => {
    const f = make();
    const caller = new AbortController();
    f.deps.perform.mockImplementation(async () => {
      caller.abort();
      await new Promise((r) => setTimeout(r, 0));
      throw new Error("aborted");
    });
    await f.runs.run(asRt(f), caller.signal);
    expect(f.deps.log).not.toHaveBeenCalled();
  });

  it("releases its handle even when the write failed", async () => {
    const f = make({
      perform: async () => {
        throw new Error("nope");
      },
    });
    await f.runs.run(asRt(f));
    expect(f.runs.cancel("s1")).toBe(false);
  });
});

describe("CompactionRuns.cancel", () => {
  it("says NO when nothing runs for that session", () => {
    const f = make();
    expect(f.runs.cancel("s1")).toBe(false);
    expect(f.runs.cancel("other")).toBe(false);
  });

  it("aborts the controller of the session that runs", async () => {
    const f = make();
    let aborted: boolean | undefined;
    f.deps.perform.mockImplementation(async (_rt: SessionRuntime, signal: AbortSignal) => {
      expect(f.runs.cancel("other")).toBe(false); // another session's Stop does not reach this one
      expect(f.runs.cancel("s1")).toBe(true);
      await new Promise((r) => setTimeout(r, 0));
      aborted = signal.aborted;
      return false;
    });
    await f.runs.run(asRt(f));
    expect(aborted).toBe(true);
  });
});
