import { describe, expect, it, vi } from "vitest";
import type { ContextOverFacts } from "./context-over-notes";
import { compactAfterRun, compactBeforeRun, type AutoCompactDeps } from "./auto-compact";
import type { SessionRuntime } from "./session-registry";

const RT = { sessionId: "s1" } as unknown as SessionRuntime;

/** Facts that are comfortably inside the window: usable = 100 - 10 = 90, used = 5. */
const ROOMY: ContextOverFacts = { used: 5, window: 100, reserve: 10, usable: 90 };
/** Facts past what the context can read: used 95 > usable 90. */
const FULL: ContextOverFacts = { used: 95, window: 100, reserve: 10, usable: 90 };

interface Fakes {
  deps: AutoCompactDeps;
  needed: ReturnType<typeof vi.fn>;
  running: ReturnType<typeof vi.fn>;
  compact: ReturnType<typeof vi.fn>;
  facts: ReturnType<typeof vi.fn>;
  deny: ReturnType<typeof vi.fn>;
  log: ReturnType<typeof vi.fn>;
}

function make(
  over: {
    needed?: boolean;
    running?: boolean;
    facts?: ContextOverFacts | undefined;
    compact?: () => Promise<void>;
  } = {},
): Fakes {
  const needed = vi.fn(() => over.needed ?? true);
  const running = vi.fn(() => over.running ?? false);
  const compact = vi.fn(over.compact ?? (async () => undefined));
  const facts = vi.fn(() => ("facts" in over ? over.facts : ROOMY));
  const deny = vi.fn();
  const log = vi.fn();
  return { deps: { needed, running, compact, facts, deny, log }, needed, running, compact, facts, deny, log };
}

describe("compactBeforeRun", () => {
  it("compacts BEFORE the turn when the fill says so, and lets the request out", async () => {
    const f = make();
    expect(await compactBeforeRun(f.deps, RT)).toBe(true);
    expect(f.compact).toHaveBeenCalledWith(RT);
    expect(f.deny).not.toHaveBeenCalled();
  });

  it("asks about the fill FIRST and only then about a summary already running", async () => {
    const f = make();
    await compactBeforeRun(f.deps, RT);
    expect(f.needed.mock.invocationCallOrder[0]).toBeLessThan(f.running.mock.invocationCallOrder[0]);
    expect(f.running).toHaveBeenCalledWith("s1");
  });

  it("skips the compaction when the session is already summarizing one", async () => {
    const f = make({ running: true });
    expect(await compactBeforeRun(f.deps, RT)).toBe(true);
    expect(f.compact).not.toHaveBeenCalled();
  });

  it("does not compact when the threshold is not crossed — but still guards the turn", async () => {
    const f = make({ needed: false, facts: FULL });
    expect(await compactBeforeRun(f.deps, RT)).toBe(false);
    expect(f.compact).not.toHaveBeenCalled();
    expect(f.facts).toHaveBeenCalledWith(RT);
  });

  it("logs a failed summarizer and STILL lets the request go out", async () => {
    const f = make({
      compact: async () => {
        throw new Error("network down");
      },
    });
    expect(await compactBeforeRun(f.deps, RT)).toBe(true);
    expect(f.log).toHaveBeenCalledWith("auto-compaction failed; continuing with the request:", "network down");
  });

  it("logs the thrown VALUE when it is not an Error, and when the Error carries no message", async () => {
    const thrown = make({
      compact: async () => {
        throw "boom";
      },
    });
    await compactBeforeRun(thrown.deps, RT);
    expect(thrown.log).toHaveBeenCalledWith("auto-compaction failed; continuing with the request:", "boom");

    const empty = make({
      compact: async () => {
        throw new Error("");
      },
    });
    await compactBeforeRun(empty.deps, RT);
    expect(empty.log).toHaveBeenCalledWith("auto-compaction failed; continuing with the request:", "Error");
  });

  it("refuses the turn when the window STILL cannot hold the request, naming the numbers", async () => {
    const f = make({ needed: false, facts: FULL });
    expect(await compactBeforeRun(f.deps, RT)).toBe(false);
    expect(f.deny).toHaveBeenCalledTimes(1);
    expect(f.deny.mock.calls[0][0]).toContain("95");
    expect(f.deny.mock.calls[0][0]).toContain("90");
  });

  it("cannot judge a session whose usage was never recorded, so it lets the turn out", async () => {
    const f = make({ needed: false, facts: undefined });
    expect(await compactBeforeRun(f.deps, RT)).toBe(true);
    expect(f.deny).not.toHaveBeenCalled();
  });

  it("compacts AND then refuses when the summary was not enough", async () => {
    const f = make({ facts: FULL });
    expect(await compactBeforeRun(f.deps, RT)).toBe(false);
    expect(f.compact).toHaveBeenCalledTimes(1);
    expect(f.deny).toHaveBeenCalledTimes(1);
  });
});

describe("compactAfterRun", () => {
  it("evaluates the fill right after a final answer and compacts", async () => {
    const f = make();
    await compactAfterRun(f.deps, RT);
    expect(f.compact).toHaveBeenCalledWith(RT);
  });

  it("does nothing when the threshold is not crossed", async () => {
    const f = make({ needed: false });
    await compactAfterRun(f.deps, RT);
    expect(f.compact).not.toHaveBeenCalled();
  });

  it("does nothing while the session is already summarizing", async () => {
    const f = make({ running: true });
    await compactAfterRun(f.deps, RT);
    expect(f.compact).not.toHaveBeenCalled();
  });

  it("never refuses a turn (there is no turn left to refuse) and swallows the failure", async () => {
    const f = make({
      facts: FULL,
      compact: async () => {
        throw new Error("network down");
      },
    });
    await compactAfterRun(f.deps, RT);
    expect(f.deny).not.toHaveBeenCalled();
    expect(f.log).toHaveBeenCalledWith("post-response auto-compaction failed:", "network down");
  });

  it("logs the thrown VALUE when it is not an Error, and when the Error carries no message", async () => {
    const thrown = make({
      compact: async () => {
        throw "boom";
      },
    });
    await compactAfterRun(thrown.deps, RT);
    expect(thrown.log).toHaveBeenCalledWith("post-response auto-compaction failed:", "boom");

    const empty = make({
      compact: async () => {
        throw new Error("");
      },
    });
    await compactAfterRun(empty.deps, RT);
    expect(empty.log).toHaveBeenCalledWith("post-response auto-compaction failed:", "Error");
  });
});
