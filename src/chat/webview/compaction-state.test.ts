import { describe, expect, it } from "vitest";
import {
  autoTargetFor,
  clampAutoTarget,
  clampCompactionTarget,
  clampCompactionThreshold,
  compactionPolicyFromConfig,
} from "./compaction-state";
import type { ConfigState } from "./state";

describe("compaction-state", () => {
  it("keeps the existing threshold defaults and rounding", () => {
    expect(clampCompactionThreshold("not a number")).toBe(80);
    expect(clampCompactionThreshold("0")).toBe(1);
    expect(clampCompactionThreshold("100.6")).toBe(100);
    // parseInt intentionally truncates before the existing rounding step.
    expect(clampCompactionThreshold("79.6")).toBe(79);
  });

  it("derives AUTO as an eighth of the trigger and clamps it below threshold 1", () => {
    expect(autoTargetFor(80)).toBe(10);
    expect(autoTargetFor(1)).toBe(1);
    expect(clampAutoTarget(80)).toBe(10);
    expect(clampAutoTarget(1)).toBe(0);
  });

  it("preserves explicit zero, collapses values below the floor and caps at trigger minus one", () => {
    expect(clampCompactionTarget(0, 80, 5)).toBe(0);
    expect(clampCompactionTarget(4, 80, 5)).toBe(0);
    expect(clampCompactionTarget(5, 80, 5)).toBe(5);
    expect(clampCompactionTarget(100, 80, 5)).toBe(79);
    expect(clampCompactionTarget(Number.NaN, 80, 5)).toBe(10);
  });

  it("uses one projection for absent, automatic and explicit host settings", () => {
    expect(compactionPolicyFromConfig(undefined)).toEqual({
      threshold: 80,
      target: 10,
      targetAuto: true,
      keepTranscript: false,
    });
    expect(
      compactionPolicyFromConfig({
        compactionThresholdPercent: 70,
        compactionTargetPercent: 0,
        compactionTargetAuto: false,
        keepTranscript: true,
      } as ConfigState),
    ).toEqual({ threshold: 70, target: 0, targetAuto: false, keepTranscript: true });
    expect(compactionPolicyFromConfig({ compactionTargetAuto: false } as ConfigState).target).toBe(10);
  });
});
