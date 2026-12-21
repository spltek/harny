import { describe, it, expect } from "vitest";
import type { ChatMessage } from "../history/types";
import { estimateTokens } from "../sessions/compactor";
import type { ToolDefinition } from "../tools/tool";
import type { LlmTurnOutcome } from "./llm-turn";
import {
  MAX_OVERFLOW_RECOVERIES,
  estimateRequestTokens,
  isOverflowRejection,
  runTurnWithOverflowRecovery,
  type ContextOverflowEvidence,
  type OverflowRecoveryDeps,
} from "./overflow-recovery";

const outcome = (content = "recovered"): LlmTurnOutcome => ({
  content,
  toolCalls: [],
  thinking: "",
  model: "gpt-5",
  mode: "agent",
  startedAt: 1,
  endedAt: 2,
});

/** The wording OpenAI uses, with the window in it. */
const overflow = (): Error =>
  new Error(
    'OpenAI API error 400: {"error":{"message":"This model\'s maximum context length is 128000 tokens. ' +
      'However, your messages resulted in 130000 tokens.","code":"context_length_exceeded"}}',
  );

/** A 400 whose message says nothing about size: only leg 2 can read it. */
const unreadable400 = (): Error => new Error('OpenAI API error 400: {"error":{"message":"eltilov erom"}}');

/** A host whose attempts answer as told, recording what it was asked. */
function host(
  answers: Array<LlmTurnOutcome | Error>,
  over: Partial<OverflowRecoveryDeps> = {},
): { deps: OverflowRecoveryDeps; attempts: Array<unknown>; logs: string[] } {
  const attempts: Array<unknown> = [];
  const logs: string[] = [];
  const deps: OverflowRecoveryDeps = {
    runTurn: async (override) => {
      attempts.push(override);
      const next = answers[Math.min(attempts.length - 1, answers.length - 1)];
      if (next instanceof Error) throw next;
      return next;
    },
    abortSignal: () => new AbortController().signal,
    estimatedRequestTokens: () => 0,
    log: (message) => logs.push(message),
    ...over,
  };
  return { deps, attempts, logs };
}

describe("runTurnWithOverflowRecovery — the loop", () => {
  it("returns the turn untouched when nothing went wrong", async () => {
    const { deps, attempts } = host([outcome("fine")]);

    const result = await runTurnWithOverflowRecovery(deps);

    expect(result.content).toBe("fine");
    expect(attempts).toHaveLength(1);
  });

  it("compacts ONCE and sends the SAME turn again — same override, one log line", async () => {
    const evidences: ContextOverflowEvidence[] = [];
    const signals: Array<AbortSignal | undefined> = [];
    const controller = new AbortController();
    const { deps, attempts, logs } = host([overflow(), outcome()], {
      abortSignal: () => controller.signal,
      onContextOverflow: (signal, evidence) => {
        signals.push(signal);
        evidences.push(evidence);
        return true;
      },
    });
    const override = [{ name: "Read", description: "", parameters: {} }] as ToolDefinition[];

    const result = await runTurnWithOverflowRecovery(deps, override);

    expect(result.content).toBe("recovered");
    expect(attempts).toEqual([override, override]); // the same turn, not a different one
    // The host is told WHAT the rejection revealed: the wording family, and the limit the
    // provider itself stated (so it can adopt the real window), under the run's own signal.
    expect(evidences).toEqual([{ signature: "OpenAI error code", limitTokens: 128000 }]);
    expect(signals).toEqual([controller.signal]);
    expect(logs).toEqual([
      "context overflow (OpenAI error code, provider states 128000 tokens) -> compacting and retrying the turn (1/2)",
    ]);
  });

  it("does not send the same request twice when the host says the window did NOT move", async () => {
    const { deps, attempts } = host([overflow(), outcome()], { onContextOverflow: () => false });

    await expect(runTurnWithOverflowRecovery(deps)).rejects.toThrow(/maximum context length/);
    expect(attempts).toHaveLength(1);
  });

  it("retries at most MAX_OVERFLOW_RECOVERIES times, then rethrows", async () => {
    let compactions = 0;
    const { deps, attempts } = host([overflow()], {
      onContextOverflow: () => {
        compactions++;
        return true;
      },
    });

    await expect(runTurnWithOverflowRecovery(deps)).rejects.toThrow(/maximum context length/);
    // The bound is on RETRIES: MAX attempts plus the first one, each preceded by one compaction.
    expect(MAX_OVERFLOW_RECOVERIES).toBe(2);
    expect(attempts).toHaveLength(MAX_OVERFLOW_RECOVERIES + 1);
    expect(compactions).toBe(MAX_OVERFLOW_RECOVERIES);
  });

  it("does not retry a rejection that is not about size, and does not ask to compact", async () => {
    let compactions = 0;
    const { deps, attempts } = host([new Error("OpenAI API error 400: Invalid schema for function Shell")], {
      onContextOverflow: () => {
        compactions++;
        return true;
      },
      contextBudget: () => 100_000,
      estimatedRequestTokens: () => 10,
    });

    await expect(runTurnWithOverflowRecovery(deps)).rejects.toThrow(/Invalid schema/);
    expect(attempts).toHaveLength(1);
    expect(compactions).toBe(0);
  });

  it("does not retry when the host has no compaction to offer", async () => {
    const { deps, attempts } = host([overflow()]);

    await expect(runTurnWithOverflowRecovery(deps)).rejects.toThrow(/maximum context length/);
    expect(attempts).toHaveLength(1);
  });

  it("does not retry a run the user already stopped", async () => {
    const controller = new AbortController();
    controller.abort();
    let compactions = 0;
    const { deps, attempts } = host([overflow()], {
      abortSignal: () => controller.signal,
      onContextOverflow: () => {
        compactions++;
        return true;
      },
    });

    await expect(runTurnWithOverflowRecovery(deps)).rejects.toThrow(/maximum context length/);
    expect(attempts).toHaveLength(1);
    expect(compactions).toBe(0);
  });

  it("retries when there is no signal yet only if the host can still act: a missing signal ends the run", async () => {
    let compactions = 0;
    const { deps, attempts } = host([overflow(), outcome()], {
      abortSignal: () => undefined,
      onContextOverflow: () => {
        compactions++;
        return true;
      },
    });

    await expect(runTurnWithOverflowRecovery(deps)).rejects.toThrow(/maximum context length/);
    expect(attempts).toHaveLength(1);
    expect(compactions).toBe(0);
  });
});

