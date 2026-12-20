import type { PendingViewItem } from "./pending-section";
import type { SessionLiveProjection } from "../session-live-state";
import type { MessageAttachment, MessageMeta } from "../../core/history/types";

export interface ToolCallView {
  id?: string;
  name: string;
  arguments: unknown;
}
/** An attachment as THIS side receives it: the host's persisted metadata, minus `path` (the
 * bubble shows the file's NAME, never where it lives), plus the data URI the picker hands
 * over for an image before the transcript is reloaded from disk. Written as a DERIVATION of
 * `MessageAttachment` and not as a fresh shape, so a field added to the persisted one
 * arrives here instead of being dropped — which is exactly how the two copies drifted
 * apart before (this side had gained `dataUri` and lost `path`). */
export type ViewAttachment = Omit<MessageAttachment, "path"> & { path?: string; dataUri?: string };
export interface ChatMsg {
  role: string;
  content: string;
  thinking?: string;
  toolCalls?: ToolCallView[];
  toolCallId?: string;
  /** Files attached to a user message (shown as chips / large images). */
  attachments?: ViewAttachment[];
  /** Inline data URIs of the attached images (persisted; re-rendered on load). */
  images?: string[];
  /** UI text when it differs from the LLM `content` (file contents inlined). */
  displayText?: string;
  /** Harness-injected prompt (loop guard / delegation): render with the robot. */
  harness?: boolean;
  /** A mid-run soft-steer user message: mark it so it is recognizable. */
  steer?: boolean;
  /** Synthetic compacted prompt/response pair: no ✂ cut / ⎇ branch key. */
  synthetic?: boolean;
  /** Analyze prepared previews that are NOT applied: show the "Switch to Build"
   * CTA after this message. */
  previewPrepared?: boolean;
  /** Analyze was BLOCKED by the mode (nothing could be prepared): same CTA, different words —
   * the step itself needs Build. */
  buildRequired?: boolean;
  /** REAL per-turn usage + timings (assistant messages): shown as a badge. */
  meta?: MessageMeta;
}
export interface SessionInfo {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  /** Absolute path of the folder (workspace) this session points to. */
  folder?: string;
  /** Whether that folder is not available (missing path -> red row). */
  folderMissing?: boolean;
  /** Open, but belonging to ANOTHER folder: listed so the tab is never orphaned
   * (see ChatViewProvider.sessionsForView). The folder stays authoritative for name
   * uniqueness, so this is about NAVIGATION, not about where the session lives. */
  foreign?: boolean;
}
export interface ConfigState {
  provider: string;
  activeProvider?: string;
  model: string;
  hasKey: boolean;
  models?: string[];
  providerModels?: { provider: string; model: string; contextLength?: number; maxOutputTokens?: number }[];
  modelMissing?: boolean;
  hostModelErrors?: { provider: string; error: string }[];
  noModels?: boolean;
  configHome?: string;
  workspaceReady?: boolean;
  /** Interactive help (the `?` on the Sessions line): held in the HOST's memory, absent = off. */
  interactiveHelp?: boolean;
  /** Folders open in the window (0 = none, >1 = multi-root: both unusable). */
  workspaceFolderCount?: number;
  /** Is this folder TRUSTED (VS Code Workspace Trust)? False = Restricted Mode: the session runs
   *  as Analyze only, so Build is disabled here and the reason is in its title. */
  workspaceTrusted?: boolean;
  /** The window's root path, EVEN when it no longer exists (the UI must name it). */
  workspaceFolder?: string;
  thinkingMode?: string;
  thinkingLevel?: string;
  /** Per-session chat mode (host truth): analyze (default) or agent. */
  mode?: "analyze" | "agent";
  /** Per-session "Parallel" switch: orchestration/sub-agents enabled. */
  parallel?: boolean;
  /** Which MCP servers and tools THIS session may use (the host is the truth). */
  toolScope?: { mcp: string[]; off: string[] };
  /** True when the models.dev fallback is unreachable and a limit is missing. */
  modelsDevError?: boolean;
  contextWindow?: number;
  /** Slider MAXIMUM for the context window (the model's detected value). */
  maxContextWindow?: number;
  /** Part of the window the INPUT may use (`window − reserve`): the bar's base. */
  contextUsable?: number;
  compactionThresholdPercent?: number;
  /** Landing fill the compaction aims at (explicit session value, else AUTO). */
  compactionTargetPercent?: number;
  /** True when the landing fill is AUTO (an eighth of the trigger). */
  compactionTargetAuto?: boolean;
  /** Whether this session keeps the transcript above a compaction's summary (absent = prune). */
  keepTranscript?: boolean;
  outputTokens?: number;
  /** Slider MAXIMUM for the output tokens (the model's detected value). */
  maxOutputTokens?: number;
  temperature?: number;
  presencePenalty?: number;
  frequencyPenalty?: number;
  topP?: number;
  sampler?: "temperature" | "topP";
  /** Effective concurrent sub-agent cap for the active session (0 = no cap). */
  maxParallelSubAgents?: number;
  /** Per-session Loop Guard sensitivity; undefined = the "medium" preset. */
  loopGuard?: "off" | "low" | "medium" | "high";
  /** Also guard the visible final answer (opt-in; undefined = off). */
  loopGuardResponse?: boolean;
  /** Preset VALUES per sensitivity level (single source: the core). */
  loopGuardPresets?: Record<string, Record<string, number | boolean>>;
  /** The SAVED per-session field values (absent keys fall back to the preset). */
  loopGuardParams?: Record<string, number>;
  /** Editable RANGES for the Loop Guard fields (single source: the core). */
  loopGuardRanges?: { key: string; min: number; max: number; step: number; integer: boolean }[];
  /** Installed Agent Skills (catalog for the Skills card). */
  skills?: { name: string; description: string }[];
  /** MCP servers + status (MCP card). */
  mcp?: {
    servers: Record<
      string,
      {
        command?: string;
        args?: string[];
        env?: Record<string, string>;
        url?: string;
        headers?: Record<string, string>;
        enabled?: boolean;
        /** The user's Analyze declaration (config-file only, see the README). */
        analyze?: "trusted" | "read-only";
        /** Tools the MODEL must not see (default: none). */
        excludeTools?: string[];
      }
    >;
    statuses: {
      name: string;
      ok: boolean;
      enabled: boolean;
      error?: string;
      /** Exposed to the model (what the card shows). */
      toolCount: number;
      /** Everything the server advertises, with the exclusions flagged. */
      tools?: { name: string; description?: string; off?: boolean }[];
    }[];
  };
  contextTokens?: number;
  cachedTokens?: number;
  cachedWrite?: number;
}
export interface InitState {
  sessions: SessionInfo[];
  openIds: string[];
  activeId?: string;
  messages: ChatMsg[];
  config: ConfigState;
  /** Session ids whose agent is streaming (blocks their delete button). */
  workingIds?: string[];
  /** Active session mid-stream: restore the live bubble/thinking/answer. */
  streaming?: boolean;
  liveThinking?: string;
  liveAnswer?: string;
  /** The WHOLE in-flight turn (tool calls + sub-agent bubbles), from the host's
   * per-session engine: the history does not have them until the tool batch
   * commits, so a rebuild must restore them from here. */
  liveTurn?: SessionLiveProjection;
  /** A compaction is running on the active session: the provisional bubble must
   * come back after a rebuild instead of vanishing. */
  compacting?: boolean;
  /** Queue/steer messages typed while working (host re-pushes on reload). */
  pending?: PendingViewItem[];
  /**
   * This page was drawn before the network answered: put the veil up NOW.
   *
   * The host skips the host-model fetches for the first paint after a reload (they are the
   * slow part: every provider, up to a 5 s abort each) and sends this page immediately, so
   * the transcript shows at once instead of a blank area, and the veil says what is still
   * coming. `switchView` — which the `ready` handshake produces — takes it down; the veil's
   * own safety timeout covers a host that never answers.
   */
  veil?: boolean;
  /** Which session the veil names, when the host already knows it. */
  veilName?: string;
  /** Extension version (shown in the empty hero). */
  version?: string;
  /** Cache-busted vscode-webview:// URI of media/icons/harny.svg — the brand mark,
   * on its OWN 15:11 canvas, so a box that names only the height gets the ink
   * exactly (hero, greeting). */
  logoUri?: string;
  /** Publisher credit for the empty hero (name + optional repository URL). */
  brand?: { name: string; url?: string };
}
