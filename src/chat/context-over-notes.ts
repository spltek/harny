/**
 * The words for the ONE state the panel refuses to send from: a session that already
 * holds more input tokens than its context can read.
 *
 * The numbers ARE the argument, so they are said out loud — used, usable, and the
 * window/reserve pair the usable came from (`usableContext`). The STEPS are ordered on
 * purpose: a compaction is refused while the span is bigger than the model can read
 * (the whole span is covered by the summary, or nothing is), so a smaller context is
 * not a way out — it is the thing to shrink LAST.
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

/** 412000 → "412k", 1500000 → "1.5M": the shape the panel's footer prints. */
export function compactTokens(n: number): string {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1).replace(/\.0$/, "") + "M";
  if (n >= 1_000) return (n / 1_000).toFixed(1).replace(/\.0$/, "") + "k";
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
    "another message would not fit, so it was not sent. Compact first, or raise the context."
  );
}

/** The same fact as a dialog: what happened, and then the only order that gets out of it. */
export function contextOverAlert(f: ContextOverFacts): { title: string; message: string } {
  return {
    title: "No room for another message",
    message:
      `This session holds ${compactTokens(f.used)} input tokens and this context can take ` +
      `${compactTokens(f.usable)} (${compactTokens(f.window)} window − ${compactTokens(f.reserve)} for the reply): ` +
      "there is no room for another message.\n\n" +
      "To get out of it:\n" +
      "1. Compact: the summary replaces the old turns and the session fits again.\n" +
      "2. If the compaction refuses — the span is bigger than this model can read at this size — " +
      "use a bigger model or context, compact, then reduce.",
  };
}
