// @vitest-environment jsdom
import { describe, it, expect, afterEach } from "vitest";
import { createPendingTools, type PendingToolsDeps } from "./pending-tools";
import type { SessionLiveProjection } from "../session-live-state";
import type { SubAgentEvent } from "../../core/agent/types";
import type { SubAgentStreamEvent } from "./subagent-bubbles";

interface Recorder {
  /** Every ordinary tool bubble the module asked for, as [name, args]. */
  tools: Array<[string, unknown]>;
  /** Every sub-agent bubble it asked for. */
  delegations: unknown[];
  statuses: Array<[HTMLElement, string]>;
  events: Array<[HTMLElement, SubAgentStreamEvent]>;
  flushes: Element[];
  outputs: Array<[HTMLPreElement, string]>;
  phases: Array<string | undefined>;
  turnCalls: string[];
  focused: Array<HTMLElement | null>;
  live: number;
  deps: PendingToolsDeps;
}

/** A tool bubble shaped like the one `transcript-render.ts` builds. */
function toolBubble(name: string, args: unknown): HTMLDivElement {
  const el = document.createElement("div");
  el.className = "msg tool tool-call-pending";
  el.dataset.tool = name;
  el.dataset.args = JSON.stringify(args ?? null);
  const out = document.createElement("pre");
  out.className = "tool-result";
  el.appendChild(out);
  document.body.appendChild(el);
  return el;
}

/** A sub-agent bubble shaped like the one `subagent-bubbles.ts` builds. */
function subAgentBubble(args: unknown): HTMLDivElement {
  const el = document.createElement("div");
  el.className = "msg subagent tool-call-pending";
  el.dataset.args = JSON.stringify(args ?? null);
  const out = document.createElement("pre");
  out.className = "tool-result";
  el.appendChild(out);
  document.body.appendChild(el);
  return el;
}

function setup(): Recorder {
  const rec: Recorder = {
    tools: [],
    delegations: [],
    statuses: [],
    events: [],
    flushes: [],
    outputs: [],
    phases: [],
    turnCalls: [],
    focused: [],
    live: 0,
    deps: undefined as unknown as PendingToolsDeps,
  };
  rec.deps = {
    transcript: {
      toolCall: (name, args) => {
        rec.tools.push([name, args]);
        return toolBubble(name, args);
      },
    },
    subAgents: {
      add: (args) => {
        rec.delegations.push(args);
        return subAgentBubble(args);
      },
      setStatus: (el, status) => rec.statuses.push([el, status]),
      onEvent: (el, event) => rec.events.push([el, event]),
      flush: (scope) => rec.flushes.push(scope),
    },
    toolOutput: {
      renderToolOutput: (out, text) => rec.outputs.push([out, text]),
    },
    turn: {
      flush: () => rec.turnCalls.push("flush"),
      setPhase: (name) => {
        rec.turnCalls.push("setPhase");
        rec.phases.push(name);
      },
      clearThinking: () => rec.turnCalls.push("clearThinking"),
      clearAnswer: () => rec.turnCalls.push("clearAnswer"),
    },
    focus: {
      on: (el) => rec.focused.push(el),
      onLive: () => (rec.live += 1),
    },
  };
  return rec;
}

