import type { HarnyConfig, McpServerConfig, ThinkingLevel } from "../core/config/types";
import type { ToolScope } from "../core/tools/tool-scope";
import type { LoopGuardOptions } from "../core/agent/loop-guard";
import type { SessionRuntime } from "./session-registry";

/**
 * The SHAPE of the `config` message the panel is fed: one payload, every section of the UI.
 *
 * It lives here (not as an inline return type of the provider) because it is a CONTRACT between the
 * host and the view bundle — the view reads these fields, and the sections are built by modules of
 * their own (`config-limits`, `session-flags`, `workspace-facts`). Keeping the whole shape in one
 * place makes a missing or renamed field a compile error instead of a silent `undefined` in the UI.
 */
export interface ConfigPayload {
  provider: string;
  activeProvider?: string;
  model: string;
  hasKey: boolean;
  models: string[];
  providerModels: { provider: string; model: string; contextLength?: number }[];
  modelMissing: boolean;
  /** True when the models.dev fallback is unreachable and a limit is missing. */
  modelsDevError?: boolean;
  hostModelErrors: { provider: string; error: string }[];
  noModels: boolean;
  configHome: string;
  workspaceReady: boolean;
  /** Folders open in the window (0 = none, >1 = multi-root: both unusable). */
  workspaceFolderCount: number;
  /** Is the window's folder TRUSTED (Workspace Trust)? False = Restricted Mode (Analyze only). */
  workspaceTrusted: boolean;
  /**
   * Interactive help (the `?` switch on the Sessions line): do the panel's controls explain
   * themselves? UI state, held in memory by the HOST — see `interactiveHelp`.
   */
  interactiveHelp: boolean;
  /** The window's root path, EVEN when it no longer exists (the UI names it). */
  workspaceFolder?: string;
  thinkingMode?: "bool" | "effort" | "type" | "reasoning" | "unspecified";
  thinkingLevel?: ThinkingLevel;
  mode?: "analyze" | "agent";
  parallel?: boolean;
  /** The policies the run IN FLIGHT is enforcing (see Agent.runMode): read by the panel to
   * paint the mode pill truthfully while it streams. Absent when nothing is running. */
  runMode?: "analyze" | "agent";
  runParallel?: boolean;
  /** Which MCP servers and tools THIS session may use (see ToolScope). */
  toolScope?: ToolScope;
  maxParallelSubAgents: number;
  loopGuard?: "off" | "low" | "medium" | "high";
  loopGuardResponse?: boolean;
  /** The SAVED per-session Loop Guard field values (absent = the preset). */
  loopGuardParams?: Partial<LoopGuardOptions>;
  /** Preset VALUES + editable RANGES for the Loop Guard fields (from the core). */
  loopGuardPresets: Record<string, LoopGuardOptions>;
  loopGuardRanges: readonly { key: string; min: number; max: number; step: number; integer: boolean }[];
  /** Installed Agent Skills (catalog for the Skills card). */
  skills: { name: string; description: string }[];
  /** MCP servers + their connection status (MCP card). */
  mcp?: {
    servers: Record<string, McpServerConfig>;
    statuses: { name: string; ok: boolean; error?: string; toolCount: number }[];
  };
  contextWindow: number;
  /** Upper bound of the context slider: the model's DETECTED window, else the global max. */
  maxContextWindow: number;
  /**
   * The part of the window the INPUT may use: `window − reserve`, where the
   * reserve is the output budget of this session. This is what the footer bar
   * and its % must be measured against — the raw window would read 66% while
   * the provider is already refusing the request.
   */
  contextUsable?: number;
  compactionThresholdPercent?: number;
  /** Landing fill actually used for this session (explicit, else the DERIVED auto). */
  compactionTargetPercent?: number;
  /** True when that landing fill is AUTO (an eighth of the trigger). */
  compactionTargetAuto?: boolean;
  /** Whether this session KEEPS the transcript above a compaction's summary (absent = prune). */
  keepTranscript?: boolean;
  outputTokens: number;
  /** Upper bound of the output slider: the model's DETECTED max output, else the global max. */
  maxOutputTokens: number;
  temperature?: number;
  presencePenalty?: number;
  frequencyPenalty?: number;
  topP?: number;
  sampler?: "temperature" | "topP";
  contextTokens?: number;
  cachedTokens?: number;
  cachedWrite?: number;
}

/** What the panel needs to know about THIS session's model, decided from the live lists. */
export interface ModelVerdicts {
  model: string;
  /** The provider the session's model belongs to: the session's own, else the config's active one. */
  provider?: string;
  /** The session names a model the provider no longer lists (a deleted or renamed one). */
  modelMissing: boolean;
  /** Nothing to pick from at all: no host answered AND the config declares no models. */
  noModels: boolean;
}

/**
 * The verdicts the header depends on: which model the session would send to, and whether the user
 * can still pick one. `fetched` is what the hosts answered, keyed by provider.
 */
export function modelVerdicts(facts: {
  cfg: Pick<HarnyConfig, "activeProvider" | "availableModels">;
  rt?: Pick<SessionRuntime, "model" | "modelProvider">;
  providerModels: readonly unknown[];
  fetched: ReadonlyMap<string, readonly { id: string }[]>;
}): ModelVerdicts {
  const { cfg, rt, providerModels, fetched } = facts;
  const model = rt?.model ?? "";
  const provider = rt?.modelProvider ?? cfg.activeProvider;
  const live = provider ? (fetched.get(provider) ?? []) : [];
  return {
    model,
    provider,
    modelMissing: !!model && live.length > 0 && !live.some((m) => m.id === model),
    noModels: providerModels.length === 0 && (cfg.availableModels ?? []).length === 0,
  };
}
