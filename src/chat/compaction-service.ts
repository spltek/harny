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
  estimateTokens,
  estimateWindowTokens,
  fitTargetTokens,
  maxSummaryInputTokens,
  minExplicitTargetPercent,
  planForTarget,
  projectReportedTokens,
  realWindowTokens,
  serializeConversation,
  shouldCompact,
  targetTokensFor,
  type CompactedHistory,
  type CompactionSettings,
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

  /**
   * Effective compaction settings for a runtime: the shared defaults overlaid
   * with the session's own threshold % (first run = DEFAULT_COMPACTION 80).
   */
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

  /** The landing % this session actually uses (see {@link compactionSettings}). */
  targetPercentFor(rt: SessionRuntime): number {
    const settings = this.compactionSettings(rt);
    return settings.targetPercent ?? autoTargetPercent(settings.thresholdPercent);
  }

  /**
   * The DERIVED floor for an EXPLICIT landing point: the fill the checkpoint and the last
   * complete turn already occupy. Below it an explicit number means less than the structure
   * allows anyway, so there is no constant to defend — the floor moves with the session.
   */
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
    return minExplicitTargetPercent(usable, summaryBudgetTokens, estimateWindowTokens(plan.kept));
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
    const tokens = knownTokens > 0 ? knownTokens : estimateWindowTokens(messages);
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
    // A compaction therefore rewrites only the ACTIVE span: what precedes the checkpoint is
    // never read by a summary again, whatever it holds.
    const all = rt.history.all();
    const activeStart = checkpointStart(all);
    const messages = all.slice(activeStart);
    const usable = usableContext(this.deps.sessionConfig.budgetWindow(rt), this.deps.sessionConfig.budgetReserve(rt));
    // A provider may count more than the text estimate (images, prompt/tool overhead, a
    // different tokenizer). A report over a 100k estimate can still be over the smaller
    // window after compaction even though the text looks small. Use the reported ratio to
    // project any candidate, rather than losing it or treating the full gap as permanent
    // overhead (images in a summarized span are gone).
    const activeEstimate = estimateWindowTokens(all.slice(activeStart));
    const reportedTokens = rt.contextTokens ?? 0;
    // Where the rebuilt window must LAND (session policy, see compactionSettings). This
    // replaces the old fixed recent budget: the verbatim tail is whatever the summary
    // does not take, so no 20k/8k constant decides how much of the task survives. The fit
    // helper only tightens it when the reported/estimate ratio predicts an overflow.
    const targetTokens = fitTargetTokens(
      targetTokensFor(usable, this.targetPercentFor(rt)),
      usable,
      reportedTokens,
      activeEstimate,
    );
    // The summarizer runs on the SESSION's model, so it can only compact what that model can
    // READ. A span bigger than the request's ceiling is NOT summarized in part: nothing leaves
    // the window unless a state document covers it (see compactHistory).
    const span = this.summarySpan(messages, targetTokens, rt);
    if (span.ceilingTokens <= 0 || span.spanTokens > span.ceilingTokens) {
      infoLog(
        `compaction refused: the span is ${span.spanTokens} tokens and the model can read ${Math.max(0, span.ceilingTokens)} ` +
          `(window ${this.deps.sessionConfig.budgetWindow(rt)}) — a bigger model/context is needed before compacting`,
      );
      return false;
    }
    // THE compaction strategy lives in core/sessions and is shared with the sub-agents
    // (which compact their own ephemeral history the same way). What stays HERE is what
    // only the session has: persistence, the context counter and the UI.
    //
    // A FAILED compaction leaves the window where it was. There is no fallback that moves the
    // boundary without a summary: what leaves the window must be covered by a state document,
    // so "it did not work" is the honest result and the context stays intact.
    // The one exception is a Stop: the user cancelled, so the abort is re-thrown.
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
      infoLog(`compaction failed (${err instanceof Error ? err.message : String(err)}) — the window did not move`);
    }
    if (!result) {
      // `compactHistory` returns null when the reply was not the document (a safety
      // classification, a refusal, an empty stream) or when the span is bigger than the model
      // can read. Either way nothing is written and the window does not move.
      infoLog("no summary written — the window did not move (nothing leaves it uncovered)");
      return false;
    }
    // A summary can overshoot the budget it was asked for. The compaction is still WRITTEN (the
    // span is covered, which is what matters), but the session may be over its window again —
    // which the pre-turn check turns into a stated denial instead of a lost request.
    const projectedEstimate = estimateWindowTokens(result.history);
    const projectedLanding = projectReportedTokens(projectedEstimate, reportedTokens, activeEstimate);
    if (projectedLanding > usable) {
      infoLog(
        `the summary landed at ~${projectedLanding} tokens against a usable window of ${usable} ` +
          "(projected from the provider-reported fill) — the session stays over its window",
      );
    }
    // A card that lands INSIDE a turn is never a mystery: it happens only when the window is a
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
        keptTokens: estimateWindowTokens(result.kept),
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
    //    again, and everything the summary described is in the state document — so the past and
    //    the span that was just summarized both go.
    //  • EVERYTHING (keepTranscript): the old behaviour, and it stays in the order it was written
    //    — [past][summarized][checkpoint][kept].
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
    const checkpoint = result.history;
    const newHistory = [
      ...(keepsHistory ? all.slice(0, activeStart) : []),
      ...(keepsHistory ? result.summarized : []),
      ...checkpoint,
    ];
    // The checkpoint pair keeps its offset INSIDE the rebuilt window; whatever arrived during
    // the summary follows it, in the order the user wrote it. Counted from the TAIL: what
    // follows the pair is exactly the kept window.
    const pairStart = newHistory.length - checkpoint.length;
    if (grown.length > 0) {
      infoLog(`${grown.length} message(s) arrived during the summary: kept, appended after the rebuilt window`);
      newHistory.push(...grown);
    }
    rt.history.rebuild(newHistory);
    // Prefer REAL data for the KEPT window (the cumulative `meta.inputTokens`
    // delta across it): the summary rewrote the prefix, so re-estimating the
    // whole history would no longer match the provider's numbers.
    const keptFrom = result.kept.length > 0 ? messages.indexOf(result.kept[0]) : -1;
    const keptTokens = keptFrom >= 0 ? (realWindowTokens(messages, keptFrom) ?? estimateWindowTokens(result.kept)) : 0;
    // The checkpoint is the TAIL of the rebuilt history: the preserved past sits
    // before it, so the pair is no longer at index 0.
    const next =
      estimateTokens(String(newHistory[pairStart]?.content ?? "")) +
      estimateTokens(String(newHistory[pairStart + 1]?.content ?? "")) +
      keptTokens;
    rt.contextTokens = projectReportedTokens(next, reportedTokens, activeEstimate);
    this.deps.sessions.saveSettings(rt.sessionId, { contextTokens: rt.contextTokens });
    // The context was rebuilt: any previously reported cache hit is meaningless
    // for the new layout. Reset so the cache indicator hides until the next
    // real chat turn reports fresh usage (avoids stale ratios > 100%).
    rt.cachedTokens = 0;
    rt.cachedWriteTokens = 0;
    return true;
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
    // A sub-agent shares the SESSION's model, so it can only compact what that model can READ:
    // an oversized span is refused, exactly as for the session (see compactHistory).
    const span = this.summarySpan(messages, targetTokens, rt);
    if (span.ceilingTokens <= 0 || span.spanTokens > span.ceilingTokens) {
      infoLog(
        `sub-agent compaction refused: the span is ${span.spanTokens} tokens and the model can read ${Math.max(0, span.ceilingTokens)}`,
      );
      return false;
    }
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
        `sub-agent compaction failed (${err instanceof Error ? err.message : String(err)}) — its window did not move`,
      );
    }
    // Same rule as the session: a summary that could not be made leaves the window alone,
    // never a partially covered history.
    if (!result) return false;
    history.replace(result.history);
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
