import { transcriptRows, type StoredRow, type TranscriptRow } from "../history/transcript-search";
import { toolOutputCapChars } from "./output-budget";
import { matchAll, RegexTimeoutError } from "./regex-worker";
import type { Tool, ToolContext, ToolDefinition, ToolResult } from "./tool";

/**
 * The registered name. The AGENT reads it to decide whether the tool is DECLARED at all
 * (see `Agent.turnToolDefinitions`): a session whose past is not there gets no
 * TranscriptSearch in its request — not one that can only answer "nothing found".
 */
export const TRANSCRIPT_SEARCH_TOOL_NAME = "TranscriptSearch";

/** Ceiling for one result, in characters: it scales DOWN with the model's window (see
 *  output-budget.ts), like every other tool that emits a list. */
const MAX_RESULT_CHARS = 30_000;
/** Hard cap on regex evaluation in the worker (anti-ReDoS), exactly as Grep does. It applies
 *  per PAGE: a pathological pattern is caught on the first one, not after reading the past. */
const MATCH_TIMEOUT_MS = 5_000;
/** Matching LINES shown when the caller does not say: a session can match thousands. */
const DEFAULT_HEAD_LIMIT = 50;
/** One shown line: enough to recognise the hit, never a whole message. */
const LINE_MAX_CHARS = 240;
/**
 * Rows read per round trip.
 *
 * The scan covers the WHOLE past — no budget cuts it short — but it walks it in pages and
 * hands the thread back between them: the read is SYNCHRONOUS (`node:sqlite` is) and a long
 * session's past is megabytes, so reading it in one go would stall every other streaming
 * session. A page is also the unit the memory pays for: what stays is the HITS, never the
 * messages.
 */
const PAGE_ROWS = 256;

/** Reads ONE PAGE of a session's past: the newest rows below `beforeSeq`, ascending. */
type PastReader = (sessionId: string, beforeSeq: number, limit: number) => readonly StoredRow[];

/** One matching line, with the address (`seq`) it is opened by. */
interface Found {
  seq: number;
  /** Line index inside its message: only the tie-break, so hits print in reading order. */
  line: number;
  head: string;
  text: string;
}

/**
 * Content search over THIS conversation's past: the messages ABOVE the context window, read
 * from the session's rows in the database.
 *
 * The window is never searched (the model is already looking at it) and no other session
 * is. The boundary is not re-derived here: it arrives as `ToolContext.transcript`, the same
 * marker the request is cut at (see `transcriptWindow`), and the store turns it into
 * `seq < beforeSeq` — one integer, two readers, no room to disagree.
 *
 * The scan is COMPLETE: it walks the past page by page down to `seq 0`, so a hit is either
 * found or is not there. It costs what it costs (linear in the stored past), and it happens
 * only when the model asks: nothing here runs per turn.
 */
export class TranscriptSearchTool implements Tool {
  readonly name = TRANSCRIPT_SEARCH_TOOL_NAME;
  readonly analyzePolicy = "read-only" as const;
  readonly cacheable = true;
  readonly definition: ToolDefinition = {
    name: "TranscriptSearch",
    description:
      "Search the part of THIS conversation that is OUT of the context window: the messages above the newest summary, " +
      "which a compaction replaced with the state document you can read.\n\n" +
      "It is Grep for the conversation, not for files. The current window is NOT searched — you are already looking at " +
      "it — and no other session is. The WHOLE stored past is scanned, however long it is: the search is complete.\n\n" +
      "A hit is one matching LINE, prefixed with the `seq` of the message it came from: pass `read: <seq>` to get that " +
      "whole message back (a tool RESULT is often where the value or the error message lives). Text and tool-call " +
      "SUBJECTS are searchable (`Write src/x.ts (240 lines)`, `Shell npm test`); a call's payload and your own reasoning " +
      "are not.\n\n" +
      "Only what the session still STORES can be found: with `Keep the whole transcript` off, a compaction DELETES the " +
      "span it replaced and this tool is then not offered at all.",
    parameters: {
      type: "object",
      properties: {
        pattern: {
          type: "string",
          description: "The regular expression to search for in the messages above the context window.",
        },
        read: {
          type: "number",
          description:
            "Return ONE message above the context window in full, by the `seq` a hit carried. Ignores `pattern`.",
        },
        "-i": { type: "boolean", description: "Case insensitive search. Defaults to false." },
        head_limit: { type: "number", minimum: 0, description: "How many matching lines to show (default 50)." },
        offset: { type: "number", minimum: 0, description: "Skip the first N matching lines." },
      },
    },
  };

