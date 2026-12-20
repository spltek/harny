import type { ContextOverflowEvidence } from "../core/agent/agent";
import type { ChatHistory } from "../core/history/chat-history";
import { checkpointStart } from "../core/history/conversation-validity";
import type { ChatMessage } from "../core/history/types";
import type { SessionManager } from "../core/sessions/session-manager";
import {
  Compactor,
  DEFAULT_COMPACTION,
  autoTargetPercent,
  carriedState,
  clampTargetPercent,
  compactHistory,
  compactionSpanTokens,
  estimateContextTokens,
  estimateTokens,
  maxSummaryInputTokens,
  minExplicitTargetPercent,
  planForTarget,
  realWindowTokens,
  serializeConversation,
  shouldCompact,
  targetTokensFor,
  trimHistory,
  type CompactedHistory,
  type CompactionSettings,
  type TrimResult,
} from "../core/sessions/compactor";
import { CompactionTally } from "../core/sessions/compaction-tally";
import { infoLog } from "../logger";
import { clampAdoptedContextWindow, usableContext } from "../core/config/context-window";
import type { SessionConfigService } from "./session-config-service";
import type { SessionRegistry, SessionRuntime } from "./session-registry";

export interface CompactionServiceDeps {
  registry: SessionRegistry;
  sessions: SessionManager;
  sessionConfig: SessionConfigService;
  compactor?: Compactor;
  compaction?: CompactionSettings;
  manualKeepFraction?: number;
  tally?: CompactionTally;
}

export type CompactionEvent =
  | { type: "runStarted"; rt: SessionRuntime }
  | { type: "runFinished"; rt: SessionRuntime; compacted: boolean }
  | { type: "overflowFinished"; rt: SessionRuntime; compacted: boolean }
  | { type: "contextAdopted"; rt: SessionRuntime };

type CompactionListener = (event: CompactionEvent) => void;

/** Owns session and sub-agent compaction; UI updates are emitted as events. */
export class CompactionService {
  private readonly tally: CompactionTally;
  private readonly listeners = new Set<CompactionListener>();

  constructor(private readonly deps: CompactionServiceDeps) {
    this.tally = deps.tally ?? new CompactionTally();
  }

