import { usableContext } from "../core/config/context-window";
import { checkpointStart } from "../core/history/conversation-validity";
import {
  autoTargetPercent,
  carriedState,
  estimateContextTokens,
  estimateTokens,
  estimateWindowTokens,
  maxSummaryInputTokens,
  planForTarget,
  serializeConversation,
  targetTokensFor,
  toCompactionThresholdPercent,
  toTargetPercent,
} from "../core/sessions/compactor";
import type { SessionRuntime } from "./session-registry";

/** What the settings modal asks about: the two numbers the user is DRAGGING. Both may be
 *  missing or garbage — they come straight off a webview message. */
export interface CompactionPreviewRequest {
  thresholdPercent?: unknown;
  targetPercent?: unknown;
}

/** The numbers the modal paints. Every field is derived from ONE plan, so no two of them
 *  can describe different compactions. */
export interface CompactionPreviewMessage {
  type: "compactionPreview";
  thresholdPercent: number;
  targetPercent: number;
  /** The smallest landing % this session can honour (its structure, not a constant). */
  minTargetPercent: number;
  /** The landing % AUTO would pick for this trigger. */
  autoTargetPercent: number;
  usableTokens: number;
  targetTokens: number;
  fillTokens: number;
  fillPercent: number;
  aboveThreshold: boolean;
  summarizeCount: number;
  summarizeTokens: number;
  keepCount: number;
  keepTokens: number;
  summaryBudgetTokens: number;
  /** Messages that WILL NOT fit in one summarizer request: the compaction will refuse. */
  unreadableCount: number;
}

export interface CompactionPreviewDeps {
  /** The session ON SCREEN: the preview answers for it, and for nothing else. */
  active(): SessionRuntime | undefined;
  /** The DERIVED floor of an explicit landing point for this session. */
  floor(rt: SessionRuntime): number;
  /** The window that governs the context math. */
  window(rt: SessionRuntime): number;
  /** The output reserve of the context math. */
  reserve(rt: SessionRuntime): number;
  /** The output budget the session ASKS for. */
  output(rt: SessionRuntime): number;
  /** Hand the numbers to the webview. */
  post(message: CompactionPreviewMessage): void;
}

/**
 * The `compactionPreview` channel: what the settings modal shows BEFORE anything is saved.
 *
 * It runs the SAME planner a compaction will run (`planForTarget`) against the live history,
 * so the preview cannot disagree with what actually happens. Model-free: no provider call
 * answers this.
 */
export class CompactionPreview {
  constructor(private readonly deps: CompactionPreviewDeps) {}

  show(msg: CompactionPreviewRequest): void {
    const rt = this.deps.active();
    if (!rt) return;
    const thresholdPercent = toCompactionThresholdPercent(msg.thresholdPercent);
    // The floor is DERIVED from this session (summary + last complete turn), so the modal can
    // mark the smallest value that differs from the structural minimum — no constant.
    const minTargetPercent = this.deps.floor(rt);
    const targetPercent = toTargetPercent(msg.targetPercent, thresholdPercent, minTargetPercent);
    const usable = usableContext(this.deps.window(rt), this.deps.reserve(rt));
    const targetTokens = targetTokensFor(usable, targetPercent);
    const maxOutput = this.deps.output(rt);
    const all = rt.history.all();
    const messages = all.slice(checkpointStart(all));
    const { plan, summaryBudgetTokens } = planForTarget(messages, targetTokens, maxOutput);
    // What the summarizer can READ in one request. A span bigger than that is NOT summarized
    // in part (see compactHistory): the preview has to say the compaction will be REFUSED,
    // instead of implying that a single pass will land on the target.
    const ceiling = maxSummaryInputTokens(
      this.deps.window(rt),
      maxOutput,
      estimateTokens(carriedState(messages) ?? ""),
    );
    // `serializeConversation([])` is the empty string, so an EMPTY span always measures 0 and
    // falls through to "readable": no guard on the length is needed (it would be dead weight).
    const spanTokens = estimateTokens(serializeConversation(plan.toSummarize));
    const readable = spanTokens <= ceiling ? plan.toSummarize : [];
    const fillTokens = estimateContextTokens(messages);
    this.deps.post({
      type: "compactionPreview",
      thresholdPercent,
      targetPercent,
      minTargetPercent,
      autoTargetPercent: autoTargetPercent(thresholdPercent),
      usableTokens: usable,
      targetTokens,
      fillTokens,
      // `usableContext` floors at 1 token, so there is no division to guard: a guarded branch
      // here would be a dead branch (and a mutant that no test could honestly kill).
      fillPercent: Math.round((fillTokens / usable) * 100),
      aboveThreshold: fillTokens > (usable * thresholdPercent) / 100,
      summarizeCount: readable.length,
      summarizeTokens: estimateTokens(serializeConversation(readable)),
      keepCount: plan.kept.length,
      keepTokens: estimateWindowTokens(plan.kept),
      summaryBudgetTokens,
      unreadableCount: plan.toSummarize.length - readable.length,
    });
  }
}
