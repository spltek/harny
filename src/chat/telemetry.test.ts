import { describe, it, expect, vi, beforeEach } from "vitest";

// The probe contract the fake has to satisfy (type only: nothing is loaded at runtime).
import type { LagProbe } from "./telemetry";

// `telemetry.ts` reports through the logger, which imports vscode at load time.
vi.mock("vscode", () => ({
  window: { createOutputChannel: () => ({ appendLine: () => {} }) },
}));
// The report is the only observable effect of a window: nothing to spy on otherwise.
vi.mock("../logger", () => ({ debugLog: vi.fn() }));

/** One histogram the probe asked for: its resolution and how often it was touched. */
interface HistogramRec {
  resolution: number | undefined;
  enabled: number;
  disabled: number;
  resets: number;
}

// The sampler is native, so it cannot be faked: the mock is a PASSTHROUGH that only records
// who was created and what was done to it. That is what makes the lifecycle — ONE histogram,
// released on stop() — assertable without a stopwatch.
const histograms = vi.hoisted(() => [] as HistogramRec[]);
vi.mock("node:perf_hooks", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:perf_hooks")>();
  return {
    ...real,
    monitorEventLoopDelay: (options?: { resolution?: number }) => {
      const h = real.monitorEventLoopDelay(options);
      const rec: HistogramRec = {
        resolution: options?.resolution,
        enabled: 0,
        disabled: 0,
        resets: 0,
      };
      histograms.push(rec);
      // The histogram's methods return `this`; the wrappers only count, so they return void.
      const w = h as unknown as { enable: () => void; disable: () => void; reset: () => void };
      const enable = w.enable.bind(h);
      const disable = w.disable.bind(h);
      const reset = w.reset.bind(h);
      w.enable = () => {
        rec.enabled++;
        enable();
      };
      w.disable = () => {
        rec.disabled++;
        disable();
      };
      w.reset = () => {
        rec.resets++;
        reset();
      };
      return h;
    },
  };
});
const { Telemetry, NativeLagProbe, RESOLUTION_MS } = await import("./telemetry");
const { debugLog } = await import("../logger");
const { noteDbOp, dbMetrics } = await import("../core/sessions/store-metrics");

/** A probe the test OWNS: a native histogram cannot be advanced by a fake clock, so the seam is
 *  the probe itself. What is asserted here is the class's contract (when it samples, what it
 *  prints, what it resets) — the real histogram has its own test below. */
class FakeProbe implements LagProbe {
  started = 0;
  stopped = 0;
  resets = 0;
  value = { avgMs: 0, p95Ms: 0, maxMs: 0 };
  start(): void {
    this.started++;
  }
  stop(): void {
    this.stopped++;
  }
  read(): { avgMs: number; p95Ms: number; maxMs: number } {
    return this.value;
  }
  reset(): void {
    this.resets++;
    this.value = { avgMs: 0, p95Ms: 0, maxMs: 0 };
  }
}

