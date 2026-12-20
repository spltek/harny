import type { ConfigProvider } from "../config/types";
import type { EventBus } from "../events/event-bus";
import type { ChatMessage } from "../history/types";
import { conversationFaults, describeFaults } from "../history/conversation-validity";
import type { LLMProviderFactory, LLMMessage, Usage } from "../llm/types";
import type { ToolCall, ToolRegistry } from "../tools";
import { toolDefinitionsForMode, type ChatMode } from "../tools/mode-policy";
import type { ToolDefinition } from "../tools/tool";
import type { ToolScope } from "../tools/tool-scope";
import { DELEGATE_TOOL_NAME } from "./orchestration";
import type { SystemPromptBuilder } from "./system-prompt";
import type { LoopGuard } from "./loop-guard";
import { ToolCallAccumulator } from "./tool-call-accumulator";
import { markTruncatedCalls } from "./tool-call-integrity";
import { ThinkingTagParser } from "./thinking-parser";
import type { AgentEvent } from "./types";

const TOOL_SUMMARY_RE = /^🔧 (?:Tool|Tools):/;

/** The transcript-only tool label must never become model-visible content. */
export function isSyntheticToolSummary(content: string): boolean {
  return TOOL_SUMMARY_RE.test(content);
}

/** If no chunk arrives for this long, the provider stream is considered dead. */
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 5 * 60_000;

function streamIdleError(ms: number): Error {
  const e = new Error(
    `The provider stream stalled: no data for ${Math.round(ms / 1000)}s. ` +
      "Check that the server/model is up (it may have crashed or be stuck loading), then retry.",
  );
  e.name = "StreamIdleTimeout";
  return e;
}

/** One provider turn, including the identity, budget and metrics it actually used. */
export interface LlmTurnOutcome {
  content: string;
  toolCalls: ToolCall[];
  thinking: string;
  reasoningDetails?: unknown[];
  finishReason?: string;
  model: string;
  modelProvider?: string;
  contextWindow?: number;
  maxTokens?: number;
  mode: ChatMode;
  reasoningLoop?: boolean;
  answerLoop?: boolean;
  usage?: Usage;
  startedAt: number;
  firstTokenAt?: number;
  endedAt: number;
}

export interface StreamingLlmTurnDeps {
  config: ConfigProvider;
  llmFactory: LLMProviderFactory;
  tools: ToolRegistry;
  turnMode: ChatMode;
  runDelegation: boolean;
  toolScope?: () => ToolScope | undefined;
  systemPrompt: SystemPromptBuilder;
  stateLine(): string;
  conversation(): ChatMessage[];
  setOfferedToolNames(names: string[]): void;
  guard: Pick<LoopGuard, "observeThinking" | "observeAnswer">;
  /** Resolved after request validation, at the same point as the original Agent method. */
  abortSignal(): AbortSignal;
  events: Pick<EventBus<AgentEvent>, "emit">;
  log?: (message: string) => void;
  /** Whether the original diagnostic sink exists (a safe wrapper alone must not enable a timer). */
  heartbeat: boolean;
  streamIdleTimeoutMs?: number;
}

