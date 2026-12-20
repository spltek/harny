/**
 * Running tally of what compaction actually DID — the numbers that decide whether
 * the tuning is right.
 *
 * Every path here already logged its own event, and a log answers "what happened
 * in this case" but never "how often does this happen". The question that matters
 * cannot be read off a single line: **is the summary landing where the budget said,
 * or is it eating what the compaction freed?** A span that sits at the ceiling again
 * and again is the other fact only a ratio shows: a bigger model or context is needed
 * before the next compaction, because nothing is summarized in part.
 *
 * Each event records and returns the line to LOG, so the two cannot drift: there
 * is no way to log an event without counting it. No persistence, no UI, no
 * command — deliberately. It is one line on an existing output channel.
 *
 * A caveat worth stating plainly: this counts the MECHANISM, not the QUALITY. It
 * cannot tell whether the state document carried the right facts; only reading a
 * summary can.
 */

/** The tally's per-kind counts. The session and a sub-agent share the strategy but
 * not the storage, and they can fail independently — so they are counted apart. */
interface TallyCounts {
  session: number;
  subAgent: number;
}

export interface CompactionFacts {
  /** A sub-agent's ephemeral history rather than the session's. */
  subAgent?: boolean;
  /** The span that was summarized, measured against {@link usableTokens}: what had
   *  to FIT in the summarizer's window, and how much window there was to begin with. */
  spanTokens: number;
  usableTokens: number;
  /** What the model could actually read (`maxSummaryInputTokens`). Span against
   *  this is the distance to a refusal: a bigger span is not summarized at all. */
  ceilingTokens: number;
  keepBudgetTokens: number;
  keptTokens: number;
  summaryBudgetTokens: number;
  summaryTokens: number;
  summarizedCount: number;
  keptCount: number;
}

interface TallySnapshot {
  compaction: TallyCounts;
  /** The widest span ever summarized, and the ceiling it had to fit under. */
  maxSpanTokens: number;
  ceilingAtMaxSpan: number;
  /** Events whose span was within 10% of the ceiling: one step from a refusal. */
  nearCeiling: number;
  /** Summary tokens produced in total — what the carried state costs, cumulatively. */
  summaryTokens: number;
}

/** 14200 → `14.2k`, the shape the transcript's badge already uses. */
function fmtTok(n: number): string {
  if (n < 1000) return String(n);
  return `${(n / 1000).toFixed(1)}k`;
}

export class CompactionTally {
  private readonly compaction: TallyCounts = { session: 0, subAgent: 0 };
  private maxSpanTokens = 0;
  private ceilingAtMaxSpan = 0;
  private nearCeiling = 0;
  private summaryTokens = 0;

  /** Records a compaction and returns the line to log (event detail + tally). */
  recordCompaction(f: CompactionFacts): string {
    const kind = f.subAgent ? "subAgent" : "session";
    this.compaction[kind]++;
    this.summaryTokens += f.summaryTokens;
    if (f.spanTokens > this.maxSpanTokens) {
      this.maxSpanTokens = f.spanTokens;
      this.ceilingAtMaxSpan = f.ceilingTokens;
    }
    if (f.ceilingTokens > 0 && f.spanTokens >= f.ceilingTokens * 0.9) this.nearCeiling++;
    const what = f.subAgent ? "sub-agent compaction" : "compaction";
    return (
      `${what}: span=${fmtTok(f.spanTokens)} of usable=${fmtTok(f.usableTokens)} -> summary ${fmtTok(f.summaryTokens)}/${fmtTok(f.summaryBudgetTokens)} ` +
      `from ${f.summarizedCount} msgs, kept ${f.keptCount} (${fmtTok(f.keptTokens)}/${fmtTok(f.keepBudgetTokens)}) | ${this.line()}`
    );
  }

  snapshot(): TallySnapshot {
    return {
      compaction: { ...this.compaction },
      maxSpanTokens: this.maxSpanTokens,
      ceilingAtMaxSpan: this.ceilingAtMaxSpan,
      nearCeiling: this.nearCeiling,
      summaryTokens: this.summaryTokens,
    };
  }

  /** The ratio that decides the question this class exists for. */
  private line(): string {
    const c = this.compaction.session + this.compaction.subAgent;
    const parts = [`compaction ${c} (${this.compaction.session} session/${this.compaction.subAgent} sub)`];
    if (this.maxSpanTokens > 0)
      parts.push(`widest span ${fmtTok(this.maxSpanTokens)} of ${fmtTok(this.ceilingAtMaxSpan)} ceiling`);
    if (this.nearCeiling > 0) parts.push(`${this.nearCeiling} within 10% of the ceiling`);
    return `tally: ${parts.join(" · ")}`;
  }
}
