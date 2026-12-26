import { describe, it, expect, vi, afterEach } from "vitest";
import { ConfigPush, CONFIG_COALESCE_MS } from "./config-push";

/**
 * The `config` channel of the panel: ONE monotonic id shared by every payload the webview
 * may see, and ONE coalescing timer for the background pushes. Building a config awaits,
 * so an older build can resolve after a newer one — it must be dropped, not posted.
 */

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

interface Harness {
  push: ConfigPush;
  build: ReturnType<typeof vi.fn>;
  post: ReturnType<typeof vi.fn>;
  log: ReturnType<typeof vi.fn>;
}

function harness(payload: unknown = { model: "m1" }): Harness {
  const build = vi.fn(async (): Promise<unknown> => payload);
  const post = vi.fn();
  const log = vi.fn();
  const push = new ConfigPush({ build, post, log });
  return { push, build, post, log };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("ConfigPush", () => {
  it("posts the built config stamped with the id it was built for", async () => {
    const payload = { model: "m1" };
    const h = harness(payload);
    await h.push.now();
    expect(h.build).toHaveBeenCalledTimes(1);
    expect(h.post.mock.calls).toEqual([[payload, 1]]);
  });

  it("every payload the webview can see comes from ONE counter", async () => {
    const h = harness();
    expect(h.push.nextSeq()).toBe(1);
    await h.push.now();
    expect(h.push.nextSeq()).toBe(3);
    await h.push.now();
    expect(h.post.mock.calls.map(([, seq]) => seq)).toEqual([2, 4]);
  });

  it("drops an OLDER build that resolves after a newer one: only the fresh config is posted", async () => {
    const older = deferred<unknown>();
    const newer = deferred<unknown>();
    const build = vi.fn(() => (build.mock.calls.length === 1 ? older.promise : newer.promise));
    const post = vi.fn();
    const push = new ConfigPush({ build, post, log: vi.fn() });
    const first = push.now();
    const second = push.now();
    newer.resolve({ v: 2 });
    await second;
    older.resolve({ v: 1 });
    await first;
    expect(post.mock.calls).toEqual([[{ v: 2 }, 2]]);
  });

  it("drops a push still in flight when another payload (a switchView) takes the next id", async () => {
    const d = deferred<unknown>();
    const post = vi.fn();
    const push = new ConfigPush({ build: () => d.promise, post, log: vi.fn() });
    const pending = push.now();
    expect(push.nextSeq()).toBe(2);
    d.resolve({ v: 1 });
    await pending;
    expect(post).not.toHaveBeenCalled();
  });

  it("a failing build is logged, not thrown, and posts nothing", async () => {
    const boom = new Error("no session");
    const build = vi.fn(async (): Promise<unknown> => {
      throw boom;
    });
    const post = vi.fn();
    const log = vi.fn();
    const push = new ConfigPush({ build, post, log });
    await expect(push.now()).resolves.toBeUndefined();
    expect(post).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith("pushConfig failed", boom);
  });

  it("a failing post is logged too: the caller of a fire-and-forget push sees no rejection", async () => {
    const boom = new Error("webview is gone");
    const post = vi.fn(() => {
      throw boom;
    });
    const log = vi.fn();
    const push = new ConfigPush({ build: async () => ({ model: "m1" }), post, log });
    await expect(push.now()).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith("pushConfig failed", boom);
  });

  it("coalesces a burst of background calls into ONE build + ONE post after the window", async () => {
    vi.useFakeTimers();
    const h = harness();
    h.push.soon();
    h.push.soon();
    h.push.soon();
    expect(vi.getTimerCount()).toBe(1);
    expect(h.build).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(CONFIG_COALESCE_MS - 1);
    expect(h.build).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.build).toHaveBeenCalledTimes(1);
    expect(h.post.mock.calls).toEqual([[{ model: "m1" }, 1]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a later burst arms a NEW window and posts again", async () => {
    vi.useFakeTimers();
    const h = harness();
    h.push.soon();
    await vi.advanceTimersByTimeAsync(CONFIG_COALESCE_MS);
    h.push.soon();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(CONFIG_COALESCE_MS);
    expect(h.post.mock.calls.map(([, seq]) => seq)).toEqual([1, 2]);
  });

  it("dispose cancels the pending push: nobody is listening any more", async () => {
    vi.useFakeTimers();
    const clear = vi.spyOn(globalThis, "clearTimeout");
    const h = harness();
    h.push.soon();
    h.push.dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(clear).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(CONFIG_COALESCE_MS * 5);
    expect(h.build).not.toHaveBeenCalled();
    expect(h.post).not.toHaveBeenCalled();
  });

  it("dispose with no push waiting touches no timer", () => {
    const clear = vi.spyOn(globalThis, "clearTimeout");
    const h = harness();
    h.push.dispose();
    h.push.dispose();
    expect(clear).not.toHaveBeenCalled();
  });

  it("does not require the timer handle to carry unref (a browser-shaped timer)", () => {
    vi.spyOn(globalThis, "setTimeout").mockReturnValue(1 as unknown as ReturnType<typeof setTimeout>);
    const h = harness();
    expect(() => h.push.soon()).not.toThrow();
  });

  it("unrefs the timer it arms, so a waiting push does not hold the host alive", () => {
    const unref = vi.fn();
    vi.spyOn(globalThis, "setTimeout").mockReturnValue({
      unref,
    } as unknown as ReturnType<typeof setTimeout>);
    const h = harness();
    h.push.soon();
    expect(unref).toHaveBeenCalledTimes(1);
  });
});
