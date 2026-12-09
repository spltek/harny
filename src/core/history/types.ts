import type { ToolCall } from "../tools/tool";

/**
 * Per-turn metrics captured from the provider stream: the REAL token usage of
 * the turn plus its wall-clock timings. Persisted WITH the message (the JSON
 * `data` column), so the UI can show a badge and the host can reuse real
 * counts instead of only estimating.
 */
export interface MessageMeta {
  /**
   * Which model (and named provider) SERVED this turn. Stored per message
   * because a session can switch model/provider at any point: without it the
   * token counts below have no unit and no budget (llama-local 32k, OpenRouter
   * 200k, opencode 1M in the SAME transcript).
   */
  model?: string;
  provider?: string;
  /**
   * The MODE this turn ran under. Stored per message for the same reason as the model:
   * the switch now works while a run is going, so a transcript can hold Analyze and Build
   * turns side by side — and the badge under each answer is where you tell them apart
   * without digging into the log. (Analyze turns prepared previews; Build turns wrote.)
   */
  mode?: "analyze" | "agent";
  /**
   * The context window and output budget VIGENT for this turn. Recorded so an
   * old turn stays interpretable even after the provider entry, the model
   * list or the window itself changes.
   */
  contextWindow?: number;
  maxTokens?: number;
  /** Input tokens of the WHOLE prompt for this turn (provider-reported). */
  inputTokens?: number;
  /** Tokens generated in this turn (provider-reported). */
  outputTokens?: number;
  /** Total tokens for this turn (provider-reported). */
  totalTokens?: number;
  /** Input tokens served from the provider's prompt cache. */
  cachedTokens?: number;
  /** Tokens written INTO the provider's prompt cache. */
  cachedWriteTokens?: number;
  /** Wall-clock epoch (ms) when the turn started. */
  startedAt?: number;
  /** Wall-clock epoch (ms) of the FIRST streamed token. */
  firstTokenAt?: number;
  /** Wall-clock epoch (ms) when the turn finished. */
  endedAt?: number;
  /** Time to first token (ms). */
  ttftMs?: number;
  /** Total turn duration (ms). */
  durationMs?: number;
}

/** Files attached to a user message (metadata only; shown in its bubble). */
export interface MessageAttachment {
  name: string;
  path: string;
  size: number;
  /** True for image attachments (rendered large in the bubble). The data URI
   * lives in the message's `images` field (persisted), so it is not duplicated. */
  isImage?: boolean;
}

export interface ChatMessage {
  role: "user" | "assistant" | "system" | "tool";
  content: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  timestamp: number;
  /** Messages marked uiOnly are shown in the chat UI but excluded from LLM context. */
  uiOnly?: boolean;
  /** True for the SYNTHETIC prompt/response pair that replaces a compacted span:
   * rendered as an orange bubble + an assistant reply, but NOT a real user turn
   * (so it gets no ✂ cut / ⎇ branch key). */
  synthetic?: boolean;
  /**
   * Set on the pair a compaction left behind when that compaction DROPPED the transcript above it
   * (the session does not keep its history, see `keepTranscript`).
   *
   * What sits above such a checkpoint can only be the leftover a summary request was too small to
   * READ — text no state document covers — so the next compaction must keep it. Without this bit
   * it could not tell that leftover from the span it just summarized, and would delete the one
   * part of the conversation nothing else preserves.
   */
  pruned?: boolean;
  /** Analyze prepared changes (previews) that are NOT applied: the UI shows the
   * highlighted "Switch to Build" call to action. Driven by the real condition
   * (a preview was prepared), not by a marker in the text. */
  previewPrepared?: boolean;
  /** Analyze was BLOCKED by the mode (nothing could be prepared): the same CTA, worded for the
   * step that needs Build rather than for changes waiting to be applied. */
  buildRequired?: boolean;
  /** A HARNESS-injected prompt (loop guard / delegation / budget), NOT the user
   * typing: rendered with the Harny robot at the start. */
  harness?: boolean;
  /** A user message injected MID-RUN via soft steering (not a new run): the
   * UI marks it so a mid-flight correction is recognizable in the transcript. */
  steer?: boolean;
  /** Reasoning/thinking text for assistant messages (shown as a collapsible block). */
  thinking?: string;
  /**
   * Per-turn metrics (real token usage + timings) for assistant messages. Shown
   * as a compact badge under the bubble and reused for context accounting.
   */
  meta?: MessageMeta;
  /**
   * Structured OpenRouter reasoning blocks captured from the stream, persisted
   * and passed back verbatim on later turns (encrypted/summarized reasoning).
   */
  reasoningDetails?: unknown[];

  /**
   * Data-URI images attached to a user message (multimodal).
   *
   * The BYTES live here, not a path — decided by measurement, not taste: across a real store
   * (1743 messages) 8 messages carried images for 346KB, 7% of the 4.9MB of message JSON, and the
   * largest single message was 335KB. A path would need the webview to resolve it (CSP, a host call
   * per bubble), a second read path for old sessions, and would break the moment an attachment's
   * file is swept or the folder is moved — all to save single-digit percentages. What the store
   * keeps is therefore the transcript as it was SENT: it renders with no filesystem at all.
   */
  images?: string[];
  /**
   * Files attached to a user message. Their contents are INLINED into `content`
   * for the LLM, while these stay as metadata so the bubble can show "sent with
   * these documents" without dumping the whole file into the transcript.
   */
  attachments?: MessageAttachment[];
  /**
   * Text to SHOW in the UI when it differs from the LLM `content` (e.g. an
   * attachment-only send stores the file contents in `content`, but the bubble
   * should display the typed prompt). Falls back to `content` when absent.
   */
  displayText?: string;
}
