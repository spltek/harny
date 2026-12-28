import { describe, it, expect, afterAll } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { TranscriptSearchTool } from "./transcript-search-tool";
import { transcriptWindow, type StoredRow } from "../history/transcript-search";
import { SqliteSessionStore } from "../sessions/sqlite-session-store";
import { emptyFs } from "../../../tests/helpers/fs.test-utils";
import type { ChatMessage } from "../history/types";
import type { ToolContext } from "./tool";

const m = (role: ChatMessage["role"], content: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  role,
  content,
  timestamp: 0,
  ...extra,
});

/**
 * A stored session in memory, read the way `SessionStore.pastMessages` reads it: the NEWEST
 * rows below `beforeSeq`, at most `limit`, ascending — plus a log of what was asked, because
 * "how much was read" and "how the walk advanced" are half of this tool's contract.
 */
function store(rows: ChatMessage[]) {
  const calls: Array<{ beforeSeq: number; limit: number }> = [];
  const past = (_sessionId: string, beforeSeq: number, limit: number): StoredRow[] => {
    calls.push({ beforeSeq, limit });
    const page: StoredRow[] = [];
    for (let seq = beforeSeq - 1; seq >= 0 && page.length < limit; seq--) {
      const message = rows[seq];
      if (message) page.push({ seq, message });
    }
    return page.reverse();
  };
  return { past, calls };
}

/** The context the agent hands a tool: who is calling, and where the window opens. */
const ctx = (beforeSeq: number, extra: Partial<ToolContext> = {}): ToolContext => ({
  sessionId: "s1",
  transcript: { beforeSeq },
  ...extra,
});

/** A past of three rows: a fact, a Write (subject + payload), and its result. */
const session = (): ChatMessage[] => [
  m("user", "we set the token budget to 12000"),
  m("assistant", "noted", {
    toolCalls: [{ id: "c1", name: "Write", arguments: { path: "src/budget.ts", contents: "x".repeat(400) } }],
  }),
  m("tool", "wrote file", { toolCallId: "c1" }),
];

describe("TranscriptSearchTool", () => {
  it("finds a line above the context window and names the seq to open it with", async () => {
    const { past } = store(session());
    const tool = new TranscriptSearchTool(past);

    const res = await tool.execute({ pattern: "token budget" }, ctx(3));

    expect(res.isError).toBe(false);
    expect(res.content).toContain("#0 user: we set the token budget to 12000");
    // What was searched is stated: coverage is part of the answer.
    expect(res.content).toContain("searched 3 messages above the context window");
    expect(res.content).toContain("pass read: <seq> for a whole message");
  });

  it("a tool call is found by its SUBJECT, never by its payload", async () => {
    const { past } = store(session());
    const tool = new TranscriptSearchTool(past);

    const bySubject = await tool.execute({ pattern: "src/budget\\.ts" }, ctx(3));
    expect(bySubject.content).toContain("#1 assistant: Write src/budget.ts");

    const byPayload = await tool.execute({ pattern: "xxxxxxxx" }, ctx(3));
    expect(byPayload.content).toContain("No match in the 3 messages above the context window.");
  });

  it("walks the WHOLE past, page by page, and finds a hit in the OLDEST page", async () => {
    // 601 rows above the window: three pages of 256. The needle is the very first message, so
    // a search that stopped at the first page would answer "no match" over something that is
    // there — the one thing this tool must not do.
    const rows = [m("user", "ancient XYLOPHONE"), ...Array.from({ length: 600 }, (_, i) => m("user", `filler ${i}`))];
    const { past, calls } = store(rows);
    const tool = new TranscriptSearchTool(past);

    const res = await tool.execute({ pattern: "XYLOPHONE" }, ctx(rows.length));

    expect(res.content).toContain("#0 user: ancient XYLOPHONE");
    expect(res.content).toContain("searched 601 messages");
    // The cursors: keyset walking DOWN from the boundary, never OFFSET.
    expect(calls.map((c) => c.beforeSeq)).toEqual([601, 345, 89]);
  });

  it("read: <seq> returns ONE whole message — one row, not a scan", async () => {
    const { past, calls } = store(session());
    const tool = new TranscriptSearchTool(past);

    const res = await tool.execute({ read: 1 }, ctx(3));

    expect(res.isError).toBe(false);
    expect(res.content).toContain("#1 assistant");
    expect(res.content).toContain("Write src/budget.ts");
    expect(calls).toEqual([{ beforeSeq: 2, limit: 1 }]);
  });

  it("a read of a seq that is not there says which range exists", async () => {
    const tool = new TranscriptSearchTool(store(session()).past);
    const res = await tool.execute({ read: 99 }, ctx(3));
    expect(res.isError).toBe(true);
    expect(res.content).toContain("no searchable message at seq 99");
  });

  it("says WHY there is nothing to search, instead of answering 'no match'", async () => {
    const tool = new TranscriptSearchTool(store([]).past);

    const dropped = await tool.execute(
      { pattern: "x" },
      { sessionId: "s1", transcript: { beforeSeq: 0, empty: "dropped" } },
    );
    expect(dropped.isError).toBe(false);
    expect(dropped.content).toContain("does not keep its transcript");

    const none = await tool.execute({ pattern: "x" }, { sessionId: "s1", transcript: { beforeSeq: 0, empty: "none" } });
    expect(none.isError).toBe(false);
    expect(none.content).toContain("no compaction has happened");
  });

  it("asks for a pattern or a read instead of guessing, and refuses without a session", async () => {
    const tool = new TranscriptSearchTool(store(session()).past);

    const noArgs = await tool.execute({}, ctx(3));
    expect(noArgs.isError).toBe(true);
    expect(noArgs.content).toContain('{"pattern": "..."}');

    const noSession = await tool.execute({ pattern: "x" }, {});
    expect(noSession.isError).toBe(true);
    expect(noSession.content).toContain("no session transcript to read");
  });

  it("shows a bounded number of matching lines and says where they sit in the total", async () => {
    const rows = Array.from({ length: 5 }, (_, i) => m("user", `needle ${i}`));
    const tool = new TranscriptSearchTool(store(rows).past);

    const res = await tool.execute({ pattern: "needle", head_limit: 2, offset: 1 }, ctx(5));

    expect(res.content).toContain("#1 user: needle 1");
    expect(res.content).toContain("#2 user: needle 2");
    expect(res.content).not.toContain("needle 3");
    expect(res.content).toContain("[Showing 2-3 of 5 matching lines");
  });
});

