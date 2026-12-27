import { describe, it, expect, vi, beforeEach } from "vitest";
import { CONFIG, buildHarness, resetSharedState, resolveWith, state } from "../../tests/helpers/chat-view-harness";
import type { HarnyConfig } from "../core/config/types";
import type { ChatMessage } from "../core/history/types";
import { Compactor, DEFAULT_COMPACTION, estimateContextTokens, estimateWindowTokens } from "../core/sessions/compactor";
import { InMemoryChatHistory } from "../core/history/in-memory-chat-history";
import { conversationFaults } from "../core/history/conversation-validity";
import type { LLMProviderFactory } from "../core/llm/types";
import { infoLog } from "../logger";

vi.mock("../logger", () => ({ infoLog: vi.fn(), debugLog: vi.fn() }));
vi.mock("vscode", async () => (await import("../../tests/helpers/chat-view-mock-state")).vscodeModule());

/**
 * The compaction suite: when a session is compacted, what survives the summary, the form that asks
 * for the thresholds, and the notice that tells the user it happened. Split out of
 * `chat-view.test.ts` so the compaction rules have a file of their own.
 *
 * The harness (the vscode mock state, the store, the provider) is shared, see
 * `tests/helpers/chat-view-harness.ts`.
 */
beforeEach(() => resetSharedState());