/** The projection of a run in flight, with only what the test needs. */
function projection(over: Partial<SessionLiveProjection>): SessionLiveProjection {
  return { thinking: "", answer: "", textAfterTools: false, toolCalls: [], subAgents: {}, ...over };
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("a tool call while the run is live", () => {
  it("open() builds the bubble, registers it, and hands it to Focus and the bar", () => {
    const rec = setup();
    const pending = createPendingTools(rec.deps);
    pending.open({ id: "t1", name: "Read", arguments: { path: "a.ts" } });
    expect(rec.tools).toEqual([["Read", { path: "a.ts" }]]);
    expect(rec.delegations).toEqual([]);
    const el = [...pending.values()][0];
    expect(el.dataset.toolCallId).toBe("t1");
    expect(el.classList.contains("tool-call-pending")).toBe(true);
    expect(rec.focused).toEqual([el]);
    // The phase is the tool's name, and the previous answer segment is closed for good.
    expect(rec.phases).toEqual(["Read"]);
    expect(rec.turnCalls).toEqual(["flush", "setPhase", "clearThinking", "clearAnswer"]);
  });

  it("a Delegate is a SUB-AGENT bubble, never a tool line", () => {
    const rec = setup();
    const pending = createPendingTools(rec.deps);
    pending.open({ id: "d1", name: "Delegate", arguments: { goal: "look" } });
    expect(rec.tools).toEqual([]);
    expect(rec.delegations).toEqual([{ goal: "look" }]);
    expect([...pending.values()][0].dataset.toolCallId).toBe("d1");
  });

  it("started() flips the bubble it names to running, and an unknown id is ignored", () => {
    const rec = setup();
    const pending = createPendingTools(rec.deps);
    pending.open({ id: "d1", name: "Delegate", arguments: {} });
    pending.started("d1");
    pending.started("nope");
    expect(rec.statuses.map(([el, status]) => [el.dataset.toolCallId, status])).toEqual([["d1", "running"]]);
  });

  it("event() streams into the bubble it names, and an unknown id is dropped", () => {
    const rec = setup();
    const pending = createPendingTools(rec.deps);
    pending.open({ id: "d1", name: "Delegate", arguments: {} });
    const ev: SubAgentStreamEvent = { type: "text_delta", content: "hi" };
    pending.event("d1", ev);
    pending.event("nope", ev);
    expect(rec.events).toHaveLength(1);
    expect(rec.events[0][0].dataset.toolCallId).toBe("d1");
    expect(rec.events[0][1]).toBe(ev);
  });
});

describe("a tool result", () => {
  it("paints the output, drops the call and hands the bar to the next tool still running", () => {
    const rec = setup();
    const pending = createPendingTools(rec.deps);
    pending.open({ id: "t1", name: "Read", arguments: {} });
    pending.open({ id: "t2", name: "Bash", arguments: {} });
    const [first, second] = [...pending.values()];
    pending.result({ toolCallId: "t1", output: "hello", isError: true });
    expect(rec.outputs).toEqual([[first.querySelector(".tool-result"), "hello"]]);
    // An ordinary tool never touches the sub-agent surface: no status, no nested flush.
    expect(rec.statuses).toEqual([]);
    expect(rec.flushes).toEqual([]);
    const out = first.querySelector(".tool-result") as HTMLElement;
    expect(out.classList.contains("tool-result-error")).toBe(true);
    expect(first.classList.contains("tool-call-pending")).toBe(false);
    // The other call is still in flight: the bar names IT.
    expect(rec.phases.at(-1)).toBe("Bash");
    expect([...pending.values()]).toEqual([second]);
  });

  it("the LAST result takes the name off the bar", () => {
    const rec = setup();
    const pending = createPendingTools(rec.deps);
    pending.open({ id: "t1", name: "Read", arguments: {} });
    pending.result({ toolCallId: "t1", output: "ok" });
    expect(rec.phases.at(-1)).toBe(undefined);
    expect([...pending.values()]).toEqual([]);
    const out = document.querySelector(".tool-result") as HTMLElement;
    expect(out.classList.contains("tool-result-error")).toBe(false);
  });

  it("an id with no bubble paints nothing and still clears the phase", () => {
    const rec = setup();
    const pending = createPendingTools(rec.deps);
    pending.result({ toolCallId: "ghost", output: "x" });
    expect(rec.outputs).toEqual([]);
    expect(rec.phases).toEqual([undefined]);
  });

  it("a bubble that lost its Output section is not painted", () => {
    const rec = setup();
    const pending = createPendingTools(rec.deps);
    pending.open({ id: "t1", name: "Read", arguments: {} });
    const el = [...pending.values()][0];
    el.querySelector(".tool-result")?.remove();
    pending.result({ toolCallId: "t1", output: "ok" });
    expect(rec.outputs).toEqual([]);
    expect(el.classList.contains("tool-call-pending")).toBe(false);
  });

  it("a sub-agent's report is Markdown and its status follows the output", () => {
    const rec = setup();
    const pending = createPendingTools(rec.deps);
    pending.open({ id: "d1", name: "Delegate", arguments: {} });
    const el = [...pending.values()][0];
    pending.result({ toolCallId: "d1", output: "**all done**" });
    expect(rec.outputs).toEqual([]);
    expect(el.querySelector(".tool-result")?.innerHTML).toContain("<strong>all done</strong>");
    expect(rec.flushes).toEqual([el]);
    expect(rec.statuses.map(([, s]) => s)).toEqual(["done"]);

    pending.open({ id: "d2", name: "Delegate", arguments: {} });
    pending.result({ toolCallId: "d2", output: "stopped: aborted by the user", isError: true });
    pending.open({ id: "d3", name: "Delegate", arguments: {} });
    pending.result({ toolCallId: "d3", output: "boom", isError: true });
    expect(rec.statuses.map(([, s]) => s)).toEqual(["done", "aborted", "failed"]);
    expect(rec.flushes).toHaveLength(3);
  });

  it("the output is capped before it reaches either renderer", () => {
    const rec = setup();
    const pending = createPendingTools(rec.deps);
    const capped = "x".repeat(12000);
    const long = `${capped}TAIL`;
    pending.open({ id: "t1", name: "Read", arguments: {} });
    pending.result({ toolCallId: "t1", output: long });
    expect(rec.outputs[0][1]).toBe(capped);
    pending.open({ id: "d1", name: "Delegate", arguments: {} });
    const el = [...pending.values()][0];
    pending.result({ toolCallId: "d1", output: long });
    const report = (el.querySelector(".tool-result") as HTMLElement).textContent ?? "";
    expect(report).not.toContain("TAIL");
    expect(report).toContain("xxxx");
  });

  it("clear() drops the bookkeeping of the turn being torn down", () => {
    const rec = setup();
    const pending = createPendingTools(rec.deps);
    pending.open({ id: "t1", name: "Read", arguments: {} });
    pending.clear();
    expect([...pending.values()]).toEqual([]);
    pending.result({ toolCallId: "t1", output: "late" });
    expect(rec.outputs).toEqual([]);
  });
});

describe("replaying the projection of a run in flight", () => {
  it("nothing to replay: no bubble, and no Focus either when there is no run", () => {
    const rec = setup();
    const pending = createPendingTools(rec.deps);
    pending.replay(undefined);
    expect(rec.tools).toEqual([]);
    expect(rec.phases).toEqual([]);
    expect(rec.live).toBe(0);
    // An empty projection is still a run that continues: the section re-opens, no bubble appears.
    pending.replay(projection({}));
    expect(rec.tools).toEqual([]);
    expect(rec.phases).toEqual([]);
    expect(rec.live).toBe(1);
  });

  it("a finished call is painted, an in-flight one stays REGISTERED for the events to come", () => {
    const rec = setup();
    const pending = createPendingTools(rec.deps);
    pending.replay(
      projection({
        toolCalls: [
          { id: "t1", name: "Read", args: { path: "a.ts" }, done: true, isError: false, output: "content" },
          { id: "t2", name: "Bash", args: { cmd: "ls" }, done: false, isError: false },
        ],
      }),
    );
    const [done, live] = [...pending.values()];
    expect(done.dataset.toolCallId).toBe("t1");
    expect(done.dataset.tool).toBe("Read");
    expect(done.classList.contains("tool-call-pending")).toBe(false);
    expect(rec.outputs).toEqual([[done.querySelector(".tool-result"), "content"]]);
    expect(live.dataset.toolCallId).toBe("t2");
    expect(live.classList.contains("tool-call-pending")).toBe(true);
    // The bar names the call that is still running.
    expect(rec.phases).toEqual(["Bash"]);
    // And a live event for it lands on its bubble.
    pending.event("t2", { type: "text_delta", content: "x" });
    expect(rec.events[0][0]).toBe(live);
  });

  it("a replayed error marks the Output box, and the output is capped", () => {
    const rec = setup();
    const pending = createPendingTools(rec.deps);
    const long = "x".repeat(13000);
    pending.replay(
      projection({
        toolCalls: [{ id: "t1", name: "Read", args: {}, done: true, isError: true, output: long }],
      }),
    );
    const el = [...pending.values()][0];
    const out = el.querySelector(".tool-result") as HTMLElement;
    expect(out.classList.contains("tool-result-error")).toBe(true);
    expect(rec.outputs[0][1]).toHaveLength(12000);
  });

  it("a replayed sub-agent report is capped too", () => {
    const rec = setup();
    const pending = createPendingTools(rec.deps);
    const long = `${"x".repeat(12000)}TAIL`;
    pending.replay(
      projection({
        toolCalls: [{ id: "d1", name: "Delegate", args: {}, done: true, isError: false, output: long }],
      }),
    );
    const report = ([...pending.values()][0].querySelector(".tool-result") as HTMLElement).textContent ?? "";
    expect(report).not.toContain("TAIL");
    expect(report).toContain("xxxx");
  });

  it("a done call whose output never arrived paints an empty one", () => {
    const rec = setup();
    const pending = createPendingTools(rec.deps);
    pending.replay(projection({ toolCalls: [{ id: "t1", name: "Read", args: {}, done: true, isError: false }] }));
    const el = [...pending.values()][0];
    expect(rec.outputs).toEqual([[el.querySelector(".tool-result"), ""]]);
  });

  it("a replayed bubble that lost its Output section is not painted", () => {
    const rec = setup();
    rec.deps.transcript.toolCall = () => {
      const el = document.createElement("div");
      el.className = "msg tool";
      document.body.appendChild(el);
      return el;
    };
    const pending = createPendingTools(rec.deps);
    pending.replay(
      projection({ toolCalls: [{ id: "t1", name: "Read", args: {}, done: true, isError: true, output: "x" }] }),
    );
    expect(rec.outputs).toEqual([]);
    expect([...pending.values()][0].classList.contains("tool-call-pending")).toBe(false);
  });

  it("a projection with no tool list at all replays nothing", () => {
    const rec = setup();
    const pending = createPendingTools(rec.deps);
    pending.replay({ ...projection({}), toolCalls: undefined } as unknown as SessionLiveProjection);
    expect(rec.tools).toEqual([]);
    expect(rec.phases).toEqual([]);
    expect(rec.live).toBe(1);
  });

  it("a replayed sub-agent reads its terminal status off the report", () => {
    const rec = setup();
    const pending = createPendingTools(rec.deps);
    pending.replay(
      projection({
        toolCalls: [
          { id: "d1", name: "Delegate", args: {}, done: true, isError: false, output: "**report**" },
          { id: "d2", name: "Delegate", args: {}, done: true, isError: true, output: "failed: boom" },
          { id: "d3", name: "Delegate", args: {}, done: true, isError: false, output: "interrupted by the user" },
        ],
      }),
    );
    const els = [...pending.values()];
    expect(rec.delegations).toHaveLength(3);
    expect(els[0].querySelector(".tool-result")?.innerHTML).toContain("<strong>report</strong>");
    expect(rec.statuses.map(([, s]) => s)).toEqual(["done", "failed", "aborted"]);
    expect(rec.outputs).toEqual([]);
  });

  it("an abort already asked for outlives the rebuild, in a bubble with or without a button", () => {
    const rec = setup();
    const pending = createPendingTools(rec.deps);
    pending.replay(
      projection({
        toolCalls: [{ id: "d1", name: "Delegate", args: {}, done: false, isError: false, abortRequested: true }],
      }),
    );
    // The bubble the fake builder handed us carries no abort button: the flag is all there is to set.
    const bare = [...pending.values()][0];
    expect(bare.dataset.aborting).toBe("1");
    expect(bare.querySelector(".subagent-abort")).toBeNull();
    // And a finished call is not flagged as aborting even if the request had been made.
    pending.replay(
      projection({
        toolCalls: [{ id: "d2", name: "Delegate", args: {}, done: true, isError: false, abortRequested: true }],
      }),
    );
    const done = [...pending.values()][1];
    expect(done.dataset.aborting).toBeUndefined();
  });

  it("an abort already asked for disables the button the bubble carries", () => {
    const rec = setup();
    const pending = createPendingTools(rec.deps);
    // The sub-agent builder the module is given must hand us a bubble with a button.
    const build = rec.deps.subAgents.add;
    rec.deps.subAgents.add = (args) => {
      const el = build(args);
      const btn = document.createElement("button");
      btn.className = "subagent-abort";
      el.appendChild(btn);
      return el;
    };
    pending.replay(
      projection({
        toolCalls: [{ id: "d1", name: "Delegate", args: {}, done: false, isError: false, abortRequested: true }],
      }),
    );
    const btn = [...pending.values()][0].querySelector(".subagent-abort") as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.classList.contains("pending")).toBe(true);
    expect(rec.delegations).toEqual([{}]);
  });

  it("the nested logs are re-run through the live handler, flushed and settled", () => {
    const rec = setup();
    const pending = createPendingTools(rec.deps);
    const events: SubAgentEvent[] = [{ type: "text_delta", content: "a" }, { type: "done" }];
    pending.replay(
      projection({
        toolCalls: [{ id: "d1", name: "Delegate", args: {}, done: false, isError: false }],
        subAgents: { d1: { status: "done", events } },
      }),
    );
    const el = [...pending.values()][0];
    expect(rec.events.map(([node, ev]) => [node, ev])).toEqual([
      [el, events[0]],
      [el, events[1]],
    ]);
    expect(rec.flushes).toEqual([el]);
    expect(rec.statuses).toEqual([[el, "done"]]);
  });

  it("a nested log whose parent bubble is gone is skipped", () => {
    const rec = setup();
    const pending = createPendingTools(rec.deps);
    pending.replay(
      projection({
        subAgents: { ghost: { status: "running", events: [{ type: "done" }] } },
      }),
    );
    expect(rec.events).toEqual([]);
    expect(rec.flushes).toEqual([]);
    expect(rec.statuses).toEqual([]);
    expect(rec.live).toBe(1);
  });

  it("a rebuild is not an activation, but the run's own section re-opens", () => {
    const rec = setup();
    const pending = createPendingTools(rec.deps);
    pending.replay(projection({}));
    expect(rec.focused).toEqual([]);
    expect(rec.live).toBe(1);
  });
});
