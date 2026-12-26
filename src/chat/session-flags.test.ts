import { describe, expect, it, vi } from "vitest";
import { LOOP_GUARD_FIELD_RANGES, loopGuardPresets } from "../core/agent/loop-guard";
import { effectiveMode, sessionFlagsPayload, type SessionFlagFacts } from "./session-flags";
import type { SessionRuntime } from "./session-registry";

/** Facts whose host answers are fixed: trusted window, cap 4, landing fill 20%. */
function facts(over: Partial<SessionFlagFacts> = {}): SessionFlagFacts {
  return {
    trusted: true,
    parallelCap: 4,
    targetPercent: () => 20,
    ...over,
  };
}

/** A runtime carrying only what the payload reads: an idle agent unless told otherwise. */
function runtime(over: Record<string, unknown> = {}): SessionRuntime {
  return { agent: { streaming: false }, ...over } as unknown as SessionRuntime;
}

describe("effectiveMode", () => {
  it("lets Build through only in a trusted window", () => {
    expect(effectiveMode("agent", true)).toBe("agent");
    expect(effectiveMode("agent", false)).toBe("analyze");
  });

  it("keeps Analyze as the stored choice", () => {
    expect(effectiveMode("analyze", true)).toBe("analyze");
  });

  it("treats a session that never chose as Analyze", () => {
    // The default mode lives HERE, not in the caller: a fresh session cannot spell its own default.
    expect(effectiveMode(undefined, true)).toBe("analyze");
  });
});

describe("sessionFlagsPayload", () => {
  it("reports Analyze and no overrides when there is no session", () => {
    const flags = sessionFlagsPayload({ facts: facts() });
    expect(flags.mode).toBe("analyze");
    expect(flags.parallel).toBe(false);
    expect(flags.keepTranscript).toBe(false);
    // No session = no override either, so the sliders read "Auto".
    expect(flags.compactionTargetAuto).toBe(true);
    expect(flags.compactionTargetPercent).toBeUndefined();
    expect(flags.runMode).toBeUndefined();
    expect(flags.maxParallelSubAgents).toBe(4);
  });

  it("resolves a stored Build to Analyze in Restricted Mode", () => {
    const flags = sessionFlagsPayload({ rt: runtime({ mode: "agent" }), facts: facts({ trusted: false }) });
    expect(flags.mode).toBe("analyze");
  });

  it("mirrors the session's own switches", () => {
    const flags = sessionFlagsPayload({
      rt: runtime({
        mode: "agent",
        parallel: true,
        keepTranscript: true,
        toolScope: { servers: ["fs"] },
        loopGuard: "high",
        loopGuardResponse: true,
        loopGuardOverrides: { maxRepeats: 5 },
        temperature: 0.2,
        presencePenalty: 0.1,
        frequencyPenalty: 0.3,
        topP: 0.9,
        sampler: "topP",
        contextTokens: 1_000,
        cachedTokens: 200,
        cachedWriteTokens: 50,
      }),
      facts: facts(),
    });
    expect(flags.mode).toBe("agent");
    expect(flags.parallel).toBe(true);
    expect(flags.keepTranscript).toBe(true);
    expect(flags.toolScope).toEqual({ servers: ["fs"] });
    expect(flags.loopGuard).toBe("high");
    expect(flags.loopGuardResponse).toBe(true);
    expect(flags.loopGuardParams).toEqual({ maxRepeats: 5 });
    expect(flags.temperature).toBe(0.2);
    expect(flags.presencePenalty).toBe(0.1);
    expect(flags.frequencyPenalty).toBe(0.3);
    expect(flags.topP).toBe(0.9);
    expect(flags.sampler).toBe("topP");
    expect(flags.contextTokens).toBe(1_000);
    expect(flags.cachedTokens).toBe(200);
    expect(flags.cachedWrite).toBe(50);
  });

  it("carries the Loop Guard presets and ranges from the core", () => {
    const flags = sessionFlagsPayload({ facts: facts() });
    expect(flags.loopGuardPresets).toEqual(loopGuardPresets());
    expect(flags.loopGuardRanges).toBe(LOOP_GUARD_FIELD_RANGES);
  });

  it("reports what the RUN is enforcing while it streams", () => {
    const rt = runtime({
      mode: "analyze",
      agent: { streaming: true, runMode: "agent", runParallel: true },
    });
    const flags = sessionFlagsPayload({ rt, facts: facts() });
    expect(flags.mode).toBe("analyze");
    expect(flags.runMode).toBe("agent");
    expect(flags.runParallel).toBe(true);
  });

  it("says nothing about the run when the session is idle", () => {
    const flags = sessionFlagsPayload({ rt: runtime({ parallel: false }), facts: facts() });
    expect("runMode" in flags).toBe(false);
    expect("runParallel" in flags).toBe(false);
  });

  it("reports the session's compaction overrides and the landing fill it uses", () => {
    const targetPercent = vi.fn(() => 35);
    const rt = runtime({ compactionThresholdPercent: 70, compactionTargetPercent: 35 });
    const flags = sessionFlagsPayload({ rt, facts: facts({ targetPercent }) });
    expect(flags.compactionThresholdPercent).toBe(70);
    expect(flags.compactionTargetPercent).toBe(35);
    expect(flags.compactionTargetAuto).toBe(false);
    expect(targetPercent).toHaveBeenCalledWith(rt);
  });

  it("marks the landing fill as AUTO when the session never overrode it", () => {
    const targetPercent = vi.fn(() => 18);
    const flags = sessionFlagsPayload({ rt: runtime(), facts: facts({ targetPercent }) });
    expect(flags.compactionTargetPercent).toBe(18);
    expect(flags.compactionTargetAuto).toBe(true);
  });

  it("does not ask for a landing fill when there is no session", () => {
    const targetPercent = vi.fn(() => 20);
    sessionFlagsPayload({ facts: facts({ targetPercent }) });
    expect(targetPercent).not.toHaveBeenCalled();
  });

  it("hands the host's cap and not a session override of its own", () => {
    const flags = sessionFlagsPayload({ rt: runtime({ maxParallelSubAgents: 0 }), facts: facts({ parallelCap: 9 }) });
    expect(flags.maxParallelSubAgents).toBe(9);
  });
});
