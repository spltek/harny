import { describe, it, expect, vi, afterEach } from "vitest";
import { TokenMetricFlush, CONTEXT_TOKENS_FLUSH_MS } from "./token-metric-flush";

/**
 * The metric is written coalesced, never dropped: a burst of usage reports costs ONE transaction
 * after the debounce, and a run end / tab close / dispose writes the last value immediately (the
 * runtime it is read from is gone right after).
 */

interface Harness {
  flush: TokenMetricFlush;
  runtimes: Map<string, { contextTokens?: number }>;
  save: ReturnType<typeof vi.fn>;
  log: ReturnType<typeof vi.fn>;
}

function harness(): Harness {
  const runtimes = new Map<string, { contextTokens?: number }>([
    ["a", { contextTokens: 1_000 }],
    ["b", { contextTokens: 2_000 }],
  ]);
  const save = vi.fn();
  const log = vi.fn();
  const flush = new TokenMetricFlush({
    runtime: (id) => runtimes.get(id),
    save,
    log,
  });
  return { flush, runtimes, save, log };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("TokenMetricFlush", () => {
  it("writes nothing on note: the metric waits for the debounce", () => {
    vi.useFakeTimers();
    const h = harness();
    h.flush.note("a");
    expect(h.save).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
  });

  it("writes the last value of every noted session when the debounce fires", () => {
    vi.useFakeTimers();
    const h = harness();
    h.flush.note("a");
    h.runtimes.get("a")!.contextTokens = 1_500;
    h.flush.note("b");
    vi.advanceTimersByTime(CONTEXT_TOKENS_FLUSH_MS);
    expect(h.save.mock.calls).toEqual([
      ["a", 1_500],
      ["b", 2_000],
    ]);
  });

  it("keeps ONE timer for a burst: ten usage reports do not arm ten writes", () => {
    vi.useFakeTimers();
    const h = harness();
    h.flush.note("a");
    h.flush.note("a");
    h.flush.note("b");
    h.flush.note("a");
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(CONTEXT_TOKENS_FLUSH_MS);
    expect(h.save).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not wait for the debounce when flushed: the run end writes NOW", () => {
    vi.useFakeTimers();
    const h = harness();
    h.flush.note("a");
    h.flush.flush();
    expect(h.save.mock.calls).toEqual([["a", 1_000]]);
    // ... and the timer it had armed is gone: no second write later.
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(CONTEXT_TOKENS_FLUSH_MS * 10);
    expect(h.save).toHaveBeenCalledTimes(1);
  });

  it("flushes a session with no write yet, then a later note starts a new window", () => {
    vi.useFakeTimers();
    const h = harness();
    h.flush.flush();
    expect(h.save).not.toHaveBeenCalled();
    h.flush.note("b");
    vi.advanceTimersByTime(CONTEXT_TOKENS_FLUSH_MS);
    expect(h.save.mock.calls).toEqual([["b", 2_000]]);
  });

  it("does not require the timer handle to carry unref (a browser-shaped timer)", () => {
    const h = harness();
    // A plain numeric handle, as a host that is not Node hands back.
    vi.spyOn(globalThis, "setTimeout").mockReturnValue(1 as unknown as ReturnType<typeof setTimeout>);
    expect(() => h.flush.note("a")).not.toThrow();
  });

  it("writes nothing twice: a flushed session is no longer pending", () => {
    vi.useFakeTimers();
    const h = harness();
    h.flush.note("a");
    h.flush.flush();
    h.flush.flush();
    expect(h.save).toHaveBeenCalledTimes(1);
  });

  it("skips a session that is gone, or whose runtime carries no number yet", () => {
    vi.useFakeTimers();
    const h = harness();
    h.runtimes.set("c", {});
    h.flush.note("nobody");
    h.flush.note("c");
    h.flush.note("a");
    h.flush.flush();
    expect(h.save.mock.calls).toEqual([["a", 1_000]]);
    expect(h.log).not.toHaveBeenCalled();
  });

  it("keeps writing the other sessions when one write throws, and logs it", () => {
    vi.useFakeTimers();
    const h = harness();
    const boom = new Error("database is locked");
    h.save.mockImplementation((id: string) => {
      if (id === "a") throw boom;
    });
    h.flush.note("a");
    h.flush.note("b");
    h.flush.flush();
    expect(h.save).toHaveBeenCalledTimes(2);
    expect(h.log).toHaveBeenCalledWith("could not persist the token metric:", boom);
  });
});
