import type { ConfigProvider } from "../config/types";
import { requiresApiKey } from "../config/requires-api-key";
import { describeFetchError } from "../tools/url-utils";
import { workspaceGoneToolRefusal } from "./workspace-gone";
import type { EventBus } from "../events/event-bus";
import type { ChatHistory } from "../history/chat-history";
import type { ChatMessage, MessageMeta } from "../history/types";
import {
  isContextOverflowError,
  isRequestRejection,
  matchedOverflowSignature,
  overflowLimitFromError,
} from "../llm/context-overflow";
import { estimateTokens } from "../sessions/compactor";
import { IMAGE_TOKENS, type ImageFacts } from "./tool-images";
import type { LLMProviderFactory, Usage } from "../llm/types";
import type { Tool, ToolCall, ToolRegistry, ToolResult } from "../tools";
import { DEFAULT_ANALYZE_POLICY, type AnalyzePolicy } from "../tools/tool";
import { unknownToolMessage } from "../tools/unknown-tool";
import { DEFAULT_CHAT_MODE, analyzeRefusalMessage, isAnalyzeMode, type ChatMode } from "../tools/mode-policy";
import type { ToolDefinition } from "../tools/tool";
import { declaresReadOnlyInAnalyze, type ToolScope } from "../tools/tool-scope";
import type { ChatController, SendOptions } from "./chat-controller";
import type { PreparedChange } from "./types";
import {
  DELEGATE_TOOL_NAME,
  formatSubAgentAborted,
  formatSubAgentError,
  parseDelegateSpec,
  planToolExecution,
  runWithConcurrency,
  type DelegateSpec,
  type PlannedCall,
} from "./orchestration";
import type { SystemPromptBuilder } from "./system-prompt";
import type { AttachmentPart } from "./attachments";
import { LoopGuard, DEFAULT_LOOP_GUARD_OPTIONS, type LoopDecision, type LoopGuardOptions } from "./loop-guard";
import { argumentIntegrityRefusal } from "./tool-call-integrity";
import type { AgentEvent } from "./types";
import { PreviewRunState } from "./preview-run-state";
import { projectLlmConversation } from "./llm-conversation";
import { isSyntheticToolSummary, runStreamingLlmTurn, type LlmTurnOutcome } from "./llm-turn";

/** Default cap on concurrently-running sub-agents when neither the session nor
 * the config sets one (the "Parallel sub-agents" control defaults to ON/4). */
export const DEFAULT_MAX_PARALLEL_SUB_AGENTS = 4;

export interface AgentDeps {
  config: ConfigProvider;
  llmFactory: LLMProviderFactory;
  tools: ToolRegistry;
  /** Which tools THIS session may use (MCP servers on, built-ins off). Read per turn; absent =
   *  nothing restricted (a session written before per-session scopes existed). */
  toolScope?: () => ToolScope | undefined;
  history: ChatHistory;
  events: EventBus<AgentEvent>;
  systemPrompt: SystemPromptBuilder;
  /** Maximum number of LLM turns per user message. Undefined = no cap
   * (the orchestrator runs until it answers or the user Stops; the loop guard
   * stops degenerate loops). Sub-agents may pass a finite cap. */
  maxTurns?: number;
  /** Whether this agent may launch sub-agents via Delegate (default true).
   * Sub-agents pass false, capping orchestration depth at 1. */
  allowDelegation?: boolean;
  /** Session-scoped runner for delegated sub-tasks. Required to execute a
   * Delegate call. `onEvent` forwards the sub-agent's live events (thinking /
   * text / tools) so the UI can stream them inside the sub-agent bubble. */
  spawnSubAgent?: (
    spec: DelegateSpec,
    onEvent?: (event: import("./types").SubAgentEvent) => void,
    /** Parent abort signal: lets the runner abort a sub-agent that starts
     * AFTER Stop (closes the start/abort race). */
    signal?: AbortSignal,
    /** The Delegate tool-call id: registers the sub-agent so the host can abort
     * JUST this one from its UI bubble. */
    toolCallId?: string,
    /** Called when the sub-agent prepares an Analyze preview, so the
     * orchestrator can surface the "Switch to Build" CTA for delegated work. */
    onPreviewPrepared?: (change: PreparedChange) => void,
  ) => Promise<ToolResult>;
  /** Called by abort() so the parent can cascade Stop to active sub-agents. */
  onAbort?: () => void;
  /** Abort ONE running sub-agent by its Delegate tool-call id (per-sub-task
   * Stop). No-op when that sub-agent is not running. */
  abortSubAgent?: (toolCallId: string) => void;
  /** When the turn budget is exhausted, run ONE final tool-less turn that asks
   * the model for its report, instead of stopping with a bare "turn limit"
   * note. Sub-agents set this so the caller always gets a usable report. */
  forceFinalReportOnLimit?: boolean;
  /** Optional diagnostic sink (wired to the "Output > Harny" channel). One
   * line per turn + one per loop/stop decision, so a run can be diagnosed
   * after the fact without the in-memory raw stream. Never throws. */
  log?: (message: string) => void;
  /** Idle-stream watchdog: abort a turn when the provider sends NO chunk for
   * this long (undefined = {@link DEFAULT_STREAM_IDLE_TIMEOUT_MS}). */
  streamIdleTimeoutMs?: number;
  /** Optional per-session Loop Guard options (resolved from the session's three
   * knobs). Undefined = the "medium" preset. */
  loopGuard?: LoopGuardOptions;
  /** Called (and awaited) at the START of every turn, before the LLM request.
   * The host uses it to auto-compact MID-RUN when the context threshold is
   * exceeded: it compacts at a step boundary, then the run continues. It
   * receives the run's abort signal so a user Stop cancels the compaction. */
  onTurnBoundary?: (signal: AbortSignal) => Promise<void> | void;
  /** Called when the provider REJECTED a request because the input was too big:
   * the host compacts the session in place and answers whether anything changed.
   * When it did, the agent sends the SAME turn again — the safety net under every
   * budget calculation, since our estimate is a heuristic and the declared window
   * can be wrong. See {@link Agent.runLlmTurnWithOverflowRecovery}.
   * `evidence` carries what the rejection revealed: the provider's own wording
   * family, and the context LIMIT when it stated one (let the host adopt it). */
  onContextOverflow?: (signal: AbortSignal, evidence: ContextOverflowEvidence) => Promise<boolean> | boolean;
  /** The USABLE context of the current turn (window − output reserve). Used to
   * decide whether a rejection we cannot read was about size, and to size the
   * masking of old tool results. Absent = those two features stay off. */
  contextBudget?: () => number;
  /** WHOSE run this is. A tool that persists an artefact scopes it here (see
   * ToolContext.sessionId), so the file can be found and removed with the session it
   * belongs to. The agent is already per-session (the host builds one per tab), so this
   * is a value, not a lookup: nothing to race, nothing to keep in sync.
   *
   * Absent = no session scope (tests, a headless run): a tool then persists nothing. */
  sessionId?: string;
  /** Working directory, used to resolve delegate `resources` for the safe
   * parallelism decision (relative vs absolute paths must MATCH). */
  cwd?: () => string;
  /**
   * What a FILE the model should SEE looks like from the host's side (see tool-images.ts): `Read`
   * can only hand the model an address, and these turn it back into a picture for the CURRENT turn.
   * `facts` is the cheap question ("is this an image at all, and how big", head only); `pixels` is
   * the expensive one, asked only when the bytes will actually be sent. Absent = the note stays the
   * only trace.
   */
  toolImages?: {
    facts: (path: string) => ImageFacts | undefined;
    pixels: (path: string) => string | undefined;
  };
  /**
   * Is the session's workspace root still usable (configured AND on disk)? The ONE
   * precondition of using it: when it says `false`, no tool call runs — every tool would
   * fail locally ("0 files found" reads as an empty project, and a model re-creates what it
   * thinks is missing). The host's watcher STOPS the run on the same condition; this is the
   * net for the window before its poll.
   *
   * Absent = NO CHECK, i.e. inert: tool-only contexts and tests have no workspace to assert.
   * "No root configured" and "the root was deleted" are different states, and only the
   * second one is a reason to stop work.
   */
  workspaceReady?: () => boolean;
  /**
   * Is this window's folder TRUSTED (VS Code Workspace Trust)? `false` = Restricted Mode.
   *
   * It does not refuse anything on its own: it changes what a mode can MEAN. Build is a promise
   * to write and to run, and that promise is not ours to make in a folder the user has not
   * vetted, so `setMode("agent")` resolves to Analyze here — see {@link Agent.setMode}. The panel
   * refuses the switch (and says why) before it ever gets this far; this is the layer that cannot
   * be bypassed, whatever the caller is: a persisted preference from a trusted folder, a reload,
   * a sub-agent that inherited "write" access.
   *
   * Absent = TRUSTED: tool-only contexts and tests have no Workspace Trust to consult, and
   * "nobody told me" must never silently downgrade a real session.
   */
  workspaceTrusted?: () => boolean;
  /** Called when a SUB-AGENT prepared an Analyze preview (dry-run). */
  onPreviewPrepared?: (change: PreparedChange) => void;
  /** Called when a tool ACTUALLY changed a file (Build mode, not a preview):
   * lets the parent track what a run/sub-agent touched. */
  onFileChanged?: (change: PreparedChange) => void;
}