describe("isOverflowRejection — the two legs", () => {
  const deps = (budget: number | undefined, estimate: number) => ({
    ...(budget === undefined ? {} : { contextBudget: () => budget }),
    estimatedRequestTokens: () => estimate,
  });

  it("leg 1: a recognised wording is size, whatever our estimate says", () => {
    expect(isOverflowRejection(overflow(), deps(1_000_000, 0))).toBe(true);
  });

  it("leg 2: an unreadable 4xx is size only AT the ceiling (90 % of the usable context)", () => {
    expect(isOverflowRejection(unreadable400(), deps(1000, 900))).toBe(true); // exactly 90 % counts
    expect(isOverflowRejection(unreadable400(), deps(1000, 899))).toBe(false);
  });

  it("leg 2 stays off without a budget to measure against (absent or zero)", () => {
    expect(isOverflowRejection(unreadable400(), deps(undefined, 1_000_000))).toBe(false);
    expect(isOverflowRejection(unreadable400(), deps(0, 1_000_000))).toBe(false);
  });

  it("a failure that is not a request rejection at all is never size", () => {
    expect(isOverflowRejection(new Error("fetch failed: ECONNRESET"), deps(1000, 1_000_000))).toBe(false);
    expect(isOverflowRejection(new Error("OpenAI API error 500: oops"), deps(1000, 1_000_000))).toBe(false);
    expect(isOverflowRejection(undefined, deps(1000, 1_000_000))).toBe(false);
  });
});

describe("estimateRequestTokens — everything the request CARRIES", () => {
  const definitions: ToolDefinition[] = [
    {
      name: "Read",
      description: "read a file",
      parameters: { type: "object", properties: { path: { type: "string" } } },
    },
  ];
  const conversation: ChatMessage[] = [
    { role: "user", content: "hello world", timestamp: 1 },
    {
      role: "assistant",
      content: "reading",
      timestamp: 2,
      toolCalls: [{ id: "c1", name: "Read", arguments: { path: "a/very/long/path/that/costs/tokens.txt" } }],
    },
    { role: "tool", content: "file contents here", toolCallId: "c1", timestamp: 3 },
  ];

  it("counts the system prompt, the tool SCHEMAS and the conversation — not just the text", () => {
    const total = estimateRequestTokens("system prompt", definitions, conversation);

    // The pieces a text-only estimate would have missed: the arguments of the call and the
    // schemas every request pays for.
    const schemas = estimateTokens(JSON.stringify(definitions));
    const args = estimateTokens(JSON.stringify({ path: "a/very/long/path/that/costs/tokens.txt" }));
    expect(schemas).toBeGreaterThan(0);
    expect(args).toBeGreaterThan(0);
    expect(total).toBeGreaterThan(estimateTokens("system prompt") + estimateTokens("hello world") + schemas);
  });

  it("grows with the conversation and with the schemas, and an empty one is only its own `[]`", () => {
    // Not zero: even a session with NO tools sends the (empty) array, and the scale counts it.
    expect(estimateRequestTokens("", [], [])).toBe(estimateTokens("[]"));
    expect(estimateRequestTokens("sys", definitions, conversation)).toBeGreaterThan(
      estimateRequestTokens("sys", [], conversation),
    );
    expect(estimateRequestTokens("sys", definitions, conversation)).toBeGreaterThan(
      estimateRequestTokens("sys", definitions, conversation.slice(0, 1)),
    );
  });
});
