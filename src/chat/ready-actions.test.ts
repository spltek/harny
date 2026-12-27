import { describe, it, expect, vi, beforeEach } from "vitest";

const debugLog = vi.fn();
vi.mock("../logger", () => ({ debugLog: (...args: unknown[]) => debugLog(...args) }));

import { ReadyActions } from "./ready-actions";

beforeEach(() => {
  debugLog.mockClear();
});

describe("ReadyActions", () => {
  it("runs nothing when nothing was waiting", () => {
    const ready = new ReadyActions();

    expect(() => ready.drain()).not.toThrow();
    expect(debugLog).not.toHaveBeenCalled();
  });

  it("runs what was waiting in the order it arrived, and only ONCE", () => {
    const ready = new ReadyActions();
    const calls: string[] = [];
    ready.add(() => calls.push("first"));
    ready.add(() => calls.push("second"));

    ready.drain();
    ready.drain();

    expect(calls).toEqual(["first", "second"]);
  });

  it("one throwing action does not take the ones behind it down — it is logged", () => {
    const ready = new ReadyActions();
    const calls: string[] = [];
    ready.add(() => calls.push("first"));
    ready.add(() => {
      throw new Error("boom");
    });
    ready.add(() => calls.push("third"));

    expect(() => ready.drain()).not.toThrow();
    expect(calls).toEqual(["first", "third"]);
    expect(debugLog).toHaveBeenCalledWith("deferred panel action failed", expect.any(Error));
  });

  it("an action added DURING the drain waits for the next one", () => {
    const ready = new ReadyActions();
    const calls: string[] = [];
    ready.add(() => {
      calls.push("outer");
      ready.add(() => calls.push("late"));
    });

    ready.drain();
    expect(calls).toEqual(["outer"]);

    ready.drain();
    expect(calls).toEqual(["outer", "late"]);
  });
});
