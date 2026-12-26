import { describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "../core/history/types";
import {
  autoTargetPercent,
  estimateContextTokens,
  estimateTokens,
  estimateWindowTokens,
  maxSummaryInputTokens,
  serializeConversation,
  targetTokensFor,
} from "../core/sessions/compactor";
import { CompactionPreview, type CompactionPreviewDeps, type CompactionPreviewMessage } from "./compaction-preview";
import type { SessionRuntime } from "./session-registry";

/** `n` complete turns: an input and its answer, both REAL (not synthetic). */
function turns(n: number, size = 20): ChatMessage[] {
  return Array.from({ length: n }, (_, i) => [
    { role: "user" as const, content: `task ${i}`, timestamp: i * 2 },
    { role: "assistant" as const, content: "y".repeat(size), timestamp: i * 2 + 1 },
  ]).flat();
}

function harness(messages: ChatMessage[], over: Partial<CompactionPreviewDeps> = {}) {
  const rt = { history: { all: () => messages } } as unknown as SessionRuntime;
  const post = vi.fn<(message: CompactionPreviewMessage) => void>();
  const deps: CompactionPreviewDeps = {
    active: () => rt,
    floor: () => 5,
    window: () => 100_000,
    reserve: () => 4_000,
    output: () => 4_096,
    post,
    ...over,
  };
  return { preview: new CompactionPreview(deps), post };
}

function last(h: { post: ReturnType<typeof vi.fn> }): CompactionPreviewMessage {
  return h.post.mock.calls[h.post.mock.calls.length - 1][0];
}

describe("CompactionPreview", () => {
  it("answers for the session on screen, and says nothing when there is none", () => {
    const h = harness(turns(4), { active: () => undefined });
    h.preview.show({ thresholdPercent: 70, targetPercent: 20 });
    expect(h.post).not.toHaveBeenCalled();
  });

  it("computes EVERY number over the session's own window and the landing point being dragged", () => {
    const messages = turns(6, 400);
    const h = harness(messages);
    h.preview.show({ thresholdPercent: 70, targetPercent: 20 });
    const p = last(h);
    expect(p.type).toBe("compactionPreview");
    expect(p.thresholdPercent).toBe(70);
    expect(p.targetPercent).toBe(20);
    expect(p.minTargetPercent).toBe(5);
    expect(p.autoTargetPercent).toBe(autoTargetPercent(70));
    // The window the bar is measured against is the USABLE one (window − output reserve).
    expect(p.usableTokens).toBe(96_000);
    expect(p.targetTokens).toBe(targetTokensFor(96_000, 20));
    expect(p.targetTokens).toBe(19_200);
    const fill = estimateContextTokens(messages);
    expect(p.fillTokens).toBe(fill);
    expect(p.fillPercent).toBe(Math.round((fill / 96_000) * 100));
    expect(p.fillPercent).toBe(1);
    expect(p.aboveThreshold).toBe(false);
  });

  it("a fill over the threshold says so, and the transcript splits into a readable span and a tail", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "old", timestamp: 1 },
      { role: "assistant", content: "y".repeat(400), timestamp: 2 },
      { role: "user", content: "huge", timestamp: 3 },
      { role: "assistant", content: "x".repeat(400_000), timestamp: 4 },
    ];
    const h = harness(messages);
    h.preview.show({ thresholdPercent: 70, targetPercent: 20 });
    const p = last(h);
    // ~100k tokens on a 96k usable window: over the 70% trigger.
    expect(p.aboveThreshold).toBe(true);
    expect(p.fillPercent).toBe(104);
    expect(p.summarizeCount).toBe(2);
    expect(p.unreadableCount).toBe(0);
    expect(p.keepCount).toBe(2);
    // Nothing is dropped between the two halves: what is NOT kept is what gets summarized.
    expect(p.summarizeCount + p.keepCount).toBe(messages.length);
    expect(p.summarizeTokens).toBeGreaterThan(0);
    expect(p.keepTokens).toBe(estimateWindowTokens(messages.slice(-2)));
    expect(p.summaryBudgetTokens).toBeGreaterThan(0);
  });

  it("a span bigger than ONE summarizer request is reported as unreadable, not as a plan", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "big task", timestamp: 1 },
      { role: "assistant", content: "x".repeat(1_000_000), timestamp: 2 },
      { role: "user", content: "ok", timestamp: 3 },
      { role: "assistant", content: "done", timestamp: 4 },
    ];
    const h = harness(messages);
    h.preview.show({ thresholdPercent: 70, targetPercent: 20 });
    const p = last(h);
    // The old turn cannot be read in a single request, so it counts as UNREADABLE…
    expect(p.summarizeCount).toBe(0);
    expect(p.summarizeTokens).toBe(0);
    expect(p.unreadableCount).toBe(2);
    // …while the tail is still what would be kept.
    expect(p.keepCount).toBe(2);
  });

  it("the state document ALREADY carried shrinks the ceiling a summary request has to fit in", () => {
    const turn: ChatMessage[] = [
      { role: "user", content: "go", timestamp: 5 },
      { role: "assistant", content: "", timestamp: 6 },
    ];
    const state = "s".repeat(4 * 20_000); // ~20k tokens of carried state
    const without = maxSummaryInputTokens(100_000, 4_096, 0);
    const withState = maxSummaryInputTokens(100_000, 4_096, estimateTokens(state));
    // A span that lands BETWEEN the two ceilings: readable alone, unreadable once the state
    // document is glued to the request.
    const mid = Math.floor((withState + without) / 2);
    turn[1].content = "y".repeat(mid * 4);
    const tail: ChatMessage[] = [
      { role: "user", content: "ok", timestamp: 7 },
      { role: "assistant", content: "done", timestamp: 8 },
    ];
    const stateMsg: ChatMessage = { role: "assistant", content: state, timestamp: 0, synthetic: true };

    const bare = harness([...turn, ...tail]);
    bare.preview.show({ thresholdPercent: 70, targetPercent: 20 });
    expect(last(bare).summarizeCount).toBe(2);
    expect(last(bare).unreadableCount).toBe(0);

    const withCarried = harness([stateMsg, ...turn, ...tail]);
    withCarried.preview.show({ thresholdPercent: 70, targetPercent: 20 });
    expect(last(withCarried).summarizeCount).toBe(0);
    expect(last(withCarried).unreadableCount).toBe(2);
  });

  it("reads the window from the newest CHECKPOINT: what came before it is no longer context", () => {
    // Two old turns, a summary pair (the checkpoint) and two fresh turns.
    const before = turns(2, 40_000);
    const label: ChatMessage = {
      role: "user",
      content: "Summary of past interactions",
      timestamp: 100,
      synthetic: true,
    };
    const state: ChatMessage = { role: "assistant", content: "## Goal\nkeep going", timestamp: 101, synthetic: true };
    const after = turns(2, 400);
    const messages = [...before, label, state, ...after];
    const window = messages.slice(messages.indexOf(label));

    const h = harness(messages);
    h.preview.show({ thresholdPercent: 70, targetPercent: 20 });
    const p = last(h);
    // The fill is measured on the window only — the old turns are still in the session, but
    // they are not sent any more.
    expect(p.fillTokens).toBe(estimateContextTokens(window));
    expect(p.fillTokens).toBeLessThan(estimateWindowTokens(before));
    // …and no message before the checkpoint can appear in either half of the plan.
    expect(p.summarizeCount + p.keepCount).toBeLessThanOrEqual(window.length);
  });

  it("a fill EXACTLY on the threshold is not 'above' it (the compactor's own rule)", () => {
    // 96,000 usable × 50% = 48,000; this history weighs exactly 48,000 estimated tokens.
    const messages: ChatMessage[] = [
      { role: "user", content: "go", timestamp: 1 }, // 1 token
      { role: "assistant", content: "x".repeat(191_996), timestamp: 2 }, // 47,999 tokens
    ];
    expect(estimateContextTokens(messages)).toBe(48_000);
    const h = harness(messages);
    h.preview.show({ thresholdPercent: 50, targetPercent: 20 });
    expect(last(h).fillPercent).toBe(50);
    expect(last(h).aboveThreshold).toBe(false);
  });

  it("a span that fits the summarizer request EXACTLY is still readable", () => {
    const ceiling = maxSummaryInputTokens(100_000, 4_096, 0);
    const pair = (len: number): ChatMessage[] => [
      { role: "user", content: "go", timestamp: 1 },
      { role: "assistant", content: "y".repeat(len), timestamp: 2 },
    ];
    // The punctuation of the serialization is fixed; the answer is sized so the span lands
    // ON the ceiling: `ceil(chars / 4)` puts any length in [4(n−1), 4n) on n tokens.
    const overhead = serializeConversation(pair(0)).length;
    const messages: ChatMessage[] = [
      ...pair(4 * ceiling - overhead),
      { role: "user", content: "ok", timestamp: 3 },
      { role: "assistant", content: "done", timestamp: 4 },
    ];
    expect(estimateTokens(serializeConversation(messages.slice(0, 2)))).toBe(ceiling);
    const h = harness(messages);
    h.preview.show({ thresholdPercent: 70, targetPercent: 20 });
    const p = last(h);
    expect(p.unreadableCount).toBe(0);
    expect(p.summarizeCount).toBe(2);
  });

  it("a window fully eaten by the output reserve still posts a number, not a division by zero", () => {
    const h = harness(turns(4, 100), { window: () => 4_000, reserve: () => 4_000 });
    h.preview.show({ thresholdPercent: 70, targetPercent: 20 });
    const p = last(h);
    // usableContext floors at 1 token, so the % is huge but FINITE.
    expect(p.usableTokens).toBe(1);
    expect(Number.isFinite(p.fillPercent)).toBe(true);
    expect(p.targetTokens).toBe(0);
  });
});