  subscribe(listener: CompactionListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: CompactionEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  async maybeCompactDuringRun(sessionId: string, signal?: AbortSignal): Promise<void> {
    const rt = this.deps.registry.get(sessionId);
    if (!rt || rt.engine.compacting) return;
    if (!this.needsAutoCompact(rt)) return;
    await this.compactDuringRun(rt, signal);
  }

  private async compactDuringRun(rt: SessionRuntime, signal?: AbortSignal): Promise<void> {
    rt.engine.beginCompaction();
    this.emit({ type: "runStarted", rt });
    let compacted = false;
    try {
      compacted = await this.performCompaction(rt, signal);
    } catch (e: any) {
      infoLog("mid-run auto-compaction failed; continuing:", e?.message || String(e));
    } finally {
      rt.engine.endCompaction();
      this.emit({ type: "runFinished", rt, compacted });
    }
  }

  async compactForOverflow(
    sessionId: string,
    signal?: AbortSignal,
    evidence?: ContextOverflowEvidence,
  ): Promise<boolean> {
    const rt = this.deps.registry.get(sessionId);
    if (!rt || rt.engine.compacting) return false;
    if (evidence?.limitTokens) this.adoptContextWindow(rt, evidence.limitTokens);
    rt.engine.beginCompaction();
    try {
      const compacted = await this.performCompaction(rt, signal);
      infoLog(`context overflow: compaction ${compacted ? "rewrote the session" : "had nothing to summarize"}`);
      this.emit({ type: "overflowFinished", rt, compacted });
      return compacted;
    } catch (e: any) {
      infoLog("overflow compaction failed:", e?.message || String(e));
      return false;
    } finally {
      rt.engine.endCompaction();
    }
  }

  private adoptContextWindow(rt: SessionRuntime, limitTokens: number): void {
    const adopted = clampAdoptedContextWindow(limitTokens);
    if (adopted === rt.contextWindow) return;
    infoLog(
      `context window adopted from the provider: ${rt.contextWindow} -> ${adopted} tokens (session ${rt.sessionId})`,
    );
    rt.contextWindow = adopted;
    this.deps.sessions.saveSettings(rt.sessionId, { contextWindow: adopted });
    this.emit({ type: "contextAdopted", rt });
  }

  compactionSettings(rt: SessionRuntime): CompactionSettings {
    const base = this.deps.compaction ?? DEFAULT_COMPACTION;
    const thresholdPercent =
      rt.compactionThresholdPercent ?? base.thresholdPercent ?? DEFAULT_COMPACTION.thresholdPercent;
    // AUTO (no session value) lands at an EIGHTH of the trigger (AUTO_TARGET_SHARE) — a share of
    // the window, derived from the other knob. An explicit value is clamped below the trigger and
    // above the derived floor (see targetFloorFor).
    const targetPercent = clampTargetPercent(
      rt.compactionTargetPercent ?? base.targetPercent ?? autoTargetPercent(thresholdPercent),
      thresholdPercent,
    );
    return { ...base, thresholdPercent, targetPercent };
  }

  targetPercentFor(rt: SessionRuntime): number {
    const settings = this.compactionSettings(rt);
    return settings.targetPercent ?? autoTargetPercent(settings.thresholdPercent);
  }

  targetFloorFor(rt: SessionRuntime): number {
    const usable = usableContext(this.deps.sessionConfig.budgetWindow(rt), this.deps.sessionConfig.budgetReserve(rt));
    const all = rt.history.all();
    const messages = all.slice(checkpointStart(all));
    if (messages.length === 0) return 0;
    // Target 0 = the STRUCTURAL minimum (the last complete turn): its checkpoint + tail is
    // the smallest fill this session can land at.
    const { plan, summaryBudgetTokens } = planForTarget(
      messages,
      0,
      this.deps.sessionConfig.configuredOutputTokens(rt),
    );
    return minExplicitTargetPercent(usable, summaryBudgetTokens, estimateTokens(serializeConversation(plan.kept)));
  }

  needsAutoCompact(rt: SessionRuntime): boolean {
    return this.needsCompact(rt, rt.history.conversation(), rt.contextTokens ?? 0);
  }

  private needsCompact(rt: SessionRuntime, messages: ChatMessage[], knownTokens = 0): boolean {
    if (!this.deps.compactor) return false;
    // The same window the bar is measured against (`budgetWindow`), model ceiling included: a
    // second spelling of "the window" is how the trigger ends up waiting for 80% of a 2M clamp
    // while the footer shows a model that has 4.2M.
    const window = this.deps.sessionConfig.budgetWindow(rt);
    // The percentage the bar shows, and NOTHING on top of it: the provider's count when there is
    // one (the same number the footer displays), the estimate only until the first report. A
    // heuristic max()'d over a real measurement can only agree with the bar by accident.
    const tokens = knownTokens > 0 ? knownTokens : estimateTokens(serializeConversation(messages));
    return shouldCompact(
      tokens,
      usableContext(window, this.deps.sessionConfig.budgetReserve(rt)),
      this.compactionSettings(rt),
    );
  }

  async performCompaction(rt: SessionRuntime, signal?: AbortSignal): Promise<boolean> {
    const compactor = this.deps.compactor;
    if (!compactor) return false;
    // The context BEGINS at the newest checkpoint: what precedes it is the
    // session's readable past — it is simply no longer in the window (see checkpointStart).
    // A compaction therefore rewrites only the ACTIVE span.
    //
    // The ONE exception is a checkpoint that PRUNED the past above it (see ChatMessage.pruned):
    // what sits there is the leftover a summary request was too small to READ, text no state
    // document covers, and it rejoins the span to get the second chance a summary promised it.
    const all = rt.history.all();
    const activeStart = checkpointStart(all);
    const spanStart = all[activeStart]?.pruned === true ? 0 : activeStart;
    const messages = all.slice(spanStart);
    const usable = usableContext(this.deps.sessionConfig.budgetWindow(rt), this.deps.sessionConfig.budgetReserve(rt));
    // Where the rebuilt window must LAND (session policy, see compactionSettings). This
    // replaces the old fixed recent budget: the verbatim tail is whatever the summary
    // does not take, so no 20k/8k constant decides how much of the task survives.
    const targetTokens = targetTokensFor(usable, this.targetPercentFor(rt));
    // The summarizer runs on the SESSION's model, so a span larger than that model's
    // window cannot be READ by it. That is no longer a reason to give up: the summary takes
    // the most RECENT part that fits and the rest stays in the transcript above the new
    // checkpoint (see compactHistory) — preserved, not summarized, not lost. Only a window
    // that can read NOTHING at all falls back to the trim, which calls no model and
    // therefore cannot fail.
    const span = this.summarySpan(messages, targetTokens, rt);
    if (span.ceilingTokens <= 0) return this.trimWindow(rt, targetTokens, span);
    // THE compaction strategy lives in core/sessions and is shared with the sub-agents
    // (which compact their own ephemeral history the same way). What stays HERE is what
    // only the session has: persistence, the context counter and the UI.
    //
    // The summary is the GOOD path; the trim is the one that CANNOT fail. So a summary
    // that could not be made has to LAND on the trim instead of surfacing as an error:
    // the window still has to move, and a session that dies because the summarizer's own
    // request was too long is exactly what the trim exists to prevent. The ceiling above
    // is our PREDICTION of that request's size — a prediction, so it can be wrong, and
    // when it is wrong the answer must still not be an exception.
    // The one exception is a Stop: the user cancelled, so degrading would be doing work
    // they asked to cancel.
    let result: CompactedHistory | null = null;
    try {
      result = await compactHistory(messages, {
        compactor,
        targetTokens,
        maxOutputTokens: this.deps.sessionConfig.configuredOutputTokens(rt),
        maxInputTokens: span.ceilingTokens,
        // A summary is a request made FOR this session: its model, its routing identity.
        config: this.deps.sessionConfig.configFor(rt),
        // Say WHY it failed: an empty stream and a reply that is not the document are
        // different problems (the second is what a guard or confused model does), and both
        // used to read as a single "no summary written".
        onUnusableReply: (reply) =>
          infoLog(
            reply.trim()
              ? `the summarizer replied with something that is not the document (${reply.length} chars): ${JSON.stringify(reply.slice(0, 200))}`
              : `the summarizer replied with NOTHING (empty stream, ${span.ceilingTokens} tokens of room)`,
          ),
        signal,
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      infoLog(
        `compaction failed (${err instanceof Error ? err.message : String(err)}) — ` +
          `falling back to a trim, so the window still moves and nothing is lost`,
      );
    }
    if (!result) {
      // `compactHistory` returns null for two reasons: there was nothing worth summarizing,
      // or the model's reply was not the document (a safety classification, a refusal).
      // Either way the window still has to move, and the trim is the path that cannot fail.
      // The tally line the trim logs is the record that NO summary was written.
      infoLog("no summary written (nothing to summarize, or the reply was not a summary) — trimming instead");
      return this.trimWindow(rt, targetTokens, span);
    }
    // A deferral must never be silent: the caller has to be able to see that the state
    // document covers the RECENT work and that older messages are still waiting.
    if (result.deferred.length > 0) {
      infoLog(
        `summary read the most recent ${result.summarized.length} message(s); ` +
          `${result.deferred.length} older one(s) stay in the transcript, unsummarized — a later compaction can pick them up`,
      );
    }
    // …and neither must a card that lands INSIDE a turn. It happens only when the window is a
    // single turn bigger than the keep budget: there is no boundary above it to use, and the
    // alternative was never compacting at all. It lands at a step boundary (after the results
    // of a completed step, before the next one), never between a call and its results.
    if (result.splitTurn) {
      infoLog(
        "the window is ONE turn bigger than the target: the card lands inside it, right after a completed step — " +
          "no turn boundary above it to use (the kept tail continues that same turn)",
      );
    }
    infoLog(
      this.tally.recordCompaction({
        spanTokens: estimateTokens(serializeConversation(result.summarized)),
        usableTokens: usable,
        ceilingTokens: maxSummaryInputTokens(
          this.deps.sessionConfig.budgetWindow(rt),
          this.deps.sessionConfig.configuredOutputTokens(rt),
        ),
        keepBudgetTokens: result.keepBudgetTokens,
        keptTokens: estimateTokens(serializeConversation(result.kept)),
        summaryBudgetTokens: result.summaryBudgetTokens,
        summaryTokens: result.summaryTokens,
        summarizedCount: result.summarized.length,
        keptCount: result.kept.length,
      }),
    );
    // The previous checkpoint pair is absorbed into the new summary (carriedState
    // UPDATES it) and therefore does not appear twice: it is the tail of
    // `result.history`, together with the kept window.
    //
    // WHAT SURVIVES ABOVE the pair is the session's choice (`keepTranscript`):
    //  • AT MOST the window (the DEFAULT): a compaction is the point where a session's stored
    //    size stops growing with its AGE. Nothing above the checkpoint is ever sent to the model
    //    again, and only `deferred` is not already described by the state document — so the past
    //    and the span that was just summarized both go, and `deferred` stays (the pair then says
    //    so: `pruned`, which is what lets the next compaction pick it up instead of deleting it).
    //  • EVERYTHING (keepTranscript): the old behaviour, and it stays in the order it was written
    //    — [past][deferred][summarized][checkpoint][kept]. `deferred` is the OLDER part of the span
    //    and `summarized` the NEWER one (the most recent chunk that fit the summary request), so
    //    `summarized` must NOT come first: that would hoist a boundary chosen by a TOKEN budget —
    //    possibly mid-turn, in the middle of a thinking block — above the session's own beginning,
    //    and every later compaction copies the head verbatim, forever.
    // The summary is computed from a snapshot that is now as old as the summarizer call
    // (seconds). `send` parks a message behind the compaction (`SessionEngine.working`), so
    // the snapshot normally still IS the history — but the guarantee cannot live in the
    // caller: if anything reached the history meanwhile, its messages are APPENDED to the
    // rebuilt window instead of vanishing with the snapshot they were not part of.
    const grown = appendedSince(rt.history.all(), all);
    if (!grown) {
      infoLog("compaction abandoned: the transcript was rewritten while the summary ran");
      return false;
    }
    const keepsHistory = rt.keepTranscript === true;
    const checkpoint = result.history.slice(result.deferred.length);
    const newHistory = [
      ...(keepsHistory ? all.slice(0, spanStart) : []),
      ...result.deferred,
      ...(keepsHistory ? result.summarized : []),
      ...checkpoint,
    ];
    // The checkpoint pair keeps its offset INSIDE the rebuilt window; whatever arrived during
    // the summary follows it, in the order the user wrote it. Counted from the TAIL (what follows
    // the pair is exactly the kept window), because in prune mode nothing but `deferred` precedes
    // it and the old `newHistory.length - result.history.length` would point at `deferred`.
    const pairStart = newHistory.length - checkpoint.length;
    // Said on the pair itself, so the next compaction knows what is above it is UNSUMMARIZED
    // leftover and not a span it may delete.
    if (!keepsHistory) newHistory[pairStart] = { ...newHistory[pairStart], pruned: true };
    if (grown.length > 0) {
      infoLog(`${grown.length} message(s) arrived during the summary: kept, appended after the rebuilt window`);
      newHistory.push(...grown);
    }
    rt.history.rebuild(newHistory);
    // Prefer REAL data for the KEPT window (the cumulative `meta.inputTokens`
    // delta across it): the summary rewrote the prefix, so re-estimating the
    // whole history would no longer match the provider's numbers.
    const keptFrom = result.kept.length > 0 ? messages.indexOf(result.kept[0]) : -1;
    const keptTokens =
      keptFrom >= 0 ? (realWindowTokens(messages, keptFrom) ?? estimateTokens(serializeConversation(result.kept))) : 0;
    // The checkpoint is the TAIL of the rebuilt history: the preserved past sits
    // before it, so the pair is no longer at index 0.
    const next =
      estimateTokens(String(newHistory[pairStart]?.content ?? "")) +
      estimateTokens(String(newHistory[pairStart + 1]?.content ?? "")) +
      keptTokens;
    rt.contextTokens = next;
    this.deps.sessions.saveSettings(rt.sessionId, { contextTokens: next });
    // The context was rebuilt: any previously reported cache hit is meaningless
    // for the new layout. Reset so the cache indicator hides until the next
    // real chat turn reports fresh usage (avoids stale ratios > 100%).
    rt.cachedTokens = 0;
    rt.cachedWriteTokens = 0;
    return true;
  }

  private trimWindow(
    rt: SessionRuntime,
    targetTokens: number,
    oversized: { spanTokens: number; ceilingTokens: number },
  ): boolean {
    const trim = this.trimInto(rt.history.all(), targetTokens);
    if (!trim) return false;
    rt.history.rebuild(trim.history);
    infoLog(this.tally.recordTrim({ ...oversized, moved: trim.moved, budgetTokens: targetTokens }));
    rt.contextTokens = estimateContextTokens(trim.history.slice(trim.windowStart));
    this.deps.sessions.saveSettings(rt.sessionId, { contextTokens: rt.contextTokens });
    // The prefix was rewritten: any reported cache hit is meaningless now.
    rt.cachedTokens = 0;
    rt.cachedWriteTokens = 0;
    return true;
  }

  private trimInto(all: ChatMessage[], targetTokens: number): TrimResult | null {
    const carried = carriedState(all);
    return trimHistory(all, {
      budgetTokens: targetTokens,
      ...(carried ? { summary: carried } : {}),
    });
  }

  private summarySpan(
    messages: ChatMessage[],
    targetTokens: number,
    rt: SessionRuntime,
  ): { spanTokens: number; ceilingTokens: number } {
    const spanTokens = compactionSpanTokens(messages, targetTokens, this.deps.sessionConfig.configuredOutputTokens(rt));
    return {
      spanTokens,
      // The request spends the measured prompt, the previous state, and — as a SHARE of
      // what it reads — the summary it will write. No circularity: see
      // maxSummaryInputTokens.
      ceilingTokens: maxSummaryInputTokens(
        this.deps.sessionConfig.budgetWindow(rt),
        this.deps.sessionConfig.configuredOutputTokens(rt),
        estimateTokens(carriedState(messages) ?? ""),
      ),
    };
  }

  async maybeCompactSubAgentHistory(history: ChatHistory, sessionId: string, signal?: AbortSignal): Promise<boolean> {
    const rt = this.deps.registry.get(sessionId);
    if (!rt) return false;
    if (!this.needsCompact(rt, history.conversation())) return false;
    return this.compactSubAgentHistory(history, sessionId, signal);
  }

  private trimSubAgent(
    history: ChatHistory,
    targetTokens: number,
    span: { spanTokens: number; ceilingTokens: number },
  ): boolean {
    const trim = this.trimInto(history.conversation(), targetTokens);
    if (!trim) return false;
    history.replace(trim.history);
    infoLog(this.tally.recordTrim({ ...span, moved: trim.moved, budgetTokens: targetTokens, subAgent: true }));
    return true;
  }

  async compactSubAgentHistory(
    history: ChatHistory,
    sessionId: string,
    signal?: AbortSignal,
    evidence?: ContextOverflowEvidence,
  ): Promise<boolean> {
    const rt = this.deps.registry.get(sessionId);
    const compactor = this.deps.compactor;
    if (!rt || !compactor) return false;
    // Same model as the session: a limit the provider stated applies to it too.
    if (evidence?.limitTokens) this.adoptContextWindow(rt, evidence.limitTokens);
    const messages = history.conversation();
    const usable = usableContext(this.deps.sessionConfig.budgetWindow(rt), this.deps.sessionConfig.budgetReserve(rt));
    // Same landing point as the session it belongs to: a sub-agent inherits the policy.
    const targetTokens = targetTokensFor(usable, this.targetPercentFor(rt));
    // A sub-agent shares the SESSION's model, so an oversized span cannot be read here
    // either — but that is no longer a reason to give up: the summary takes the most
    // recent part that fits, and the rest stays in its history above the new checkpoint.
    const span = this.summarySpan(messages, targetTokens, rt);
    if (span.ceilingTokens <= 0) return this.trimSubAgent(history, targetTokens, span);
    let result: CompactedHistory | null = null;
    try {
      result = await compactHistory(messages, {
        compactor,
        targetTokens,
        maxOutputTokens: this.deps.sessionConfig.configuredOutputTokens(rt),
        maxInputTokens: span.ceilingTokens,
        // A sub-agent shares the session's model, so it shares its config too.
        config: this.deps.sessionConfig.configFor(rt),
        onUnusableReply: (reply) =>
          infoLog(
            reply.trim()
              ? `sub-agent summarizer replied with something that is not the document (${reply.length} chars): ${JSON.stringify(reply.slice(0, 200))}`
              : "sub-agent summarizer replied with NOTHING (empty stream)",
          ),
        signal,
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      infoLog(
        `sub-agent compaction failed (${err instanceof Error ? err.message : String(err)}) — ` +
          `falling back to a trim, so its window still moves`,
      );
    }
    // Same rule as the session: a summary that could not be made lands on the trim
    // (which calls no model), never on an exception that stops the sub-agent.
    if (!result) return this.trimSubAgent(history, targetTokens, span);
    history.replace(result.history);
    if (result.deferred.length > 0) {
      infoLog(
        `sub-agent summary read the most recent ${result.summarized.length} message(s); ` +
          `${result.deferred.length} older one(s) stay in its history, unsummarized`,
      );
    }
    if (result.splitTurn) {
      infoLog(
        "the sub-agent window is ONE turn bigger than the target: the card lands inside it, after a completed step",
      );
    }
    infoLog(
      this.tally.recordCompaction({
        subAgent: true,
        spanTokens: estimateTokens(serializeConversation(result.summarized)),
        usableTokens: usable,
        ceilingTokens: maxSummaryInputTokens(
          this.deps.sessionConfig.budgetWindow(rt),
          this.deps.sessionConfig.configuredOutputTokens(rt),
        ),
        keepBudgetTokens: result.keepBudgetTokens,
        keptTokens: estimateTokens(serializeConversation(result.kept)),
        summaryBudgetTokens: result.summaryBudgetTokens,
        summaryTokens: result.summaryTokens,
        summarizedCount: result.summarized.length,
        keptCount: result.kept.length,
      }),
    );
    return true;
  }
}

/** Return appended messages, [] for no change, or undefined for a rewritten prefix. */
function appendedSince(history: ChatMessage[], snapshot: ChatMessage[]): ChatMessage[] | undefined {
  if (history.length < snapshot.length) return undefined;
  for (let i = 0; i < snapshot.length; i++) if (history[i] !== snapshot[i]) return undefined;
  return history.slice(snapshot.length);
}