  /**
   * `past` reads a page of the session's rows BELOW its context window
   * (`SessionStore.pastMessages`): a lookup, not a copy. The registry that holds this tool is
   * global while a transcript is per session, so the reader is asked by id at execution time.
   */
  constructor(private past?: PastReader) {}

  async execute(args: Record<string, unknown>, ctx?: ToolContext): Promise<ToolResult> {
    const wantsRead = args.read !== undefined && args.read !== null;
    const pattern = typeof args.pattern === "string" ? args.pattern : "";
    if (!wantsRead && !pattern) {
      return {
        content:
          'TranscriptSearch needs a "pattern" (a regex to look for in the messages above the context window) or a ' +
          '"read" (the seq of one message, as a hit carries it). Call again with {"pattern": "..."} or {"read": <seq>}.',
        isError: true,
      };
    }
    const window = ctx?.transcript;
    const sessionId = ctx?.sessionId;
    const past = this.past;
    if (!window || !sessionId || !past) {
      return {
        content: "TranscriptSearch: this run has no session transcript to read — nothing to search.",
        isError: true,
      };
    }
    if (window.empty !== undefined || window.beforeSeq <= 0) {
      return { content: nothingToSearch(window.empty), isError: false };
    }
    if (wantsRead) return this.readOne(past, sessionId, Number(args.read), ctx);
    return await this.search(past, sessionId, window.beforeSeq, pattern, args, ctx);
  }

  /** ONE whole message, by the `seq` a hit carried: one row, not a scan. */
  private readOne(past: PastReader, sessionId: string, seq: number, ctx?: ToolContext): ToolResult {
    const row = Number.isFinite(seq)
      ? transcriptRows(past(sessionId, seq + 1, 1)).find((r) => r.seq === seq)
      : undefined;
    if (!row) {
      return {
        content:
          `TranscriptSearch: no searchable message at seq ${String(seq)} above the context window. ` +
          "Take a seq from a hit.",
        isError: true,
      };
    }
    return { content: cap(`${label(row.seq, row)}\n${row.text}`, ctx), isError: false };
  }

  /**
   * The WHOLE past, page by page: newest page first (what the session was just doing is what
   * a question is usually about), down to `seq 0`, yielding the thread between pages.
   */
  private async search(
    past: PastReader,
    sessionId: string,
    beforeSeq: number,
    pattern: string,
    args: Record<string, unknown>,
    ctx?: ToolContext,
  ): Promise<ToolResult> {
    const flags = args["-i"] ? "i" : "";
    const found: Found[] = [];
    let scanned = 0;
    let cursor = beforeSeq;
    while (cursor > 0) {
      const page = past(sessionId, cursor, PAGE_ROWS);
      if (page.length === 0) break;
      const rows = transcriptRows(page);
      scanned += rows.length;
      if (rows.length > 0) {
        const matched = await this.matchPage(rows, pattern, flags);
        if ("content" in matched) return matched;
        found.push(...matched.hits);
      }
      // The OLDEST seq of the page is the next cursor: KEYSET, not OFFSET, which would
      // re-walk everything it skips on every page. It also makes `seq 0` the end of the walk
      // however the rows are numbered, and `next >= cursor` is a guard against a reader that
      // answers with a page it should not — a loop that cannot end is worse than a short one.
      const next = page[0].seq;
      if (next >= cursor) break;
      cursor = next;
      if (cursor > 0) await new Promise<void>((resolve) => setImmediate(resolve));
    }
    found.sort((a, b) => a.seq - b.seq || a.line - b.line);
    if (found.length === 0) {
      return {
        content: `No match in the ${scanned} message${scanned === 1 ? "" : "s"} above the context window.`,
        isError: false,
      };
    }
    const offset = Math.max(0, Math.trunc(Number(args.offset) || 0));
    const limit = Math.max(1, Math.trunc(Number(args.head_limit) || DEFAULT_HEAD_LIMIT));
    const sliced = found.slice(offset, offset + limit);
    if (sliced.length === 0) {
      return {
        content:
          `[Showing 0 of ${found.length} matching lines — adjust offset/head_limit]\n\n` +
          `[searched ${scanned} message${scanned === 1 ? "" : "s"} above the context window]`,
        isError: false,
      };
    }
    const shown =
      sliced.length < found.length || offset > 0
        ? `Showing ${offset + 1}-${offset + sliced.length} of ${found.length}`
        : `${found.length}`;
    const footer =
      `[${shown} matching line${found.length === 1 ? "" : "s"} · ` +
      `searched ${scanned} message${scanned === 1 ? "" : "s"} above the context window] · ` +
      "pass read: <seq> for a whole message";
    return {
      content: cap(`${sliced.map((h) => `${h.head}: ${h.text}`).join("\n")}\n\n${footer}`, ctx),
      isError: false,
    };
  }

