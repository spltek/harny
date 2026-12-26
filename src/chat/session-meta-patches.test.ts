import { describe, it, expect, vi, afterEach, type Mock } from "vitest";
import { SESSION_META_CEILING_MS, SessionMetaPatches, type SessionMetaPatch } from "./session-meta-patches";

/**
 * The pair: `note()` accumulates a row's newest dates, `flush()` sends them at the turn's end, the
 * ceiling sends whatever is left after a minute, and `drop()` throws the queue away when a FULL
 * list is about to carry the same dates anyway.
 */

/** A page as the queue sees it: one method, and the messages it was handed. */
function page(): { target: { postMessage: Mock<(message: unknown) => void> } } {
  return { target: { postMessage: vi.fn<(message: unknown) => void>() } };
}

function patch(id: string, updatedAt: number): SessionMetaPatch {
  return { id, createdAt: 1_000, updatedAt };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("SessionMetaPatches", () => {
  it("accumulates without posting: nothing crosses the webview before the turn ends", () => {
    vi.useFakeTimers();
    const p = page();
    const patches = new SessionMetaPatches({ target: () => p.target });
    patches.note(patch("a", 10));
    patches.note(patch("a", 20));
    expect(p.target.postMessage).not.toHaveBeenCalled();
  });

  it("sends ONE sessionMeta message on flush, carrying every row and its newest date", () => {
    vi.useFakeTimers();
    const p = page();
    const patches = new SessionMetaPatches({ target: () => p.target });
    patches.note(patch("a", 10));
    patches.note(patch("a", 20));
    patches.note(patch("b", 30));
    patches.flush();
    expect(p.target.postMessage).toHaveBeenCalledTimes(1);
    expect(p.target.postMessage).toHaveBeenCalledWith({
      type: "sessionMeta",
      meta: [patch("a", 20), patch("b", 30)],
    });
  });

  it("is empty after a flush: a second flush posts nothing", () => {
    vi.useFakeTimers();
    const p = page();
    const patches = new SessionMetaPatches({ target: () => p.target });
    patches.note(patch("a", 10));
    patches.flush();
    patches.flush();
    expect(p.target.postMessage).toHaveBeenCalledTimes(1);
  });

  it("posts nothing when there is nothing pending", () => {
    const p = page();
    const patches = new SessionMetaPatches({ target: () => p.target });
    patches.flush();
    expect(p.target.postMessage).not.toHaveBeenCalled();
  });

  it("publishes on its own at the ceiling — and not one millisecond before it", () => {
    vi.useFakeTimers();
    const p = page();
    const patches = new SessionMetaPatches({ target: () => p.target });
    patches.note(patch("a", 10));
    vi.advanceTimersByTime(SESSION_META_CEILING_MS - 1);
    expect(p.target.postMessage).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(p.target.postMessage).toHaveBeenCalledWith({ type: "sessionMeta", meta: [patch("a", 10)] });
  });

  it("arms the ceiling ONCE for a burst, and it carries the whole burst", () => {
    vi.useFakeTimers();
    const p = page();
    const patches = new SessionMetaPatches({ target: () => p.target });
    patches.note(patch("a", 10));
    vi.advanceTimersByTime(SESSION_META_CEILING_MS - 10);
    patches.note(patch("b", 20));
    vi.advanceTimersByTime(10);
    expect(p.target.postMessage).toHaveBeenCalledTimes(1);
    expect(p.target.postMessage).toHaveBeenCalledWith({ type: "sessionMeta", meta: [patch("a", 10), patch("b", 20)] });
  });

  it("a flush disarms the ceiling: the patch is not sent a second time when it would have fired", () => {
    vi.useFakeTimers();
    const p = page();
    const patches = new SessionMetaPatches({ target: () => p.target });
    patches.note(patch("a", 10));
    patches.flush();
    vi.advanceTimersByTime(SESSION_META_CEILING_MS * 2);
    expect(p.target.postMessage).toHaveBeenCalledTimes(1);
  });

  it("drop() discards the pending patches and the ceiling with them", () => {
    vi.useFakeTimers();
    const p = page();
    const patches = new SessionMetaPatches({ target: () => p.target });
    patches.note(patch("a", 10));
    patches.drop();
    vi.advanceTimersByTime(SESSION_META_CEILING_MS * 2);
    expect(p.target.postMessage).not.toHaveBeenCalled();
    // …and the queue is empty: a later flush has nothing to say about the dropped row.
    patches.flush();
    expect(p.target.postMessage).not.toHaveBeenCalled();
    // The next note starts a fresh ceiling.
    patches.note(patch("b", 20));
    vi.advanceTimersByTime(SESSION_META_CEILING_MS);
    expect(p.target.postMessage).toHaveBeenCalledWith({ type: "sessionMeta", meta: [patch("b", 20)] });
  });

  it("arms ONE timer for a burst, not one per write", () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const p = page();
    const patches = new SessionMetaPatches({ target: () => p.target });
    patches.note(patch("a", 10));
    patches.note(patch("a", 20));
    patches.note(patch("b", 30));
    expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
  });

  it("a flush leaves no ceiling behind", () => {
    vi.useFakeTimers();
    const p = page();
    const patches = new SessionMetaPatches({ target: () => p.target });
    patches.note(patch("a", 10));
    expect(vi.getTimerCount()).toBe(1);
    patches.flush();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a drop leaves no ceiling behind", () => {
    vi.useFakeTimers();
    const p = page();
    const patches = new SessionMetaPatches({ target: () => p.target });
    patches.note(patch("a", 10));
    patches.drop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not clear a timer that was never armed", () => {
    const clearSpy = vi.spyOn(globalThis, "clearTimeout");
    const patches = new SessionMetaPatches({ target: () => page().target });
    patches.flush();
    patches.drop();
    expect(clearSpy).not.toHaveBeenCalled();
  });

  it("drops the patches when there is no page on screen, without throwing", () => {
    vi.useFakeTimers();
    let view: { postMessage: Mock<(message: unknown) => void> } | undefined;
    const patches = new SessionMetaPatches({ target: () => view });
    patches.note(patch("a", 10));
    expect(() => patches.flush()).not.toThrow();
    // The queue was emptied, so the row is NOT replayed to a page that shows up later.
    view = { postMessage: vi.fn<(message: unknown) => void>() };
    patches.flush();
    expect(view.postMessage).not.toHaveBeenCalled();
  });

  it("reads the target when the patch leaves, not when it is queued", () => {
    vi.useFakeTimers();
    let view: { postMessage: Mock<(message: unknown) => void> } | undefined;
    const patches = new SessionMetaPatches({ target: () => view });
    patches.note(patch("a", 10));
    view = { postMessage: vi.fn<(message: unknown) => void>() };
    patches.flush();
    expect(view.postMessage).toHaveBeenCalledWith({ type: "sessionMeta", meta: [patch("a", 10)] });
  });

  it("survives a timer handle that has no unref (a plain host setTimeout)", () => {
    const spy = vi.spyOn(globalThis, "setTimeout").mockReturnValue(1 as unknown as ReturnType<typeof setTimeout>);
    const p = page();
    const patches = new SessionMetaPatches({ target: () => p.target });
    expect(() => patches.note(patch("a", 10))).not.toThrow();
    spy.mockRestore();
  });

  it("never keeps the host alive: it unrefs the ceiling timer", () => {
    const unref = vi.fn();
    const spy = vi
      .spyOn(globalThis, "setTimeout")
      .mockReturnValue({ unref } as unknown as ReturnType<typeof setTimeout>);
    const p = page();
    const patches = new SessionMetaPatches({ target: () => p.target });
    patches.note(patch("a", 10));
    expect(unref).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });
});
