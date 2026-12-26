import { describe, it, expect, vi, afterEach } from "vitest";
import {
  DbVacuum,
  STARTUP_VACUUM_DELAY_MS,
  VACUUM_WAIT_MS,
  type DbVacuumSettings,
  type DbVacuumStore,
} from "./db-vacuum";
import type { DbVacuumResult, DbVacuumStats, PendingMaintenance } from "../core/sessions/types";

/**
 * The compaction policy of the panel: WHEN to suggest a VACUUM, the confirm modal that never
 * stacks, and the "a bocce ferme" run. A VACUUM is synchronous, so the whole point of these
 * rules is that it never runs over a live turn — and that a request refused twice is QUEUED,
 * not dropped.
 */

function stats(over: Partial<DbVacuumStats> = {}): DbVacuumStats {
  return {
    // Above BOTH default thresholds: 40% free (>= 20%) and ~156 MB reclaimable (>= 128 MB),
    // so a check over these numbers SUGGESTS unless a test overrides just what it is about.
    pageCount: 100_000,
    freePages: 40_000,
    pageSize: 4096,
    bytesFree: 40_000 * 4096,
    bytesTotal: 100_000 * 4096,
    ratio: 0.4,
    ...over,
  };
}

function result(over: Partial<DbVacuumResult> = {}): DbVacuumResult {
  return { vacuumed: true, before: stats(), after: stats({ freePages: 0 }), durationMs: 3, ...over };
}

interface Harness {
  vacuum: DbVacuum;
  settings: DbVacuumSettings & { get: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn> };
  store: { [K in keyof DbVacuumStore]: ReturnType<typeof vi.fn> };
  ask: ReturnType<typeof vi.fn>;
  post: ReturnType<typeof vi.fn>;
  busy: ReturnType<typeof vi.fn>;
  panel: ReturnType<typeof vi.fn>;
  values: Record<string, unknown>;
  setBusy(v: boolean): void;
  setPanel(v: boolean): void;
}

