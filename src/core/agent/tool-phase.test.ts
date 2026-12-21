import { describe, it, expect } from "vitest";
import type { ToolCall, ToolResult } from "../tools";
import { LoopGuard, DEFAULT_LOOP_GUARD_OPTIONS } from "./loop-guard";
import { runToolPhase, type ToolPhaseDeps } from "./tool-phase";
import { DELEGATE_TOOL_NAME } from "./orchestration";

function call(id: string, name: string, args: Record<string, unknown> = {}): ToolCall {
  return { id, name, arguments: args };
}

function delegate(id: string, goal: string, resources: string[] = []): ToolCall {
  return call(id, DELEGATE_TOOL_NAME, { id, goal, access: "read", resources });
}

/** The deps a well-behaved host would give: nothing cached, nothing aborted, no cap. */
function deps(over: Partial<ToolPhaseDeps> = {}): ToolPhaseDeps {
  return {
    toolCalls: [],
    guard: new LoopGuard(DEFAULT_LOOP_GUARD_OPTIONS),
    executeTool: async (tc) => ({ content: `${tc.name} ok`, isError: false }),
    isCacheable: () => false,
    parallelCap: Infinity,
    cwd: () => "/proj",
    aborted: () => false,
    log: () => {},
    onResult: () => {},
    ...over,
  };
}

describe("runToolPhase — one result per call, in the model's order", () => {
  it("collects results in CALL order even when the parallel batch finishes backwards", async () => {
    // Three read-delegates with no conflict: ONE batch, and the first to resolve is the LAST.
    const toolCalls = [delegate("A", "a"), delegate("B", "b"), delegate("C", "c")];
    const delays: Record<string, number> = { A: 30, B: 20, C: 1 };
    const out = await runToolPhase(
      deps({
        toolCalls,
        executeTool: async (tc) => {
          await new Promise((r) => setTimeout(r, delays[tc.arguments.id as string]));
          return { content: `done ${tc.arguments.id}`, isError: false };
        },
      }),
    );
    expect(out.results.map((r) => r.content)).toEqual(["done A", "done B", "done C"]);
    expect(out.toolMessages.map((m) => m.toolCallId)).toEqual(["A", "B", "C"]);
    expect(out.outcomes.map((o) => o.content)).toEqual(["done A", "done B", "done C"]);
    expect(out.aborted).toBe(false);
  });

  it("emits each result the moment it resolves, while history keeps the call order", async () => {
    const toolCalls = [delegate("A", "a"), delegate("B", "b"), delegate("C", "c")];
    const delays: Record<string, number> = { A: 30, B: 15, C: 1 };
    const emitted: string[] = [];
    const out = await runToolPhase(
      deps({
        toolCalls,
        executeTool: async (tc) => {
          await new Promise((r) => setTimeout(r, delays[tc.arguments.id as string]));
          return { content: `done ${tc.arguments.id}`, isError: false };
        },
        onResult: (id) => emitted.push(id),
      }),
    );
    expect(emitted).toEqual(["C", "B", "A"]);
    expect(out.toolMessages.map((m) => m.toolCallId)).toEqual(["A", "B", "C"]);
  });

  it("writes one `tool` message per call, carrying the toolCallId and the result text", async () => {
    const out = await runToolPhase(
      deps({
        toolCalls: [call("c1", "Read", { path: "a.ts" }), call("c2", "Write", { path: "b.ts" })],
        executeTool: async (tc) => ({ content: `${tc.name} did it`, isError: false }),
      }),
    );
    expect(out.toolMessages).toHaveLength(2);
    expect(out.toolMessages[0]).toMatchObject({ role: "tool", toolCallId: "c1", content: "Read did it" });
    expect(out.toolMessages[1]).toMatchObject({ role: "tool", toolCallId: "c2", content: "Write did it" });
    expect(out.outcomes).toEqual([
      { name: "Read", args: { path: "a.ts" }, isError: false, content: "Read did it" },
      { name: "Write", args: { path: "b.ts" }, isError: false, content: "Write did it" },
    ]);
  });

  it("records a failing call as a failing outcome — the loop guard classifies on that", async () => {
    const out = await runToolPhase(
      deps({
        toolCalls: [call("c1", "Shell", { command: "false" })],
        executeTool: async () => ({ content: "boom", isError: true }),
      }),
    );
    expect(out.outcomes[0]).toMatchObject({ name: "Shell", isError: true, content: "boom" });
    expect(out.toolMessages[0].content).toBe("boom");
  });

  it("is a no-op for a turn with no calls", async () => {
    const out = await runToolPhase(deps({ toolCalls: [] }));
    expect(out).toEqual({ results: [], toolMessages: [], outcomes: [], aborted: false });
  });
});

