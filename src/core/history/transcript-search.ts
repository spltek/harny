import type { ChatMessage } from "./types";
import { checkpointStart } from "./conversation-validity";
import { describeToolCall } from "../tools/tool-call-text";

/**
 * WHERE THE CONTEXT ENDS AND THE PAST BEGINS, as one value.
 *
 * The application knows BOTH halves of a session: the window is
 * `messages.slice(beforeSeq)` — what the request carries — and the past is
 * `messages.slice(0, beforeSeq)`: out of the window, still in the session's database, and
 * what a recall search reads.
 *
 * `beforeSeq` is `checkpointStart`, the SAME marker the request is cut at, so the two can
 * never disagree about where the window opens. And it is a NUMBER a query can take:
 * `seq` in the store IS the index of this array (`saveMessages` inserts `i`), so
 * `WHERE session_id = ? AND seq < beforeSeq` selects exactly the rows above the window —
 * no re-derivation on the SQL side.
 */
export interface TranscriptWindow {
  /** The `seq` of the FIRST message in the context window. Rows below it are the past. */
  beforeSeq: number;
  /**
   * Present when there is NOTHING above the window to search, and it says WHY:
   *  · `none`    — no compaction yet: everything the session has is still in the window;
   *  · `dropped` — a compaction happened in a session that does NOT keep its transcript,
   *                so the span it replaced was DELETED (its full-text rows with it) and
   *                no search can find it again.
   * The agent reads this to decide whether the tool is DECLARED at all, and the tool
   * repeats it to a call that arrives anyway (a stale transcript, a hallucinated name).
   */
  empty?: "none" | "dropped";
}

/**
 * The boundary of this session, and whether there is anything above it.
 *
 * This is the ONE gate for the recall tool, and it reads a FACT rather than the
 * `keepTranscript` switch — because the fact already implies the switch: with the switch
 * off a compaction rebuilds `[pair, …kept]`, so the pair OPENS the history, `beforeSeq` is
 * 0 and nothing is ever above the window. Checking the fact also answers the case the
 * switch cannot: turned on AFTER a compaction that already dropped the past, the switch
 * says yes and the past is gone — `beforeSeq` still says 0, which is the true answer.
 */
export function transcriptWindow(messages: readonly ChatMessage[]): TranscriptWindow {
  const beforeSeq = checkpointStart(messages);
  for (let i = 0; i < beforeSeq; i++) {
    const m = messages[i];
    if (m.uiOnly) continue;
    if (speaks(m)) return { beforeSeq };
  }
  // A checkpoint exists and nothing above it is worth searching: the session dropped what
  // the summary replaced instead of keeping it.
  return { beforeSeq, empty: messages.some((m) => m.synthetic) ? "dropped" : "none" };
}

/** Does this message carry anything a search could match? Deliberately cheap: this runs on
 *  the past at EVERY turn (to decide whether the tool exists) and again for every tool
 *  call, so it must not build the projected text to answer. */
function speaks(m: ChatMessage): boolean {
  return (m.content ?? "").trim().length > 0 || (m.toolCalls?.length ?? 0) > 0;
}

/**
 * WHAT A MESSAGE SAYS, for searching.
 *
 * NOT `serializeConversation`: that is the SUMMARIZER's view, and it truncates tool results
 * at 2000 characters — a string past that mark would be a silent false negative, the one
 * answer a search must never give. Here the text is whole, and a tool call contributes its
 * SUBJECT (`Write src/x.ts (240 lines)`, `Shell npm test`), never its payload: a Write
 * carries the entire file, and what a search is asked for is the file, not its bytes.
 *
 * The model's OWN reasoning is left out on purpose: it is not something the session said,
 * and matching it would return hits nobody can act on.
 */
export function searchableText(m: ChatMessage): string {
  const parts: string[] = [];
  if (m.content) parts.push(m.content);
  for (const tc of m.toolCalls ?? []) parts.push(describeToolCall(tc.name, tc.arguments));
  return parts.join("\n");
}

/** One searchable row: a message of the PAST, in the form a search reads it. */
export interface TranscriptRow {
  /** The message's `seq` in the session — the key the store wrote it under, and the
   *  address a hit is opened by (`read: <seq>`). */
  seq: number;
  role: ChatMessage["role"];
  /** True for the synthetic pair a compaction leaves (a state document). */
  state: boolean;
  /** The text searched and shown. */
  text: string;
}

/** A stored row as the search wants it: the message and the `seq` it lives under.
 *  Structural on purpose — `StoredMessage` (sessions/types) satisfies it without this
 *  module importing the store's types, and the store can hand a page straight over. */
export interface StoredRow {
  seq: number;
  message: ChatMessage;
}

/**
 * A PAGE of the past, projected and numbered.
 *
 * `seq` comes from the ROW, never from the position: a page is a window of the session, not
 * the session itself, so an index into it would address something else entirely. UI-only
 * rows are skipped (they never travelled — a notice, a divider) and so is anything with
 * nothing to say.
 */
export function transcriptRows(page: readonly StoredRow[]): TranscriptRow[] {
  const rows: TranscriptRow[] = [];
  for (const stored of page) {
    const m = stored.message;
    if (m.uiOnly) continue;
    const text = searchableText(m);
    if (!text.trim()) continue;
    rows.push({ seq: stored.seq, role: m.role, state: m.synthetic === true, text });
  }
  return rows;
}
