import type { ChatMessage, MessageAttachment } from "../history/types";
import type { AttachmentPart } from "../../chat/attachment-types";
import type { AgentEvent } from "./types";
import type { ChatMode } from "../tools/mode-policy";
import type { LoopGuardOptions } from "./loop-guard";

/** Optional payload for {@link ChatController.send}. */
export interface SendOptions {
  /** Data-URI images (multimodal content). */
  images?: string[];
  /** Attached-file metadata, echoed in the user bubble. */
  attachments?: MessageAttachment[];
  /** Text to show in the UI when the LLM `content` differs (file contents inlined). */
  displayText?: string;
  /** Per-attachment parts, so a Delegate can hand each sub-agent only the
   * attachments its sub-task needs (indices in the numbered list). */
  attachmentParts?: AttachmentPart[];
}

/**
 * The contract the chat UI needs from the agent. Keeps the webview layer
 * decoupled from the concrete Agent implementation (Dependency Inversion).
 */
export interface ChatController {
  readonly streaming: boolean;
  /** Did the run that just finished STOP on its own terms — the dry run is ready and Analyze
   * has nothing left to reach? The host reads it right after `send` returns: the parked steers
   * must go back to the composer and the queue must not drain, because the next step is the
   * mode switch, not another Analyze run. */
  readonly stoppedOnPreviews: boolean;
  /** The mode the RUN in flight is actually enforcing — not the choice made for it (see
   * Agent.runMode). The UI paints the mode pill from this: the choice can move ahead of the run
   * (a switch is accepted at once and lands at the next turn boundary of a run that does not
   * orchestrate), and painting the choice over the run is how the pill came to say "Build" over
   * a turn that could only read. Idle: the next run's choice. */
  readonly runMode: ChatMode;
  /** Whether the run in flight orchestrates (see Agent.runDelegation): with Parallel ON a switch
   * can only land on the next RUN, with it OFF on the next TURN. Idle: the pending choice. */
  readonly runParallel: boolean;
  getMessages(): ChatMessage[];
  send(text: string, options?: SendOptions): Promise<void>;
  /**
   * Inject a user message into the RUNNING loop (soft steering): it is added to
   * the history at the next turn boundary, so the model sees it on its next
   * request without restarting the run. `id` correlates the pending bubble in
   * the UI; a no-op when the agent is not streaming (the host queues instead).
   */
  steer(id: string, text: string, options?: SendOptions): void;
  /** Drop a queued steer before it is applied at a turn boundary. */
  cancelSteer(id: string): void;
  abort(): void;
  /** Abort ONE running sub-agent (Delegate bubble) without stopping the whole
   * run. The orchestrator still receives that Delegate's tool result
   * ("aborted"), so it can continue with the remaining work. No-op when the
   * given tool-call id is not a live sub-agent. */
  abortSubAgent(toolCallId: string): void;
  onEvent(handler: (event: AgentEvent) => void): () => void;
  /** Queue a user message without starting the agent loop (used by context-menu commands). */
  addUserMessage(content: string): void;
  /**
   * Set the chat mode: "analyze" (read-only) or "agent" (full tool access).
   * Defaults to analyze.
   */
  setMode(mode: ChatMode): void;
  /**
   * Enable/disable orchestration (sub-agents) — the UI "Parallel" toggle.
   * When off, the Delegate tool is hidden and refused.
   */
  setDelegation(enabled: boolean): void;
  /** Apply the per-session concurrent sub-agent cap (undefined = inherit the
   * config default; 0 = explicitly no cap). */
  setMaxParallelSubAgents(cap: number | undefined): void;
  /** Apply the per-session Loop Guard options (resolved from the three knobs). */
  setLoopGuardOptions(options: LoopGuardOptions): void;
}
