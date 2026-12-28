import { describe, it, expect } from "vitest";
import { searchableText, transcriptRows, transcriptWindow } from "./transcript-search";
import type { ChatMessage } from "./types";

const m = (role: ChatMessage["role"], content: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  role,
  content,
  timestamp: 0,
  ...extra,
});

/** The synthetic pair a compaction leaves: the state document, which OPENS the context window. */
const pair = (): ChatMessage[] => [
  m("user", "Summary of past interactions", { synthetic: true }),
  m("assistant", "## Goal\nremember the token budget", { synthetic: true }),
];

describe("transcriptWindow — where the context ends, and whether anything is above it", () => {
  it("no compaction yet: the window opens at 0 and there is nothing to search", () => {
    expect(transcriptWindow([m("user", "q"), m("assistant", "a")])).toEqual({ beforeSeq: 0, empty: "none" });
  });

  it("a KEPT transcript: the pair opens the window, the rows above it are the past", () => {
    const msgs = [m("user", "old"), m("assistant", "answer"), ...pair(), m("user", "now")];
    expect(transcriptWindow(msgs)).toEqual({ beforeSeq: 2 });
  });

  it("a session that does NOT keep its transcript: the pair opens the history — nothing above, and it is gone", () => {
    // The fact that makes `keepTranscript` unnecessary to check: with the switch off a
    // compaction rebuilds `[pair, …kept]`, so `checkpointStart` is 0 and nothing is above.
    const msgs = [...pair(), m("user", "now")];
    expect(transcriptWindow(msgs)).toEqual({ beforeSeq: 0, empty: "dropped" });
  });

  it("UI-only rows above the window are not something to search", () => {
    const msgs = [m("assistant", "🔧 Tool: x", { uiOnly: true }), ...pair(), m("user", "now")];
    expect(transcriptWindow(msgs)).toEqual({ beforeSeq: 1, empty: "dropped" });
  });

  it("a row above the window that SAYS NOTHING is not searched — but a tool call with no text IS", () => {
    // The scan stops at the boundary and looks at what a row actually carries: whitespace is not
    // a message, and an assistant turn that only called a tool (empty text) is one.
    const silent = [m("user", "   "), ...pair(), m("user", "now")];
    expect(transcriptWindow(silent)).toEqual({ beforeSeq: 1, empty: "dropped" });

    const callOnly = [
      m("assistant", "", { toolCalls: [{ id: "c", name: "Shell", arguments: { command: "npm test" } }] }),
      ...pair(),
    ];
    expect(transcriptWindow(callOnly)).toEqual({ beforeSeq: 1 });
  });

  it("a stored row with no `content` at all counts as empty, not as text", () => {
    // `isMessage` (session-recovery) requires a string ROLE and nothing more, so a row from an
    // older shape can arrive without `content`: it says nothing.
    const msgs = [{ ...m("user", ""), content: undefined as unknown as string }, ...pair()];
    expect(transcriptWindow(msgs)).toEqual({ beforeSeq: 1, empty: "dropped" });
  });
});

describe("searchableText — what a message says, and what it does not", () => {
  it("a tool call contributes its SUBJECT, never its payload; the reasoning is not searched", () => {
    const msg = m("assistant", "done", {
      toolCalls: [{ id: "1", name: "Write", arguments: { path: "src/x.ts", contents: "secret payload\nsecond line" } }],
      thinking: "private reasoning",
    });
    const text = searchableText(msg);
    expect(text).toContain("done");
    expect(text).toContain("Write src/x.ts (2 lines)");
    expect(text).not.toContain("secret payload");
    expect(text).not.toContain("private reasoning");
  });

  it("a message with NO tool calls projects to its content alone — nothing appended", () => {
    // The `?? []` fallback must be an EMPTY list: a placeholder there would push a second,
    // empty part and hand back `"hello\n"` for a message that is just `"hello"`.
    expect(searchableText(m("user", "hello"))).toBe("hello");
  });

  it("a message with NO text but a tool call says only the call — no stray separator", () => {
    // A turn that only called a tool carries `content: ""`: the projection must be the
    // description alone, not an empty first line joined onto it.
    const msg = m("assistant", "", {
      toolCalls: [{ id: "c", name: "Shell", arguments: { command: "npm test" } }],
    });
    expect(searchableText(msg)).toBe("Shell npm test");
  });

  it("a tool RESULT is searched whole — not the summarizer's 2000-character view", () => {
    // The summarizer truncates at 2000 chars; a search over that view would be a silent false
    // negative for anything past the mark — the one answer a search must never give.
    const long = `${"x".repeat(3000)}NEEDLE`;
    expect(searchableText(m("tool", long))).toContain("NEEDLE");
  });
});

describe("transcriptRows — a PAGE is numbered by its rows, not by its position", () => {
  it("carries each row's own seq, skips UI-only rows and empties, and marks state documents", () => {
    const page = [
      { seq: 0, message: m("user", "keep me") },
      { seq: 1, message: m("assistant", "notice", { uiOnly: true }) },
      { seq: 2, message: m("assistant", "answer") },
      { seq: 5, message: m("assistant", "## Goal\nx", { synthetic: true }) },
      { seq: 9, message: m("assistant", "   ") },
    ];
    expect(transcriptRows(page).map((r) => [r.seq, r.role, r.state])).toEqual([
      [0, "user", false],
      [2, "assistant", false],
      [5, "assistant", true],
    ]);
  });
});
