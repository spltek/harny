import type { ConfigState } from "./state";

export interface CompactionPolicyState {
  threshold: number;
  target: number;
  targetAuto: boolean;
  keepTranscript: boolean;
}

/** Clamp/round a typed threshold % into 1–100 (invalid -> default 80). */
export function clampCompactionThreshold(raw: string): number {
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value)) return 80;
  return Math.min(100, Math.max(1, Math.round(value)));
}

/** AUTO: an eighth of the trigger, with at least one percent of the window surviving. */
export function autoTargetFor(threshold: number): number {
  return Math.max(1, Math.round(Math.max(1, threshold) / 8));
}

/** Auto is clamped under the trigger; the explicit landing floor does not apply to a default. */
export function clampAutoTarget(threshold: number): number {
  return Math.min(autoTargetFor(threshold), Math.max(0, threshold - 1));
}

/** Valid explicit positions are 0 (summary only) or floor…trigger−1. */
export function clampCompactionTarget(raw: number, threshold: number, floor: number): number {
  const value = Math.round(raw);
  if (!Number.isFinite(value)) return clampAutoTarget(threshold);
  const max = Math.max(0, threshold - 1);
  if (value <= 0 || value < floor || floor > max) return 0;
  return Math.min(max, value);
}

/** One projection for host config pushes and full view rebuilds. */
export function compactionPolicyFromConfig(config: ConfigState | undefined): CompactionPolicyState {
  const threshold = config?.compactionThresholdPercent ?? 80;
  return {
    threshold,
    targetAuto: config?.compactionTargetAuto !== false,
    target: config?.compactionTargetPercent ?? autoTargetFor(threshold),
    keepTranscript: config?.keepTranscript === true,
  };
}
