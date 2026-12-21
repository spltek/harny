import type { ChatMessage } from "../history/types";
import type { ToolCall, ToolResult } from "../tools";
import type { LoopGuard, ToolOutcome } from "./loop-guard";
import {
  DELEGATE_TOOL_NAME,
  parseDelegateSpec,
  planToolExecution,
  runWithConcurrency,
  type PlannedCall,
} from "./orchestration";
import { workspaceGoneToolRefusal } from "./workspace-gone";

/**
 * What ONE turn's tool calls produced, in the order the model asked for them.
 *
 * `results` has EXACTLY one entry per call — a call that never ran (Stop, a skipped step) still
 * gets the text the model was told — so no caller has to know about the holes. `toolMessages`
 * are the `tool` messages that must be appended together with the assistant turn as ONE group
 * (`ChatHistory.addGroup`), `outcomes` is what the loop guard classifies, and `aborted` says the
 * run was stopped while the calls ran — which ends the run, after the group is written: a call
 * that never started still has its result, so the history stays valid.
 */
export interface ToolPhaseOutcome {
  results: ToolResult[];
  toolMessages: ChatMessage[];
  outcomes: ToolOutcome[];
  aborted: boolean;
}

/** Everything the phase cannot own: the agent's turn, its tools, its run. */
export interface ToolPhaseDeps {
  toolCalls: readonly ToolCall[];
  /** Dedup/refusal/caching of identical calls — the guard breaks loops at the source. */
  guard: LoopGuard;
  /** The agent's single execution choke point (integrity, Analyze policy, previews). */
  executeTool: (tc: ToolCall) => Promise<ToolResult>;
  /** Whether a tool may be cached by the guard: the tool's own declaration, not its name. */
  isCacheable: (name: string) => boolean;
  /** Concurrent sub-agents allowed in a parallel batch; `Infinity` = no cap. */
  parallelCap: number;
  /** The workspace root is gone: EVERY call is refused, before the guard or the tool sees it. */
  workspaceReady?: () => boolean;
  cwd: () => string | undefined;
  aborted: () => boolean;
  log: (message: string) => void;
  /** Publish a result the moment it exists, so the UI flips each call individually. */
  onResult: (toolCallId: string, result: ToolResult) => void;
}

/**
 * Run one turn's tool calls and collect them: plan → execute → results in call order.
 *
 * Planning, execution and collection live together because they are one promise: a
 * `tool_call` and its `tool` result are inseparable on the wire, so every call ends with
 * EXACTLY one result — cached, refused, failed, or "aborted before running" — and history
 * receives them as a single group. Splitting these three would reopen the window in which
 * the history says "these tools were called" with no results behind it.
 */