/**
 * THE WHOLE CHAIN, with no fake in the middle: the session's history → its window boundary
 * (`transcriptWindow`, the same call the agent makes) → `SqliteSessionStore.pastMessages` (the
 * real SQL, on a real in-memory database) → the tool's projection and match.
 *
 * The unit tests above prove each piece in isolation; this one proves they COMPOSE — the wiring
 * `extension.ts` performs at runtime, minus the model.
 */
describe("TranscriptSearchTool over a REAL SqliteSessionStore", () => {
  const db = new DatabaseSync(":memory:");
  const store = new SqliteSessionStore({ db, fs: emptyFs, idGen: () => "s1" });
  store.create("Deploy");
  afterAll(() => db.close());

  /** A compaction that KEPT the transcript: the three rows above the pair are the stored past. */
  const kept = (): ChatMessage[] => [
    m("user", "the port is 8123"),
    m("assistant", "noted", {
      toolCalls: [{ id: "c1", name: "Write", arguments: { path: "src/deploy.ts", contents: "x".repeat(300) } }],
    }),
    m("tool", "wrote file", { toolCallId: "c1" }),
    m("user", "Summary of past interactions", { synthetic: true }),
    m("assistant", "## Goal\nship it", { synthetic: true }),
    m("user", "what was the port?"),
  ];

  /** The runtime wiring: rows from the real store, boundary from the real window. */
  const wired = () => {
    const history = kept();
    store.saveMessages("s1", history);
    return {
      tool: new TranscriptSearchTool((id, before, limit) => store.pastMessages(id, before, limit)),
      // What the AGENT hands a call: the boundary computed from the same history it declares on.
      ctx: { sessionId: "s1", transcript: transcriptWindow(history) } as ToolContext,
    };
  };

  it("finds a fact of the past in the real rows, and never what is still in the window", async () => {
    const { tool, ctx } = wired();

    const past = await tool.execute({ pattern: "8123" }, ctx);
    expect(past.isError).toBe(false);
    expect(past.content).toContain("#0 user: the port is 8123");
    expect(past.content).toContain("searched 3 messages above the context window");

    // The window is NOT searched: "what was the port?" is a row the model is already looking at.
    const inWindow = await tool.execute({ pattern: "what was the port" }, ctx);
    expect(inWindow.content).toContain("No match in the 3 messages above the context window.");
  });

  it("finds a Write by its SUBJECT in the stored row, and `read` returns the whole message", async () => {
    const { tool, ctx } = wired();

    const found = await tool.execute({ pattern: "src/deploy\\.ts" }, ctx);
    expect(found.content).toContain("#1 assistant: Write src/deploy.ts");
    expect(found.content).not.toContain("xxxxxxxx"); // the payload is never searchable text

    const whole = await tool.execute({ read: 1 }, ctx);
    expect(whole.content).toContain("#1 assistant");
    expect(whole.content).toContain("Write src/deploy.ts (1 line)");
  });
});