function harness(opts: { waitMs?: number } = {}): Harness {
  const values: Record<string, unknown> = {};
  let busyFlag = false;
  let panelFlag = true;
  const settings = {
    get: vi.fn((key: string) => values[key]),
    update: vi.fn(async (key: string, value: number) => {
      values[key] = value;
    }),
  };
  const store = {
    pending: vi.fn((): PendingMaintenance => "none"),
    stats: vi.fn((): DbVacuumStats => stats()),
    settle: vi.fn((): DbVacuumResult | undefined => undefined),
    maintain: vi.fn((): DbVacuumResult => result()),
    queue: vi.fn(),
  };
  const busy = vi.fn(() => busyFlag);
  const panel = vi.fn(() => panelFlag);
  const ask = vi.fn(async (): Promise<unknown> => undefined);
  const post = vi.fn();
  const vacuum = new DbVacuum({
    settings: () => settings,
    busy,
    panel,
    ask,
    post,
    store,
    ...(opts.waitMs === undefined ? {} : { waitMs: opts.waitMs }),
  });
  return {
    vacuum,
    settings,
    store,
    ask,
    post,
    busy,
    panel,
    values,
    setBusy: (v) => (busyFlag = v),
    setPanel: (v) => (panelFlag = v),
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("DbVacuum settings", () => {
  it("falls back to 20% and 128 MB when the settings are absent or not finite numbers", () => {
    const h = harness();
    expect(h.vacuum.thresholdPercent()).toBe(20);
    expect(h.vacuum.minFreeMB()).toBe(128);
    h.values.dbVacuumThresholdPercent = "40";
    h.values.dbVacuumMinFreeMB = Number.NaN;
    expect(h.vacuum.thresholdPercent()).toBe(20);
    expect(h.vacuum.minFreeMB()).toBe(128);
    h.values.dbVacuumThresholdPercent = Number.NaN;
    h.values.dbVacuumMinFreeMB = "64";
    expect(h.vacuum.thresholdPercent()).toBe(20);
    expect(h.vacuum.minFreeMB()).toBe(128);
  });

  it("rounds both settings and clamps the threshold to 1..100", () => {
    const h = harness();
    h.values.dbVacuumThresholdPercent = 0;
    expect(h.vacuum.thresholdPercent()).toBe(1);
    h.values.dbVacuumThresholdPercent = 250.4;
    expect(h.vacuum.thresholdPercent()).toBe(100);
    h.values.dbVacuumThresholdPercent = 33.6;
    expect(h.vacuum.thresholdPercent()).toBe(34);
  });

  it("never lets the reclaimed-space floor go negative", () => {
    const h = harness();
    h.values.dbVacuumMinFreeMB = -5;
    expect(h.vacuum.minFreeMB()).toBe(0);
    h.values.dbVacuumMinFreeMB = 64.4;
    expect(h.vacuum.minFreeMB()).toBe(64);
  });

  it("persists the threshold clamped, then pushes BOTH settings to the webview", async () => {
    const h = harness();
    await h.vacuum.setThreshold(150);
    expect(h.settings.update).toHaveBeenCalledWith("dbVacuumThresholdPercent", 100, true);
    expect(h.post).toHaveBeenCalledWith({ type: "dbVacuumSettings", threshold: 100, minFreeMB: 128 });
  });

  it("persists the floor clamped to 0..10240 and defaults a garbage value to 0", async () => {
    const h = harness();
    await h.vacuum.setMinFreeMB(Number.NaN);
    expect(h.settings.update).toHaveBeenCalledWith("dbVacuumMinFreeMB", 0, true);
    await h.vacuum.setMinFreeMB(99999);
    expect(h.settings.update).toHaveBeenLastCalledWith("dbVacuumMinFreeMB", 10240, true);
    // Both setters push BOTH settings back to the webview (footer + modal inputs).
    expect(h.post).toHaveBeenLastCalledWith({ type: "dbVacuumSettings", threshold: 20, minFreeMB: 10240 });
  });
});

describe("DbVacuum suggestion", () => {
  it("says nothing when the database has no pages, or the ratio is under the threshold", async () => {
    const h = harness();
    h.store.stats.mockReturnValue(stats({ pageCount: 0, ratio: 0.9 }));
    await h.vacuum.suggest();
    h.store.stats.mockReturnValue(stats({ ratio: 0.1 }));
    await h.vacuum.suggest();
    expect(h.ask).not.toHaveBeenCalled();
  });

  it("asks at the threshold boundary, and never for a reclaim below the MB floor", async () => {
    const h = harness();
    h.store.stats.mockReturnValue(stats({ ratio: 0.2, bytesFree: 128 * 1024 * 1024 - 1 }));
    await h.vacuum.suggest();
    expect(h.ask).not.toHaveBeenCalled();
    h.store.stats.mockReturnValue(stats({ ratio: 0.2, bytesFree: 128 * 1024 * 1024 }));
    await h.vacuum.suggest();
    expect(h.ask).toHaveBeenCalledWith({
      kind: "dbVacuum",
      stats: stats({ ratio: 0.2, bytesFree: 128 * 1024 * 1024 }),
      threshold: 20,
      minFreeMB: 128,
    });
  });

  it("needs a panel to ask, and never stacks a second prompt", async () => {
    const h = harness();
    h.setPanel(false);
    await h.vacuum.suggest();
    expect(h.ask).not.toHaveBeenCalled();
    h.setPanel(true);
    let release!: (v: unknown) => void;
    const pending = new Promise((r) => (release = r));
    h.ask.mockReturnValueOnce(pending);
    const first = h.vacuum.open(stats());
    // A second `open` while the first modal is up does NOT stack: ask is called once.
    h.ask.mockReturnValueOnce(undefined);
    await h.vacuum.open(stats());
    await h.vacuum.suggest();
    expect(h.ask).toHaveBeenCalledTimes(1);
    release(undefined);
    await first;
    // The prompt closed: the NEXT check may ask again.
    await h.vacuum.suggest();
    expect(h.ask).toHaveBeenCalledTimes(2);
  });

  it("clears the open-prompt flag even when the modal rejects", async () => {
    const h = harness();
    h.ask.mockRejectedValueOnce(new Error("webview gone"));
    await expect(h.vacuum.open(stats())).rejects.toThrow("webview gone");
    await h.vacuum.open(stats());
    expect(h.ask).toHaveBeenCalledTimes(2);
  });

  it("pays a previous compaction's debt BEFORE deciding whether to suggest", async () => {
    const h = harness();
    const paid = result({ vacuumed: false, copied: true });
    h.store.pending.mockReturnValue("copy");
    h.store.settle.mockReturnValue(paid);
    await h.vacuum.suggest();
    expect(h.store.settle).toHaveBeenCalledTimes(1);
    expect(h.post).toHaveBeenCalledWith({ type: "dbVacuumResult", result: paid });
    expect(h.ask).toHaveBeenCalledTimes(1);
  });

  it("settles nothing while the debt is 'none', and leaves it when the DB is busy", async () => {
    const h = harness();
    await h.vacuum.suggest();
    expect(h.store.settle).not.toHaveBeenCalled();
    h.store.pending.mockReturnValue("compact");
    h.setBusy(true);
    await h.vacuum.suggest();
    expect(h.store.settle).not.toHaveBeenCalled();
    h.setBusy(false);
    h.store.settle.mockReturnValue(undefined);
    await h.vacuum.suggest();
    expect(h.store.settle).toHaveBeenCalledTimes(1);
    expect(h.post).not.toHaveBeenCalledWith(expect.objectContaining({ type: "dbVacuumResult" }));
  });

  it("arms ONE startup check that lands after the page is up, and dispose cancels it", async () => {
    vi.useFakeTimers();
    const h = harness();
    h.vacuum.armStartup();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(STARTUP_VACUUM_DELAY_MS - 1);
    expect(h.store.stats).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.ask).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("unrefs the startup timer, and dispose with nothing waiting touches no timer", () => {
    const unref = vi.fn();
    const setTimeoutSpy = vi
      .spyOn(globalThis, "setTimeout")
      .mockReturnValue({ unref } as unknown as ReturnType<typeof setTimeout>);
    const clearSpy = vi.spyOn(globalThis, "clearTimeout");
    const h = harness();
    h.vacuum.armStartup();
    expect(unref).toHaveBeenCalledTimes(1);
    h.vacuum.dispose();
    expect(clearSpy).toHaveBeenCalledTimes(1);
    h.vacuum.dispose();
    expect(clearSpy).toHaveBeenCalledTimes(1);
    setTimeoutSpy.mockRestore();
  });

  it("does not require the timer handle to carry unref (a browser-shaped timer)", () => {
    vi.spyOn(globalThis, "setTimeout").mockReturnValue(1 as unknown as ReturnType<typeof setTimeout>);
    vi.spyOn(globalThis, "clearTimeout");
    const h = harness();
    expect(() => h.vacuum.armStartup()).not.toThrow();
  });
});

describe("DbVacuum run", () => {
  it("runs immediately when nothing is live: no 'running' notice, one result", async () => {
    const h = harness();
    const done = result();
    h.store.maintain.mockReturnValue(done);
    await h.vacuum.run();
    expect(h.post.mock.calls).toEqual([[{ type: "dbVacuumResult", result: done }]]);
    expect(h.store.queue).not.toHaveBeenCalled();
  });

  it("waits for a live session to go idle, polling every second", async () => {
    vi.useFakeTimers();
    const h = harness();
    h.setBusy(true);
    const done = result();
    h.store.maintain.mockReturnValue(done);
    const running = h.vacuum.run();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.post.mock.calls).toEqual([[{ type: "dbVacuumRunning" }]]);
    // Still busy after one poll: nothing has been compacted yet.
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.store.maintain).not.toHaveBeenCalled();
    h.setBusy(false);
    await vi.advanceTimersByTimeAsync(1000);
    await running;
    expect(h.store.maintain).toHaveBeenCalledTimes(1);
    expect(h.post).toHaveBeenLastCalledWith({ type: "dbVacuumResult", result: done });
    expect(h.store.queue).not.toHaveBeenCalled();
  });

  it("gives up at the deadline and QUEUES the request instead of dropping it", async () => {
    vi.useFakeTimers();
    const h = harness({ waitMs: 1500 });
    h.setBusy(true);
    const running = h.vacuum.run();
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.store.queue).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    await running;
    expect(h.store.queue).toHaveBeenCalledTimes(1);
    expect(h.post).toHaveBeenLastCalledWith({ type: "dbVacuumSkipped" });
    expect(h.store.maintain).not.toHaveBeenCalled();
  });

  it("waits the five-minute default when no waitMs is configured", async () => {
    vi.useFakeTimers();
    const h = harness();
    h.setBusy(true);
    const running = h.vacuum.run();
    await vi.advanceTimersByTimeAsync(VACUUM_WAIT_MS - 1000);
    expect(h.store.queue).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    await running;
    expect(h.store.queue).toHaveBeenCalledTimes(1);
  });
});