/** What a context-overflow rejection revealed. */
export interface ContextOverflowEvidence {
  /** Which provider family's wording matched (for the dev log). */
  signature?: string;
  /** The context limit the provider STATED, when its message carried one. The
   * caller should adopt it: it is the model's real window, where the configured
   * one may be a guess (see context-overflow.ts: overflowLimitFromError). */
  limitTokens?: number;
}

/**
 * Orchestrates the agent loop: LLM turn -> tool calls -> tool execution ->
 * continuation. All collaborators are injected (Dependency Injection).
 */
export class Agent implements ChatController {
  private abortController: AbortController | null = null;
  private _streaming = false;
  /** Chat mode: "analyze" (read-only) by default — see setMode(). */
  private _mode: ChatMode = DEFAULT_CHAT_MODE;
  /** The mode THIS RUN was born with: frozen for the whole run (Parallel with it, see
   * `runDelegation`).
   *
   * Mode and Parallel are behaviour policies, not request parameters — but they are
   * SAFETY policies: "Analyze" is a promise that nothing is written, and every request of a
   * turn (system prompt, tool definitions, preview/write policy) reads THIS one value — so the
   * policies of a turn are one decision and cannot tear. When they move, they move at the turn
   * boundary and nowhere else: a switch made mid-run is accepted and lands on the whole next
   * turn, never inside one.
   *
   * A run that ORCHESTRATES does not follow the switch at all, and the cases that proved why
   * were real: a writer sub-agent launched before a switch kept writing while the pill said
   * Analyze, and a switch to Build cancelled the "nothing has been applied" footer on files
   * that were still untouched. A sub-agent in flight was given a contract (`spec.access`) and
   * the report it will write is only true if that contract held for the whole run — so there
   * the mode is frozen to the last tool result. Want it sooner? Stop — that is what Stop is
   * for. */
  private turnMode: ChatMode = DEFAULT_CHAT_MODE;
  /** Parallel, frozen for the WHOLE run (a run that starts without orchestration does not
   * acquire sub-agents halfway, and one that starts with it does not lose them under a flip)
   * and, unlike `turnMode`, never re-read at a turn boundary. It is also what decides whether
   * `turnMode` may follow a switch: the two are the same decision. `delegationEnabled` stays
   * the PENDING choice (what the next run will use). */
  private runDelegation = false;
  /** The tool names the model was OFFERED this turn — what an `Unknown tool` reply must
   * list. Not the whole registry: a tool switched off for the session is not an option,
   * and naming it would send the model into a second refusal. */
  private offeredToolNames: string[] = [];
  /** Loop detection/breaking state (reset per run). */
  private readonly guard: LoopGuard;
  /** Per-session concurrent sub-agent cap: undefined = fall back to the config
   * default (then DEFAULT_MAX_PARALLEL_SUB_AGENTS); 0 = explicitly no cap. */
  private parallelCap: number | undefined;
  /** Preview/refusal evidence and the one-shot next-step prompts for this run. */
  private readonly previews = new PreviewRunState();
  /** Per-attachment parts of the CURRENT user message, forwarded to sub-agents. */
  private currentAttachmentParts: AttachmentPart[] = [];
  /** Delegate tool-call ids the user aborted from the UI. A running one is
   * aborted through `abortSubAgent`; a QUEUED one is recorded here so it is
   * skipped when its turn comes and reported to the orchestrator as
   * aborted. Cleared per run. */
  private readonly abortedDelegates = new Set<string>();
  /** Whether the forced final-report turn already ran (turn-budget exhausted). */
  private forcedFinalReport = false;
  /** Did the run END by policy — the dry run was ready and Analyze has nothing left to reach?
   * Read by the host after `send` returns: it must not drain the parked messages then, because
   * the next thing the user does is switch mode, not start another Analyze run (see
   * `SessionEngine.send`). Reset per run, so it only ever describes the run just finished. */
  private _stoppedOnPreviews = false;
  /** Cap: may this agent EVER delegate? Sub-agents pass false (depth 1). */
  private readonly mayDelegate: boolean;
  /** Runtime toggle: the UI "Parallel" switch enables orchestration. */
  private delegationEnabled = false;
  /** Soft-steer messages waiting for the next turn boundary. Each carries the
   * UI id so it can be cancelled before it is applied. Cleared per run. */
  private pendingSteers: { id: string; content: string; options: SendOptions }[] = [];

  constructor(private deps: AgentDeps) {
    this.mayDelegate = deps.allowDelegation !== false;
    this.guard = new LoopGuard(deps.loopGuard ?? DEFAULT_LOOP_GUARD_OPTIONS);
  }

  /** Enable/disable orchestration (sub-agents) — the "Parallel" toggle. Takes effect on
   * the NEXT run (see runDelegation): a run in flight keeps the policy it started with. */
  setDelegation(enabled: boolean): void {
    this.delegationEnabled = enabled && this.mayDelegate;
  }

  /** Apply the per-session concurrent sub-agent cap (undefined = inherit the
   * config default; 0 = no cap). Re-asserted by the host before each run. */
  setMaxParallelSubAgents(cap: number | undefined): void {
    this.parallelCap = cap;
  }

  /** Apply the per-session Loop Guard options (the three resolved knobs). */
  setLoopGuardOptions(options: LoopGuardOptions): void {
    this.guard.setOptions(options);
  }

  /** Switch chat mode: "analyze" (read-only) or "agent" (full tools). Always ACCEPTED, and it
   * lands at the next boundary that is free to take it (see turnMode): the next TURN of a run
   * that does not orchestrate, the next RUN of one that does.
   *
   * An UNTRUSTED folder (Restricted Mode) can only ever resolve to Analyze: Build is a promise to
   * write and to run, and that is exactly what Workspace Trust is asked about. The coercion lives
   * here — the one place every caller goes through — so no path (a saved preference, a reload, a
   * sub-agent with write access) can talk itself into Build. */
  setMode(mode: ChatMode): void {
    const trusted = this.deps.workspaceTrusted?.() ?? true;
    this._mode = mode === "agent" && trusted ? "agent" : DEFAULT_CHAT_MODE;
  }

  /**
   * The mode the NEXT run will use — i.e. what {@link setMode} actually ACCEPTED, not what the
   * caller asked for (Restricted Mode resolves "agent" to Analyze). Read by callers that must
   * REPORT what happened instead of assuming it: a sub-agent whose "write access" was resolved to
   * Analyze prepared previews, and its report has to say so, or the orchestrator is told a
   * write succeeded when nothing was written.
   */
  get mode(): ChatMode {
    return this._mode;
  }

  /** The mode the run in flight is ACTUALLY using right now — not the choice made for it.
   *
   * Read by the UI to paint the mode pill, and the distinction is the whole point: `mode` is
   * what the NEXT turn will use (a switch is accepted immediately), while this is what the
   * CURRENT turn is enforcing. Painting `mode` over a live run is how the pill came to say
   * "Build" over a turn that could only read. When the two differ the run is mid-switch, and
   * the UI has a word for that (pending). Idle: the next run's choice, since that is all
   * there is. */
  get runMode(): ChatMode {
    return this._streaming ? this.turnMode : this._mode;
  }

  /** Whether the run in flight orchestrates (see `runDelegation`); the UI needs it to know if
   * a switch can land on the next TURN or only on the next RUN. Idle: the pending choice. */
  get runParallel(): boolean {
    return this._streaming ? this.runDelegation : this.delegationEnabled;
  }

  get streaming(): boolean {
    return this._streaming;
  }

  /** Did the run that just finished STOP itself because the dry run was ready (see
   * `shouldStopOnPreviews`)? The host reads it right after `send` to keep the parked messages
   * parked instead of firing them into an Analyze run nobody asked for. */
  get stoppedOnPreviews(): boolean {
    return this._stoppedOnPreviews;
  }