  /** One page through the worker: matches, or the error to hand back as it is. */
  private async matchPage(
    rows: readonly TranscriptRow[],
    pattern: string,
    flags: string,
  ): Promise<{ hits: Found[] } | ToolResult> {
    let results: Array<{ hit?: number[] }>;
    try {
      const res = await matchAll(
        pattern,
        flags,
        "lines",
        rows.map((r) => ({ path: String(r.seq), text: r.text })),
        MATCH_TIMEOUT_MS,
      );
      if (res.error) return { content: `TranscriptSearch error parsing regex: ${res.error}`, isError: true };
      results = res.results ?? [];
    } catch (e) {
      if (e instanceof RegexTimeoutError) {
        return {
          content:
            "TranscriptSearch: the pattern took too long to evaluate (possible catastrophic backtracking). " +
            "Simplify it — avoid nested quantifiers like (a+)+ and prefer anchors/literals.",
          isError: true,
        };
      }
      throw e;
    }
    const hits: Found[] = [];
    for (let i = 0; i < rows.length; i++) {
      const lineIdx = results[i]?.hit ?? [];
      if (lineIdx.length === 0) continue;
      const lines = rows[i].text.split(/\r?\n/);
      const head = label(rows[i].seq, rows[i]);
      for (const n of lineIdx) hits.push({ seq: rows[i].seq, line: n, head, text: clamp(lines[n] ?? "") });
    }
    return { hits };
  }
}

/** `#12 assistant` — the address a hit is opened by, and what kind of row it was. */
function label(seq: number, row: TranscriptRow): string {
  const kind = row.state ? "summary" : row.role === "tool" ? "tool result" : row.role;
  return `#${seq} ${kind}`;
}

/** One line, trimmed and capped: the rest of the message is what `read` is for. */
function clamp(line: string): string {
  const trimmed = line.trim();
  return trimmed.length > LINE_MAX_CHARS ? `${trimmed.slice(0, LINE_MAX_CHARS)}…` : trimmed;
}

/**
 * What an empty answer MEANS — never a bare "no matches", which would read as a fact about
 * the conversation when it is a fact about what the session kept.
 */
function nothingToSearch(why: "none" | "dropped" | undefined): string {
  if (why === "dropped") {
    return (
      "TranscriptSearch: nothing to search — this session does not keep its transcript across compactions. " +
      "A compaction replaced the older messages with the summary that IS in your context, and the replaced rows " +
      'were deleted from the session ("Keep the whole transcript" is off).'
    );
  }
  return (
    "TranscriptSearch: nothing is above the context window yet — no compaction has happened in this session, " +
    "so the whole conversation is still in front of you."
  );
}

/**
 * The output cap: a share of the model's window (see output-budget.ts), never a silent cut
 * — the note says where it stopped and what to do instead.
 */
function cap(body: string, ctx?: ToolContext): string {
  const limit = toolOutputCapChars(MAX_RESULT_CHARS, ctx?.contextBudget);
  if (body.length <= limit) return body;
  const cut = body.slice(0, limit);
  const nl = cut.lastIndexOf("\n");
  const kept = nl > 0 ? cut.slice(0, nl) : cut;
  return (
    `${kept}\n\n[stopped at ${Math.round(limit / 1000)}KB of output — narrow the search ` +
    "(pattern, head_limit) or read one seq]"
  );
}
