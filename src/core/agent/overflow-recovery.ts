import type { ChatMessage } from "../history/types";
import {
  isContextOverflowError,
  isRequestRejection,
  matchedOverflowSignature,
  overflowLimitFromError,
} from "../llm/context-overflow";
import { estimateTokens, messageTokens } from "../sessions/compactor";
import type { ToolDefinition } from "../tools/tool";
import type { LlmTurnOutcome } from "./llm-turn";

/** What a context-overflow rejection revealed. */
export interface ContextOverflowEvidence {
  /** Which provider family's wording matched (for the dev log). */
  signature?: string;
  /** The context limit the provider STATED, when its message carried one. The
   * caller should adopt it: it is the model's real window, where the configured
   * one may be a guess (see context-overflow.ts: overflowLimitFromError). */
  limitTokens?: number;
}

/** A rejected turn is retried at most this many times: each attempt costs a compaction,
 * and a window that did not move is not going to move on the next try either. */
export const MAX_OVERFLOW_RECOVERIES = 2;

/** What the recovery loop needs from the agent it runs inside. */
export interface OverflowRecoveryDeps {
  /** ONE attempt — the whole turn, everything the agent does around the provider call. */
  runTurn(toolDefinitionsOverride?: ToolDefinition[]): Promise<LlmTurnOutcome>;
  /** The run's abort signal. `undefined` = no run in flight, so there is nothing to retry
   * for (and nothing the host's compaction could be cancelled by). */
  abortSignal(): AbortSignal | undefined;
  /** The host's compaction, answering whether the window MOVED. Absent = an overflow ends
   * the run, as before compaction existed. */
  onContextOverflow?: (signal: AbortSignal, evidence: ContextOverflowEvidence) => Promise<boolean> | boolean;
  /** The USABLE context of the current turn (window − output reserve), for the second leg
   * of {@link isOverflowRejection}. Absent = that leg stays off. */
  contextBudget?: () => number;
  /** Our own estimate of the request the attempt sends, by the same scale the footer uses. */
  estimatedRequestTokens(): number;
  /** Diagnostic sink; one line per recovery attempt. Never throws. */
  log(message: string): void;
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
export async function runTurnWithOverflowRecovery(
  deps: OverflowRecoveryDeps,
  toolDefinitionsOverride?: ToolDefinition[],
): Promise<LlmTurnOutcome> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await deps.runTurn(toolDefinitionsOverride);
    } catch (err) {
      const signal = deps.abortSignal();
      const compact = deps.onContextOverflow;
      if (attempt >= MAX_OVERFLOW_RECOVERIES || !signal || signal.aborted || !compact) throw err;
      if (!isOverflowRejection(err, deps)) throw err;
      const signature = matchedOverflowSignature(err);
      const limitTokens = overflowLimitFromError(err);
      deps.log(
        `context overflow (${signature ?? "wording not recognised"}${
          limitTokens ? `, provider states ${limitTokens} tokens` : ""
        }) -> compacting and retrying the turn (${attempt + 1}/${MAX_OVERFLOW_RECOVERIES})`,
      );
      const compacted = await compact(signal, {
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
export function isOverflowRejection(
  err: unknown,
  deps: Pick<OverflowRecoveryDeps, "contextBudget" | "estimatedRequestTokens">,
): boolean {
  if (isContextOverflowError(err)) return true;
  if (!isRequestRejection(err)) return false;
  const budget = deps.contextBudget?.() ?? 0;
  if (budget <= 0) return false;
  return deps.estimatedRequestTokens() >= budget * 0.9;
}

/**
 * Size of the request a turn sends, by the same estimate the footer uses.
 * Deliberately independent of the provider: it is what makes the second leg of
 * {@link isOverflowRejection} work for any backend.
 *
 * Everything the request actually CARRIES (see toOpenAIMessages) — not just its
 * text: the tool ARGUMENTS, the images, the reasoning passed back, and the tool
 * SCHEMAS, which every request pays for and nothing counted. An estimate that
 * misses a whole payload under-reports the fill, and under-reporting here means a
 * size rejection goes unrecognised and the session dies instead of recovering.
 */
export function estimateRequestTokens(
  system: string,
  definitions: readonly ToolDefinition[],
  conversation: readonly ChatMessage[],
): number {
  return conversation.reduce(
    (total, m) => total + messageTokens(m),
    estimateTokens(system) + estimateTokens(JSON.stringify(definitions)),
  );
}
