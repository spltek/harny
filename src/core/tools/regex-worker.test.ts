import { describe, it, expect } from "vitest";
import { matchAll, RegexTimeoutError } from "./regex-worker";

describe("regex worker (anti-ReDoS)", () => {
  it("returns per-item hits for a normal pattern", async () => {
    const res = await matchAll(
      "foo",
      "i",
      "lines",
      [
        { path: "a", text: "x\nFOO\n" },
        { path: "b", text: "nothing\n" },
      ],
      1000,
    );
    expect(res.error).toBeUndefined();
    expect(res.results?.[0]?.hit).toEqual([1]);
    expect(res.results?.[1]?.hit).toEqual([]);
  });

  it("supports first mode (returns the match index)", async () => {
    const res = await matchAll("foo\\nbar", "s", "first", [{ path: "a", text: "x\nfoo\nbar\n" }], 1000);
    expect(res.results?.[0]?.at).toBe(2);
  });

  it("returns EVERY match start in spans mode (a run has no lines to index)", async () => {
    const res = await matchAll("ab", "", "spans", [{ path: "0", text: "abXXabab" }], 1000);
    expect(res.results?.[0]?.spans).toEqual([0, 4, 6]);
    expect(res.results?.[0]?.capped).toBe(false);
  });

  it("stops at its per-item span cap, and SAYS the count is a lower bound", async () => {
    // 1 500 matches in one item: the caller prints "at least" only because `capped` came back true.
    // Without the flag the answer would be a precise, wrong 1 000.
    const res = await matchAll("ab", "", "spans", [{ path: "0", text: "ab".repeat(1500) }], 1000);
    expect(res.results?.[0]?.spans).toHaveLength(1000);
    expect(res.results?.[0]?.capped).toBe(true);
  });

  it("does not spin on a zero-length pattern in spans mode", async () => {
    // `a*` matches the empty string at every index: without `lastIndex++` the loop never ends, and a
    // hang in the worker is reported as a ReDoS timeout — a misleading error for a valid pattern.
    const res = await matchAll("a*", "", "spans", [{ path: "0", text: "bab" }], 1000);
    expect(res.error).toBeUndefined();
    // Including the empty match at the very end: the point is that the loop TERMINATES, not the count.
    expect(res.results?.[0]?.spans).toEqual([0, 1, 2, 3]);
  });

  it("surfaces an invalid regex as an error (never throws)", async () => {
    const res = await matchAll("(", "", "lines", [{ path: "a", text: "x" }], 1000);
    expect(res.error).toBeTruthy();
  });

  it("does NOT hang on a catastrophic pattern (times out or errors)", async () => {
    const evil = "a".repeat(120) + "!";
    let outcome: "timeout" | "error" | "resolved";
    try {
      const res = await matchAll("(a+)+$", "", "lines", [{ path: "x", text: evil }], 400);
      outcome = res.error ? "error" : "resolved";
    } catch (e) {
      outcome = e instanceof RegexTimeoutError ? "timeout" : "resolved";
    }
    // Either the worker is killed (timeout) or the engine itself bails (error); NEVER a bogus
    // "resolved" result. No wall-clock bound on top: if the worker stopped answering, the 400 ms
    // timer rejects; if even that failed to fire, Vitest's own `testTimeout` fails the test. An
    // `elapsed < N` assertion adds no coverage, only flakiness under a loaded machine.
    expect(outcome === "timeout" || outcome === "error").toBe(true);
  });

  it("recovers after a timeout (worker is recreated)", async () => {
    // Previous test killed the worker; a normal call must still work.
    const res = await matchAll("bar", "", "lines", [{ path: "a", text: "foo\nbar\n" }], 1000);
    expect(res.results?.[0]?.hit).toEqual([1]);
  });
});