describe("ChatViewProvider compaction", () => {
  function compactorFactory(): LLMProviderFactory {
    return {
      create: vi.fn(() => ({
        protocol: "chat" as const,
        async *stream() {
          yield { type: "text", content: "## Goal\nConsolidated summary" };
        },
      })),
    } as unknown as LLMProviderFactory;
  }

  it("compact (manual) re-summarizes context via the compactor", async () => {
    const options = { compactor: new Compactor(compactorFactory()), compaction: DEFAULT_COMPACTION };
    const { store, registry, provider } = buildHarness(options);
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    rt.contextWindow = 200000;
    rt.contextTokens = 26000; // 13%
    rt.history.replace([
      { role: "user", content: "let's go", timestamp: 1 },
      { role: "assistant", content: "ok", timestamp: 2 },
      { role: "user", content: "then", timestamp: 3 },
      { role: "assistant", content: "done", timestamp: 4 },
    ]);

    await handler({ type: "compact" });

    const conv = registry.get("s1")!.history.conversation();
    expect(conv[0].role).toBe("user"); // the summary was injected
    expect(String(conv[1].content)).toContain("## Goal");
    expect(store.saveSettings as ReturnType<typeof vi.fn>).toHaveBeenCalled();
    // A compaction REBUILDS the history: the store must be told to REPLACE
    // (the rebuilt history can have the same length as the old one).
    expect(store.saveMessages).toHaveBeenCalledWith("s1", expect.any(Array), { replace: true });
    // stale cache hits from the pre-compaction turn are reset (no >100% ratio)
    expect(rt.cachedTokens).toBe(0);
    // final bubble posted (the UI shows completion, no toast needed)
    expect(view.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "refresh" }));
  });

  it("a 4.2M model at 2.5M tokens is NOT compacted: the trigger reads the MODEL's window, not the 2M fallback", async () => {
    // The card the report came from: a context of 4.2M while the fallback for a model nobody has
    // information about is 2M. With the trigger measuring the fallback, a session at 2.5M — 60% of
    // what the model really has — was already "past 80%" and got summarized, collapsing detail the
    // window had plenty of room for. The bar and the trigger now read one window (`budgetWindow`).
    const summarize = vi.fn(async () => "Summary of past interactions\n---\n## Goal\ncarried");
    const { registry, provider } = buildHarness({
      compactor: { summarize } as unknown as Compactor,
      compaction: DEFAULT_COMPACTION,
      providerEntry: { name: "subq", baseUrl: "https://x/v1", models: [{ id: "savant" }] },
      fetchModelInfos: async () => [{ id: "savant", contextLength: 4_194_304, maxOutputTokens: 262_144 }],
    });
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    await handler({ type: "setModel", model: "savant", provider: "subq" });
    expect(rt.contextWindow).toBe(4_194_304);
    rt.history.replace([
      { role: "user", content: "let's go", timestamp: 1 },
      { role: "assistant", content: "ok", timestamp: 2 },
    ]);
    // The TRIGGER is what this test is about: `compactStart` is posted the moment the run decides
    // to compact, before any summarizer work — which the tiny fixture history would not give it.
    const started = (): boolean =>
      view.webview.postMessage.mock.calls.some((c: unknown[]) => (c[0] as { type?: string })?.type === "compactStart");

    // 4 194 304 − 262 144 reserved for the answer = 3 932 160 usable, so the 80% trigger
    // sits at 3 145 728. 2.5M is comfortably below it…
    rt.contextTokens = 2_500_000;
    await provider.maybeCompactDuringRun("s1");
    expect(started()).toBe(false);
    expect(summarize).not.toHaveBeenCalled();

    // …and the SAME session does fire once it is over the trigger on the window it has
    // (against the 2M fallback it would have fired long before, at 1.46M).
    rt.contextTokens = 3_600_000;
    await provider.maybeCompactDuringRun("s1");
    expect(started()).toBe(true);
  });

  it("a window heavy in reasoning and tool output compacts on the ESTIMATE alone, and lands under its target", async () => {
    // The reality the numbers came from: a window of ~110k whose weight is reasoning echoed back
    // and tool results at full length, while the truncated view the summarizer reads says ~25k.
    // With the keep budget spent on THAT view, the whole window "fit", the plan came out empty
    // and every boundary logged "no summary written" — for as long as the session lived.
    const summarize = vi.fn(async () => "Summary of past interactions\n---\n## Goal\ncarried");
    const { registry, provider } = buildHarness({
      compactor: { summarize } as unknown as Compactor,
      compaction: DEFAULT_COMPACTION,
    });
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    rt.contextWindow = 128_000; // usable ≈ 111.6k: the 80% trigger sits at ≈ 89.3k
    const history: ChatMessage[] = [];
    for (let i = 0; i < 12; i++) {
      history.push({ role: "user", content: `q${i} ` + "q".repeat(4_000), timestamp: i * 3 + 1 });
      history.push({
        role: "assistant",
        content: "a".repeat(4_000),
        thinking: "t".repeat(36_000),
        timestamp: i * 3 + 2,
      });
    }
    rt.history.replace(history);
    expect(estimateWindowTokens(history)).toBeGreaterThan(89_300);

    await provider.maybeCompactDuringRun("s1");

    expect(summarize).toHaveBeenCalled();
    const conv = rt.history.conversation();
    expect(String(conv[1].content)).toContain("## Goal"); // the checkpoint pair is there
    expect(conv.length).toBeLessThan(history.length); // …and something was actually summarized
    // The landing: the summary pair plus the kept tail, an order of magnitude smaller than the
    // window it replaced — not a "compaction" that kept everything and freed nothing.
    expect(estimateWindowTokens(conv)).toBeLessThan(40_000);
    // …and the next boundary is QUIET: a compaction that lands under the trigger stays done.
    rt.contextTokens = 0;
    await provider.maybeCompactDuringRun("s1");
    expect(summarize).toHaveBeenCalledTimes(1);
  });

  it("a message that arrives DURING the summary is kept, not rebuilt away", async () => {
    // The compaction plans from a snapshot that is as old as the summarizer call (seconds of
    // visible work). Parking the next message in the engine (`working`) is what normally keeps
    // the two identical, but the guarantee cannot live in a caller: whatever reached the history
    // meanwhile is APPENDED to the rebuilt window instead of vanishing with the snapshot it was
    // not part of — the failure this pins was silent, from disk and from the model's window.
    let release!: (s: string) => void;
    const summarize = vi.fn(() => new Promise<string>((resolve) => (release = resolve)));
    const options = { compactor: { summarize } as unknown as Compactor, compaction: DEFAULT_COMPACTION };
    const { registry, provider } = buildHarness(options);
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    rt.contextWindow = 200000;
    rt.contextTokens = 26000; // 13%: past the trigger, so there is something to compact
    rt.history.replace([
      { role: "user", content: "let's go", timestamp: 1 },
      { role: "assistant", content: "ok", timestamp: 2 },
      { role: "user", content: "then", timestamp: 3 },
      { role: "assistant", content: "done", timestamp: 4 },
    ]);

    const running = handler({ type: "compact" });
    await vi.waitFor(() => expect(summarize).toHaveBeenCalled());
    // …a message lands while the summarizer is thinking (a steer, another window, a queued send)
    rt.history.add({ role: "user", content: "typed while it summarized", timestamp: 5 });
    release("## Goal\nsummarized");
    await running;

    const conv = registry.get("s1")!.history.conversation();
    // Kept, and AFTER the rebuilt window (the order the user wrote it in).
    expect(conv.map((m) => String(m.content)).at(-1)).toContain("typed while it summarized");
    // …while the compaction itself did happen: the transcript was rebuilt, not abandoned.
    expect(conv.some((m) => String(m.content).includes("## Goal"))).toBe(true);
  });

  it("a SECOND compaction UPDATES the previous state instead of re-deriving it", async () => {
    // The failure mode on long sessions: summarize a summary, generation after
    // generation, losing a fact each time. The state the first compaction left behind
    // is passed as such — and its own messages are NOT re-summarized (they carry no
    // new information).
    const summarize = vi.fn(async () => "Summary of past interactions\n---\n## Goal\ncarried");
    const options = { compactor: { summarize } as unknown as Compactor, compaction: DEFAULT_COMPACTION };
    const { registry, provider } = buildHarness(options);
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    rt.contextWindow = 200000;
    const state = "## Goal\nship the parser\n## Facts\nsrc/parser.ts is the entry point";
    rt.history.replace([
      // What a previous compaction left: the synthetic pair.
      { role: "user", content: "Summary of past interactions", timestamp: 1, synthetic: true },
      { role: "assistant", content: state, timestamp: 2, synthetic: true },
      // …plus the work done since (enough of it that the span is not just the pair).
      { role: "user", content: "now add the lexer", timestamp: 3 },
      { role: "assistant", content: "adding it", timestamp: 4 },
      { role: "user", content: "and the tests", timestamp: 5 },
      { role: "assistant", content: "writing them", timestamp: 6 },
      { role: "user", content: "run them", timestamp: 7 },
      { role: "assistant", content: "all green", timestamp: 8 },
    ]);

    await handler({ type: "compact" });

    expect(summarize).toHaveBeenCalledTimes(1);
    const [span, previousState] = summarize.mock.calls[0] as unknown as [ChatMessage[], string];
    // The state is handed over AS the state…
    expect(previousState).toBe(state);
    // …and it is NOT part of the span to summarize again.
    expect(span.some((m) => m.synthetic)).toBe(false);
    expect(span.some((m) => m.content === state)).toBe(false);
    expect(span.some((m) => m.content === "now add the lexer")).toBe(true);
    // The new history still starts with a synthetic pair carrying the new state.
    const conv = registry.get("s1")!.history.conversation();
    expect(conv[0].synthetic).toBe(true);
    expect(conv[1].synthetic).toBe(true);
  });

  it("compacts a SUB-AGENT's ephemeral history with the session's strategy (and adopts a stated limit)", async () => {
    // The sub-agent's history belongs to its runner and is never stored: the host
    // compacts THAT array and answers whether it changed anything, using the same
    // routine the session uses.
    const summarize = vi.fn(async () => "Summary of past interactions\n---\n## Goal\nsub work\n## Facts\na.ts");
    const { provider, registry, store } = buildHarness({
      compactor: { summarize } as unknown as Compactor,
      compaction: DEFAULT_COMPACTION,
    });
    resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    rt.contextWindow = 200_000;
    // The sub-agent's own history: enough turns that the planner has a span to cut.
    const subHistory = {
      messages: [
        { role: "user", content: "task", timestamp: 1 },
        { role: "assistant", content: "read a.ts", timestamp: 2 },
        { role: "user", content: "more", timestamp: 3 },
        { role: "assistant", content: "read b.ts", timestamp: 4 },
        { role: "user", content: "more", timestamp: 5 },
        { role: "assistant", content: "read c.ts", timestamp: 6 },
        { role: "user", content: "more", timestamp: 7 },
        { role: "assistant", content: "done", timestamp: 8 },
      ] as ChatMessage[],
      conversation(): ChatMessage[] {
        return this.messages;
      },
      replace(next: ChatMessage[]): void {
        this.messages = next;
      },
    };
    vi.mocked(store.saveMessages).mockClear();

    const compacted = await provider.compactSubAgentHistory(subHistory as never, "s1", undefined, {
      limitTokens: 32_000,
    } as never);

    expect(compacted).toBe(true);
    // The ephemeral history was rewritten in place: a synthetic pair + the kept tail.
    expect(subHistory.messages[0].synthetic).toBe(true);
    expect(String(subHistory.messages[1].content)).toContain("sub work");
    // Nothing is PERSISTED: a sub-agent's history is not a session transcript.
    expect(store.saveMessages).not.toHaveBeenCalled();
    // The stated limit is the same model as the session, so the session adopts it.
    // (32k, not 8k: the summary request carries its OWN output budget of 8192
    // tokens, so on an 8k window it could never be SENT — the compaction would
    // have to trim instead, which is a different test.)
    expect(rt.contextWindow).toBe(32_000);
  });

  it("compacts a sub-agent proactively when its OWN history crosses the threshold", async () => {
    // Same threshold as the session (ONE implementation, `needsCompact`), so a sub-agent
    // frees room at a turn boundary instead of learning it from a refusal.
    const summarize = vi.fn(async () => "Summary of past interactions\n---\n## Goal\nsub");
    const { provider, registry } = buildHarness({
      compactor: { summarize } as unknown as Compactor,
      compaction: DEFAULT_COMPACTION,
    });
    resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    rt.contextWindow = 32_000; // small: the history is already past the threshold
    // The REAL history implementation, not a stub: the contract being checked is
    // that the WINDOW starts at the new checkpoint, which only `conversation()`
    // knows — a stub returning every message could not test it.
    const sub = new InMemoryChatHistory();
    // Decisively over any threshold: the point is the DECISION, not the arithmetic.
    for (let i = 0; i < 40; i++) {
      sub.add({ role: i % 2 === 0 ? "user" : "assistant", content: "x".repeat(2_600), timestamp: i + 1 });
    }

    expect(await provider.maybeCompactSubAgentHistory(sub, "s1")).toBe(true);
    // A REAL summary: the span fits what the session's model can read, so the window moves
    // behind a state document — and the sub-agent, whose history is ephemeral, keeps nothing
    // above the checkpoint (nothing leaves the window uncovered).
    expect(summarize).toHaveBeenCalled();
    expect(sub.conversation()[0].synthetic).toBe(true);
    expect(sub.all().length).toBe(sub.conversation().length);

    // And the SAME history that fits is left alone (no compaction for nothing).
    rt.contextWindow = 1_000_000;
    summarize.mockClear();
    expect(await provider.maybeCompactSubAgentHistory(sub, "s1")).toBe(false);
    expect(summarize).not.toHaveBeenCalled();
  });

  it("says no when a sub-agent's history has nothing worth summarizing", async () => {
    const summarize = vi.fn(async () => "Summary of past interactions\n---\n## Goal\nx");
    const { provider } = buildHarness({
      compactor: { summarize } as unknown as Compactor,
      compaction: DEFAULT_COMPACTION,
    });
    resolveWith(provider);
    await provider.createNew();
    const short = {
      messages: [{ role: "user", content: "hi", timestamp: 1 }] as ChatMessage[],
      conversation(): ChatMessage[] {
        return this.messages;
      },
      replace(): void {},
    };

    expect(await provider.compactSubAgentHistory(short as never, "s1")).toBe(false);
    expect(summarize).not.toHaveBeenCalled();
  });

  it("a FIRST compaction has no state to carry", async () => {
    const summarize = vi.fn(async () => "Summary of past interactions\n---\n## Goal\nx");
    const options = { compactor: { summarize } as unknown as Compactor, compaction: DEFAULT_COMPACTION };
    const { registry, provider } = buildHarness(options);
    const { handler } = resolveWith(provider);
    await provider.createNew();
    const rt = registry.get("s1")!;
    rt.contextWindow = 200000;
    rt.history.replace([
      { role: "user", content: "hi", timestamp: 1 },
      { role: "assistant", content: "ok", timestamp: 2 },
      { role: "user", content: "go", timestamp: 3 },
      { role: "assistant", content: "done", timestamp: 4 },
      { role: "user", content: "more", timestamp: 5 },
      { role: "assistant", content: "still here", timestamp: 6 },
      { role: "user", content: "last", timestamp: 7 },
      { role: "assistant", content: "finished", timestamp: 8 },
    ]);

    await handler({ type: "compact" });

    const [, previousState] = summarize.mock.calls[0] as unknown as [ChatMessage[], string | undefined];
    expect(previousState).toBeUndefined();
  });

  // ── The checkpoint: the summary stays IN the session, and the window starts
  // from it. Everything below is about NOT losing the past while keeping the
  // request small. ──

  const EIGHT_TURNS: ChatMessage[] = [
    { role: "user", content: "first question", timestamp: 1 },
    { role: "assistant", content: "first answer", timestamp: 2 },
    { role: "user", content: "second question", timestamp: 3 },
    { role: "assistant", content: "second answer", timestamp: 4 },
    { role: "user", content: "third question", timestamp: 5 },
    { role: "assistant", content: "third answer", timestamp: 6 },
    { role: "user", content: "fourth question", timestamp: 7 },
    { role: "assistant", content: "fourth answer", timestamp: 8 },
  ];

  it("DROPS the summarized span by default: a session keeps its window, not its age", async () => {
    const summarize = vi.fn(async () => "Summary of past interactions\n---\n## Goal\ncarried");
    const options = { compactor: { summarize } as unknown as Compactor, compaction: DEFAULT_COMPACTION };
    const { store, registry, provider } = buildHarness(options);
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    rt.contextWindow = 200_000;
    rt.history.replace([...EIGHT_TURNS]);

    await handler({ type: "compact" });

    const all = rt.history.all();
    const conv = rt.history.conversation();

    // The span is GONE, not merely out of the window: nothing above a checkpoint is ever sent
    // again, and the state document is what carries it from here on.
    expect(all.some((m) => m.content === "first question")).toBe(false);
    expect(all.length).toBe(conv.length);
    // The window BEGINS at the checkpoint…
    expect(conv[0].synthetic).toBe(true);
    expect(conv[1].synthetic).toBe(true);
    // …and nothing sits above the pair: the state document covers everything that left…
    expect(all[0].synthetic).toBe(true);
    expect(all[1].synthetic).toBe(true);
    // …and what gets PERSISTED is exactly what the window holds.
    const saved = (store.saveMessages as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[1] as ChatMessage[];
    expect(saved).toHaveLength(all.length);
    expect(saved.some((m) => m.content === "first question")).toBe(false);
  });

  it("KEEPS the summarized span when the session asks for its whole transcript", async () => {
    const summarize = vi.fn(async () => "Summary of past interactions\n---\n## Goal\ncarried");
    const options = { compactor: { summarize } as unknown as Compactor, compaction: DEFAULT_COMPACTION };
    const { store, registry, provider } = buildHarness(options);
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    rt.contextWindow = 200_000;
    rt.keepTranscript = true;
    rt.history.replace([...EIGHT_TURNS]);

    await handler({ type: "compact" });

    const all = rt.history.all();
    const conv = rt.history.conversation();

    // The summarized span is still IN the session — nothing was thrown away…
    expect(all.some((m) => m.content === "first question")).toBe(true);
    expect(all.length).toBeGreaterThan(conv.length);
    // …the window BEGINS at the checkpoint…
    expect(conv[0].synthetic).toBe(true);
    expect(conv[1].synthetic).toBe(true);
    expect(conv.some((m) => m.content === "first question")).toBe(false);
    // …and what gets PERSISTED is the whole thing, past included.
    const saved = (store.saveMessages as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[1] as ChatMessage[];
    expect(saved).toHaveLength(all.length);
    expect(saved.some((m) => m.content === "first question")).toBe(true);
  });

  it("a SECOND compaction folds the previous checkpoint in, and drops the OLDER past", async () => {
    const summarize = vi.fn(async () => "Summary of past interactions\n---\n## Goal\nnew");
    const options = { compactor: { summarize } as unknown as Compactor, compaction: DEFAULT_COMPACTION };
    const { registry, provider } = buildHarness(options);
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    rt.contextWindow = 200_000;
    rt.history.replace([
      { role: "user", content: "ancient question", timestamp: 1 },
      { role: "assistant", content: "ancient answer", timestamp: 2 },
      { role: "user", content: "Summary", timestamp: 3, synthetic: true },
      { role: "assistant", content: "old state", timestamp: 4, synthetic: true },
      { role: "user", content: "work 1", timestamp: 5 },
      { role: "assistant", content: "done 1", timestamp: 6 },
      { role: "user", content: "work 2", timestamp: 7 },
      { role: "assistant", content: "done 2", timestamp: 8 },
      { role: "user", content: "work 3", timestamp: 9 },
      { role: "assistant", content: "done 3", timestamp: 10 },
    ]);

    await handler({ type: "compact" });

    const all = rt.history.all();
    // The past that sat BEFORE the previous checkpoint goes with it: the first prune decided the
    // session keeps its window…
    expect(all.some((m) => m.content === "ancient question")).toBe(false);
    // …the previous pair is ABSORBED, never duplicated…
    expect(all.filter((m) => m.synthetic)).toHaveLength(2);
    expect(all.some((m) => m.content === "old state")).toBe(false);
    // …and the window starts from the NEW checkpoint, the old past still excluded.
    const conv = rt.history.conversation();
    expect(conv[0].synthetic).toBe(true);
    expect(conv[1].content).toContain("new");
    expect(conv.some((m) => m.content === "ancient question")).toBe(false);
  });

  it("the preserved past is NOT counted: only the active window is measured", async () => {
    const summarize = vi.fn(async () => "Summary of past interactions\n---\n## Goal\nx");
    const options = { compactor: { summarize } as unknown as Compactor, compaction: DEFAULT_COMPACTION };
    const { registry, provider } = buildHarness(options);
    resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    rt.history.replace([
      { role: "user", content: "P".repeat(120_000), timestamp: 1 },
      { role: "assistant", content: "Q".repeat(120_000), timestamp: 2 },
      { role: "user", content: "Summary", timestamp: 3, synthetic: true },
      { role: "assistant", content: "## Goal\nx", timestamp: 4, synthetic: true },
      { role: "user", content: "short", timestamp: 5 },
    ]);

    // The SESSION is big…
    expect(estimateContextTokens(rt.history.all())).toBeGreaterThan(50_000);
    // …but the WINDOW is small: the past is not sent, so it must not be counted.
    // (This is what keeps the threshold from firing forever on a long session.)
    expect(estimateContextTokens(rt.history.conversation())).toBeLessThan(500);
  });

  it("a ✂ cut INSIDE the active span leaves the checkpoint (and the past) in place", async () => {
    const summarize = vi.fn(async () => "Summary of past interactions\n---\n## Goal\nx");
    const options = { compactor: { summarize } as unknown as Compactor, compaction: DEFAULT_COMPACTION };
    const { registry, provider } = buildHarness(options);
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    rt.history.replace([
      { role: "user", content: "past", timestamp: 1 },
      { role: "assistant", content: "old answer", timestamp: 2 },
      { role: "user", content: "Summary", timestamp: 3, synthetic: true },
      { role: "assistant", content: "## Goal\nx", timestamp: 4, synthetic: true },
      { role: "user", content: "question 1", timestamp: 5 },
      { role: "assistant", content: "answer 1", timestamp: 6 },
      { role: "user", content: "question 2", timestamp: 7 },
      { role: "assistant", content: "answer 2", timestamp: 8 },
    ]);

    // Cut at "question 2" (index 6): the checkpoint and the past survive.
    await handler({ type: "truncateAt", index: 6 });

    expect(rt.history.conversation().map((m) => m.content)).toEqual([
      "Summary",
      "## Goal\nx",
      "question 1",
      "answer 1",
    ]);
    expect(rt.history.all().some((m) => m.content === "past")).toBe(true);
  });

  it("a ✂ cut AT the checkpoint removes it: the surviving past becomes the window again", async () => {
    const summarize = vi.fn(async () => "Summary of past interactions\n---\n## Goal\nx");
    const options = { compactor: { summarize } as unknown as Compactor, compaction: DEFAULT_COMPACTION };
    const { registry, provider } = buildHarness(options);
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    rt.history.replace([
      { role: "user", content: "past", timestamp: 1 },
      { role: "assistant", content: "old answer", timestamp: 2 },
      { role: "user", content: "Summary", timestamp: 3, synthetic: true },
      { role: "assistant", content: "## Goal\nx", timestamp: 4, synthetic: true },
      { role: "user", content: "question 1", timestamp: 5 },
      { role: "assistant", content: "answer 1", timestamp: 6 },
    ]);

    // Cut at the checkpoint's own label (index 2): the pair and the tail go.
    await handler({ type: "truncateAt", index: 2 });

    const all = rt.history.all();
    expect(all.some((m) => m.synthetic)).toBe(false); // the checkpoint is gone
    expect(all.map((m) => m.content)).toEqual(["past", "old answer"]);
    // No marker left ⇒ the window restarts from what survived. That is "go back
    // to BEFORE that compaction", not a leak.
    expect(rt.history.conversation().map((m) => m.content)).toEqual(["past", "old answer"]);
  });

  // ── The fail-safe: a window that SHRINKS under a full session. A compaction
  // cannot serve it (the summarizer runs on the session's model, so the span it
  // would have to read does not fit), and the window must move anyway. ──

  it("summarizes a BACKGROUND session with ITS config: the summary carries that session's model and routing id", async () => {
    // A compaction is an LLM request made DURING a run, and it used to be built from the
    // host chain: on a host that routes by conversation (OpenCode Go) the summarizer's
    // request had no `x-opencode-session` — 400 MissingSessionID in the middle of a run —
    // and on every other host the summary was written by a DIFFERENT model than the
    // session's. The config now travels from the session being compacted.
    const configs: HarnyConfig[] = [];
    const factory = {
      create: (cfg: HarnyConfig) => {
        configs.push(cfg);
        return {
          protocol: "chat" as const,
          async *stream() {
            yield { type: "text", content: "Summary of past interactions\n---\n## Goal\ncarried" };
          },
        };
      },
    } as unknown as LLMProviderFactory;
    const options = { compactor: new Compactor(factory), compaction: DEFAULT_COMPACTION };
    const { registry, provider } = buildHarness({
      ...options,
      providerEntry: {
        name: "opencode-go",
        baseUrl: "https://opencode.ai/go/v1",
        apiKey: "go-key",
        sessionHeader: "x-opencode-session",
        models: [{ id: "deepseek-v4-pro" }],
      } as any,
    });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt1 = registry.get("s1")!;
    await handler({ type: "setModel", model: "deepseek-v4-pro", provider: "opencode-go" });
    const big = 20;
    const history: ChatMessage[] = [];
    for (let i = 0; i < big; i++) {
      history.push({ role: "user", content: `question ${i} ${"x".repeat(1300)}`, timestamp: i * 2 + 1 });
      history.push({ role: "assistant", content: `answer ${i} ${"y".repeat(1300)}`, timestamp: i * 2 + 2 });
    }
    rt1.contextWindow = 32_000;
    rt1.history.replace(history);
    rt1.contextTokens = 240_000;

    // The user looks at ANOTHER session while s1 works: the compaction happens on s1.
    await provider.createNew(); // s2, now active
    await provider.maybeCompactDuringRun("s1");

    expect(configs.length).toBeGreaterThan(0);
    expect(configs.at(-1)).toMatchObject({
      sessionId: "s1",
      sessionHeader: "x-opencode-session",
      model: "deepseek-v4-pro",
    });
    // The other session has no model yet: it must not have contributed anything.
    expect(configs.every((c) => c.sessionId === "s1")).toBe(true);
  });

  it("a window that SHRINKS under a full session is REFUSED: nothing leaves uncovered", async () => {
    const summarize = vi.fn(async () => "Summary of past interactions\n---\n## Goal\ncarried");
    const options = { compactor: { summarize } as unknown as Compactor, compaction: DEFAULT_COMPACTION };
    const { store, registry, provider } = buildHarness(options);
    resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;

    // Filled on a BIG model: no checkpoint yet, and far more than a small model
    // could read in one summary call.
    const big: ChatMessage[] = [];
    for (let i = 0; i < 60; i++) {
      big.push({ role: "user", content: `question ${i} ${"x".repeat(8000)}`, timestamp: i * 2 + 1 });
      big.push({ role: "assistant", content: `answer ${i} ${"y".repeat(8000)}`, timestamp: i * 2 + 2 });
    }
    rt.contextWindow = 1_000_000;
    rt.history.replace(big);

    // …then the user switches to a model with a far smaller window, and the next
    // turn boundary re-checks the context against it.
    rt.contextWindow = 32_000;
    rt.contextTokens = 240_000; // what the provider counted on the last turn
    await provider.maybeCompactDuringRun("s1");

    // The summarizer is NOT asked: it could not read the span, and nothing leaves the window
    // unless a state document covers it.
    expect(summarize).not.toHaveBeenCalled();
    // NOTHING moved — no partial rewrite, no message taken out, nothing thrown away…
    expect(rt.history.all()).toHaveLength(120);
    expect(rt.history.all().some((m) => m.synthetic === true)).toBe(false);
    expect(rt.history.all().some((m) => m.content.startsWith("question 0"))).toBe(true);
    // …and the store was not rewritten with a window that changed.
    expect(store.saveMessages).not.toHaveBeenCalled();
  });

  it("a SUB-AGENT's oversized span is REFUSED: same model, ephemeral history, no partial rewrite", async () => {
    const summarize = vi.fn(async () => "Summary of past interactions\n---\n## Goal\ncarried");
    const options = { compactor: { summarize } as unknown as Compactor, compaction: DEFAULT_COMPACTION };
    const { registry, provider } = buildHarness(options);
    resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    rt.contextWindow = 32_000;

    // A sub-agent reads heavily: its OWN history is huge, and the model that would
    // have to summarize it is the session's — a small one.
    const sub = new InMemoryChatHistory();
    for (let i = 0; i < 60; i++) {
      sub.add({ role: "user", content: `task ${i} ${"x".repeat(8000)}`, timestamp: i * 2 + 1 });
      sub.add({ role: "assistant", content: `result ${i} ${"y".repeat(8000)}`, timestamp: i * 2 + 2 });
    }

    const ok = await provider.compactSubAgentHistory(sub, "s1");

    // Same rule as the session: the span is bigger than the model that would summarize it can
    // READ, and nothing leaves the window unless a state document covers it — so this is a
    // refusal, not a partial summary of the newest part.
    expect(ok).toBe(false);
    expect(summarize).not.toHaveBeenCalled();
    expect(sub.all()).toHaveLength(120);
    expect(sub.all().some((m) => m.synthetic === true)).toBe(false);
  });

  it("a NORMAL compaction still runs when the span FITS the model (the trim is not the default)", async () => {
    const summarize = vi.fn(async () => "Summary of past interactions\n---\n## Goal\ncarried");
    const options = { compactor: { summarize } as unknown as Compactor, compaction: DEFAULT_COMPACTION };
    const { registry, provider } = buildHarness(options);
    resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    rt.contextWindow = 200_000;
    rt.contextTokens = 190_000;
    rt.history.replace([
      { role: "user", content: "a".repeat(20_000), timestamp: 1 },
      { role: "assistant", content: "b".repeat(20_000), timestamp: 2 },
      { role: "user", content: "c".repeat(20_000), timestamp: 3 },
      { role: "assistant", content: "d".repeat(20_000), timestamp: 4 },
      { role: "user", content: "e".repeat(20_000), timestamp: 5 },
      { role: "assistant", content: "f".repeat(20_000), timestamp: 6 },
    ]);

    await provider.maybeCompactDuringRun("s1");

    // The summary RAN — a real compaction, not a trim.
    expect(summarize).toHaveBeenCalledTimes(1);
    const conv = rt.history.conversation();
    expect(conv[0].synthetic).toBe(true);
    // The summarized span is NOT kept (the default), so the session stores exactly its window.
    expect(rt.history.all().length).toBe(conv.length);
  });

  it("an 8k window CAN summarize now: the fixed 8192 used to make it impossible", async () => {
    const summarize = vi.fn(async () => "Summary of past interactions\n---\n## Goal\ncarried");
    const options = { compactor: { summarize } as unknown as Compactor, compaction: DEFAULT_COMPACTION };
    const { registry, provider } = buildHarness(options);
    resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    // 8k — a LOCAL model's default, and a window this project explicitly targets.
    rt.contextWindow = 8_000;
    rt.contextTokens = 7_800;
    rt.history.replace([
      { role: "user", content: "a".repeat(2_000), timestamp: 1 },
      { role: "assistant", content: "b".repeat(2_000), timestamp: 2 },
      { role: "user", content: "c".repeat(2_000), timestamp: 3 },
      { role: "assistant", content: "d".repeat(2_000), timestamp: 4 },
    ]);

    await provider.maybeCompactDuringRun("s1");

    // The ceiling used to subtract a FIXED 8192 (a summary budget nobody had asked for)
    // plus a 2000 prompt guess: from an 8k window nothing was left, so a compaction under
    // ~10.2k could never happen and only the trim kept the session alive. Reserving what
    // the request actually spends gives the small model a real summary again.
    expect(summarize).toHaveBeenCalledTimes(1);
  });

  it("asks for a SMALL document but allows the session's declared output to write it", async () => {
    // The two numbers answer different questions and must never be mixed up. The budget is
    // the size we ASK for; the cap is what the model may SPEND — and a model that reasons
    // spends it BEFORE writing a character. Measured on a real session: cap = budget gave
    // EMPTY replies 3 times out of 3, cap = the declared output gave a real document 3/3.
    const summarize = vi.fn(async () => "Summary of past interactions\n---\n## Goal\nok");
    const options = { compactor: { summarize } as unknown as Compactor, compaction: DEFAULT_COMPACTION };
    const { registry, provider } = buildHarness(options);
    resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    rt.contextWindow = 200_000;
    rt.outputTokens = 8_192;
    rt.contextTokens = 190_000;
    rt.history.replace([
      { role: "user", content: "a".repeat(20_000), timestamp: 1 },
      { role: "assistant", content: "b".repeat(20_000), timestamp: 2 },
      { role: "user", content: "c".repeat(20_000), timestamp: 3 },
      { role: "assistant", content: "d".repeat(20_000), timestamp: 4 },
      { role: "user", content: "e".repeat(20_000), timestamp: 5 },
      { role: "assistant", content: "f".repeat(20_000), timestamp: 6 },
    ]);

    await provider.maybeCompactDuringRun("s1");

    const sent = (summarize.mock.calls[0] as unknown[])[3] as { maxSummaryTokens?: number; maxReplyTokens?: number };
    expect(sent.maxSummaryTokens).toBeGreaterThan(0);
    // The cap is the session's declared OUTPUT…
    expect(sent.maxReplyTokens).toBe(8_192);
    // …and it is NOT the budget: that is the defect that produced empty replies.
    expect(sent.maxReplyTokens).not.toBe(sent.maxSummaryTokens);
  });

  it("retries ONCE when the reply is not the document: a bad roll must not cost the summary", async () => {
    // An auto-router can land on a guard model, or a model can simply lose the thread:
    // that is a transient roll, not a systematic failure. One extra call recovers it —
    // measured 4 runs in 5 succeeding on the same input, so the retry is cheap insurance.
    const summarize = vi
      .fn()
      .mockResolvedValueOnce("Hi! How can I help you today?")
      .mockResolvedValueOnce("Summary of past interactions\n---\n## Goal\nok");
    const options = { compactor: { summarize } as unknown as Compactor, compaction: DEFAULT_COMPACTION };
    const { registry, provider } = buildHarness(options);
    resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    rt.contextWindow = 200_000;
    rt.contextTokens = 190_000;
    rt.history.replace([
      { role: "user", content: "a".repeat(20_000), timestamp: 1 },
      { role: "assistant", content: "b".repeat(20_000), timestamp: 2 },
      { role: "user", content: "c".repeat(20_000), timestamp: 3 },
      { role: "assistant", content: "d".repeat(20_000), timestamp: 4 },
      { role: "user", content: "e".repeat(20_000), timestamp: 5 },
      { role: "assistant", content: "f".repeat(20_000), timestamp: 6 },
    ]);

    await provider.maybeCompactDuringRun("s1");

    expect(summarize).toHaveBeenCalledTimes(2);
    const conv = rt.history.conversation();
    expect(conv[0].content).toContain("Summary of past interactions");
  });

  it("a span bigger than the model can read is REFUSED — nothing is summarized in part", async () => {
    const summarize = vi.fn(async () => "Summary of past interactions\n---\n## Goal\ncarried");
    const options = { compactor: { summarize } as unknown as Compactor, compaction: DEFAULT_COMPACTION };
    const { registry, provider } = buildHarness(options);
    resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    rt.contextWindow = 8_000;
    rt.contextTokens = 7_800;
    // ~12k tokens of history on an 8k window: more than one summary request can read.
    rt.history.replace(
      Array.from({ length: 12 }, (_, i) => ({
        role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
        content: `m${i} ` + "x".repeat(4_000),
        timestamp: i + 1,
      })),
    );

    await provider.maybeCompactDuringRun("s1");

    // ~12k tokens on an 8k window: more than the summarizer can read in one request, so there
    // is no compaction at all — the transcript is exactly what it was.
    expect(summarize).not.toHaveBeenCalled();
    expect(rt.history.all().map((m) => m.content)).toEqual(
      Array.from({ length: 12 }, (_, i) => `m${i} ` + "x".repeat(4_000)),
    );
  });

  it("what a compaction leaves behind is COMPLETE TURNS — the card is itself a turn", async () => {
    // The rule, end to end: a compaction is a turn in its own right (a synthetic question and
    // the state document that answers it), so the transcript around it must be whole turns.
    // Three things can go wrong and none of them is visible from a token count:
    //   • the span the summarizer reads can open mid-turn → `deferred` ends on a call whose
    //     results went into the summary (a card answering nobody);
    //   • the KEPT tail can open mid-turn → the model resumes mid-thought after the card;
    //   • the card itself can land between a call and its results.
    const summarize = vi.fn(async () => "Summary of past interactions\n---\n## Goal\ncarried");
    const options = { compactor: { summarize } as unknown as Compactor, compaction: DEFAULT_COMPACTION };
    const { registry, provider } = buildHarness(options);
    resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    rt.contextWindow = 8_000;
    rt.contextTokens = 7_800;
    // KEEP mode on purpose: the invariants below read the WHOLE stored transcript ("it still
    // opens on the very first message ever written", "nothing was lost"). With the switch OFF the
    // past above the card is dropped from the stored transcript and there would be nothing to read.
    rt.keepTranscript = true;
    /** One complete turn: request → a step calling TWO tools → both results → the reply. */
    const turn = (n: number): ChatMessage[] => [
      { role: "user", content: `turn ${n} ask ` + "q".repeat(700), timestamp: n * 10 },
      {
        role: "assistant",
        content: "",
        timestamp: n * 10 + 1,
        toolCalls: [
          { id: `c${n}a`, name: "Read", arguments: { path: "a.ts" } },
          { id: `c${n}b`, name: "Read", arguments: { path: "b.ts" } },
        ],
      },
      { role: "tool", content: `turn ${n} out-a ` + "a".repeat(700), toolCallId: `c${n}a`, timestamp: n * 10 + 2 },
      { role: "tool", content: `turn ${n} out-b ` + "b".repeat(700), toolCallId: `c${n}b`, timestamp: n * 10 + 3 },
      { role: "assistant", content: `turn ${n} reply ` + "r".repeat(700), timestamp: n * 10 + 4 },
    ];
    const original = [1, 2, 3, 4, 5, 6].flatMap(turn);
    rt.history.replace(original);

    /** Every invariant, checked on whatever is in the transcript right now. */
    const expectWholeTurns = (label: string): void => {
      const all = rt.history.all();
      // 1. start to finish, the stored history is a conversation that can be SENT.
      expect(conversationFaults(all), `${label}: the transcript is sendable`).toEqual([]);
      // 2. it still opens on the very first message ever written…
      expect(all[0].content.startsWith("turn 1 ask "), `${label}: the head`).toBe(true);
      // 3. …and the card is a complete turn: question, then the state document.
      const card = all.findIndex((m) => m.synthetic === true);
      expect(card, `${label}: there is a card`).toBeGreaterThan(0);
      expect(all[card].role, `${label}: the card asks`).toBe("user");
      expect(all[card + 1].role, `${label}: the card answers`).toBe("assistant");
      expect(all[card + 1].content).toContain("## Goal");
      // 4. what follows the card OPENS A TURN — never half of one.
      if (card + 2 < all.length) expect(all[card + 2].role, `${label}: after the card`).toBe("user");
      // 5. and what precedes it is whole too: with the switch ON the whole transcript stays
      //    stored verbatim (this is the KEPT past, not a window that moves).
      expect(conversationFaults(all.slice(0, card)), `${label}: above the card`).toEqual([]);
      // 6. nothing was lost on the way.
      const kept = all.filter((m) => m.synthetic !== true).map((m) => m.content);
      expect(kept.sort(), `${label}: nothing dropped`).toEqual(original.map((m) => m.content).sort());
    };

    await provider.maybeCompactDuringRun("s1");
    expectWholeTurns("first compaction");
    expect(summarize).toHaveBeenCalled();

    // More work happens, then a SECOND compaction: the tail that survived becomes `past`
    // (copied verbatim, never re-summarized), so any artifact left behind would be frozen
    // there — this is where a bug becomes permanent.
    const more = [7, 8, 9, 10].flatMap(turn);
    rt.history.addGroup(more);
    original.push(...more);
    rt.contextTokens = 7_800;
    await provider.maybeCompactDuringRun("s1");
    expectWholeTurns("second compaction");
    expect(summarize.mock.calls.length).toBeGreaterThan(1);
    // The new state document is still ONE turn: the previous card sat inside the window, so it
    // was folded into the new state instead of being copied down the transcript.
    expect(rt.history.all().filter((m) => m.synthetic === true)).toHaveLength(2);
  });

  it("a card that lands INSIDE a single turn says so instead of being a mystery", async () => {
    // The one exception: the window is a single turn bigger than the keep target (a dozen tool
    // cycles under one request). There is no turn boundary above it, so the card sits at a STEP
    // boundary inside the turn — and the log has to name it, otherwise a mid-task checkpoint in
    // the transcript looks like a bug forever after.
    const summarize = vi.fn(async () => "Summary of past interactions\n---\n## Goal\ncarried");
    const options = { compactor: { summarize } as unknown as Compactor, compaction: DEFAULT_COMPACTION };
    const { registry, provider } = buildHarness(options);
    resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    rt.contextWindow = 16_000;
    rt.contextTokens = 15_200;
    // ONE turn: a request, then four heavy steps under it, each calling two tools.
    const step = (n: number): ChatMessage[] => [
      {
        role: "assistant",
        content: "",
        timestamp: n * 10,
        toolCalls: [
          { id: `s${n}a`, name: "Read", arguments: { path: "a.ts" } },
          { id: `s${n}b`, name: "Grep", arguments: { pattern: "x" } },
        ],
      },
      { role: "tool", content: `step ${n} a ` + "a".repeat(3_600), toolCallId: `s${n}a`, timestamp: n * 10 + 1 },
      { role: "tool", content: `step ${n} b ` + "b".repeat(3_600), toolCallId: `s${n}b`, timestamp: n * 10 + 2 },
    ];
    const written: ChatMessage[] = [
      { role: "user", content: "work through the whole parser " + "q".repeat(3_600), timestamp: 1 },
      ...[1, 2, 3, 4].flatMap(step),
      { role: "assistant", content: "done with the round", timestamp: 99 },
    ];
    rt.history.replace(written);

    await provider.maybeCompactDuringRun("s1");

    const all = rt.history.all();
    const card = all.findIndex((m) => m.synthetic === true);
    expect(card).not.toBe(-1);
    // The card is a turn of its own…
    expect(all[card].role).toBe("user");
    expect(all[card + 1].content).toContain("## Goal");
    // …and NOTHING sits above it: with the switch OFF the past is dropped, so the card IS the
    // first message of the session now — the window always starts at the checkpoint.
    expect(card).toBe(0);
    // Inside the turn: the kept tail CONTINUES it (no new request follows the card)…
    expect(all[card + 2].role).not.toBe("user");
    // …and from the checkpoint down nothing is broken: no orphan result, no call left without
    // its results.
    expect(conversationFaults(all.slice(card))).toEqual([]);
    // The line that turns a mystery into a diagnosis.
    const lines = vi
      .mocked(infoLog)
      .mock.calls.map((c) => c.map(String).join(" "))
      .join("\n");
    expect(lines).toContain("ONE turn bigger than the target");
  });

  it("a window that already fits the keep budget is left ALONE (no mid-turn cut, no rewrite)", async () => {
    // The state a session is in right after a compaction: what is left in the window fits the
    // keep budget, so there is nothing worth summarizing — the size the caller reacts to lives
    // in `past`, which is not even sent. Compacting anyway used to cut inside the first turn
    // (the only way to honor the budget), i.e. the model resumed mid-thought after the card.
    const summarize = vi.fn(async () => "Summary of past interactions\n---\n## Goal\ncarried");
    const options = { compactor: { summarize } as unknown as Compactor, compaction: DEFAULT_COMPACTION };
    const { registry, provider } = buildHarness(options);
    resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    rt.contextWindow = 200_000;
    rt.contextTokens = 190_000;
    // One card, then a single modest turn: the window fits easily, `past` is what is big.
    rt.history.replace([
      { role: "user", content: "Summary of past interactions", timestamp: 1, synthetic: true },
      { role: "assistant", content: "## Goal\nold state" + "s".repeat(40_000), timestamp: 2, synthetic: true },
      { role: "user", content: "next request", timestamp: 3 },
      { role: "assistant", content: "done", timestamp: 4 },
    ]);
    const before = rt.history.all();

    await provider.maybeCompactDuringRun("s1");

    // Nothing to summarize → no request, no new card, and not a byte of the transcript moved.
    expect(summarize).not.toHaveBeenCalled();
    expect(rt.history.all().map((m) => m.content)).toEqual(before.map((m) => m.content));
  });

  it("a summary that FAILS leaves the window where it was — and no error escapes", async () => {
    // The ceiling is our PREDICTION of the summarizer's own request size, and a prediction can
    // be wrong (a previous state document bigger than the reserve allows for, a provider
    // phrasing things differently, a transient failure). When it is wrong the answer is a
    // FAILED compaction: nothing leaves the window, because nothing would cover it.
    const summarize = vi.fn(async () => {
      throw new Error("400 invalid_request_error: this model's maximum context length is exceeded");
    });
    const options = { compactor: { summarize } as unknown as Compactor, compaction: DEFAULT_COMPACTION };
    const { registry, provider } = buildHarness(options);
    resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    rt.contextWindow = 200_000;
    rt.contextTokens = 190_000;
    rt.history.replace([
      { role: "user", content: "a".repeat(20_000), timestamp: 1 },
      { role: "assistant", content: "b".repeat(20_000), timestamp: 2 },
      { role: "user", content: "c".repeat(20_000), timestamp: 3 },
      { role: "assistant", content: "d".repeat(20_000), timestamp: 4 },
      { role: "user", content: "e".repeat(20_000), timestamp: 5 },
      { role: "assistant", content: "f".repeat(20_000), timestamp: 6 },
    ]);

    // The run does NOT blow up: no rejection escapes to the user.
    await expect(provider.maybeCompactDuringRun("s1")).resolves.toBeUndefined();
    // The summarizer WAS asked (the ceiling said the span would fit)…
    expect(summarize).toHaveBeenCalled();
    // …and NOTHING moved: no checkpoint, no message dropped, no state document invented.
    expect(rt.history.all()).toHaveLength(6);
    expect(rt.history.all().some((m) => m.synthetic === true)).toBe(false);
    expect(rt.history.conversation()[0].content).toBe("a".repeat(20_000));
  });

  it("a reply that is NOT a summary is never written as the state document: the window does not move", async () => {
    // Seen in the wild: the provider answered with a safety classification, and 108
    // messages were reduced to "User Safety: safe". Accepting it broke the CHAIN — every
    // later compaction UPDATES the newest state document, so the garbage propagates and
    // the messages it replaced become unreachable. An unusable reply is a FAILED compaction:
    // the transcript is left exactly as it was.
    const summarize = vi.fn(async () => "User Safety: safe\nResponse Safety: safe");
    const options = { compactor: { summarize } as unknown as Compactor, compaction: DEFAULT_COMPACTION };
    const { registry, provider } = buildHarness(options);
    resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    rt.contextWindow = 200_000;
    rt.contextTokens = 190_000;
    rt.history.replace([
      { role: "user", content: "a".repeat(20_000), timestamp: 1 },
      { role: "assistant", content: "b".repeat(20_000), timestamp: 2 },
      { role: "user", content: "c".repeat(20_000), timestamp: 3 },
      { role: "assistant", content: "d".repeat(20_000), timestamp: 4 },
      { role: "user", content: "e".repeat(20_000), timestamp: 5 },
      { role: "assistant", content: "f".repeat(20_000), timestamp: 6 },
    ]);

    await provider.maybeCompactDuringRun("s1");

    expect(summarize).toHaveBeenCalled();
    expect(JSON.stringify(rt.history.all())).not.toContain("User Safety");
    expect(rt.history.all()).toHaveLength(6);
    expect(rt.history.all().some((m) => m.synthetic === true)).toBe(false);
  });

  it("a provider fill far above a REDUCED window tightens the landing to the structural minimum", async () => {
    // 400k reported (e.g. the model behind a 1M label is served with a 128k window):
    // the nominal 10% policy target is not reachable while that reported overhead is
    // carried, so the target collapses to 0 (only the newest complete turn survives).
    const summarize = vi.fn(async () => "Summary of past interactions\n---\n## Goal\ncarried");
    const options = { compactor: { summarize } as unknown as Compactor, compaction: DEFAULT_COMPACTION };
    const { store, registry, provider } = buildHarness(options);
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    rt.contextWindow = 128_000;
    rt.outputTokens = 16_000; // usable = 112 000
    rt.contextTokens = 400_000;
    const turns: ChatMessage[] = [];
    for (let i = 1; i <= 4; i++) {
      turns.push({ role: "user", content: `ask ${i} ` + "a".repeat(400), timestamp: i * 2 - 1 });
      turns.push({ role: "assistant", content: `answer ${i} ` + "b".repeat(400), timestamp: i * 2 });
    }
    rt.history.replace(turns);

    await handler({ type: "compact" });

    expect(summarize).toHaveBeenCalledTimes(1);
    const conv = rt.history.all();
    // Pair + ONLY the newest turn: the older turns were summarized, not kept by the
    // nominal 10% budget (which would have had room for several tiny turns).
    expect(conv).toHaveLength(4);
    expect(conv[0].synthetic).toBe(true);
    expect(conv[1].content).toContain("## Goal");
    expect(conv[2]).toBe(turns[6]);
    expect(conv[3]).toBe(turns[7]);
    expect(rt.contextTokens).toBeGreaterThan(0);
    expect(rt.contextTokens!).toBeLessThanOrEqual(112_000);
    expect(store.saveSettings).toHaveBeenCalledWith("s1", { contextTokens: rt.contextTokens });
  });

  it("a summarizer that fails under a 400k-on-128k report leaves the window alone", async () => {
    const summarize = vi.fn(async () => {
      throw new Error("429 rate limited");
    });
    const options = { compactor: { summarize } as unknown as Compactor, compaction: DEFAULT_COMPACTION };
    const { registry, provider } = buildHarness(options);
    resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    rt.contextWindow = 128_000;
    rt.outputTokens = 16_000;
    rt.contextTokens = 400_000;
    const turns: ChatMessage[] = [];
    for (let i = 1; i <= 10; i++) {
      turns.push({ role: "user", content: `ask ${i} ` + "a".repeat(20_000), timestamp: i * 2 - 1 });
      turns.push({ role: "assistant", content: `answer ${i} ` + "b".repeat(20_000), timestamp: i * 2 });
    }
    rt.history.replace(turns);

    await expect(provider.maybeCompactDuringRun("s1")).resolves.toBeUndefined();

    // There is no fallback that moves the boundary without a summary: the history still holds
    // every turn, the reported fill is still over the window, and the send guard is what says
    // so — the session does not pretend its context shrank.
    expect(rt.history.all()).toHaveLength(20);
    expect(rt.history.all().some((m) => m.synthetic === true)).toBe(false);
    expect(rt.contextTokens).toBe(400_000);
  });

  it("a single message bigger than the whole new window is still refused (nothing can be cut)", async () => {
    const summarize = vi.fn(async () => "Summary of past interactions\n---\n## Goal\ncarried");
    const options = { compactor: { summarize } as unknown as Compactor, compaction: DEFAULT_COMPACTION };
    const { registry, provider } = buildHarness(options);
    resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    rt.contextWindow = 128_000;
    rt.outputTokens = 16_000;
    rt.contextTokens = 400_000;
    const only: ChatMessage[] = [{ role: "user", content: "x".repeat(2_000_000), timestamp: 1 }];
    rt.history.replace(only);

    await expect(provider.maybeCompactDuringRun("s1")).resolves.toBeUndefined();

    expect(rt.history.all()).toEqual(only);
    expect(rt.contextTokens).toBe(400_000);
  });

  it("a MID-RUN compaction rebuilds the transcript, like the manual one does", async () => {
    // Before this, the auto path only posted `compactStart`/`compactDone`: the divider and
    // the summary card were left for the next unrelated refresh, and a stand-in bubble
    // said the older messages had been summarized. The two paths now do the same thing —
    // the ONE difference that must survive is the absence of `status` posts, because the
    // run is still in flight and the working indicator has to keep showing.
    const summarize = vi.fn(async () => "Summary of past interactions\n---\n## Goal\ncarried");
    const options = { compactor: { summarize } as unknown as Compactor, compaction: DEFAULT_COMPACTION };
    const { registry, provider } = buildHarness(options);
    const { view } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    rt.contextWindow = 200_000;
    rt.contextTokens = 190_000;
    rt.history.replace([
      { role: "user", content: "a".repeat(20_000), timestamp: 1 },
      { role: "assistant", content: "b".repeat(20_000), timestamp: 2 },
      { role: "user", content: "c".repeat(20_000), timestamp: 3 },
      { role: "assistant", content: "d".repeat(20_000), timestamp: 4 },
      { role: "user", content: "e".repeat(20_000), timestamp: 5 },
      { role: "assistant", content: "f".repeat(20_000), timestamp: 6 },
    ]);
    view.webview.postMessage.mockClear();

    await provider.maybeCompactDuringRun("s1");

    const posted = view.webview.postMessage.mock.calls.map((c) => c[0] as any);
    expect(posted.filter((m) => m.type === "refresh")).toHaveLength(1);
    // The working indicator is NOT touched mid-run.
    expect(posted.filter((m) => m.type === "status")).toHaveLength(0);
    // …and the webview is told the card exists, so it can leave a pointer where the reader is.
    expect(posted.filter((m) => m.type === "compactDone" && m.ok === true)).toHaveLength(1);
  });

  it("a mid-run refresh says the run is ALIVE even with nothing left to replay", async () => {
    // The reported "the Working bar vanished while everything kept going". The rebuild can
    // land on a TURN BOUNDARY, where the committed text is already out of the live
    // projection (`projection()` → undefined). `streaming` is a fact about the RUN, so it
    // must not be paired with the replay data: the webview uses it to put the bar back, and
    // the bar is the anchor the streaming answer bubble is inserted BEFORE.
    const summarize = vi.fn(async () => "Summary of past interactions\n---\n## Goal\ncarried");
    const options = { compactor: { summarize } as unknown as Compactor, compaction: DEFAULT_COMPACTION };
    const { registry, provider } = buildHarness(options);
    const { view } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    rt.contextWindow = 200_000;
    rt.contextTokens = 190_000;
    rt.history.replace([
      { role: "user", content: "a".repeat(20_000), timestamp: 1 },
      { role: "assistant", content: "b".repeat(20_000), timestamp: 2 },
      { role: "user", content: "c".repeat(20_000), timestamp: 3 },
      { role: "assistant", content: "d".repeat(20_000), timestamp: 4 },
      { role: "user", content: "e".repeat(20_000), timestamp: 5 },
      { role: "assistant", content: "f".repeat(20_000), timestamp: 6 },
    ]);
    // A run in flight with NOTHING uncommitted: no live text, no pending bubble.
    (rt.agent as { streaming: boolean }).streaming = true;
    expect(rt.engine.projection()).toBeUndefined();
    view.webview.postMessage.mockClear();

    await provider.maybeCompactDuringRun("s1");

    const posted = view.webview.postMessage.mock.calls.map((c) => c[0] as any);
    const refresh = posted.find((m) => m.type === "refresh");
    expect(refresh?.streaming).toBe(true); // the bar comes back
    expect(refresh?.liveThinking ?? "").toBe(""); // …with nothing to replay
    // The skills catalog is only carried when the caller asked for it: this path must not
    // pay for it (and a default turned to `true` would ship it on every rebuild).
    expect(refresh?.skills).toBeUndefined();
    // Still no `status`: mid-run the indicator is not to be re-posted, only preserved.
    expect(posted.filter((m) => m.type === "status")).toHaveLength(0);
  });

  it("feeds the summarizer a budget that is a COMPRESSION of the span", async () => {
    const summarize = vi.fn(async () => "Summary of past interactions\n---\n## Goal\nx");
    const options = {
      compactor: { summarize } as unknown as Compactor,
      compaction: DEFAULT_COMPACTION,
      manualKeepFraction: 0.6,
    };
    const { registry, provider } = buildHarness(options);
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    // A window with an output reserve: the USABLE budget is what matters, not the
    // raw window (the same rule the threshold and the footer use).
    rt.contextWindow = 100_000;
    rt.outputTokens = 20_000;
    rt.contextTokens = 60_000;
    rt.history.replace([
      { role: "user", content: "a".repeat(4000), timestamp: 1 },
      { role: "assistant", content: "b".repeat(4000), timestamp: 2 },
      { role: "user", content: "c".repeat(4000), timestamp: 3 },
      { role: "assistant", content: "d".repeat(4000), timestamp: 4 },
      { role: "user", content: "e".repeat(4000), timestamp: 5 },
      { role: "assistant", content: "f".repeat(4000), timestamp: 6 },
    ]);

    await handler({ type: "compact" });

    // usable = 100k window − 20k reserve = 80k. The budget is a share of the SPAN it
    // replaces (10:1), vetoed by the room the post-compaction window leaves. Asserted as
    // a RELATIONSHIP: pinning the exact number would just re-state the formula.
    expect(summarize).toHaveBeenCalledTimes(1);
    const budget = (summarize.mock.calls[0] as unknown[])[3] as { maxSummaryTokens?: number; keptPreview?: string };
    expect(budget?.maxSummaryTokens).toBeGreaterThanOrEqual(512);
    expect(budget?.maxSummaryTokens).toBeLessThan(40_000);
    // …and the summarizer is told what the session still has in full, so the
    // summary does not pay twice for work the kept tail already shows.
    expect(budget?.keptPreview).toBeTruthy();
  });

  it("auto-compacts against the USABLE budget: the 80% of the RAW window is unreachable when output is reserved", async () => {
    const options = {
      compactor: new Compactor(compactorFactory()),
      compaction: DEFAULT_COMPACTION,
    };
    const { registry, provider } = buildHarness(options);
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    // A model MUST be selected first: without one the send is refused with
    // "Select a model for this session first" and no turn ever runs.
    await handler({ type: "setModel", model: "m", provider: "p" });
    const rt = registry.get("s1")!;
    // The configuration that killed a real session: a 1M window with a 384k
    // output budget. The input can never exceed 664.576, so a threshold applied
    // to the RAW window (80% = 838.861) can never be reached: the provider
    // answers 400 first. Against the USABLE budget (80% of 664.576 = 531.660)
    // the trigger fires — and 663.300 is past it.
    rt.contextWindow = 1_048_576;
    rt.outputTokens = 384_000;
    rt.contextTokens = 400_000; // under the usable threshold before the request
    rt.history.replace([
      { role: "user", content: "let's go", timestamp: 1 },
      { role: "assistant", content: "ok", timestamp: 2 },
      { role: "user", content: "then", timestamp: 3 },
      { role: "assistant", content: "done", timestamp: 4 },
    ]);
    (rt.agent as any).send = vi.fn(async () => {
      (rt.agent as any).streaming = true;
      rt.contextTokens = 663_300; // the failing session's input: 63% of the window
    });

    await handler({ type: "send", text: "more" });

    // Sanity: this fill is FAR below 80% of the raw window — the old math would
    // have sent the request and let the provider reject it.
    expect(663_300).toBeLessThan(1_048_576 * 0.8);
    const conv = registry.get("s1")!.history.conversation();
    expect(conv[0].role).toBe("user");
    expect(String(conv[1].content)).toContain("## Goal");
  });

  it("auto-compacts right after a response when the reply crossed the threshold", async () => {
    const options = {
      compactor: new Compactor(compactorFactory()),
      compaction: DEFAULT_COMPACTION,
    };
    const { store, registry, provider } = buildHarness(options);
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "m", provider: "p" });
    const rt = registry.get("s1")!;
    rt.contextWindow = 200000;
    rt.contextTokens = 100000; // 50%: under the 80% threshold before the request
    rt.history.replace([
      { role: "user", content: "let's go", timestamp: 1 },
      { role: "assistant", content: "ok", timestamp: 2 },
      { role: "user", content: "then", timestamp: 3 },
      { role: "assistant", content: "done", timestamp: 4 },
    ]);
    // The in-flight turn pushes the fill above the threshold.
    (rt.agent as any).send = vi.fn(async () => {
      (rt.agent as any).streaming = true;
      rt.contextTokens = 170000; // 85% of 200000
      // The turn ENDS with the reply: what follows is the POST-run compaction. Leaving
      // `streaming` true would model a run that never finishes — and the host now checks it
      // before releasing the blocking status (a run that started meanwhile keeps it).
      (rt.agent as any).streaming = false;
    });

    await handler({ type: "send", text: "more" });

    // The response landed and the fill crossed the threshold -> the history
    // was compacted immediately after, WITHOUT the user asking for it.
    const conv = registry.get("s1")!.history.conversation();
    expect(conv[0].role).toBe("user");
    expect(String(conv[1].content)).toContain("## Goal");
    expect(store.saveSettings as ReturnType<typeof vi.fn>).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ contextTokens: expect.any(Number) }),
    );
    // The trigger posts the same UI sequence as the manual Compact button:
    // bubble in chat + blocking status while it runs, then note + release.
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "compactStart", sessionId: "s1" }),
    );
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "status", active: true, message: "Compacting…" }),
    );
    expect(view.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "refresh" }));
    expect(view.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "status", active: false }));
    // …and they arrive in the blocking order: bubble, status-IN, note, status-OUT.
    const seq = (view.webview.postMessage as ReturnType<typeof vi.fn>).mock.calls.map(
      (c: unknown[]) => (c[0] as { type: string }).type,
    );
    const startAt = seq.indexOf("compactStart");
    const doneAt = seq.lastIndexOf("refresh");
    expect(seq[startAt + 1]).toBe("status");
    // After the rebuild comes the pointer to the card (`compactDone`), THEN the release.
    expect(seq[doneAt + 1]).toBe("compactDone");
    expect(seq[doneAt + 2]).toBe("status");
    expect(startAt).toBeLessThan(doneAt);
  });

  it("pushes the USABLE context (window − reserve) so the bar and the host threshold agree", async () => {
    const { registry, provider } = buildHarness({
      providerEntry: { name: "p", baseUrl: "http://x/v1", models: [] },
      fetchModelInfos: async () => [{ id: "big", contextLength: 1_048_576, maxOutputTokens: 384_000 }],
    });
    const { view, handler } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "big", provider: "p" });
    const rt = registry.get("s1")!;
    expect(rt.contextWindow).toBe(1_048_576);
    expect(rt.outputTokens).toBe(384_000);

    // The webview must receive BOTH numbers, otherwise it cannot show the truth:
    // 1M − 384k = 664.576 usable. This is the same function the auto-compaction
    // threshold uses, so the bar and the trigger can never disagree.
    const pushedConfig = (): { contextWindow?: number; contextUsable?: number } | undefined =>
      (view.webview.postMessage as ReturnType<typeof vi.fn>).mock.calls
        .map((c: unknown[]) => c[0] as { type?: string; config?: { contextWindow?: number; contextUsable?: number } })
        .filter((m) => m?.type === "config" && m.config?.contextUsable !== undefined)
        .at(-1)?.config;
    await vi.waitFor(() => expect(pushedConfig()?.contextUsable).toBe(664_576));
    expect(pushedConfig()!.contextWindow).toBe(1_048_576);
  });

  it("adopts the host-reported context window when a model is selected", async () => {
    const { store, registry, provider } = buildHarness({
      providerEntry: { name: "openrouter", baseUrl: "http://x/v1", models: [] },
      fetchModelInfos: async () => [{ id: "openrouter/x", contextLength: 131072 }, { id: "openrouter/plain" }],
    });
    const { view, handler } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;

    await handler({ type: "setModel", model: "openrouter/x", provider: "openrouter" });
    expect(rt.contextWindow).toBe(131072);
    expect(store.saveSettings).toHaveBeenCalledWith("s1", expect.objectContaining({ contextWindow: 131072 }));
    // ...and the host PUSHES the adopted value so the UI control updates.
    await vi.waitFor(() =>
      expect(view.webview.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: "config", config: expect.objectContaining({ contextWindow: 131072 }) }),
      ),
    );

    // A model WITHOUT a reported window RESETS to the default (not the previous model's).
    await handler({ type: "setModel", model: "openrouter/plain", provider: "openrouter" });
    expect(rt.contextWindow).toBe(128000);
  });

  it("falls back to models.dev for the context window when the host does not report it", async () => {
    const { registry, provider } = buildHarness({
      providerEntry: { name: "opencode-go", baseUrl: "https://opencode.ai/zen/go/v1", models: [] },
      fetchModelInfos: async () => [{ id: "kimi-k3" }], // host reports NO context
      modelsDev: { getLimits: vi.fn(async () => ({ context: 1048576 })) },
    });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;

    await handler({ type: "setModel", model: "kimi-k3", provider: "opencode-go" });
    await vi.waitFor(() => expect(rt.contextWindow).toBe(1048576));
  });

  it("alerts in-panel when the context window is unknown everywhere (host + models.dev)", async () => {
    const { provider } = buildHarness({
      providerEntry: { name: "opencode-go", baseUrl: "https://opencode.ai/zen/go/v1", models: [] },
      fetchModelInfos: async () => [{ id: "unknown-model" }], // host reports NO context
      modelsDev: { getLimits: vi.fn(async () => ({})) }, // catalog does not know it
    });
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    view.webview.postMessage.mockClear();

    await handler({ type: "setModel", model: "unknown-model", provider: "opencode-go" });

    await vi.waitFor(() =>
      expect(view.webview.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "modal",
          kind: "alert",
          title: "Model limits unknown",
          message: expect.stringContaining("unknown-model"),
        }),
      ),
    );

    // Re-selecting the SAME unknown model DOES alert again while the question is
    // still unanswered (returning to it must remind you); once the form is filled
    // in, the answer is remembered — see the "answering the form" test.
    const isContextAlert = (m: unknown): boolean =>
      !!m && typeof m === "object" && (m as { title?: string }).title === "Model limits unknown";
    view.webview.postMessage.mockClear();
    await handler({ type: "setModel", model: "unknown-model", provider: "opencode-go" });
    await vi.waitFor(() =>
      expect(view.webview.postMessage.mock.calls.some((c: unknown[]) => isContextAlert(c[0]))).toBe(true),
    );
  });

  it("alerts when ONLY the output is unknown (host reports the context — the llama case)", async () => {
    const { registry, provider } = buildHarness({
      providerEntry: { name: "llama-cpp", baseUrl: "http://localhost:8090/v1", models: [] },
      fetchModelInfos: async () => [{ id: "qwen.gguf", contextLength: 32768 }], // context only
      modelsDev: { getLimits: vi.fn(async () => ({})) },
    });
    const { handler, view } = resolveWith(provider);
    await provider.createNew();
    view.webview.postMessage.mockClear();

    await handler({ type: "setModel", model: "qwen.gguf", provider: "llama-cpp" });

    await vi.waitFor(() =>
      expect(view.webview.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "modal",
          kind: "alert",
          title: "Model limits unknown",
          message: expect.stringContaining("max output tokens"),
        }),
      ),
    );
    // The host-identified context is KEPT; the unknown output gets the default.
    expect(registry.get("s1")!.contextWindow).toBe(32768);
    expect(registry.get("s1")!.outputTokens).toBe(16384);
  });

  it("alerts when ONLY the context is unknown (host reports the output)", async () => {
    const { registry, provider } = buildHarness({
      providerEntry: { name: "p", baseUrl: "https://x/v1", models: [] },
      fetchModelInfos: async () => [{ id: "m1", maxOutputTokens: 8192 }], // output only
      modelsDev: { getLimits: vi.fn(async () => ({})) },
    });
    const { handler, view } = resolveWith(provider);
    await provider.createNew();
    view.webview.postMessage.mockClear();

    await handler({ type: "setModel", model: "m1", provider: "p" });

    await vi.waitFor(() =>
      expect(view.webview.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "modal",
          kind: "alert",
          title: "Model limits unknown",
          message: expect.stringContaining("context window"),
        }),
      ),
    );
    // The host-identified output is KEPT; the unknown context gets the default.
    expect(registry.get("s1")!.outputTokens).toBe(8192);
    expect(registry.get("s1")!.contextWindow).toBe(128000);
  });

  it("the unknown-limits alert is a FORM: two sliders pre-filled with the values in use", async () => {
    state.noAutoAlert = true;
    try {
      const { provider } = buildHarness({
        providerEntry: { name: "llama-cpp", baseUrl: "http://localhost:8090/v1", models: [] },
        fetchModelInfos: async () => [{ id: "Qwen3.8-27B-Q4_K_L.gguf", contextLength: 32768 }], // output unknown
        modelsDev: { getLimits: vi.fn(async () => ({})) },
      });
      const { handler, view } = resolveWith(provider);
      await vi.waitFor(() => expect(view.webview.html).toBeTruthy());
      await provider.createNew();
      await handler({ type: "setModel", model: "Qwen3.8-27B-Q4_K_L.gguf", provider: "llama-cpp" });

      const posts = (): any[] => view.webview.postMessage.mock.calls.map((c: unknown[]) => c[0]);
      await vi.waitFor(() => expect(posts().some((m) => m?.title === "Model limits unknown")).toBe(true));
      const alert = posts().find((m) => m?.title === "Model limits unknown");
      const byKey = (k: string) => alert.fields.find((f: { key: string }) => f.key === k);

      // The sliders the user asked for. The output track stops where the WINDOW stops — 32 768
      // here, the detected context — because a reply cannot be longer than the context that has
      // to hold it; 5 000 000 is the top only when even the window is unknown. Step 8 still
      // REACHES this top (32 768 − 8 = 32 760 = 4 095 × 8).
      const outField = byKey("outputTokens");
      expect(outField.min).toBe(8);
      expect(outField.max).toBe(32_768);
      expect(outField.step).toBe(8);
      // ...and the value in use, so OK without touching anything changes nothing.
      expect(outField.value).toBe(16384);
      // The DETECTED side is not re-typed from scratch: its own limit is the
      // ceiling (you can only lower it) and the detected value is the start.
      const ctxField = byKey("contextWindow");
      expect(ctxField.min).toBe(1000);
      expect(ctxField.max).toBe(32768);
      expect(ctxField.value).toBe(32768);

      await handler({ type: "modalResponse", id: alert.modalId, value: true });
    } finally {
      state.noAutoAlert = false;
    }
  });

  // The RULE, pinned on the payload the card actually draws — the form above was covered, the
  // card was not: an UNKNOWN side is the fallback, a KNOWN one is the model's own, and the
  // output track never reaches past the window (a reply cannot be longer than its context).
  it("the card's scales: unknown side = fallback, known side = the model's own, output ≤ window", async () => {
    state.noAutoAlert = true;
    try {
      const { provider } = buildHarness({
        providerEntry: { name: "p", baseUrl: "https://x/v1", models: [] },
        fetchModelInfos: async () => [
          { id: "silent" }, // the host says nothing: both sides unknown
          { id: "ctx-only", contextLength: 32_768 }, // the llama case: only the window
          { id: "both", contextLength: 1_048_576, maxOutputTokens: 131_072 },
        ],
        modelsDev: { getLimits: vi.fn(async () => ({})) },
      });
      const { handler, view } = resolveWith(provider);
      await vi.waitFor(() => expect(view.webview.html).toBeTruthy());
      await provider.createNew();

      const configAfter = async (model: string): Promise<any> => {
        view.webview.postMessage.mockClear();
        await handler({ type: "setModel", model, provider: "p" });
        await vi.waitFor(() =>
          expect(view.webview.postMessage.mock.calls.some((c: unknown[]) => (c[0] as any)?.type === "config")).toBe(
            true,
          ),
        );
        const posts = view.webview.postMessage.mock.calls.map((c: unknown[]) => c[0] as any);
        // This test is about the CARD: whatever the limits form asks, dismiss it so the next
        // `setModel` is not queued behind an open modal (the host's race guard covers the rest).
        const modal = posts.find((m: any) => m?.type === "modal" && m?.modalId);
        if (modal) await handler({ type: "modalResponse", id: modal.modalId, value: false });
        return posts.filter((m: any) => m?.type === "config").pop()?.config;
      };

      // 1) Nothing known: both tracks at the 5 000 000 fallback, both values at the defaults.
      const none = await configAfter("silent");
      expect(none.maxContextWindow).toBe(5_000_000);
      expect(none.contextWindow).toBe(128_000);
      expect(none.maxOutputTokens).toBe(5_000_000);
      expect(none.outputTokens).toBe(16_384);

      // 2) Window known, output not: the output track stops where the window stops (32 768), and
      //    the value stays the 16 384 default — nothing is adopted from a fallback.
      const ctxOnly = await configAfter("ctx-only");
      expect(ctxOnly.maxContextWindow).toBe(32_768);
      expect(ctxOnly.contextWindow).toBe(32_768);
      expect(ctxOnly.maxOutputTokens).toBe(32_768);
      expect(ctxOnly.outputTokens).toBe(16_384);

      // 3) Both known: each track IS its own limit, and the value is that limit.
      const both = await configAfter("both");
      expect(both.maxContextWindow).toBe(1_048_576);
      expect(both.contextWindow).toBe(1_048_576);
      expect(both.maxOutputTokens).toBe(131_072);
      expect(both.outputTokens).toBe(131_072);
    } finally {
      state.noAutoAlert = false;
    }
  });

  it("answering the form applies BOTH values and stops asking again for that model", async () => {
    state.noAutoAlert = true;
    try {
      const { store, registry, provider } = buildHarness({
        providerEntry: { name: "llama-cpp", baseUrl: "http://localhost:8090/v1", models: [] },
        fetchModelInfos: async () => [{ id: "qwen.gguf" }], // host reports NOTHING
        modelsDev: { getLimits: vi.fn(async () => ({})) },
      });
      const { handler, view } = resolveWith(provider);
      await vi.waitFor(() => expect(view.webview.html).toBeTruthy());
      await provider.createNew();
      await handler({ type: "setModel", model: "qwen.gguf", provider: "llama-cpp" });

      const posts = (): any[] => view.webview.postMessage.mock.calls.map((c: unknown[]) => c[0]);
      await vi.waitFor(() => expect(posts().some((m) => m?.title === "Model limits unknown")).toBe(true));
      const alert = posts().find((m) => m?.title === "Model limits unknown");

      // The numbers the user dragged the sliders to.
      await handler({
        type: "modalResponse",
        id: alert.modalId,
        value: { contextWindow: 32768, outputTokens: 4096 },
      });
      const rt = registry.get("s1")!;
      await vi.waitFor(() => expect(rt.contextWindow).toBe(32768));
      expect(rt.outputTokens).toBe(4096);
      // Persisted on the session: the compaction ceiling and the output cap read
      // it from there.
      const saved = (store.saveSettings as any).mock.calls as any[];
      expect(saved.some((c: any[]) => c[1]?.contextWindow === 32768 && c[1]?.outputTokens === 4096)).toBe(true);

      // Coming BACK to the model neither re-asks nor throws the answer away.
      view.webview.postMessage.mockClear();
      await handler({ type: "setModel", model: "other.gguf", provider: "llama-cpp" });
      await handler({ type: "setModel", model: "qwen.gguf", provider: "llama-cpp" });
      await new Promise((r) => setTimeout(r, 20));
      const askedAgain = view.webview.postMessage.mock.calls
        .map((c: unknown[]) => c[0] as { title?: string; modalId?: number })
        .some((m) => m?.title === "Model limits unknown" && m.modalId !== alert.modalId);
      expect(askedAgain).toBe(false);
      expect(registry.get("s1")!.contextWindow).toBe(32768);
      expect(registry.get("s1")!.outputTokens).toBe(4096);
    } finally {
      state.noAutoAlert = false;
    }
  });

  it("defers a page rebuild while a modal is open, then applies it (the alert must not flash away)", async () => {
    state.noAutoAlert = true; // keep the "Model limits unknown" alert OPEN
    try {
      const { provider } = buildHarness({
        providerEntry: { name: "p", baseUrl: "https://x/v1", models: [] },
        fetchModelInfos: async () => [{ id: "unknown" }],
        modelsDev: { getLimits: vi.fn(async () => ({})) },
      });
      const { handler, view } = resolveWith(provider);
      await vi.waitFor(() => expect(view.webview.html).toBeTruthy()); // initial render done
      await provider.createNew();
      await handler({ type: "setModel", model: "unknown", provider: "p" });

      const posts = (): { title?: string; modalId?: number }[] =>
        view.webview.postMessage.mock.calls.map((c: unknown[]) => c[0] as { title?: string; modalId?: number });
      await vi.waitFor(() => expect(posts().some((m) => m?.title === "Model limits unknown")).toBe(true));
      const htmlBefore = view.webview.html;

      // A rebuild while the modal is open is DEFERRED: the page is NOT replaced
      // (replacing it wipes the modal DOM, which is the flash the user saw).
      provider.refresh();
      await new Promise((r) => setTimeout(r, 30));
      expect(view.webview.html).toBe(htmlBefore);

      // Answering the modal runs the deferred rebuild.
      const alert = posts().find((m) => m?.title === "Model limits unknown")!;
      await handler({ type: "modalResponse", id: alert.modalId, value: true });
      await vi.waitFor(() => expect(view.webview.html).not.toBe(htmlBefore));
    } finally {
      state.noAutoAlert = false;
    }
  });

  it("enriches the model LIST with the models.dev context window (host reports none)", async () => {
    const getLimits = vi.fn(async () => ({ context: 1048576 }));
    const { provider } = buildHarness({
      config: { ...CONFIG, hostModelProviders: ["opencode-go"] },
      providerEntry: { name: "opencode-go", baseUrl: "https://opencode.ai/zen/go/v1", models: [] },
      fetchModelInfos: async () => [{ id: "kimi-k3" }], // host reports NO context
      modelsDev: { getLimits },
    });
    const { view, handler } = resolveWith(provider);
    // The first paint is drawn WITHOUT the network (it skips the host-model fetches and raises
    // the veil — see `ViewState.veil`), so the lists this test is about arrive with the page's
    // `ready` handshake, exactly as they do in the panel.
    await handler({ type: "ready" });

    // Background enrichment resolves it and pushes an updated config; the list
    // entry then carries the contextLength (so it shows in the model modal).
    await vi.waitFor(() => {
      const configs = view.webview.postMessage.mock.calls
        .map(
          (c: unknown[]) =>
            c[0] as { type?: string; config?: { providerModels?: { model: string; contextLength?: number }[] } },
        )
        .filter((m) => m?.type === "config");
      const models = configs.flatMap((c) => c.config?.providerModels ?? []);
      expect(models.some((m) => m.model === "kimi-k3" && m.contextLength === 1048576)).toBe(true);
    });
    expect(getLimits).toHaveBeenCalled();
  });

  it("setCompactionThreshold stores the session override (clamped) and persists it", async () => {
    const options = { compactor: new Compactor(compactorFactory()), compaction: DEFAULT_COMPACTION };
    const { store, registry, provider } = buildHarness(options);
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;

    await handler({ type: "setCompactionThreshold", value: 65 });
    expect(rt.compactionThresholdPercent).toBe(65);
    expect(store.saveSettings as ReturnType<typeof vi.fn>).toHaveBeenCalledWith(
      "s1",
      expect.objectContaining({ compactionThresholdPercent: 65 }),
    );

    // Out-of-range values are clamped host-side to 1–100.
    await handler({ type: "setCompactionThreshold", value: 150 });
    expect(rt.compactionThresholdPercent).toBe(100);

    // Invalid values fall back to the default 80.
    await handler({ type: "setCompactionThreshold", value: "abc" });
    expect(rt.compactionThresholdPercent).toBe(80);
    expect(store.saveSettings as ReturnType<typeof vi.fn>).toHaveBeenCalledWith(
      "s1",
      expect.objectContaining({ compactionThresholdPercent: 80 }),
    );
  });

  it("setCompactionTarget stores the landing point (bounded by the trigger) and can be cleared", async () => {
    const options = { compactor: new Compactor(compactorFactory()), compaction: DEFAULT_COMPACTION };
    const { store, registry, provider } = buildHarness(options);
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;

    await handler({ type: "setCompactionTarget", value: 25 });
    expect(rt.compactionTargetPercent).toBe(25);
    expect(store.saveSettings as ReturnType<typeof vi.fn>).toHaveBeenCalledWith(
      "s1",
      expect.objectContaining({ compactionTargetPercent: 25 }),
    );

    // The upper bound is the TRIGGER minus one (80 by default), not a fixed cap.
    await handler({ type: "setCompactionTarget", value: 95 });
    expect(rt.compactionTargetPercent).toBe(79);

    // Lowering the trigger NARROWS the range: the explicit value follows it down.
    await handler({ type: "setCompactionThreshold", value: 40 });
    expect(rt.compactionTargetPercent).toBe(39);

    // MISSING clears the override: the landing point is the DERIVED default again…
    await handler({ type: "setCompactionTarget" });
    expect(rt.compactionTargetPercent).toBeUndefined();
    expect(store.saveSettings as ReturnType<typeof vi.fn>).toHaveBeenCalledWith("s1", {
      compactionTargetPercent: undefined,
    });

    // …while 0 is a REAL choice — "only the summary remains" — and is stored as such.
    await handler({ type: "setCompactionTarget", value: 30 });
    expect(rt.compactionTargetPercent).toBe(30);
    await handler({ type: "setCompactionTarget", value: 0 });
    expect(rt.compactionTargetPercent).toBe(0);
    expect(store.saveSettings as ReturnType<typeof vi.fn>).toHaveBeenCalledWith("s1", {
      compactionTargetPercent: 0,
    });
  });

  it("setKeepTranscript stores the policy, and CLEARING it means prune again", async () => {
    const options = { compactor: new Compactor(compactorFactory()), compaction: DEFAULT_COMPACTION };
    const { store, registry, provider } = buildHarness(options);
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;

    // Absent by default: a session that has never chosen PRUNES (the column stays NULL).
    expect(rt.keepTranscript).toBeUndefined();

    await handler({ type: "setKeepTranscript", value: true });
    expect(rt.keepTranscript).toBe(true);
    expect(store.saveSettings as ReturnType<typeof vi.fn>).toHaveBeenCalledWith("s1", { keepTranscript: true });

    // OFF is `undefined`, never `false`: one spelling of the default, and NULL in the column.
    await handler({ type: "setKeepTranscript", value: false });
    expect(rt.keepTranscript).toBeUndefined();
    expect(store.saveSettings as ReturnType<typeof vi.fn>).toHaveBeenCalledWith("s1", {
      keepTranscript: undefined,
    });
  });

  it("the FLOOR comes from the session's own last turn, and anything below it collapses to 0", async () => {
    const options = { compactor: new Compactor(compactorFactory()), compaction: DEFAULT_COMPACTION };
    const { registry, provider } = buildHarness(options);
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    rt.contextWindow = 100_000;
    rt.outputTokens = 4_096;
    rt.history.replace([
      { role: "user", content: "old", timestamp: 1 },
      { role: "assistant", content: "old answer", timestamp: 2 },
      // One BIG last turn: ~50k tokens on a ~96k usable window, so no explicit landing
      // point below it can free anything.
      { role: "user", content: "do the thing", timestamp: 3 },
      { role: "assistant", content: "x".repeat(200_000), timestamp: 4 },
    ]);
    const lastPreview = (): any =>
      view.webview.postMessage.mock.calls
        .map((c) => c[0] as any)
        .filter((m) => m.type === "compactionPreview")
        .pop();

    await handler({ type: "previewCompaction", thresholdPercent: 80, targetPercent: 10 });
    const p = lastPreview();
    // The floor is DERIVED from this history, not the 1% unit.
    expect(p.minTargetPercent).toBeGreaterThan(40);
    // …and asking for less than it means "as low as the structure allows": 0.
    expect(p.targetPercent).toBe(0);

    // The SAME rule applies when the value is saved, not just previewed.
    await handler({ type: "setCompactionTarget", value: 10 });
    expect(rt.compactionTargetPercent).toBe(0);
  });

  it("a sub-agent compacts with the SESSION's landing point", async () => {
    const summarize = vi.fn(async () => "Summary of past interactions\n---\n## Goal\nsub");
    const options = { compactor: { summarize } as unknown as Compactor, compaction: DEFAULT_COMPACTION };
    const { registry, provider } = buildHarness(options);
    resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    rt.contextWindow = 100_000;
    rt.outputTokens = 4_096;
    const turns = (n: number) =>
      Array.from({ length: n }, (_, i) => [
        { role: "user" as const, content: `task ${i}`, timestamp: i * 2 },
        { role: "assistant" as const, content: "x".repeat(4000), timestamp: i * 2 + 1 },
      ]).flat();
    const subHistory = (n: number) => ({
      messages: turns(n) as ChatMessage[],
      conversation(): ChatMessage[] {
        return this.messages;
      },
      replace(next: ChatMessage[]): void {
        this.messages = next;
      },
    });

    // 5% of the usable window keeps a couple of turns…
    const lean = subHistory(60);
    rt.compactionTargetPercent = 5;
    expect(await provider.compactSubAgentHistory(lean as never, "s1")).toBe(true);

    // …40% keeps most of them: the policy is inherited, not re-invented per sub-agent.
    const deep = subHistory(60);
    rt.compactionTargetPercent = 40;
    expect(await provider.compactSubAgentHistory(deep as never, "s1")).toBe(true);

    expect(lean.messages.length).toBeLessThan(deep.messages.length);
    // A summary pair heads the rewritten history (nothing is persisted for a sub-agent).
    expect(lean.messages[0].synthetic).toBe(true);
  });

  it("buildConfig posts the EFFECTIVE landing point and whether AUTO is in force", async () => {
    const options = { compactor: new Compactor(compactorFactory()), compaction: DEFAULT_COMPACTION };
    const { provider } = buildHarness(options);
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    const lastConfig = (): any =>
      view.webview.postMessage.mock.calls
        .map((c) => c[0] as any)
        .filter((m) => m.type === "config")
        .pop()?.config;

    // No override: AUTO lands at an EIGHTH of the trigger (10% with the default 80).
    await handler({ type: "getConfig" });
    expect(lastConfig().compactionTargetPercent).toBe(10);
    expect(lastConfig().compactionTargetAuto).toBe(true);

    // …and it MOVES with the trigger, so the two knobs cannot go stale.
    await handler({ type: "setCompactionThreshold", value: 60 });
    await handler({ type: "getConfig" });
    expect(lastConfig().compactionTargetPercent).toBe(8);
    expect(lastConfig().compactionTargetAuto).toBe(true);

    // An explicit value is reported as such (the modal shows AUTO vs a decision).
    await handler({ type: "setCompactionTarget", value: 25 });
    await handler({ type: "getConfig" });
    expect(lastConfig().compactionTargetPercent).toBe(25);
    expect(lastConfig().compactionTargetAuto).toBe(false);
  });

  it("previewCompaction posts the plan the compaction will run (no model call)", async () => {
    const options = { compactor: new Compactor(compactorFactory()), compaction: DEFAULT_COMPACTION };
    const { registry, provider } = buildHarness(options);
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    rt.contextWindow = 100_000;
    const turns = (n: number) =>
      Array.from({ length: n }, (_, i) => [
        { role: "user" as const, content: `prompt ${i}`, timestamp: i * 2 },
        { role: "assistant" as const, content: "x".repeat(4000), timestamp: i * 2 + 1 },
      ]).flat();
    rt.history.replace(turns(60));
    const lastPreview = (): any =>
      view.webview.postMessage.mock.calls
        .map((c) => c[0] as any)
        .filter((m) => m.type === "compactionPreview")
        .pop();

    await handler({ type: "previewCompaction", thresholdPercent: 50, targetPercent: 20 });
    const p = lastPreview();
    expect(p.thresholdPercent).toBe(50);
    expect(p.targetPercent).toBe(20);
    // The target is a PERCENTAGE of the usable context: the modal can show both numbers.
    expect(p.targetTokens).toBe(Math.round(p.usableTokens * 0.2));
    expect(p.aboveThreshold).toBe(true);
    expect(p.summarizeCount).toBeGreaterThan(0);
    // The tail is what the summary does not take, so it never exceeds the landing point.
    expect(p.keepTokens).toBeLessThanOrEqual(p.targetTokens);
    expect(p.summaryBudgetTokens).toBeGreaterThan(0);
    // AUTO (an eighth of the trigger) and the derived FLOOR travel with the answer.
    expect(p.autoTargetPercent).toBe(Math.max(1, Math.round(50 / 8)));
    expect(typeof p.minTargetPercent).toBe("number");
    expect(p.minTargetPercent).toBeGreaterThanOrEqual(0);

    // Nothing to compact below the trigger: the modal says so instead of showing a plan.
    await handler({ type: "previewCompaction", thresholdPercent: 100, targetPercent: 20 });
    expect(lastPreview().aboveThreshold).toBe(false);
  });

  it("the landing point decides HOW MUCH survives (the session's own policy)", async () => {
    const options = { compactor: new Compactor(compactorFactory()), compaction: DEFAULT_COMPACTION };
    const { registry, provider } = buildHarness(options);
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    rt.contextWindow = 100_000;
    const turns = (n: number) =>
      Array.from({ length: n }, (_, i) => [
        { role: "user" as const, content: `prompt ${i}`, timestamp: i * 2 },
        { role: "assistant" as const, content: "x".repeat(4000), timestamp: i * 2 + 1 },
      ]).flat();
    rt.history.replace(turns(60));
    const lastPreview = (): any =>
      view.webview.postMessage.mock.calls
        .map((c) => c[0] as any)
        .filter((m) => m.type === "compactionPreview")
        .pop();

    await handler({ type: "previewCompaction", thresholdPercent: 90, targetPercent: 5 });
    const lean = lastPreview();
    await handler({ type: "previewCompaction", thresholdPercent: 90, targetPercent: 45 });
    const deep = lastPreview();
    // A lower landing point summarizes MORE and keeps LESS verbatim — that is the setting.
    expect(lean.summarizeCount).toBeGreaterThan(deep.summarizeCount);
    expect(lean.keepTokens).toBeLessThan(deep.keepTokens);
  });

  it("auto-compaction follows the session's custom threshold %", async () => {
    const options = {
      compactor: new Compactor(compactorFactory()),
      compaction: DEFAULT_COMPACTION,
    };
    const { registry, provider } = buildHarness(options);
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "m", provider: "p" });
    // The gear saved a custom 65% for this session.
    await handler({ type: "setCompactionThreshold", value: 65 });
    const rt = registry.get("s1")!;
    rt.contextWindow = 200000;
    rt.history.replace([
      { role: "user", content: "let's go", timestamp: 1 },
      { role: "assistant", content: "ok", timestamp: 2 },
      { role: "user", content: "then", timestamp: 3 },
      { role: "assistant", content: "done", timestamp: 4 },
    ]);

    // 62.5%: under the custom 65% (though over the default 60% floor) — no compact.
    rt.contextTokens = 125000;
    (rt.agent as any).send = vi.fn(async () => {
      (rt.agent as any).streaming = true;
      rt.contextTokens = 125000;
    });
    await handler({ type: "send", text: "more" });
    expect(registry.get("s1")!.history.conversation()[0].role).not.toBe("system");

    // 70%: over the custom 65% -> compacted (same button routine).
    (rt.agent as any).streaming = false; // the turn above finished (mock quirk)
    view.webview.postMessage.mockClear();
    (rt.agent as any).send = vi.fn(async () => {
      (rt.agent as any).streaming = true;
      rt.contextTokens = 140000;
    });
    await handler({ type: "send", text: "more" });
    expect(registry.get("s1")!.history.conversation()[0].role).toBe("user");
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "compactStart", sessionId: "s1" }),
    );
    expect(view.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "refresh" }));
  });

  it("auto-compacts before the request when already over the threshold", async () => {
    const options = {
      compactor: new Compactor(compactorFactory()),
      compaction: DEFAULT_COMPACTION,
    };
    const { registry, provider } = buildHarness(options);
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "m", provider: "p" });
    const rt = registry.get("s1")!;
    rt.contextWindow = 200000;
    rt.contextTokens = 170000; // 85%: OVER before the request starts
    rt.history.replace([
      { role: "user", content: "let's go", timestamp: 1 },
      { role: "assistant", content: "ok", timestamp: 2 },
      { role: "user", content: "then", timestamp: 3 },
      { role: "assistant", content: "done", timestamp: 4 },
    ]);
    const send = (rt.agent as any).send;

    await handler({ type: "send", text: "more" });

    // The conversation was compacted BEFORE the in-flight turn was sent.
    const conv = registry.get("s1")!.history.conversation();
    expect(conv[0].role).toBe("user");
    expect(String(conv[1].content)).toContain("## Goal");
    expect(send).toHaveBeenCalled(); // the request still went out afterwards
    // Visible feedback identical to the manual button: bubble, blocking status
    // while running, then note + release.
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "compactStart", sessionId: "s1" }),
    );
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "status", active: true, message: "Compacting…" }),
    );
    expect(view.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "refresh" }));
    expect(view.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "status", active: false }));
  });

  it("the decision is the REPORTED percentage, not an estimate that can pass it", async () => {
    const options = {
      compactor: new Compactor(compactorFactory()),
      compaction: DEFAULT_COMPACTION,
    };
    const { registry, provider } = buildHarness(options);
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "m", provider: "p" });
    const rt = registry.get("s1")!;
    rt.contextWindow = 200000;
    // The provider counted HALF the usable budget (whatever the reserve is): the footer says
    // 50%, and nothing is owed below 80%.
    rt.contextTokens = 50000;
    // …while the TEXT alone would estimate 400k tokens, far past the threshold. The estimate
    // measures the messages, not the request: it cannot see the system prompt, the tool schemas
    // or the content a serializer replaced with a pointer. It must not decide in the report's
    // place — that is the number the bar never showed.
    rt.history.replace([{ role: "user", content: "x".repeat(1_600_000), timestamp: 1 }]);

    await handler({ type: "send", text: "go" });

    expect(view.webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "compactStart" }));
    expect(rt.history.conversation()[0].content).toHaveLength(1_600_000); // the history is untouched
  });

  it("best-effort: a failed auto-compaction does not abort the request or hang", async () => {
    const failingFactory = {
      create: vi.fn(() => ({
        protocol: "chat" as const,
        async *stream() {
          throw new Error("summarizer network error");
        },
      })),
    } as unknown as LLMProviderFactory;
    const options = { compactor: new Compactor(failingFactory), compaction: DEFAULT_COMPACTION };
    const { registry, provider } = buildHarness(options);
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "m", provider: "p" });
    const rt = registry.get("s1")!;
    rt.contextWindow = 200000;
    rt.contextTokens = 170000; // over the threshold -> would compact BEFORE the request
    rt.history.replace([
      { role: "user", content: "let's go", timestamp: 1 },
      { role: "assistant", content: "ok", timestamp: 2 },
      { role: "user", content: "then", timestamp: 3 },
      { role: "assistant", content: "done", timestamp: 4 },
    ]);
    const send = vi.fn(async () => {
      (rt.agent as any).streaming = true;
    });
    (rt.agent as any).send = send;

    // Must resolve (no throw) and still dispatch the user's request.
    await handler({ type: "send", text: "more" });

    expect(send).toHaveBeenCalled();
  });

  it("mid-run auto-compaction compacts at a turn boundary without ending the working state", async () => {
    const options = { compactor: new Compactor(compactorFactory()), compaction: DEFAULT_COMPACTION };
    const { registry, provider } = buildHarness(options);
    const { view } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    rt.contextWindow = 200000;
    rt.contextTokens = 170000; // over the threshold
    rt.history.replace([
      { role: "user", content: "let's go", timestamp: 1 },
      { role: "assistant", content: "ok", timestamp: 2 },
      { role: "user", content: "then", timestamp: 3 },
      { role: "assistant", content: "done", timestamp: 4 },
    ]);
    view.webview.postMessage.mockClear();

    await provider.maybeCompactDuringRun("s1");

    expect(registry.get("s1")!.history.conversation()[0].role).toBe("user");
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "compactStart", sessionId: "s1" }),
    );
    // Mid-run the transcript IS re-rendered now — the divider and the card have to appear
    // at once — and `ok: true` leaves the pointer to it where the reader is.
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "compactDone", ok: true, sessionId: "s1" }),
    );
    // The run is still going: NO status message may turn the working bar off.
    expect(view.webview.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "status", active: false }),
    );
  });

  it("mid-run auto-compaction is a no-op below the threshold", async () => {
    const options = { compactor: new Compactor(compactorFactory()), compaction: DEFAULT_COMPACTION };
    const { registry, provider } = buildHarness(options);
    const { view } = resolveWith(provider);
    await provider.createNew(); // s1
    registry.get("s1")!.contextTokens = 1000; // 0.5%: way below
    view.webview.postMessage.mockClear();

    await provider.maybeCompactDuringRun("s1");

    expect(view.webview.postMessage).not.toHaveBeenCalledWith({ type: "compactStart" });
  });

  it("auto-compacts with the SAME manual plan as the Compact button (never a silent no-op)", async () => {
    // A small talk that crosses the threshold must still be REALLY compacted:
    // the button's planManualCompaction always compacts a fraction, so the
    // auto trigger (same routine) never produces an empty fake bubble.
    const options = {
      compactor: new Compactor(compactorFactory()),
      compaction: DEFAULT_COMPACTION,
    };
    const { store, registry, provider } = buildHarness(options);
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "m", provider: "p" });
    const rt = registry.get("s1")!;
    rt.contextWindow = 200000;
    rt.contextTokens = 170000; // 85%: over the 80% threshold, small talk
    rt.history.replace([
      { role: "user", content: "let's go", timestamp: 1 },
      { role: "assistant", content: "ok", timestamp: 2 },
      { role: "user", content: "then", timestamp: 3 },
      { role: "assistant", content: "done", timestamp: 4 },
    ]);

    await handler({ type: "send", text: "more" });

    const conv = registry.get("s1")!.history.conversation();
    expect(conv[0].role).toBe("user"); // REALLY compacted (manual plan)
    expect(String(conv[1].content)).toContain("## Goal");
    expect(store.saveSettings as ReturnType<typeof vi.fn>).toHaveBeenCalled();
    // Exactly the button's visible flow: bubble -> block -> note -> release.
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "compactStart", sessionId: "s1" }),
    );
    expect(view.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "refresh" }));
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "status", active: true, message: "Compacting…" }),
    );
    expect(view.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "status", active: false }));
  });

  it("does NOT auto-compact after a response that stays under the threshold", async () => {
    const options = {
      compactor: new Compactor(compactorFactory()),
      compaction: DEFAULT_COMPACTION,
    };
    const { registry, provider } = buildHarness(options);
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "m", provider: "p" });
    const rt = registry.get("s1")!;
    rt.contextWindow = 200000;
    rt.contextTokens = 120000; // 60% stays under the 80% threshold
    rt.history.replace([
      { role: "user", content: "let's go", timestamp: 1 },
      { role: "assistant", content: "ok", timestamp: 2 },
      { role: "user", content: "then", timestamp: 3 },
      { role: "assistant", content: "done", timestamp: 4 },
    ]);
    (rt.agent as any).send = vi.fn(async () => {
      (rt.agent as any).streaming = true;
      rt.contextTokens = 155000; // 77.5%: still under
    });

    await handler({ type: "send", text: "more" });

    const conv = registry.get("s1")!.history.conversation();
    expect(conv[0].role).not.toBe("system"); // no summary injected
    expect(conv.some((m) => m.role === "system")).toBe(false);
    expect(conv.length).toBe(4); // transcript untouched
  });

  it("auto-compacts a background session silently (history only, no bubble on the active tab)", async () => {
    const options = {
      compactor: new Compactor(compactorFactory()),
      compaction: DEFAULT_COMPACTION,
    };
    const { registry, provider } = buildHarness(options);
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "m", provider: "p" });
    const rt = registry.get("s1")!;
    rt.contextWindow = 200000;
    rt.contextTokens = 120000; // under 80% BEFORE the request (no pre-request bubble)
    rt.history.replace([
      { role: "user", content: "let's go", timestamp: 1 },
      { role: "assistant", content: "ok", timestamp: 2 },
      { role: "user", content: "then", timestamp: 3 },
      { role: "assistant", content: "done", timestamp: 4 },
    ]);
    await provider.createNew(); // s2 (needed for the mid-turn switch)
    await handler({ type: "switchTab", id: "s1" }); // s1 active again
    view.webview.postMessage.mockClear();
    // While s1 streams, the user switches to s2; s1's reply crosses the threshold.
    (rt.agent as any).send = vi.fn(async () => {
      (rt.agent as any).streaming = true;
      rt.contextTokens = 170000; // over after the response
    });
    const sendPromise = handler({ type: "send", text: "bg" });
    await handler({ type: "switchTab", id: "s2" }); // s2 becomes the active tab
    await sendPromise;

    // The history IS compacted...
    expect(registry.get("s1")!.history.conversation()[0].role).toBe("user");
    // ...but the view got NO compaction feedback (it belongs to the active tab).
    expect(view.webview.postMessage).not.toHaveBeenCalledWith({ type: "compactStart" });
  });

  it("triggers even when the runtime has no explicit context window (default 128k applies)", async () => {
    const options = {
      compactor: new Compactor(compactorFactory()),
      compaction: DEFAULT_COMPACTION,
    };
    const { registry, provider } = buildHarness(options);
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "m", provider: "p" });
    const rt = registry.get("s1")!;
    expect(rt.contextWindow).toBe(128000); // the DEFAULT window applies
    rt.contextTokens = 110000; // > 80% of the default 128k window
    rt.history.replace([
      { role: "user", content: "let's go", timestamp: 1 },
      { role: "assistant", content: "ok", timestamp: 2 },
      { role: "user", content: "then", timestamp: 3 },
      { role: "assistant", content: "done", timestamp: 4 },
    ]);
    (rt.agent as any).send = vi.fn(async () => {
      (rt.agent as any).streaming = true;
      rt.contextTokens = 110000; // refreshes usage so the post-turn check sees it too
    });

    await handler({ type: "send", text: "more" });

    const conv = registry.get("s1")!.history.conversation();
    expect(conv[0].role).toBe("user"); // compacted despite no contextWindow
    expect(view.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "compactStart", sessionId: "s1" }),
    );
    expect(view.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "refresh" }));
  });
});