describe("runToolPhase — the workspace root is gone", () => {
  it("refuses EVERY call before the guard or the tool sees it, and says so once per call", async () => {
    let executed = 0;
    const out = await runToolPhase(
      deps({
        toolCalls: [call("c1", "Read", { path: "a.ts" }), call("c2", "Write", { path: "b.ts" })],
        workspaceReady: () => false,
        cwd: () => "/gone",
        executeTool: async () => {
          executed++;
          return { content: "never", isError: false };
        },
      }),
    );
    expect(executed).toBe(0);
    expect(out.results).toHaveLength(2);
    for (const r of out.results) {
      expect(r.isError).toBe(true);
      expect(r.content).toContain("/gone");
    }
    // One message per call: the model must still see exactly one result per call it made.
    expect(out.toolMessages.map((m) => m.toolCallId)).toEqual(["c1", "c2"]);
  });

  it("runs normally when the workspace is there", async () => {
    let executed = 0;
    await runToolPhase(
      deps({
        toolCalls: [call("c1", "Read", { path: "a.ts" })],
        workspaceReady: () => true,
        executeTool: async () => {
          executed++;
          return { content: "ok", isError: false };
        },
      }),
    );
    expect(executed).toBe(1);
  });
});

describe("runToolPhase — the loop guard sits in front of the tool", () => {
  it("reuses the cached result of an identical read-only call instead of running it twice", async () => {
    let executed = 0;
    const guard = new LoopGuard(DEFAULT_LOOP_GUARD_OPTIONS);
    const out = await runToolPhase(
      deps({
        guard,
        isCacheable: () => true,
        toolCalls: [call("c1", "Read", { path: "a.ts" }), call("c2", "Read", { path: "a.ts" })],
        executeTool: async () => {
          executed++;
          return { content: "file body", isError: false };
        },
      }),
    );
    expect(executed).toBe(1);
    expect(out.results[0].content).toBe("file body");
    expect(out.results[1].content).toContain("reused the cached result");
    // A reuse is NOT an error: the model is being told what already happened.
    expect(out.results[1].isError).toBe(false);
  });

  it("refuses an identical call that already failed, and marks the refusal as an error", async () => {
    let executed = 0;
    const guard = new LoopGuard(DEFAULT_LOOP_GUARD_OPTIONS);
    const out = await runToolPhase(
      deps({
        guard,
        toolCalls: [call("c1", "Shell", { command: "x" }), call("c2", "Shell", { command: "x" })],
        executeTool: async () => {
          executed++;
          return { content: "ENOENT", isError: true };
        },
      }),
    );
    expect(executed).toBe(1);
    expect(out.results[1].isError).toBe(true);
    expect(out.results[1].content).toContain("already failed and was NOT re-run");
  });

  it("caches only what the host declares cacheable: a side-effecting call runs every time", async () => {
    let executed = 0;
    const out = await runToolPhase(
      deps({
        isCacheable: () => false,
        toolCalls: [call("c1", "Write", { path: "a.ts" }), call("c2", "Write", { path: "a.ts" })],
        executeTool: async () => {
          executed++;
          return { content: "written", isError: false };
        },
      }),
    );
    expect(executed).toBe(2);
    expect(out.results.map((r) => r.content)).toEqual(["written", "written"]);
  });
});

