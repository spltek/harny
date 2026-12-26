import { LOOP_GUARD_FIELD_RANGES, loopGuardPresets, type LoopGuardOptions } from "../core/agent/loop-guard";
import type { LoopGuardSensitivity } from "../core/agent/loop-guard";
import type { ToolScope } from "../core/tools/tool-scope";
import type { SessionRuntime } from "./session-registry";

/**
 * The session's own switches, as the config payload reports them: which mode and which policies the
 * session has CHOSEN, what the RUN in flight is actually enforcing, and the compaction + sampling
 * values the sliders show.
 *
 * One module because the panel treats them as one screen and they must not contradict each other:
 * the pill mirrors the concrete mode, the run pill mirrors the boundary a mid-run switch will land
 * at, and "Auto" is the ABSENCE of an override — a distinction the sliders can only draw if the
 * payload keeps the session override apart from the config-file default.
 */

/** What the session section of the config payload needs to ASK the host. */
export interface SessionFlagFacts {
  /** Is the window's folder trusted? False (Restricted Mode) resolves every choice to Analyze. */
  trusted: boolean;
  /** The concurrent sub-agent cap the agent will really use (override > config > 4). */
  parallelCap: number;
  /** The landing fill this session uses: explicit, else the DERIVED auto. */
  targetPercent(rt: SessionRuntime): number;
}

export interface SessionFlagInputs {
  /** The active session's runtime, when there is one. */
  rt?: SessionRuntime;
  facts: SessionFlagFacts;
}

export interface SessionFlagsPayload {
  /** CONCRETE mode (never undefined): what the agent ACTUALLY enforces. */
  mode: "analyze" | "agent";
  parallel: boolean;
  /** The policies the run IN FLIGHT is enforcing (absent when nothing is running). */
  runMode?: "analyze" | "agent";
  runParallel?: boolean;
  /** Which MCP servers and tools THIS session may use (see ToolScope). */
  toolScope?: ToolScope;
  maxParallelSubAgents: number;
  loopGuard?: LoopGuardSensitivity;
  loopGuardResponse?: boolean;
  /** The SAVED per-session Loop Guard field values (absent = the preset). */
  loopGuardParams?: Partial<LoopGuardOptions>;
  /** Preset VALUES + editable RANGES for the Loop Guard fields (from the core). */
  loopGuardPresets: Record<string, LoopGuardOptions>;
  loopGuardRanges: readonly { key: string; min: number; max: number; step: number; integer: boolean }[];
  /** The SESSION override, so the panel can show "Auto" (undefined) vs an explicit value. */
  compactionThresholdPercent?: number;
  /** Landing fill actually used for this session (explicit, else the DERIVED auto). */
  compactionTargetPercent?: number;
  /** True when that landing fill is AUTO (an eighth of the trigger). */
  compactionTargetAuto?: boolean;
  /** Whether this session KEEPS the transcript above a compaction's summary (absent = prune). */
  keepTranscript?: boolean;
  temperature?: number;
  presencePenalty?: number;
  frequencyPenalty?: number;
  topP?: number;
  sampler?: "temperature" | "topP";
  contextTokens?: number;
  cachedTokens?: number;
  cachedWrite?: number;
}

/**
 * The mode a session really runs in — the ONE place trust becomes a mode.
 *
 * Restricted Mode (an untrusted folder) can only ever resolve to Analyze: Build is a promise to
 * write and to run, and that is precisely what Workspace Trust is asked about. Everything
 * downstream follows from this single answer — the system prompt, the tool list, the preview
 * contract, the badge under the answer, and the pill in the panel — so the UI can never show a
 * Build that silently previews. The stored preference is left ALONE: it is the user's choice, and
 * trusting the folder turns it back on without another click.
 *
 * `undefined` is a session that never chose (a fresh one): Analyze, the same answer as a stored
 * Analyze. Spelling the default out here keeps the ONE place trust becomes a mode from having a
 * second copy of "which mode is the default" in its caller.
 */
export function effectiveMode(mode: "analyze" | "agent" | undefined, trusted: boolean): "analyze" | "agent" {
  return mode === "agent" && trusted ? "agent" : "analyze";
}

/** The session/run section of the config payload. */
export function sessionFlagsPayload({ rt, facts }: SessionFlagInputs): SessionFlagsPayload {
  return {
    // CONCRETE mode (never undefined): a fresh session is analyze, so the UI always mirrors what the
    // agent ACTUALLY enforces (no stale read-only) — including Restricted Mode, where a stored
    // "agent" preference resolves to analyze and the panel must say so.
    mode: effectiveMode(rt?.mode, facts.trusted),
    parallel: rt?.parallel === true,
    // What the RUN is enforcing, as opposed to the choice above: a switch mid-run is accepted and
    // lands at a turn boundary, and the pill has to show the boundary, not the click.
    ...(rt?.agent.streaming ? { runMode: rt.agent.runMode, runParallel: rt.agent.runParallel } : {}),
    // The SESSION's tool scope travels with the config it already receives: a separate message
    // would have to race the switch view (the webview drops one for a session it is not showing).
    toolScope: rt?.toolScope,
    // The EFFECTIVE cap the agent will use (session override > config > 4).
    maxParallelSubAgents: facts.parallelCap,
    loopGuard: rt?.loopGuard,
    loopGuardResponse: rt?.loopGuardResponse,
    // The SAVED per-session field values (absent = fall back to the preset).
    loopGuardParams: rt?.loopGuardOverrides,
    // The preset VALUES + the editable RANGES behind the Loop Guard fields, so the UI never
    // duplicates them (one source of truth in the core).
    loopGuardPresets: loopGuardPresets(),
    loopGuardRanges: LOOP_GUARD_FIELD_RANGES,
    // Only the session override, so the UI can show "Auto" (undefined) vs an explicit value.
    // Config-file defaults stay effective but hidden.
    compactionThresholdPercent: rt?.compactionThresholdPercent,
    // The EFFECTIVE landing point plus whether AUTO is in force: the modal shows the number and
    // whether it is a decision or the derived default (no duplicated rule per side).
    compactionTargetPercent: rt ? facts.targetPercent(rt) : undefined,
    compactionTargetAuto: rt?.compactionTargetPercent === undefined,
    // Whether this session keeps its whole transcript across compactions (absent = prune).
    keepTranscript: rt?.keepTranscript === true,
    temperature: rt?.temperature,
    presencePenalty: rt?.presencePenalty,
    frequencyPenalty: rt?.frequencyPenalty,
    topP: rt?.topP,
    sampler: rt?.sampler,
    contextTokens: rt?.contextTokens,
    cachedTokens: rt?.cachedTokens,
    cachedWrite: rt?.cachedWriteTokens,
  };
}
