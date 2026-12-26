import { checkpointStart, conversationFaults, turnEnd, turnStart } from "../core/history/conversation-validity";
import type { ChatMessage } from "../core/history/types";
import { estimateContextTokens } from "../core/sessions/compactor";
import { SESSION_SETTING_KEYS, type SessionSettingsPatch } from "../core/sessions/types";

/**
 * The transcript EDITS the user performs on a session in place — the ⎇ branch, the ✂ cut and the
 * rewrite behind "rewind"/"empty". What is left here is the part that has a right answer: WHERE a
 * copy stops, WHERE a cut lands, what a branch INHERITS, and what the token metric becomes once the
 * tail is gone. The provider keeps the side effects (store, registry, jobs, posts); it does not keep
 * the boundaries, which is where every one of these gestures once went wrong.
 */

/**
 * Where a branch from the reply at `index` STOPS.
 *
 * It copies the WHOLE turn the clicked reply belongs to (input → final answer, everything in
 * between): a reply can carry text AND tool calls and the turn may continue with more tool rounds,
 * so anything less would copy half a turn — and could leave the copy with an unanswered call, i.e. a
 * session that cannot send anything at all. UNLESS that turn is ITSELF damaged (a history broken
 * before this rule existed): the damage must not be copied over, so the copy stops at the last valid
 * boundary before it.
 */
export function branchEnd(messages: ChatMessage[], index: number): number {
  const end = turnEnd(messages, index);
  return conversationFaults(messages.slice(0, end)).length > 0 ? turnStart(messages, index) : end;
}

/** What a ✂ cut at `index` leaves behind and how much it removes. */
export interface CutPlan {
  kept: ChatMessage[];
  removed: number;
}

/**
 * A cut from the bubble at `index` DOWNWARD, keeping `[0, turnStart)`: that drops the message AND
 * the whole tail, so a tool call is never left without its tool results. Snapping to the turn's
 * INPUT keeps the rule even when the clicked index is not the input itself: a cut always lands
 * between groups.
 */
export function cutPlan(messages: ChatMessage[], index: number): CutPlan {
  const kept = messages.slice(0, turnStart(messages, index));
  return { kept, removed: messages.length - kept.length };
}

/** The question a cut asks: how much goes, what is not kept, and that it cannot be undone. */
export function cutConfirm(removed: number): {
  kind: "confirm";
  title: string;
  message: string;
  confirmText: string;
  danger: true;
} {
  return {
    kind: "confirm",
    title: "Cut the conversation here?",
    message:
      `This permanently removes ${removed} message${removed === 1 ? "" : "s"} from this session ` +
      `(this message and everything after it). The removed part is NOT kept — branch this session ` +
      `first if you want to preserve it.`,
    confirmText: "Cut",
    danger: true,
  };
}

/**
 * The settings a branch INHERITS from its source: EVERY per-session setting the source set, in one
 * patch. A branch is "the same conversation, from here", so its model chain, samplers, compaction
 * policy, Loop Guard values, mode, MCP scope and folder are all part of it — never a hand-written
 * subset, which is how a branch came back at 80% / prune / default sampler from a session that was
 * none of those. A field the source never set stays ABSENT (not written as a CLEAR).
 */
export function branchSettings(source: Record<string, unknown>): SessionSettingsPatch {
  const settings: Record<string, unknown> = {};
  for (const key of SESSION_SETTING_KEYS) {
    const value: unknown = source[key];
    if (value !== undefined) settings[key] = value;
  }
  return settings as SessionSettingsPatch;
}

/**
 * The context metric after a rewrite: measured on what the MODEL will see — the window opens at the
 * newest checkpoint (which after a rewind IS the summary that was kept). UI-only rows never reach
 * the provider and the estimator already leaves them out, so there is no filter to repeat here.
 */
export function contextTokensOf(kept: ChatMessage[]): number {
  return estimateContextTokens(kept.slice(checkpointStart(kept)));
}