describe("runToolPhase — aborting mid-phase", () => {
  it("gives the calls that never started an aborted result instead of dropping them", async () => {
    // Two writers on the SAME file: two separate steps, so the second can be cut off.
    const toolCalls = [
      call("c1", "Write", { path: "a.ts" }),
      call("c2", "Write", { path: "a.ts" }),
      call("c3", "Write", { path: "b.ts" }),
    ];
    let abort = false;
    const out = await runToolPhase(
      deps({
        toolCalls,
        aborted: () => abort,
        executeTool: async (tc) => {
          abort = true; // the user presses Stop while the first call runs
          return { content: `ran ${tc.id}`, isError: false };
        },
      }),
    );
    expect(out.aborted).toBe(true);
    expect(out.results[0].content).toBe("ran c1");
    expect(out.results[1].content).toContain("aborted before running");
    expect(out.results[2].content).toContain("aborted before running");
    // Still one result per call, still emitted, so the UI can mark them ABORTED.
    expect(out.toolMessages.map((m) => m.toolCallId)).toEqual(["c1", "c2", "c3"]);
    expect(out.outcomes).toHaveLength(3);
  });

  it("never starts a queued parallel sub-agent after Stop", async () => {
    const toolCalls = [delegate("A", "a"), delegate("B", "b"), delegate("C", "c")];
    let abort = false;
    const started: string[] = [];
    const out = await runToolPhase(
      deps({
        toolCalls,
        parallelCap: 1, // one at a time: the queued ones are the ones that must not start
        aborted: () => abort,
        executeTool: async (tc) => {
          started.push(tc.arguments.id as string);
          abort = true;
          return { content: "ran", isError: false };
        },
      }),
    );
    expect(started).toEqual(["A"]);
    expect(out.results[1].content).toContain("aborted before running");
    expect(out.results[2].content).toContain("aborted before running");
  });

  it("does not report aborted when the run was never stopped", async () => {
    const out = await runToolPhase(deps({ toolCalls: [call("c1", "Read", { path: "a.ts" })] }));
    expect(out.aborted).toBe(false);
  });
});

describe("runToolPhase — the parallel cap", () => {
  it("never runs more sub-agents at once than the cap allows, and still finishes them all", async () => {
    const toolCalls = [delegate("A", "a"), delegate("B", "b"), delegate("C", "c"), delegate("D", "d")];
    let running = 0;
    let peak = 0;
    const out = await runToolPhase(
      deps({
        toolCalls,
        parallelCap: 2,
        executeTool: async (tc) => {
          running++;
          peak = Math.max(peak, running);
          await new Promise((r) => setTimeout(r, 5));
          running--;
          return { content: `done ${tc.arguments.id} as string`, isError: false };
        },
      }),
    );
    expect(peak).toBe(2);
    expect(out.results.map((r) => r.content)).toEqual([
      "done A as string",
      "done B as string",
      "done C as string",
      "done D as string",
    ]);
  });

  it("runs a non-delegate call on its own, before the delegate batch", async () => {
    const order: string[] = [];
    await runToolPhase(
      deps({
        toolCalls: [call("c1", "Read", { path: "a.ts" }), delegate("A", "a"), delegate("B", "b")],
        executeTool: async (tc) => {
          order.push(tc.id);
          return { content: "ok", isError: false } satisfies ToolResult;
        },
      }),
    );
    expect(order[0]).toBe("c1");
    expect(order.slice(1).sort()).toEqual(["A", "B"]);
  });
});

describe("runToolPhase — the diagnostics a low-parallelism turn is explained by", () => {
  it("logs the execution plan and each delegate's declaration", async () => {
    const lines: string[] = [];
    await runToolPhase(
      deps({
        toolCalls: [delegate("A", "a", ["src/a.ts"]), delegate("B", "b", ["src/b.ts"])],
        parallelCap: 2,
        log: (m) => lines.push(m),
      }),
    );
    expect(lines.some((l) => l.startsWith("orchestration: 2 calls -> steps 2"))).toBe(true);
    expect(lines.some((l) => l.includes("cap 2, peak 2"))).toBe(true);
    expect(lines.some((l) => l.includes('delegate "A" access=read'))).toBe(true);
    expect(lines.some((l) => l.includes("resources=[src/a.ts]"))).toBe(true);
  });

  it("says a delegate with invalid arguments will run serially, and does not crash on it", async () => {
    const lines: string[] = [];
    const out = await runToolPhase(
      deps({
        toolCalls: [call("c1", DELEGATE_TOOL_NAME, { access: "read" })],
        log: (m) => lines.push(m),
        executeTool: async () => ({ content: "refused by the tool", isError: true }),
      }),
    );
    expect(lines.some((l) => l.includes("delegate: invalid args -> serial"))).toBe(true);
    expect(out.results[0].content).toBe("refused by the tool");
  });

  it("logs start and outcome of every call, with the guard's verdict when it skips one", async () => {
    const lines: string[] = [];
    await runToolPhase(
      deps({
        toolCalls: [call("c1", "Shell", { command: "x" }), call("c2", "Shell", { command: "x" })],
        log: (m) => lines.push(m),
        executeTool: async () => ({ content: "ENOENT", isError: true }),
      }),
    );
    expect(lines.some((l) => l === "tool: Shell start")).toBe(true);
    expect(lines.some((l) => l.startsWith("tool: Shell error in "))).toBe(true);
    expect(lines.some((l) => l === "tool: Shell skipped (refuse)")).toBe(true);
  });
});