describe("Telemetry", () => {
  beforeEach(() => {
    vi.mocked(debugLog).mockClear();
    histograms.length = 0;
  });

  it("starts empty (nothing measured, nothing posted)", () => {
    expect(new Telemetry().snapshot()).toEqual({
      loopAvgMs: 0,
      loopP95Ms: 0,
      loopMaxMs: 0,
      posts: 0,
      postBytes: 0,
    });
  });

  it("counts the messages posted to the webview and their approximate size", () => {
    const t = new Telemetry();
    t.notePost({ type: "textDelta", content: "x".repeat(100) });
    t.notePost({ type: "done" }); // no content: a flat overhead

    const s = t.snapshot();
    expect(s.posts).toBe(2);
    expect(s.postBytes).toBeGreaterThan(100);
    expect(s.postBytes).toBeLessThan(1000);
  });

  it("charges an exact, if approximate, size: length + 64 for text, a flat 96 otherwise", () => {
    const t = new Telemetry();
    t.notePost({ type: "textDelta", content: "x".repeat(100) });
    expect(t.snapshot().postBytes).toBe(164);
    t.notePost({ type: "done" });
    expect(t.snapshot().postBytes).toBe(164 + 96);
    // A non-text payload still costs the flat overhead — and `null` is a payload, not a crash.
    t.notePost(null);
    t.notePost({ type: "textDelta", content: 42 });
    expect(t.snapshot()).toMatchObject({ posts: 4, postBytes: 164 + 96 + 96 + 96 });
  });

  it("prints on traffic alone, even when the loop was idle", () => {
    const probe = new FakeProbe();
    probe.value = { avgMs: 0.4, p95Ms: 1, maxMs: 2 };
    const t = new Telemetry({ probe });
    t.notePost({ type: "done" });

    t.report();
    expect(debugLog).toHaveBeenCalledTimes(1);
  });

  it("a stall AT the busy threshold is busy, one just under it is not", () => {
    const at = new FakeProbe();
    at.value = { avgMs: 1, p95Ms: 10, maxMs: 25 }; // === BUSY_LAG_MS, no posts at all
    new Telemetry({ probe: at }).report();
    expect(debugLog).toHaveBeenCalledTimes(1);

    const under = new FakeProbe();
    under.value = { avgMs: 1, p95Ms: 10, maxMs: 24.9 };
    new Telemetry({ probe: under }).report();
    expect(debugLog).toHaveBeenCalledTimes(1); // unchanged: 24.9 is not busy
  });

  it("logs the SQLite timings and starts an empty db window", () => {
    const probe = new FakeProbe();
    probe.value = { avgMs: 0.4, p95Ms: 1, maxMs: 2 };
    const t = new Telemetry({ probe });
    noteDbOp("write", 4);
    t.notePost({ type: "done" });

    t.report();
    const [, line] = vi.mocked(debugLog).mock.calls[0];
    expect(JSON.parse(String(line)).db).toMatchObject([{ op: "write", count: 1 }]);
    expect(dbMetrics()).toEqual([]); // the window closed: the ring starts again from empty
  });

  it("stop() really clears the timer: a stopped telemetry prints nothing more", () => {
    vi.useFakeTimers();
    try {
      const probe = new FakeProbe();
      const t = new Telemetry({ probe });
      t.start();
      t.notePost({ type: "done" });
      vi.advanceTimersByTime(30_000); // REPORT_EVERY_MS
      expect(debugLog).toHaveBeenCalledTimes(1);

      t.notePost({ type: "done" });
      t.stop();
      // A live interval would close another window 30 s later.
      vi.advanceTimersByTime(30_000);
      expect(debugLog).toHaveBeenCalledTimes(1);
      expect(probe.stopped).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("start() survives a host whose setInterval returns something without unref", () => {
    vi.stubGlobal("setInterval", () => ({}) as unknown as ReturnType<typeof setInterval>);
    vi.stubGlobal("clearInterval", () => {});
    try {
      const t = new Telemetry({ probe: new FakeProbe() });
      expect(() => t.start()).not.toThrow();
      t.stop();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("samples the event loop only between start() and stop(), never twice", () => {
    const probe = new FakeProbe();
    const t = new Telemetry({ probe });
    t.start();
    t.start(); // idempotent: no double timers, no double probe
    expect(probe.started).toBe(1);
    expect(probe.stopped).toBe(0);

    t.stop();
    expect(probe.stopped).toBe(1);
    t.stop(); // idempotent: the probe is not released twice
    expect(probe.stopped).toBe(1);
    // A stopped probe reads nothing: the numbers are gone with it, not frozen at the last value.
    expect(t.snapshot().loopMaxMs).toBe(0);
  });

  it("reports the probe's numbers, rounded, without resetting them", () => {
    const probe = new FakeProbe();
    probe.value = { avgMs: 12.34, p95Ms: 40.05, maxMs: 88.88 };
    const t = new Telemetry({ probe });

    expect(t.snapshot()).toMatchObject({ loopAvgMs: 12.3, loopP95Ms: 40.1, loopMaxMs: 88.9 });
    // Reading is not the end of a window: the same numbers come back, and the probe was not reset.
    expect(t.snapshot().loopAvgMs).toBe(12.3);
    expect(probe.resets).toBe(0);
  });

  it("prints ONE line when the host was busy, and starts the next window from zero", () => {
    const probe = new FakeProbe();
    probe.value = { avgMs: 3, p95Ms: 30, maxMs: 90 };
    const t = new Telemetry({ probe });
    t.notePost({ type: "textDelta", content: "hello" });

    t.report();

    expect(debugLog).toHaveBeenCalledTimes(1);
    const [tag, line] = vi.mocked(debugLog).mock.calls[0];
    expect(tag).toBe("[telemetry]");
    expect(JSON.parse(String(line))).toMatchObject({ loopAvgMs: 3, loopP95Ms: 30, loopMaxMs: 90, posts: 1 });
    // The window closed: counters zeroed, histogram restarted.
    expect(t.snapshot()).toMatchObject({ posts: 0, postBytes: 0, loopMaxMs: 0 });
    expect(probe.resets).toBe(1);
  });

  it("prints nothing on an idle host — the line exists to catch saturation", () => {
    const probe = new FakeProbe();
    probe.value = { avgMs: 0.4, p95Ms: 1, maxMs: 2 };
    const t = new Telemetry({ probe });

    t.report();
    t.report();

    expect(debugLog).not.toHaveBeenCalled();
    expect(probe.resets).toBe(2); // …but the window still turns over
  });

  it("a single long stall is enough to report, even with no traffic at all", () => {
    const probe = new FakeProbe();
    probe.value = { avgMs: 8, p95Ms: 40, maxMs: 40 }; // >= BUSY_LAG_MS, no posts
    new Telemetry({ probe }).report();

    expect(debugLog).toHaveBeenCalledTimes(1);
  });

  it("the real probe sees a BLOCKED loop, and reset() takes it back to zero", async () => {
    const probe = new NativeLagProbe();
    probe.start();
    // The sampler's FIRST callback is only a baseline (`prev_` starts at 0 natively), so the stall
    // must begin after it lands: a stall in the very turn that enables the probe is swallowed.
    await new Promise((r) => setTimeout(r, RESOLUTION_MS * 2));
    // Block the thread the way SQLite and a big tool result do.
    const until = Date.now() + 4 * RESOLUTION_MS;
    while (Date.now() < until) {
      // busy: no timers, no promises, nothing that could yield
    }
    // The histogram is native and needs a turn of the loop to record the late timer.
    await new Promise((r) => setTimeout(r, RESOLUTION_MS * 2));
    const seen = probe.read();
    // reset() throws the window away: the stall is not carried into the next report, and it is
    // cleared NOW (no waiting for the next sample to land).
    probe.reset();
    expect(probe.read().maxMs).toBeLessThan(RESOLUTION_MS);
    probe.stop();

    // 200 ms of block against a 50 ms sampler: it cannot fire early, so the interval it records is
    // at least 200 ms and the LATE milliseconds it reports (`read` subtracts the sampling period)
    // are at least 150 — a whole resolution above the threshold it is compared to.
    expect(seen.maxMs).toBeGreaterThanOrEqual(RESOLUTION_MS);
    expect(seen.maxMs).toBeLessThan(2_000); // …and it is a delay, not the wall clock

    // A reset starts a clean window: the stall is not carried into the next report.
    probe.start();
    probe.reset();
    expect(probe.read().maxMs).toBeLessThan(RESOLUTION_MS);
    probe.stop();
  });
});

describe("NativeLagProbe lifecycle", () => {
  beforeEach(() => {
    histograms.length = 0;
  });

  it("asks for ONE histogram, at the sampling resolution, and releases it on stop()", () => {
    const probe = new NativeLagProbe();
    probe.start();
    probe.start(); // idempotent: a second histogram would sample the same loop twice
    probe.stop();

    expect(histograms).toHaveLength(1);
    expect(histograms[0].resolution).toBe(RESOLUTION_MS);
    expect(histograms[0].enabled).toBe(1);
    expect(histograms[0].disabled).toBe(1);

    // start() after stop() is a NEW probe: a disabled histogram is never revived.
    probe.start();
    expect(histograms).toHaveLength(2);
    probe.stop();
  });

  it("stop() and reset() before start() are no-ops, not crashes", () => {
    const probe = new NativeLagProbe();
    expect(() => probe.reset()).not.toThrow();
    expect(() => probe.stop()).not.toThrow();
    expect(probe.read()).toEqual({ avgMs: 0, p95Ms: 0, maxMs: 0 });
  });
});