  getMessages(): ChatMessage[] {
    return this.deps.history.all();
  }

  onEvent(handler: (event: AgentEvent) => void): () => void {
    return this.deps.events.subscribe(handler);
  }

  addUserMessage(content: string): void {
    this.deps.history.add({ role: "user", content, timestamp: Date.now() });
  }

  /**
   * Soft steering: queue a user message for the NEXT turn boundary. Nothing is
   * interrupted — the in-flight LLM stream and tool batch finish, then the
   * merged message is added to the history and the model sees it on its next
   * request. In Parallel, this simply waits for the sub-agent batch to finish,
   * after which the orchestrator re-plans from the correction.
   */
  steer(id: string, content: string, options: SendOptions = {}): void {
    if (!content.trim() && !options.images?.length && !options.attachments?.length) return;
    this.pendingSteers.push({ id, content, options });
  }

  /** Drop a queued steer before it reaches a boundary (no-op once applied). */
  cancelSteer(id: string): void {
    this.pendingSteers = this.pendingSteers.filter((s) => s.id !== id);
  }

  /**
   * Apply ALL queued steers at a turn boundary as ONE merged user message:
   * the model sees a single correction turn (no consecutive user messages) and
   * the transcript shows a single steer bubble. Each steer stayed individually
   * cancellable until this point.
   */
  private drainSteers(): void {
    if (this.pendingSteers.length === 0) return;
    const steers = this.pendingSteers;
    this.pendingSteers = [];
    const content = steers.map((s) => s.content).join("\n\n");
    const displayText = steers.map((s) => s.options.displayText ?? s.content).join("\n\n");
    const images = steers.flatMap((s) => s.options.images ?? []);
    const attachments = steers.flatMap((s) => s.options.attachments ?? []);
    const parts = steers.flatMap((s) => s.options.attachmentParts ?? []);
    if (parts.length > 0) this.currentAttachmentParts = parts;
    this.deps.history.add({
      role: "user",
      content,
      images: images.length > 0 ? images : undefined,
      attachments: attachments.length > 0 ? attachments : undefined,
      displayText,
      steer: true,
      timestamp: Date.now(),
    });
    // Carry the SAME two fields the history entry above got, so the LIVE bubble
    // is rendered from the same data as the one rebuilt from the transcript.
    // Without them the attachments reached the model but never the bubble.
    this.deps.events.emit({
      type: "steer_applied",
      ids: steers.map((s) => s.id),
      content: displayText,
      ...(images.length > 0 ? { images } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
    });
  }

  abort(): void {
    this.abortController?.abort();
    // Cascade the stop to any sub-agents this run launched.
    this.deps.onAbort?.();
    // Do NOT set _streaming = false here. Let send()'s finally block do it.
    // Otherwise a new send() can start before the previous one's cleanup finishes.
  }

  /** Abort ONE sub-agent (Delegate bubble) without stopping the whole run. The
   * orchestrator still receives that Delegate's tool result ("aborted") and
   * continues. A QUEUED sub-agent is skipped when its turn comes. */
  abortSubAgent(toolCallId: string): void {
    if (!toolCallId) return;
    this.abortedDelegates.add(toolCallId);
    this.deps.abortSubAgent?.(toolCallId);
  }

  async send(userMessage: string, options: import("./chat-controller").SendOptions = {}): Promise<void> {
    const images = options.images;
    this.deps.history.add({
      role: "user",
      content: userMessage,
      images: images && images.length > 0 ? images : undefined,
      attachments: options.attachments && options.attachments.length > 0 ? options.attachments : undefined,
      displayText: options.displayText,
      timestamp: Date.now(),
    });
    this.currentAttachmentParts = options.attachmentParts ?? [];

    const config = this.deps.config.get();
    if (requiresApiKey(config)) {
      this.reportError(
        `No API key configured for ${config.baseUrl}. ` +
          "Local models (localhost/127.0.0.1) don't need a key: point `harny.baseUrl` at your local server. " +
          "Otherwise set `harny.apiKey` in VS Code settings, create a config file in the extension storage folder, " +
          "or set the OPENAI_API_KEY environment variable.",
      );
      this.deps.events.emit({ type: "done" });
      return;
    }

    this.abortController = new AbortController();
    this._streaming = true;
    this.log(`send: mode=${this._mode} parallel=${this.delegationEnabled ? "ON" : "OFF"}`);
    // The run's policies are decided HERE, once for all of it (see turnMode): from this
    // point a switch is accepted by the UI — which marks it as pending — and lands at the
    // next TURN BOUNDARY (the next turn, not the next run, unless this run orchestrates).
    // Nothing already emitted keeps a meaning it was not given.
    this.turnMode = this._mode;
    this.runDelegation = this.delegationEnabled;
    this.emitRunPolicy();
    this.guard.reset();
    this.previews.reset();
    this.forcedFinalReport = false;
    this._stoppedOnPreviews = false;
    this.abortedDelegates.clear();
    this.pendingSteers = [];
    try {
      await this.runTurns(0);
      // The run has just committed its LAST word, so this is the one moment the prompt cannot land
      // on top of a turn still being written (see `raiseCta`). Runs that end without a turn of
      // their own (max turns, a quiet model, a loop the guard broke) arrive here too — and they are
      // the ones where the reader has nothing else to go on.
      this.raiseCta();
      this.deps.events.emit({ type: "done" });
    } catch (err: any) {
      if (err.name === "AbortError") {
        // The reader pressed Stop: their own interruption is the last word, and a modal over it
        // would be the intrusion the placement exists to avoid.
        this.deps.events.emit({ type: "done" });
      } else {
        // Mid-conversation failure (network/API): include it in the LLM story
        // too, so the model knows the previous turn errored (coherent state).
        this.reportError(describeFetchError(err), true);
        // An error bubble is an ending like any other: the previews it left behind are still the
        // reader's next step, and the bubble is already on screen when the prompt asks.
        this.raiseCta();
        this.deps.events.emit({ type: "done" });
      }
    } finally {
      this._streaming = false;
      this.abortController = null;
    }
  }

  /**
   * Record an error bubble in the transcript (and optionally in the LLM's
   * story). auth/config errors stay uiOnly (the model cannot act on them);
   * mid-conversation fetch/API errors are passed to the model so it knows the
   * previous turn failed and can react coherently.
   */
  private reportError(content: string, includeInContext = false): void {
    this.deps.history.add({
      role: "assistant",
      content: content.startsWith("❌") ? content : `❌ ${content}`,
      timestamp: Date.now(),
      ...(includeInContext ? {} : { uiOnly: true }),
    });
    this.deps.events.emit({ type: "error", error: content });
  }

  private async runTurns(turn: number): Promise<void> {
    // Turn boundary: apply any soft-steer messages FIRST, so the history order
    // stays valid (after the previous assistant + tool results) and the LLM
    // request below already carries the correction.
    this.drainSteers();
    // Turn boundary: the host may auto-compact here (threshold exceeded) so a
    // long run compacts at a step boundary and CONTINUES. Awaited so the next
    // LLM request already sees the compacted history.
    if (this.deps.onTurnBoundary) {
      try {
        await this.deps.onTurnBoundary(this.abortController!.signal);
      } catch (err: any) {
        this.log(`onTurnBoundary failed: ${err?.message ?? String(err)}`);
      }
    }
    // No default turn budget: the user keeps control and can abort manually
    // (the Stop button). The cap ONLY applies when a caller opts in via
    // `maxTurns` (e.g. a future config option or a unit test).
    const maxTurns = this.deps.maxTurns ?? Infinity;
    if (turn >= maxTurns) {
      // Budget exhausted. If enabled (sub-agents), force ONE final turn with
      // NO tools so the model synthesises a report from what it already has —
      // otherwise every heavy sub-agent would return a raw "turn limit" note.
      if (this.deps.forceFinalReportOnLimit && !this.forcedFinalReport) {
        this.forcedFinalReport = true;
        this.addHarnessNudge(
          "Tool budget exhausted. Do NOT call any more tools. Reply NOW with your final report " +
            "(what you did, key findings/results, files touched, blockers).",
        );
        this.commitFinalNote(await this.runLlmTurn([]), "(no report produced)");
        return;
      }
      // Bounded, but say so: a silent stop looks like a hang. This branch only
      // runs when maxTurns is explicitly configured.
      this.deps.history.add({
        role: "assistant",
        content: `⏹ Stopped: reached the ${maxTurns}-turn limit.`,
        timestamp: Date.now(),
      });
      return;
    }

    this.guard.beginTurn();
    // The TURN's policies, at the boundary and nowhere else (see turnMode): a run that does
    // NOT orchestrate adopts the choice made since the last turn here — that is where the
    // user's flip lands, as one whole turn. A run that DOES orchestrate keeps the policies it
    // started with, because its sub-agents were handed a contract and their reports are only
    // true if it held; `runDelegation` — frozen in send, not `delegationEnabled` — decides.
    if (!this.runDelegation) this.setTurnMode(this._mode);
    const turnResult = await this.runLlmTurnWithOverflowRecovery();
    // An echoed synthetic label is NOT an answer: treat it as empty so the loop
    // guard nudges the model to actually act/answer instead of ending the run.
    const echoedLabel = isSyntheticToolSummary(turnResult.content);
    const content = echoedLabel ? "" : turnResult.content;
    const { toolCalls, thinking, reasoningDetails, finishReason, reasoningLoop, answerLoop } = turnResult;
    this.log(
      `turn ${turn}: mode=${this.turnMode} parallel=${this.runDelegation ? "ON" : "OFF"} ` +
        `finish=${finishReason ?? "-"} content=${content.length}c thinking=${thinking.length}c ` +
        `tools=[${toolCalls.map((t) => t.name).join(",")}]` +
        (reasoningLoop ? " reasoningLoop" : "") +
        (answerLoop ? " answerLoop" : "") +
        (echoedLabel ? " discardedEchoedLabel" : ""),
    );
    const toolSummary =
      toolCalls.length > 0
        ? `🔧 ${toolCalls.length === 1 ? "Tool" : "Tools"}: ${toolCalls.map((t) => t.name).join(", ")}`
        : "";
    const truncated = finishReason === "length";

    // A reasoning loop was cut mid-stream: the stream was interrupted, so any
    // half-emitted tool call is untrustworthy. Break the loop and nudge.
    if (reasoningLoop) {
      if (!this.handleLoop(this.guard.noteReasoningLoop(), turn + 1 < maxTurns)) return;
      return this.runTurns(turn + 1);
    }

    // The opt-in response guard cut the answer mid-stream: nudge and continue.
    if (answerLoop) {
      if (!this.handleLoop(this.guard.noteAnswerLoop(), turn + 1 < maxTurns)) return;
      return this.runTurns(turn + 1);
    }

    // A turn with NO answer and NO tool call is NOT a final answer: the model
    // stalled. This is common right after a tool result with local/reasoning
    // models, which may emit only reasoning (thinking) or nothing at all and
    // then stop. The guard nudges a bounded number of times, then stops loudly.
    if (toolCalls.length === 0 && !content.trim()) {
      // Output-token limit reached before ANY answer/tool: nudging will not
      // help (the budget is the problem). Say so explicitly.
      if (truncated) {
        this.stopWithTruncationMessage(thinking.trim().length > 0);
        return;
      }
      const decision = this.guard.observeTurn({ content, thinking, toolCalls: [], toolResults: [] });
      if (decision.kind === "continue") return; // defensive; should not happen
      if (!this.handleLoop(decision, turn + 1 < maxTurns)) return;
      return this.runTurns(turn + 1);
    }

    // Token-limit truncation WITH an answer: keep the partial answer, but make
    // the truncation explicit (appended to the content so it survives refresh
    // and stays valid around any tool calls).
    const storedContent = content || toolSummary || "(empty response)";
    const withTruncation = truncated
      ? `${storedContent}\n\n> ⚠️ ${this.truncationNote(thinking.trim().length > 0)}`
      : storedContent;
    // The Analyze preview footer belongs to the FINAL answer only: appending it
    // to an intermediate tool turn (the run continues) would be premature.
    const finalContent =
      toolCalls.length === 0
        ? this.previews.withPreviewFooter(withTruncation, this.turnMode, this.mayDelegate)
        : withTruncation;
    const meta = this.turnMeta(turnResult);
    // Analyze prepared previews that are not applied: flag the FINAL answer so
    // the UI shows the highlighted "Switch to Build" CTA. Driven by the REAL
    // condition (a preview is still unapplied), not by a marker in the text — the
    // model's own "switch to Build" line is not a reliable signal.
    const previewPrepared = toolCalls.length === 0 && this.previews.showsSwitchToBuild(this.turnMode, this.mayDelegate);
    // Nothing could be prepared because the MODE refused the work: the reader still has to know
    // that the next step is the switch, and it is the same one-shot prompt a preview raises.
    const buildRequired = toolCalls.length === 0 && this.previews.showsBuildRequired(this.turnMode, this.mayDelegate);
    const turnMessage: ChatMessage = {
      role: "assistant",
      content: finalContent,
      toolCalls,
      timestamp: Date.now(),
      ...(thinking.trim() ? { thinking } : {}),
      ...(reasoningDetails && reasoningDetails.length > 0 ? { reasoningDetails } : {}),
      ...(previewPrepared ? { previewPrepared: true } : {}),
      ...(buildRequired ? { buildRequired: true } : {}),
      meta,
    };
    // A turn that asks for TOOLS is NOT committed here: it is appended together
    // with its results, as ONE unit, once they all exist (see the group append
    // below the tool phase). Committing it now would open a window in which the
    // history says "these tools were called" without their results — and anything
    // written during that window (the host's interruption notice on Stop, an
    // error path) lands BETWEEN the two. No provider accepts that, and because
    // the same broken history is re-sent on every later request, the session is
    // wedged for good. A no-tool turn has no results to wait for: it is complete
    // the moment it exists.
    if (toolCalls.length === 0) this.deps.history.add(turnMessage);
    // Publish the turn's REAL metrics NOW (the turn just ended), so the UI can
    // show the badge as soon as it is done instead of only on the end-of-run
    // refresh.
    this.deps.events.emit({ type: "turn_meta", meta });
    // The switch prompt is NOT raised here — see `raiseCta`: a turn boundary is where the run
    // MIGHT end, and a prompt raised on every boundary lands while the model is still writing the
    // note that explains it. The reader's next step belongs to the END of the run, so the run's
    // tail is the only place that asks.

    if (toolCalls.length === 0) {
      // A no-tool turn is the FINAL answer. The parallel decision is
      // prompt-driven (no host enforcement): the model may answer directly,
      // work with its own tools, and/or delegate the parallelizable parts.
      // A steer that arrived while THIS final answer was streaming had no turn
      // boundary left to be applied at. Apply it NOW, at the end of the run and
      // BEFORE the host's queued messages, instead of ending: one more turn
      // that already carries the correction (same run, same context). This is
      // pi's "steering enters after the current assistant turn" behaviour for
      // the final-turn case.
      if (this.pendingSteers.length > 0) return this.runTurns(turn + 1);
      // Follow-through safety is enforced by the system prompt, not by runtime
      // heuristics: it states that an action MUST be expressed as a tool call
      // in the same turn and that a no-tool turn counts as the final answer.
      // This keeps the guard model- and language-agnostic (no word lists, no
      // per-model patches) and costs zero extra LLM turns.
      return;
    }

    // Track tool outcomes for loop classification.
    const toolResults: { name: string; args: Record<string, unknown>; isError: boolean; content: string }[] = [];

    // Plan the execution. Non-delegates and writers run one at a time, in
    // order; CONSECUTIVE read-only parallel delegates run as a concurrent
    // batch. Each result is EMITTED as soon as its call completes (so the UI
    // flips each sub-agent to done individually), while history still stores
    // them in the ORIGINAL call order for the model.
    const planned: PlannedCall[] = toolCalls.map((tc) => {
      const isDelegate = tc.name === DELEGATE_TOOL_NAME;
      return { isDelegate, spec: isDelegate ? parseDelegateSpec(tc.arguments).spec : undefined };
    });
    const steps = planToolExecution(planned, this.deps.cwd?.());
    const results: ToolResult[] = new Array(toolCalls.length);
    const emitted = new Set<number>();
    const emitResult = (index: number, result: ToolResult): void => {
      emitted.add(index);
      this.deps.events.emit({
        type: "tool_result",
        toolResult: { toolCallId: toolCalls[index].id, output: result.content, isError: result.isError },
      });
    };
    // Cap on concurrently-running sub-agents: the per-session setting wins,
    // then the config default, then DEFAULT_MAX_PARALLEL_SUB_AGENTS. 0 = no cap.
    const capRaw =
      this.parallelCap !== undefined
        ? this.parallelCap
        : (this.deps.config.get().maxParallelSubAgents ?? DEFAULT_MAX_PARALLEL_SUB_AGENTS);
    const parallelCap = typeof capRaw === "number" && Number.isInteger(capRaw) && capRaw > 0 ? capRaw : Infinity;
    // Diagnostics: the ACTUAL execution plan for this turn (how many calls run
    // together), plus each delegate's declaration. Makes a low-parallelism turn
    // explainable instead of looking random (Output > Harny).
    if (planned.some((p) => p.isDelegate)) {
      const shape = steps.map((s) => (s.kind === "single" ? "1" : String(s.indices.length))).join("+");
      // Planned peak concurrency = the largest parallel batch, capped. Makes a
      // "fewer agents than the max" turn explainable at a glance.
      const peak = steps.reduce(
        (m, s) => (s.kind === "parallel" ? Math.max(m, Math.min(s.indices.length, parallelCap)) : m),
        0,
      );
      this.log(
        `orchestration: ${planned.length} calls -> steps ${shape} ` +
          `(cap ${parallelCap === Infinity ? "\u221e" : parallelCap}, peak ${peak === Infinity ? "\u221e" : peak})`,
      );
      for (const p of planned) {
        if (!p.isDelegate) continue;
        if (!p.spec) {
          this.log("delegate: invalid args -> serial");
          continue;
        }
        this.log(
          `delegate "${p.spec.id || "?"}" access=${p.spec.access} after=[${p.spec.after.join(", ")}] ` +
            `resources=[${p.spec.resources.join(", ")}]`,
        );
      }
    }
    // Stop launching MORE work once the run is aborted (queued sub-agents must
    // not start after the user pressed Stop).
    const abortedRun = (): boolean => this.abortController?.signal.aborted === true;
    // Execute ONE call through the loop guard: identical successful read-only
    // calls reuse the cached result; identical failing calls are refused (not
    // re-run). This BREAKS tool loops at the source instead of only nudging.
    const runOne = async (index: number): Promise<void> => {
      const tc = toolCalls[index];
      // The workspace root is the ground every tool stands on. When it is gone NOTHING runs:
      // "0 files found" or "file not found" would read as an empty (or broken) project, and
      // the natural repair for an empty project is to CREATE everything — which is how a
      // deleted folder came back as a ghost. The host's watcher aborts the run within a poll;
      // this is the net for that window, so it needs no message of its own beyond the refusal.
      if (this.deps.workspaceReady && !this.deps.workspaceReady()) {
        const refused: ToolResult = {
          content: workspaceGoneToolRefusal(this.deps.cwd?.() ?? "", tc.name),
          isError: true,
        };
        results[index] = refused;
        emitResult(index, refused);
        this.log(`tool: ${tc.name} refused (the workspace root is gone)`);
        return;
      }
      // A Delegate is NEVER cached/deduped: it is an expensive, non-deterministic
      // nested run whose failure must remain retryable, so the loop guard treats
      // it as a side-effecting call (idempotent-read caching would replay a
      // stale/failed sub-agent instead of re-running it).
      const readOnly = this.deps.tools.get(tc.name)?.cacheable ?? false;
      const decision = this.guard.beforeToolCall(tc, readOnly);
      let r: ToolResult;
      if (decision.mode === "run") {
        const t0 = Date.now();
        this.log(`tool: ${tc.name} start`);
        r = await this.executeToolSafely(tc);
        this.log(`tool: ${tc.name} ${r.isError ? "error" : "ok"} in ${Date.now() - t0}ms`);
        this.guard.afterToolCall(tc, r.isError, r.content, readOnly);
      } else {
        this.log(`tool: ${tc.name} skipped (${decision.mode})`);
        r = { content: decision.content, isError: decision.mode === "refuse" };
      }
      results[index] = r;
      emitResult(index, r);
    };
    for (const step of steps) {
      if (abortedRun()) break;
      if (step.kind === "single") {
        await runOne(step.index);
      } else {
        // Run the parallel batch with at most `parallelCap` sub-agents in
        // flight: as soon as one finishes its slot is freed for the next one,
        // so there are ALWAYS ~cap running (a sliding window, not a barrier).
        // Each result is emitted the moment its call resolves.
        await runWithConcurrency(step.indices, parallelCap, async (idx) => {
          if (abortedRun()) return; // do not START a queued sub-agent after Stop
          await runOne(idx);
        });
      }
    }

    // Collect the results in the ORIGINAL call order, then append the turn and
    // its results in ONE write: `addGroup` makes the pair inseparable, so no other
    // writer (a host notice, an error) can land between them, and the store does
    // it in a single transaction. See ChatHistory.addGroup for the whole reason.
    const toolMessages: ChatMessage[] = [];
    for (let i = 0; i < toolCalls.length; i++) {
      const tc = toolCalls[i];
      const result =
        results[i] ??
        (abortedRun()
          ? { content: "\u23f9 aborted before running (Parallel stopped).", isError: true }
          : { content: `Tool ${tc.name} produced no result`, isError: true });
      // Calls that never started (queued sub-agents killed by Stop) still get a
      // tool_result so the UI can mark them ABORTED.
      if (!emitted.has(i)) emitResult(i, result);
      toolMessages.push({ role: "tool", content: result.content, toolCallId: tc.id, timestamp: Date.now() });
      toolResults.push({ name: tc.name, args: tc.arguments, isError: result.isError, content: result.content });
    }
    this.deps.history.addGroup([turnMessage, ...toolMessages]);

    // Aborted: do not continue the turn loop.
    if (abortedRun()) return;

    // ── The dry run is READY: the run stops here ────────────────────────────
    // Analyze's goal is a prepared change, and the reader now has one. Continuing would keep
    // spending turns on work they did not ask for, against a plan the next request rewrites
    // anyway — the moment they are in Build. The turn is already committed above (`addGroup`),
    // so the history stays valid: assistant plus its results, nothing half-written.
    if (this.shouldStopOnPreviews()) {
      await this.closeOnPreviews();
      return;
    }

    // ── Loop guard ─────────────────────────────────────────────────────
    // Classify the turn (reasoning / empty / tool-failure / error-streak /
    // tool-repeat) and BREAK it: log what happened, tell the model how to
    // recover, and keep going. The guard escalates after repeated interventions
    // and only then returns a final `stop`.
    const decision = this.guard.observeTurn({ content, thinking, toolCalls, toolResults });
    if (decision.kind === "continue") {
      await this.runTurns(turn + 1);
      return;
    }
    if (!this.handleLoop(decision, turn + 1 < maxTurns)) return;
    await this.runTurns(turn + 1);
  }

  /**
   * Apply a loop decision: `react` logs the loop (UI-only note + event) and
   * injects a corrective user nudge so the model can recover; `stop` emits the
   * final diagnostic. Returns true when the run should continue.
   */
  private handleLoop(decision: LoopDecision, hasRoom = true): boolean {
    if (decision.kind === "continue") return true;
    if (decision.kind === "stop") {
      this.log(`loop-stop [${decision.type}] after ${decision.level} intervention(s): ${decision.message}`);
      this.stopWithLoopMessage(
        `Loop not resolved [${decision.type}] after ${decision.level} intervention(s): ${decision.message}`,
      );
      return false;
    }
    this.log(`loop-guard [${decision.type}] level ${decision.level}: ${decision.note}`);
    if (!hasRoom) {
      this.stopWithLoopMessage(`Loop detected [${decision.type}] but the turn budget is exhausted: ${decision.note}`);
      return false;
    }
    const note = `🔁 **Loop guard** [${decision.type}] — ${decision.note}`;
    this.deps.history.add({ role: "assistant", content: note, timestamp: Date.now(), uiOnly: true });
    this.deps.events.emit({
      type: "loop_intervention",
      loopType: decision.type,
      level: decision.level,
      message: decision.note,
    });
    this.addHarnessNudge(decision.nudge);
    return true;
  }

  /** Add a corrective HARNESS prompt (user role, marked `harness`) AND surface
   * it LIVE, so the UI shows the light-blue "Nudge" bubble immediately — not
   * only on the end-of-run refresh (which is skipped when the run stops with an
   * error). */
  private addHarnessNudge(content: string): void {
    this.deps.history.add({ role: "user", harness: true, content, timestamp: Date.now() });
    this.deps.events.emit({ type: "harness_nudge", content });
  }

  /** Human-readable note for a response truncated at the output-token limit. */
  private truncationNote(reasoningAteBudget: boolean): string {
    const maxTokens = this.deps.config.get().maxTokens;
    const shown =
      typeof maxTokens === "number" && Number.isFinite(maxTokens) ? `, max output tokens = ${maxTokens}` : "";
    return (
      "Output truncated by the token limit (finish_reason=length" +
      `${shown})` +
      (reasoningAteBudget ? " — the reasoning likely consumed the whole budget" : "") +
      ". Raise the session's Output tokens (or `harny.maxTokens`), or shorten the request/reasoning, and ask me to continue."
    );
  }

  /** Best-effort diagnostic sink; diagnostics must never break a run. */
  private log(message: string): void {
    try {
      this.deps.log?.(message);
    } catch {
      /* ignore */
    }
  }

  /** Adopt a mode for the turn about to run, and SAY SO when it changes: the UI paints the mode
   * pill from the run's real policies (`runMode`), so a silent change would leave the pill
   * showing the pending mark over a turn that has already adopted the switch. */
  private setTurnMode(mode: ChatMode): void {
    if (this.turnMode === mode) return;
    this.turnMode = mode;
    this.log(`turn mode: ${mode}`);
    this.emitRunPolicy();
  }

  /** Publish the policies the run is using (mode + Parallel), for the panel's mode pill. */
  private emitRunPolicy(): void {
    this.deps.events.emit({ type: "run_policy", mode: this.turnMode, parallel: this.runDelegation });
  }

  /** Stop a run whose turn was truncated by the output-token limit before it
   * could answer or call a tool (the reasoning usually ate the budget). */
  private stopWithTruncationMessage(reasoningAteBudget: boolean): void {
    this.log(`stop [truncation]: output-token limit reached (finish_reason=length)`);
    const note = this.truncationNote(reasoningAteBudget);
    this.deps.history.add({ role: "assistant", content: `❌ ${note}`, timestamp: Date.now() });
    this.deps.events.emit({ type: "error", error: note });
  }

  private stopWithLoopMessage(message: string): void {
    this.log(`stop: ${message}`);
    this.deps.events.emit({ type: "error", error: message });
    // Persist the FULL diagnostic (not just a short label) so it stays in the
    // transcript for later debugging AND the story the LLM sees stays coherent
    // (the model knows its last tool calls failed and were stopped). The "❌"
    // prefix makes the view render it as a persistent red bubble.
    this.deps.history.add({
      role: "assistant",
      content: `❌ ${message}`,
      timestamp: Date.now(),
    });
  }

  /**
   * The conversation sent to the LLM. When orchestration is OFF (Parallel not
   * enabled) any past Delegate turn and its results are DROPPED, so the model
   * has no trace of sub-agents to imitate: delegation is not even a visible
   * possibility. The stored history is untouched (only this view is filtered).
   *
   * This view is also where IMAGES are narrowed: a text-only model gets none, and only the
   * CURRENT turn's pixels travel (see image-eligibility.ts). Both rules live here on purpose —
   * this is the one function that builds the request AND the token estimate, so the two can
   * never disagree about what is being sent.
   */
  private llmConversation(): ChatMessage[] {
    return projectLlmConversation(
      {
        config: this.deps.config,
        history: this.deps.history,
        contextBudget: this.deps.contextBudget,
        cwd: this.deps.cwd,
        toolImages: this.deps.toolImages,
        log: (message) => this.log(message),
      },
      this.runDelegation,
    );
  }

  /**
   * A one-line, ALWAYS-PRESENT state banner prepended to the system prompt on
   * EVERY turn, so the model cannot miss the current mode / Parallel state
   * (a tool would require the model to call it — this does not).
   */
  private stateLine(): string {
    const readOnly = isAnalyzeMode(this.turnMode);
    const mode = readOnly
      ? "Analyze — READ-ONLY PREVIEW: you can PREPARE changes (Write/Edit/StrReplace/Delete run as " +
        "VALIDATED diff previews) but nothing is applied; finish by telling the user to switch to Build to apply"
      : "Build — you CAN create, modify and delete files";
    // Parallel OFF: the model must not even know that sub-tasks exist, so the
    // state banner says nothing about Parallel.
    if (!this.runDelegation) return `[CURRENT STATE] Mode: ${mode}.`;
    return (
      `[CURRENT STATE] Mode: ${mode}. Parallel: ON — PARALLELISM MEANS SUB-TASKS: the ONLY way to run work in ` +
      `parallel is one Delegate per independent item; your own tool calls run one after another (serially).`
    );
  }

  /** Build the per-turn `meta` (REAL usage + wall-clock timings) for an assistant message. */
  private turnMeta(r: {
    usage?: Usage;
    startedAt: number;
    firstTokenAt?: number;
    endedAt?: number;
    model?: string;
    modelProvider?: string;
    contextWindow?: number;
    maxTokens?: number;
    /** The mode the turn ran under (see runLlmTurn). */
    mode?: ChatMode;
  }): MessageMeta {
    const endedAt = r.endedAt ?? Date.now();
    return {
      ...(r.model ? { model: r.model } : {}),
      ...(r.modelProvider ? { provider: r.modelProvider } : {}),
      // The mode travels with the turn's identity, like the model: a run can hold both.
      ...(r.mode ? { mode: r.mode } : {}),
      ...(typeof r.contextWindow === "number" ? { contextWindow: r.contextWindow } : {}),
      ...(typeof r.maxTokens === "number" ? { maxTokens: r.maxTokens } : {}),
      ...(r.usage
        ? {
            inputTokens: r.usage.input,
            outputTokens: r.usage.output,
            totalTokens: r.usage.total,
            ...(typeof r.usage.cached === "number" ? { cachedTokens: r.usage.cached } : {}),
            ...(typeof r.usage.cachedWrite === "number" ? { cachedWriteTokens: r.usage.cachedWrite } : {}),
          }
        : {}),
      startedAt: r.startedAt,
      ...(r.firstTokenAt !== undefined ? { firstTokenAt: r.firstTokenAt, ttftMs: r.firstTokenAt - r.startedAt } : {}),
      endedAt,
      durationMs: endedAt - r.startedAt,
    };
  }

  /**
   * A turn, with recovery from a context overflow: when the provider rejects the
   * request because the input is too big, compact the session and send the SAME
   * turn again (bounded). For the user this is the difference between a session
   * that dies and one that keeps working.
   *
   * Only reachable BEFORE a token is streamed: an overflow is a 4xx on the POST,
   * so nothing was emitted and the retry cannot duplicate output.
   */
  private async runLlmTurnWithOverflowRecovery(
    toolDefinitionsOverride?: ToolDefinition[],
  ): Promise<Awaited<ReturnType<Agent["runLlmTurn"]>>> {
    const maxRecoveries = 2;
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.runLlmTurn(toolDefinitionsOverride);
      } catch (err) {
        const signal = this.abortController?.signal;
        if (attempt >= maxRecoveries || !signal || signal.aborted || !this.deps.onContextOverflow) throw err;
        if (!this.isOverflowRejection(err)) throw err;
        const signature = matchedOverflowSignature(err);
        const limitTokens = overflowLimitFromError(err);
        this.log(
          `context overflow (${signature ?? "wording not recognised"}${
            limitTokens ? `, provider states ${limitTokens} tokens` : ""
          }) -> compacting and retrying the turn (${attempt + 1}/${maxRecoveries})`,
        );
        const compacted = await this.deps.onContextOverflow(signal, {
          ...(signature ? { signature } : {}),
          ...(limitTokens ? { limitTokens } : {}),
        });
        // Nothing to compact (or it failed): do not retry the same request twice.
        if (!compacted) throw err;
      }
    }
  }

  /**
   * True when a failure is (or very likely is) a context overflow.
   *
   * Two independent legs, on purpose: a provider's WORDING (see
   * context-overflow.ts for the families) or — when we cannot read it — its own
   * status plus OUR estimate of the request we just sent. Without the second leg,
   * any backend that phrases the limit differently would still kill the session;
   * with it, an unreadable 4xx sent at the ceiling is treated as size, and the
   * cost of being wrong is one compaction.
   */
  private isOverflowRejection(err: unknown): boolean {
    if (isContextOverflowError(err)) return true;
    if (!isRequestRejection(err)) return false;
    const budget = this.deps.contextBudget?.() ?? 0;
    if (budget <= 0) return false;
    return this.estimatedRequestTokens() >= budget * 0.9;
  }

  /**
   * Size of the request this turn sends, by the same estimate the footer uses.
   * Deliberately independent of the provider: it is what makes the second leg of
   * {@link Agent.isOverflowRejection} work for any backend.
   */
  private estimatedRequestTokens(): number {
    // Built from the TURN's mode, like the request it estimates (see turnMode): an
    // estimate that used a different mode than the request would be off by the whole
    // write-tool set, and this is the leg that decides whether a rejection was size.
    const definitions = this.deps.tools.definitions();
    const system = this.deps.systemPrompt.build(this.turnMode, definitions);
    // Everything the request actually CARRIES (see toOpenAIMessages) — not just its
    // text: the tool ARGUMENTS, the images, the reasoning passed back, and the tool
    // SCHEMAS, which every request pays for and nothing counted. An estimate that
    // misses a whole payload under-reports the fill, and under-reporting here means a
    // size rejection goes unrecognised and the session dies instead of recovering.
    return this.llmConversation().reduce(
      (total, m) =>
        total +
        estimateTokens(m.content ?? "") +
        estimateTokens((m.toolCalls ?? []).map((tc) => JSON.stringify(tc.arguments)).join("")) +
        (m.images?.length ?? 0) * IMAGE_TOKENS +
        // Reasoning pass-back: the wire carries reasoning_details OR the plaintext
        // `thinking`, NEVER both — so counting both would double it. Same rule as the
        // converter, which is the only place that decides it.
        estimateTokens(m.reasoningDetails?.length ? JSON.stringify(m.reasoningDetails) : (m.thinking ?? "")),
      estimateTokens(system) + estimateTokens(JSON.stringify(definitions)),
    );
  }

  private async runLlmTurn(toolDefinitionsOverride?: ToolDefinition[]): Promise<LlmTurnOutcome> {
    return runStreamingLlmTurn(
      {
        config: this.deps.config,
        llmFactory: this.deps.llmFactory,
        tools: this.deps.tools,
        turnMode: this.turnMode,
        runDelegation: this.runDelegation,
        toolScope: this.deps.toolScope,
        systemPrompt: this.deps.systemPrompt,
        stateLine: () => this.stateLine(),
        conversation: () => this.llmConversation(),
        setOfferedToolNames: (names) => {
          this.offeredToolNames = names;
        },
        guard: this.guard,
        abortSignal: () => this.abortController!.signal,
        events: this.deps.events,
        log: (message) => this.log(message),
        heartbeat: this.deps.log !== undefined,
        streamIdleTimeoutMs: this.deps.streamIdleTimeoutMs,
      },
      toolDefinitionsOverride,
    );
  }

  /** The Analyze policy of a tool, by name. Unknown ⇒ `refuse` (see AnalyzePolicy). */
  private analyzePolicyFor(name: string): AnalyzePolicy {
    const own: AnalyzePolicy = this.deps.tools.get(name)?.analyzePolicy ?? DEFAULT_ANALYZE_POLICY;
    if (own === "read-only") return own;
    // The per-TOOL declaration is the SESSION's (ToolScope.analyze), so it is applied HERE — where
    // the session is known — and not inside the tool: the registry is global, and one conversation
    // allowing a tool must not allow it for the tab next to it. The overlay can only WIDEN
    // (refuse → read-only): a request of this conversation cannot revoke its server's own
    // declaration, which is a fact of the INSTALL, not a choice of the run.
    return declaresReadOnlyInAnalyze(name, this.deps.toolScope?.()) ? "read-only" : own;
  }

  private async executeToolSafely(tc: ToolCall): Promise<ToolResult> {
    // FIRST, before anything else can act on them: a call whose arguments were cut by the
    // output-token limit never runs. Not even a Delegate — a truncated `goal` would start a
    // sub-agent on half a task. Checked here because this is the ONE choke point every caller
    // goes through (session agent, sub-agents, delegated children), and because the result must
    // exist regardless: a call with no result is a wire-rule violation that rejects the NEXT
    // request (see conversation-validity). The rule and its wording live in
    // tool-call-integrity.ts.
    const integrity = argumentIntegrityRefusal(tc);
    if (integrity) return { content: integrity, isError: true };
    // Delegate is executed by the orchestrator (not the generic tool path):
    // it owns the session's sub-agent runner and the depth-1 policy — and it is where
    // Parallel OFF is refused (see executeDelegate), the execution-side layer behind
    // the tool list.
    if (tc.name === DELEGATE_TOOL_NAME) return this.executeDelegate(tc);
    const tool: Tool | undefined = this.deps.tools.get(tc.name);
    // The reply carries the DIAGNOSIS and the list, not just the name: a tool result is the
    // only channel the model can learn from, and a bare "Unknown tool" taught it nothing —
    // a call whose name had the arguments glued to it came back, was repeated, and left a
    // bubble wearing the default wrench. See unknown-tool.ts.
    if (!tool) {
      return { content: unknownToolMessage(tc.name, this.offeredToolNames), isError: true };
    }
    // Analyze (read-only PREVIEW) mode — the promise is "no resource is modified", and
    // the TOOL says how it keeps it (see AnalyzePolicy). The default is `refuse`: a tool
    // nobody described (a new MCP server, a plugin, a tool added tomorrow) is NOT assumed
    // harmless. Defense in depth, never trust the model… and never trust a name list
    // either: that is how an MCP `drop_table` used to run for real in Analyze.
    const policy = this.analyzePolicyFor(tc.name);
    let dryRun = false;
    if (isAnalyzeMode(this.turnMode)) {
      if (policy === "refuse") {
        this.previews.blocked(tc.name);
        return { content: analyzeRefusalMessage(tool), isError: true };
      }
      dryRun = policy === "preview";
    }
    // Explicit signal for calls whose arguments contained no valid JSON, so the
    // model sees WHY it failed (instead of a generic "missing arg" error) and
    // the corrective nudge can fire on the next turn.
    if (tc.malformed) {
      return {
        content:
          `Tool ${tc.name}: malformed tool arguments (no valid JSON was emitted). ` +
          "Re-emit this tool call with complete, valid JSON arguments.",
        isError: true,
      };
    }
    try {
      // `signal` lets long-running tools (Shell) be cancelled by a user Stop.
      const ctx: import("../tools/tool").ToolContext = {
        ...(dryRun ? { dryRun: true } : {}),
        ...(this.abortController ? { signal: this.abortController.signal } : {}),
        // The session's usable window, so a tool that emits large output sizes its
        // cap against THIS model instead of a constant (see output-budget.ts).
        ...(this.deps.contextBudget ? { contextBudget: this.deps.contextBudget() } : {}),
        // WHOSE run this is: a tool that persists an artefact (the bytes behind a WebFetch)
        // scopes it to this session, so the file can be removed with it.
        ...(this.deps.sessionId ? { sessionId: this.deps.sessionId } : {}),
      };
      let result = await tool.execute(tc.arguments, ctx);
      // A tool result is NEVER blank: `grep` with no match, `mkdir -p`, a silent
      // command… all legally return "". An empty `tool` message is rejected by
      // strict servers and tells the model nothing (did it run? fail? do
      // nothing?), so the placeholder is produced HERE, at the single point every
      // tool result passes through (rule 5 of conversation-validity).
      if (!result.content.trim()) result = { ...result, content: `${tc.name}: no output` };
      // Remember that a preview was prepared so the final answer can be made
      // unambiguous (the model may still claim it "applied" the change).
      if (dryRun && !result.isError) {
        const path = String(tc.arguments.path ?? "").trim() || "(unknown)";
        this.previews.prepared(path, tc.name);
        // Tell the parent (when this agent is a sub-agent) that a preview was
        // prepared, so the orchestrator surfaces the "Switch to Build" CTA.
        this.deps.onPreviewPrepared?.({ path, tool: tc.name });
      }
      // A REAL file change (Build, not a preview): let the parent track it, and stop counting
      // the path as pending. The two facts are one: the map exists to say what is still NOT on
      // disk, so a write that LANDED clears its path — otherwise the final answer would keep
      // telling the reader that a file this run already wrote is a preview (the path can be
      // prepared in one turn and written in a later one, which a mid-run switch makes ordinary).
      if (!dryRun && !result.isError && this.analyzePolicyFor(tc.name) === "preview") {
        const changed = String(tc.arguments.path ?? "").trim();
        if (changed) {
          this.previews.applied(changed);
          this.deps.onFileChanged?.({ path: changed, tool: tc.name });
        }
      }
      return result;
    } catch (err: any) {
      return { content: `Tool error (${tc.name}): ${err.message || String(err)}`, isError: true };
    }
  }

  /**
   * Is this run's job DONE — the dry run is ready and nothing is on disk yet?
   *
   * Deliberately the SAME fact as `showsSwitchToBuild`, so the stop and the prompt cannot
   * disagree: a prepared change has exactly one next step left, and it is the reader's click.
   *
   * A REFUSAL (`showsBuildRequired`) does NOT qualify, and that asymmetry is the whole point: a
   * wall is information, not an outcome — the model is free to walk around it and often does.
   * Orchestrator only, via `mayDelegate` inside: a sub-agent owes its parent a REPORT, so its run
   * ends when it has one, not when a preview exists.
   */
  private shouldStopOnPreviews(): boolean {
    // A switch the reader ALREADY made is one turn boundary away (see `setTurnMode`): ending the
    // run now would leave the previews unapplied for no reason but timing — the next turn is in
    // Build and can write them. Letting the switch land is the same goal this rule serves.
    // (A run that orchestrates keeps its policy for its whole life, so a pending switch there
    // simply never triggers the stop: the run ends the way it always did, and the NEXT run
    // applies what is on disk. Both directions end at "applied in Build".)
    if (this._mode !== this.turnMode) return false;
    return this.previews.shouldStop(this._mode, this.turnMode, this.mayDelegate);
  }

  /**
   * The turn that ends a run on its own terms: NO tools, a short closing note, then the end.
   *
   * A bare `return` would leave the transcript on a tool result with no word about it — the model
   * still had something to say and the run stopped mid-thought. One tool-less turn is the cheapest
   * way to make a stop READ as an ending, and it is exactly the shape the turn-budget path already
   * has (`forceFinalReportOnLimit`), so the two stops cannot look like different failures.
   *
   * The CTA is raised at the END OF THE RUN, and only there (`send`): it is the reader's next step,
   * so it must arrive when the run has a last word to attach it to. Raised on a turn boundary it
   * landed MID-RUN — a modal over a closing note the model was still writing, which is the one thing
   * a prompt about "what to do next" must not do. A run that ends without a final answer still gets
   * it, because the tail is reached either way.
   */
  private async closeOnPreviews(): Promise<void> {
    this._stoppedOnPreviews = true;
    this.log("run stopped: the dry run is ready (the switch prompt is the next step)");
    this.addHarnessNudge(
      "The dry run is ready and nothing has been written to disk. Do NOT call any more tools. " +
        "Reply NOW with a SHORT closing note: what you prepared (the files) and that the reader " +
        "has to switch to Build and send the request again to apply it.",
    );
    // `previewCta` and not the refusal flag: this turn exists BECAUSE a preview is unapplied, and
    // `showsBuildRequired` is false the moment one is — the prompt the reader's next step follows
    // is the switch, and a second flag here could only ever be dead.
    this.commitFinalNote(await this.runLlmTurn([]), "(closing note not produced)", {
      footer: true,
      previewCta: true,
    });
  }

  /**
   * Commit a run's LAST word: the message of a tool-less turn, stored so the panel paints the
   * right ending from it.
   *
   * The two policy stops (the turn budget, the dry run being ready) both end this way, and they
   * must read the SAME: one spelling, so a later tweak to what a stop stores cannot reach one of
   * them and miss the other.
   */
  private commitFinalNote(
    final: LlmTurnOutcome,
    fallback: string,
    opts?: {
      /** Append the Analyze footer naming what is still unapplied (a reader-facing answer,
       *  never a sub-agent report). */
      footer?: boolean;
      /** Flag the message with the CTA the panel paints, since this note IS the final answer
       *  now: without the flag the stop renders as an ordinary reply. */
      previewCta?: boolean;
    },
  ): void {
    // Never let the synthetic tool label leak into a stored report either.
    const text = isSyntheticToolSummary(final.content) ? "" : final.content.trim();
    const content = opts?.footer ? this.previews.withPreviewFooter(text, this.turnMode, this.mayDelegate) : text;
    const meta = this.turnMeta(final);
    this.deps.history.add({
      role: "assistant",
      content: content || fallback,
      timestamp: Date.now(),
      ...(final.thinking.trim() ? { thinking: final.thinking } : {}),
      ...(final.reasoningDetails && final.reasoningDetails.length > 0
        ? { reasoningDetails: final.reasoningDetails }
        : {}),
      ...(opts?.previewCta && this.previews.showsSwitchToBuild(this.turnMode, this.mayDelegate)
        ? { previewPrepared: true }
        : {}),
      meta,
    });
    // Publish the metrics too: the turn just ended, and the badge should not wait for a refresh.
    this.deps.events.emit({ type: "turn_meta", meta });
  }

  /**
   * Raise the caller's next step, AT MOST ONCE per run and at most once per kind — from the END OF
   * THE RUN, after `runTurns` has returned.
   *
   * Why the tail and nowhere else: this is a prompt about what to do NEXT, so it may only land on a
   * run that has already said its last word. Raised on a turn boundary (as it used to be, right
   * after the turn's message was committed) it arrived MID-RUN: the turn that prepares a preview is
   * a TOOL turn, and the note that explains the stop comes one turn later, so the modal went up
   * over a sentence the model was still writing. The latch in `PreviewRunState` still keeps the two kinds
   * (a prepared change, a refusal) from becoming two prompts.
   *
   * A run that ends without a final answer — max turns, a quiet model, a loop the guard broke —
   * still gets it, because the tail is reached either way.
   *
   * The PREVIEW prompt wins when both apply — a prepared change is something to apply, while the
   * refusal only says the wall exists — and `PreviewRunState.showsBuildRequired` enforces that in one place.
   */
  private raiseCta(): void {
    this.previews.raiseCta(this.turnMode, this.mayDelegate, (event) => this.deps.events.emit(event));
  }

  /**
   * Run one Delegate call: validate the declared spec, enforce the read-only
   * rule in Analyze mode and the depth-1 policy, then hand the sub-task to the
   * session's runner (which builds and drives a separate Agent).
   */
  private async executeDelegate(tc: ToolCall): Promise<ToolResult> {
    if (!this.mayDelegate) {
      return { content: "Sub-agents cannot delegate further (orchestration depth is 1).", isError: true };
    }
    if (!this.runDelegation) {
      return {
        content: 'Delegation is disabled. Turn on the "Parallel" toggle to allow sub-agents.',
        isError: true,
      };
    }
    if (!this.deps.spawnSubAgent) {
      return { content: "Delegation is not available in this build.", isError: true };
    }
    const parsed = parseDelegateSpec(tc.arguments);
    const spec = parsed.spec;
    if (!spec) return { content: parsed.error ?? "Invalid Delegate call.", isError: true };
    // Read-only (Analyze) mode must never delegate a WRITER: that would bypass
    // the read-only guarantee.
    if (isAnalyzeMode(this.runMode) && spec.access !== "read") {
      return {
        content: '⛔ Analyze (read-only) mode: sub-agents may only be delegated with access "read".',
        isError: true,
      };
    }
    // The user aborted THIS sub-task from its bubble: never start it (covers a
    // sub-agent still QUEUED behind the concurrency cap) and tell the
    // orchestrator it was aborted so it can adjust its plan.
    if (this.abortedDelegates.has(tc.id)) {
      return { content: formatSubAgentAborted(spec), isError: true };
    }
    // Forward to the sub-agent the attachments its sub-task needs (by number),
    // defaulting to ALL of them when the orchestrator did not specify any.
    const forwarded = this.resolveAttachments(spec.attachments);
    const resolvedSpec: DelegateSpec = { ...spec, images: forwarded.images, attachmentText: forwarded.text };
    try {
      // Signal the UI that this sub-agent is STARTING now (queued → running):
      // with a concurrency cap, several delegates may be queued behind others.
      this.deps.events.emit({ type: "subagent_start", toolCallId: tc.id });
      // Forward the sub-agent's live events into its bubble (nested streaming).
      const onEvent = (event: import("./types").SubAgentEvent) =>
        this.deps.events.emit({ type: "subagent_event", toolCallId: tc.id, event });
      return await this.deps.spawnSubAgent(resolvedSpec, onEvent, this.abortController?.signal, tc.id, (change) => {
        this.previews.delegated(change);
      });
    } catch (err: any) {
      return { content: formatSubAgentError(resolvedSpec, err?.message || String(err)), isError: true };
    }
  }

  /**
   * Resolve a Delegate's `attachments` selection to the actual data to forward
   * to the sub-agent: image data URIs (multimodal) + inline text. No selection
   * (or an empty one) means ALL of the current user message's attachments.
   */
  private resolveAttachments(indices?: number[]): { images: string[]; text: string } {
    const parts = this.currentAttachmentParts;
    if (parts.length === 0) return { images: [], text: "" };
    const chosen =
      indices && indices.length > 0 ? indices.map((n) => parts[n - 1]).filter((p): p is AttachmentPart => !!p) : parts;
    const effective = chosen.length > 0 ? chosen : parts;
    const images = effective.filter((p) => p.isImage && p.dataUri).map((p) => p.dataUri as string);
    const text = effective
      .filter((p) => !p.isImage && p.text)
      .map((p) => `Attached file "${p.name}":\n\`\`\`\n${p.text}\n\`\`\``)
      .join("\n\n");
    return { images, text };
  }
}