export async function runToolPhase(deps: ToolPhaseDeps): Promise<ToolPhaseOutcome> {
  const { toolCalls, guard, log } = deps;
  const outcomes: ToolOutcome[] = [];

  // Plan the execution. Non-delegates and writers run one at a time, in
  // order; CONSECUTIVE read-only parallel delegates run as a concurrent
  // batch. Each result is EMITTED as soon as its call completes (so the UI
  // flips each sub-agent to done individually), while history still stores
  // them in the ORIGINAL call order for the model.
  const planned: PlannedCall[] = toolCalls.map((tc) => {
    const isDelegate = tc.name === DELEGATE_TOOL_NAME;
    return { isDelegate, spec: isDelegate ? parseDelegateSpec(tc.arguments).spec : undefined };
  });
  const steps = planToolExecution(planned, deps.cwd());
  const results: ToolResult[] = new Array(toolCalls.length);
  const emitted = new Set<number>();
  const emitResult = (index: number, result: ToolResult): void => {
    emitted.add(index);
    deps.onResult(toolCalls[index].id, result);
  };
  const parallelCap = deps.parallelCap;
  // Diagnostics: the ACTUAL execution plan for this turn (how many calls run
  // together), plus each delegate's declaration. Makes a low-parallelism turn
  // explainable instead of looking random (Output > Harny).
  if (planned.some((p) => p.isDelegate)) {
    const shape = steps.map((s) => (s.kind === "single" ? "1" : String(s.indices.length))).join("+");
    // Planned peak concurrency = the largest parallel batch, capped. Makes a
    // "fewer agents than the max" turn explainable at a glance.
    const peak = steps.reduce(
      (m, s) => (s.kind === "parallel" ? Math.max(m, Math.min(s.indices.length, parallelCap)) : m),
      0,
    );
    log(
      `orchestration: ${planned.length} calls -> steps ${shape} ` +
        `(cap ${parallelCap === Infinity ? "\u221e" : parallelCap}, peak ${peak === Infinity ? "\u221e" : peak})`,
    );
    for (const p of planned) {
      if (!p.isDelegate) continue;
      if (!p.spec) {
        log("delegate: invalid args -> serial");
        continue;
      }
      log(
        `delegate "${p.spec.id || "?"}" access=${p.spec.access} after=[${p.spec.after.join(", ")}] ` +
          `resources=[${p.spec.resources.join(", ")}]`,
      );
    }
  }
  // Execute ONE call through the loop guard: identical successful read-only
  // calls reuse the cached result; identical failing calls are refused (not
  // re-run). This BREAKS tool loops at the source instead of only nudging.
  const runOne = async (index: number): Promise<void> => {
    const tc = toolCalls[index];
    // The workspace root is the ground every tool stands on. When it is gone NOTHING runs:
    // "0 files found" or "file not found" would read as an empty (or broken) project, and
    // the natural repair for an empty project is to CREATE everything — which is how a
    // deleted folder came back as a ghost. The host's watcher aborts the run within a poll;
    // this is the net for that window, so it needs no message of its own beyond the refusal.
    if (deps.workspaceReady && !deps.workspaceReady()) {
      const refused: ToolResult = {
        content: workspaceGoneToolRefusal(deps.cwd() ?? "", tc.name),
        isError: true,
      };
      results[index] = refused;
      emitResult(index, refused);
      log(`tool: ${tc.name} refused (the workspace root is gone)`);
      return;
    }
    // A Delegate is NEVER cached/deduped: it is an expensive, non-deterministic
    // nested run whose failure must remain retryable, so the loop guard treats
    // it as a side-effecting call (idempotent-read caching would replay a
    // stale/failed sub-agent instead of re-running it).
    const readOnly = deps.isCacheable(tc.name);
    const decision = guard.beforeToolCall(tc, readOnly);
    let r: ToolResult;
    if (decision.mode === "run") {
      const t0 = Date.now();
      log(`tool: ${tc.name} start`);
      r = await deps.executeTool(tc);
      log(`tool: ${tc.name} ${r.isError ? "error" : "ok"} in ${Date.now() - t0}ms`);
      guard.afterToolCall(tc, r.isError, r.content, readOnly);
    } else {
      log(`tool: ${tc.name} skipped (${decision.mode})`);
      r = { content: decision.content, isError: decision.mode === "refuse" };
    }
    results[index] = r;
    emitResult(index, r);
  };
  for (const step of steps) {
    if (deps.aborted()) break;
    if (step.kind === "single") {
      await runOne(step.index);
    } else {
      // Run the parallel batch with at most `parallelCap` sub-agents in
      // flight: as soon as one finishes its slot is freed for the next one,
      // so there are ALWAYS ~cap running (a sliding window, not a barrier).
      // Each result is emitted the moment its call resolves.
      await runWithConcurrency(step.indices, parallelCap, async (idx) => {
        if (deps.aborted()) return; // do not START a queued sub-agent after Stop
        await runOne(idx);
      });
    }
  }

  // Collect the results in the ORIGINAL call order, then append the turn and
  // its results in ONE write: `addGroup` makes the pair inseparable, so no other
  // writer (a host notice, an error) can land between them, and the store does
  // it in a single transaction. See ChatHistory.addGroup for the whole reason.
  const toolMessages: ChatMessage[] = [];
  for (let i = 0; i < toolCalls.length; i++) {
    const tc = toolCalls[i];
    const result =
      results[i] ??
      (deps.aborted()
        ? { content: "\u23f9 aborted before running (Parallel stopped).", isError: true }
        : { content: `Tool ${tc.name} produced no result`, isError: true });
    // Calls that never started (queued sub-agents killed by Stop) still get a
    // tool_result so the UI can mark them ABORTED.
    if (!emitted.has(i)) emitResult(i, result);
    results[i] = result;
    toolMessages.push({ role: "tool", content: result.content, toolCallId: tc.id, timestamp: Date.now() });
    outcomes.push({ name: tc.name, args: tc.arguments, isError: result.isError, content: result.content });
  }
  return { results, toolMessages, outcomes, aborted: deps.aborted() };
}