export async function runStreamingLlmTurn(
  deps: StreamingLlmTurnDeps,
  toolDefinitionsOverride?: ToolDefinition[],
): Promise<LlmTurnOutcome> {
  const config = deps.config.get();
  const provider = deps.llmFactory.create(config);
  // Mode-filtered tool set: in Analyze the file-mutating tools stay LISTED but carry
  // the PREVIEW note (so the model knows a write prepares a diff), and the execution
  // side below runs them dry — the tool list is the first layer, never the only one.
  // `exclude` is how Parallel OFF keeps Delegate out of the model's sight entirely.
  // An explicit [] (forced final report) makes the turn tool-less.
  const modeDefs = toolDefinitionsForMode(deps.tools.getAll(), deps.turnMode, {
    exclude: deps.runDelegation ? [] : [DELEGATE_TOOL_NAME],
    // Read at EVERY turn: switching a server (or a built-in) off takes effect on the next one,
    // with nothing to reconnect and nothing to invalidate.
    scope: deps.toolScope?.(),
  });
  const toolDefinitions: ToolDefinition[] = toolDefinitionsOverride ?? modeDefs;
  // Remembered for the `Unknown tool` reply: the model may only be told about what it
  // was actually offered (a forced tool-less turn offers nothing, and says so).
  deps.setOfferedToolNames(toolDefinitions.map((d) => d.name));

  const messages: LLMMessage[] = [
    {
      role: "system",
      content: `${deps.stateLine()}\n\n${deps.systemPrompt.build(deps.turnMode, toolDefinitions)}`,
    },
    ...deps
      .conversation()
      // AN EMPTY assistant turn carries NO information, so it is DROPPED here instead of being
      // refused: a model that answers with reasoning only leaves `content: ""` and no tool call,
      // and refusing the send bricked the session for good (every later request too). Dropping is
      // lossless — nothing to say, nothing lost — and it is the one rule that can be repaired
      // safely. The others (a tool call without its results, an orphan result) are NOT repaired:
      // there the missing half is real data, and the fault is the only signal that a writer
      // produced it.
      .filter((m) => !(m.role === "assistant" && !(m.content ?? "").trim() && !(m.toolCalls?.length ?? 0)))
      .map((m) => ({
        role: m.role,
        // Never send the synthetic tool label to the model (it gets imitated).
        content: m.role === "assistant" && isSyntheticToolSummary(m.content) ? "" : m.content,
        toolCalls: m.toolCalls,
        toolCallId: m.toolCallId,
        images: m.images,
        thinking: m.thinking,
        reasoningDetails: m.reasoningDetails,
      })),
  ];

  // The pairing invariant, at the LAST point before the wire. A violation is
  // rejected by the provider on THIS and on every later request, with a message
  // ("insufficient tool messages following tool_calls") that says nothing about
  // where the damage is, so it is named here instead. Deliberately NOT repaired:
  // a silent fix would hide whichever writer produced it, and this check exists
  // precisely to keep that producer visible.
  const pairing = conversationFaults(messages);
  if (pairing.length > 0) {
    const detail = describeFaults(pairing);
    deps.log?.(`tool-call pairing violation -> request refused: ${detail}`);
    throw new Error(
      `Harny internal error: this conversation is not replayable (${detail}). ` +
        "The request was NOT sent: the provider would reject it, and every request after it. " +
        "This is a bug in Harny, not in the provider — the session cannot continue, but the cause is " +
        "now named here and in Output \u203a Harny.",
    );
  }

  const accumulator = new ToolCallAccumulator();
  let content = "";
  let thinking = "";
  let reasoningDetails: unknown[] | undefined;
  let finishReason: string | undefined;
  let reasoningLoop = false;
  let answerLoop = false;
  const toolCalls: ToolCall[] = [];
  let usage: Usage | undefined;
  let firstTokenAt: number | undefined;

  // Thinking tag parser: some models (Qwen, local LLMs) emit reasoning
  // inside <think>...</think> or <reason>...</reason> embedded in text.
  // We parse these out and emit them as thinking events instead. The parser
  // is stateful across chunks (a block may span several chunks).
  const thinkingParser = new ThinkingTagParser();

  // Per-turn abort: lets the LOOP GUARD cut a runaway reasoning stream
  // WITHOUT cancelling the whole run. A user Stop still aborts through the
  // main signal, which is linked here.
  const mainSignal = deps.abortSignal();
  const turnAbort = new AbortController();
  const linkMainAbort = (): void => turnAbort.abort();
  if (mainSignal.aborted) turnAbort.abort();
  mainSignal.addEventListener("abort", linkMainAbort);

  // Stream watchdog: log the start plus a periodic heartbeat, so a STALLED
  // provider stream is visible after the fact (Output > Harny; persisted to a
  // file when HARNY_DEBUG=1). If a sub-agent "hangs", the last heartbeat shows
  // whether the model stopped emitting, a tool never returned, etc.
  const streamStart = Date.now();
  let chunkCount = 0;
  let lastChunkAt = streamStart;
  deps.log?.(`stream: start model=${config.model} msgs=${messages.length} tools=${toolDefinitions.length}`);
  const heartbeat = deps.heartbeat
    ? setInterval(() => {
        const elapsed = Math.round((Date.now() - streamStart) / 1000);
        const since = Math.round((Date.now() - lastChunkAt) / 1000);
        deps.log?.(
          `stream: waiting ${elapsed}s (${since}s since last chunk) chunks=${chunkCount} ` +
            `content=${content.length}c thinking=${thinking.length}c tools=${toolCalls.length}`,
        );
      }, 15000)
    : undefined;

  // Idle watchdog: abort the turn if the provider sends NOTHING for too long
  // (dead connection / stuck server). Reset on every chunk; armed BEFORE the
  // first chunk so a hung CONNECT (no response headers) is covered too.
  const idleTimeoutMs = deps.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;
  let idleTimedOut = false;
  let idleTimer: NodeJS.Timeout | undefined;
  const armIdle = (): void => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimedOut = true;
      deps.log?.(`stream: idle for ${idleTimeoutMs}ms — aborting the turn`);
      turnAbort.abort();
    }, idleTimeoutMs);
  };
  armIdle();

  try {
    for await (const chunk of provider.stream(messages, turnAbort.signal, toolDefinitions)) {
      chunkCount++;
      lastChunkAt = Date.now();
      armIdle();
      if (chunk.type === "text") {
        // Time to first token: the first CONTENT chunk, not any chunk.
        if (firstTokenAt === undefined) firstTokenAt = Date.now();
        // Emit raw chunk for stream log
        deps.events.emit({ type: "raw_chunk", chunk: chunk.content, kind: "text" });

        // Stream the text, splitting <think>/<reason> blocks into thinking
        // deltas and the rest into visible text deltas, in order.
        for (const ev of thinkingParser.feed(chunk.content)) {
          if (ev.kind === "thinking") {
            thinking += ev.content;
            deps.events.emit({ type: "thinking_delta", content: ev.content });
          } else {
            content += ev.content;
            deps.events.emit({ type: "text_delta", content: ev.content });
          }
        }
      } else if (chunk.type === "thinking") {
        if (firstTokenAt === undefined) firstTokenAt = Date.now();
        // Emit raw chunk for stream log
        deps.events.emit({ type: "raw_chunk", chunk: chunk.content, kind: "thinking" });
        // Forward reasoning content separately and keep it in the message
        thinking += chunk.content;
        deps.events.emit({ type: "thinking_delta", content: chunk.content });
      } else if (chunk.type === "thinking_details") {
        // Structured reasoning blocks (OpenRouter): kept BESIDE the plaintext
        // thinking so they can be passed back verbatim (encrypted reasoning).
        reasoningDetails = chunk.details;
      } else if (chunk.type === "usage") {
        usage = chunk.usage;
        deps.events.emit({ type: "usage", usage: chunk.usage });
      } else if (chunk.type === "finish") {
        finishReason = chunk.reason;
      } else {
        // Emit raw chunk for tool events
        if (chunk.type === "tool_call_start") {
          deps.events.emit({
            type: "raw_chunk",
            chunk: JSON.stringify({ id: chunk.id, name: chunk.name }),
            kind: "tool_start",
          });
        } else if (chunk.type === "tool_call_delta") {
          // Show exactly what the model emitted for the arguments — critical
          // when tool calls come back empty.
          deps.events.emit({ type: "raw_chunk", chunk: chunk.delta, kind: "tool_args" });
        } else if (chunk.type === "tool_call_end") {
          deps.events.emit({
            type: "raw_chunk",
            chunk: JSON.stringify({ index: chunk.index }),
            kind: "tool_end",
          });
        }
        const completed = accumulator.handle(chunk);
        if (completed) {
          toolCalls.push(completed);
          deps.events.emit({ type: "tool_call", toolCall: completed });
        }
      }

      // Within-turn reasoning loop: cut the stream and let the caller nudge.
      if (!reasoningLoop && deps.guard.observeThinking(thinking)) {
        reasoningLoop = true;
        turnAbort.abort();
        break;
      }

      // Within-turn RESPONSE loop (opt-in): cut the visible answer and nudge.
      if (!answerLoop && deps.guard.observeAnswer(content)) {
        answerLoop = true;
        turnAbort.abort();
        break;
      }
    }
  } catch (err) {
    // A real user Stop must propagate; an idle-timeout must be reported as an
    // error; a guard-initiated cut must not.
    if (mainSignal.aborted) throw err;
    if (idleTimedOut) throw streamIdleError(idleTimeoutMs);
    if (!reasoningLoop && !answerLoop) throw err;
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    if (idleTimer) clearTimeout(idleTimer);
    mainSignal.removeEventListener("abort", linkMainAbort);
  }

  // A user Stop must end the run even when the provider resolved the stream
  // cleanly instead of throwing (some providers/mocks do).
  if (mainSignal.aborted) {
    const abortErr = new Error("Aborted");
    abortErr.name = "AbortError";
    throw abortErr;
  }
  // Same for an idle timeout that a mock provider may not have surfaced.
  if (idleTimedOut) throw streamIdleError(idleTimeoutMs);

  deps.log?.(
    `stream: end after ${Math.round((Date.now() - streamStart) / 1000)}s chunks=${chunkCount} ` +
      `content=${content.length}c thinking=${thinking.length}c tools=${toolCalls.length} finish=${finishReason ?? "-"}`,
  );
  return {
    content,
    // A turn stopped by the output budget leaves HALF an argument on the wire: the fact is
    // stamped on each call here, where `finishReason` is known, so the executor can refuse it
    // without the agent carrying any state (see tool-call-integrity.ts).
    toolCalls: markTruncatedCalls(toolCalls, finishReason),
    thinking,
    reasoningDetails,
    finishReason,
    reasoningLoop,
    answerLoop,
    usage,
    // Identity of the turn: the model may differ from the previous one (the
    // user switches mid-session), and so may the budget it runs with…
    model: config.model,
    modelProvider: config.activeProvider,
    contextWindow: config.contextWindow,
    maxTokens: config.maxTokens,
    // …and so may the MODE: a run that does not orchestrate adopts a switch at a turn
    // boundary, so one run can hold Analyze and Build turns side by side, and this is what
    // tells them apart.
    mode: deps.turnMode,
    startedAt: streamStart,
    firstTokenAt,
    endedAt: Date.now(),
  };
}
