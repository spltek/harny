/**
 * The words for the ONE state a turn cannot be sent from: a session that holds more input
 * tokens than its context can read.
 *
 * That state is not the END of the road — it is answered by a compaction FIRST, before every
 * turn (`compactBeforeRun`), like any other fill over the threshold. What is left is the
 * case where the compaction made no room; then the request would be refused by the provider,
 * so the send is refused here with the numbers said out loud — used, usable, and the
 * window/reserve pair the usable came from (`usableContext`).
 */

/** What a session holds against what its context can take. */
export interface ContextOverFacts {
  /** The input tokens of the session: the provider's count, or the estimate until one lands. */
  used: number;
  /** The window the context math runs on (`budgetWindow`). */
  window: number;
  /** The reply reserve subtracted from the window (`budgetReserve`). */
  reserve: number;
  /** `window` − `reserve`: what the input may actually occupy (`usableContext`). */
  usable: number;
}

/** One decimal, but only when it says something: 1.0 → "1", 1.5 → "1.5". */
function oneDecimal(value: number): string {
  const fixed = value.toFixed(1);
  return fixed.endsWith(".0") ? fixed.slice(0, -2) : fixed;
}

/** 412000 → "412k", 1500000 → "1.5M": the shape the panel's footer prints. */
export function compactTokens(n: number): string {
  if (n >= 1_000_000) return oneDecimal(n / 1_000_000) + "M";
  if (n >= 1_000) return oneDecimal(n / 1_000) + "k";
  return String(n);
}

/** True when the session occupies more than the context can read: the next request cannot fit. */
export function overContext(f: ContextOverFacts): boolean {
  return f.usable > 0 && f.used > f.usable;
}

/** The one line a refused send leaves in the transcript (the send never happened). */
export function contextOverSendNote(f: ContextOverFacts): string {
  return (
    `This session holds ${compactTokens(f.used)} input tokens and this context can take ` +
    `${compactTokens(f.usable)} (${compactTokens(f.window)} window − ${compactTokens(f.reserve)} for the reply): ` +
    "another message would not fit, and compacting made no room, so it was not sent. " +
    "Use a bigger model or raise the context."
  );
}
