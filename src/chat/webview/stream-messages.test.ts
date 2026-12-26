// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import { createStreamMessages, type StreamMessagesDeps } from "./stream-messages";
import type { HostHandler } from "./host-router";
import type { PendingViewItem } from "./pending-section";

/** Every collaborator, recorded as the call it received. */
interface Recorder {
  calls: string[];
  handlers: Record<string, HostHandler>;
  /** What the turn says: has the pending set CHANGED since the last time it was asked? */
  setPendingChanged(changed: boolean): void;
  /** The provisional Compacting bubble the turn hands back (null: there was none). */
  setCompaction(el: HTMLDivElement | null): void;
  /** What `endCompaction` handed back, for the assertions that need the node itself. */
  compaction(): HTMLDivElement;
}

/** A bubble the way `bubbles.addMessage` returns one: a div with classes. */
function bubble(classes: string[] = []): HTMLDivElement {
  const el = document.createElement("div");
  el.className = "msg";
  for (const c of classes) el.classList.add(c);
  return el;
}

function setup(overrides: Partial<StreamMessagesDeps> = {}): Recorder {
  const calls: string[] = [];
  const compaction = bubble(["compact"]);
  let compacting: HTMLDivElement | null = compaction;
  const answer = bubble(["msg", "assistant"]);
  let changed = false;

  const base = {
    turn: {
      answer: () => answer,
      thinking: vi.fn(),
      text: (chunk: string) => calls.push("text:" + chunk),
      thinkingDelta: (chunk: string) => calls.push("thinkingDelta:" + chunk),
      flush: () => calls.push("flush"),
      clearAnswer: () => calls.push("clearAnswer"),
      finish: () => calls.push("finish"),
      reset: () => calls.push("reset"),
      abort: () => calls.push("abort"),
      terminal: () => calls.push("terminal"),
      hideWorking: () => calls.push("hideWorking"),
      ensureCompaction: () => calls.push("ensureCompaction"),
      endCompaction: () => {
        calls.push("endCompaction");
        return compacting;
      },
      takeOptimistic: vi.fn(() => null),
      pendingChanged: (ids: string) => {
        calls.push("pendingChanged:" + ids);
        return changed;
      },
    } as unknown as StreamMessagesDeps["turn"],
    pendingTools: {
      open: (m: { id: string }) => calls.push("open:" + m.id),
      started: (id: string) => calls.push("started:" + id),
      event: (id: string, event: unknown) => calls.push("event:" + id + ":" + JSON.stringify(event)),
      result: (m: { toolCallId: string }) => calls.push("result:" + m.toolCallId),
    } as unknown as StreamMessagesDeps["pendingTools"],
    transcript: {
      thinking: (title: string, sub: string, el: HTMLElement) => calls.push(`thinking:${title}|${sub}|${el.className}`),
    },
    bubbles: {
      addMessage: vi.fn((role: string, content: string, attachments?: unknown, images?: unknown) => {
        calls.push(`add:${role}:${content}:${attachments ? "att" : "-"}:${images ? "img" : "-"}`);
        return bubble(["msg", role]);
      }),
      addHarnessMessage: (content: string) => {
        calls.push("harness:" + content);
        return bubble(["harness"]);
      },
      addCompactedHint: () => calls.push("compactedHint"),
      addSwitchToBuildBanner: (reason: string) => calls.push("banner:" + reason),
      appendTurnBadge: (meta: unknown) => calls.push("badge:" + JSON.stringify(meta)),
    },
    follow: { syncLedger: () => calls.push("syncLedger") },
    pending: {
      render: (items: PendingViewItem[]) => calls.push("pending:" + items.map((i) => `${i.id}:${i.mode}`).join(",")),
    },
    policy: {
      applyRunPolicy: (source: unknown, opts: unknown) =>
        calls.push("runPolicy:" + JSON.stringify(source) + ":" + JSON.stringify(opts)),
    },
    ui: {
      endTurn: () => calls.push("endTurn"),
      focusPrompt: () => calls.push("focusPrompt"),
      goLive: () => calls.push("goLive"),
    },
  };

  // An override names ONE collaborator's behaviour, not the whole dependency: the rest of the
  // recorder keeps recording.
  const deps = {} as Record<keyof StreamMessagesDeps, unknown>;
  for (const key of Object.keys(base) as (keyof typeof base)[]) {
    deps[key] = { ...base[key], ...((overrides[key] as object) ?? {}) };
  }

  const { handlers } = createStreamMessages(deps as unknown as StreamMessagesDeps);
  return {
    calls,
    handlers,
    setPendingChanged: (next) => {
      changed = next;
    },
    setCompaction: (el) => {
      compacting = el;
    },
    compaction: () => compaction,
  };
}

let rec: Recorder;
beforeEach(() => {
  rec = setup();
});

describe("the stream itself", () => {
  it("hands a non-empty text chunk to the turn, and DROPS an empty one", () => {
    rec.handlers.textDelta({ content: "hello" });
    rec.handlers.textDelta({ content: "" });
    rec.handlers.textDelta({});
    expect(rec.calls).toEqual(["text:hello"]);
  });

  it("hands a non-empty thinking chunk to the turn, and DROPS an empty one", () => {
    rec.handlers.thinkingDelta({ content: "hmm" });
    rec.handlers.thinkingDelta({ content: "" });
    rec.handlers.thinkingDelta({});
    expect(rec.calls).toEqual(["thinkingDelta:hmm"]);
  });

  it("appends the turn's metrics badge, closing nothing", () => {
    rec.handlers.turnMeta({ meta: { tokens: 12 } });
    expect(rec.calls).toEqual(['badge:{"tokens":12}']);
  });
});

describe("the calls in flight", () => {
  it("opens a bubble for a tool call, and starts a sub-agent's", () => {
    rec.handlers.toolCall({ id: "t1", name: "read", arguments: {} });
    rec.handlers.subagentStart({ toolCallId: "t1" });
    expect(rec.calls).toEqual(["open:t1", "started:t1"]);
  });

  it("streams a sub-agent's nested event under ITS tool call id", () => {
    rec.handlers.subagentEvent({ toolCallId: "t1", event: { kind: "text", text: "hey" } });
    expect(rec.calls).toEqual(['event:t1:{"kind":"text","text":"hey"}']);
  });

  it("closes the bubble its result names", () => {
    rec.handlers.toolResult({ toolCallId: "t1", output: "ok" });
    expect(rec.calls).toEqual(["result:t1"]);
  });
});

describe("the notices a run carries", () => {
  it("shows the Compacting bubble and takes it back when the compaction SUCCEEDED", () => {
    rec.handlers.compactStart({});
    rec.handlers.compactDone({ ok: true });
    expect(rec.calls).toEqual([
      "ensureCompaction",
      "endCompaction",
      "thinking:🧹 Conversation compacted.|The summary now opens the context window.|msg compact",
      "compactedHint",
    ]);
  });

  it("REMOVES the provisional bubble when the compaction failed, and leaves no hint", () => {
    const removed: string[] = [];
    rec.compaction().remove = () => removed.push("removed");
    rec.handlers.compactDone({ ok: false });
    expect(removed).toEqual(["removed"]);
    expect(rec.calls).toEqual(["endCompaction"]);
  });

  it("does nothing about the bubble when there was none (a compaction the rebuild wiped)", () => {
    rec.setCompaction(null);
    rec.handlers.compactDone({ ok: true });
    expect(rec.calls).toEqual(["endCompaction", "compactedHint"]);
  });

  it("shows the switch-to-Build banner, blocked only when the host says blocked", () => {
    rec.handlers.previewReady({ reason: "preview" });
    rec.handlers.previewReady({ reason: "blocked" });
    rec.handlers.previewReady({});
    expect(rec.calls).toEqual(["banner:preview", "banner:blocked", "banner:preview"]);
  });

  it("repaints the pills from the policies the RUN is enforcing", () => {
    rec.handlers.runPolicy({ mode: "agent", parallel: false });
    expect(rec.calls).toEqual(['runPolicy:{"streaming":true,"runMode":"agent","runParallel":false}:undefined']);
  });

  it("settles the segment and writes the loop guard's amber notice", () => {
    const el = bubble();
    const r = setup({
      bubbles: {
        addMessage: (role: string, content: string) => {
          r.calls.push(`add:${role}:${content}`);
          return el;
        },
      } as unknown as StreamMessagesDeps["bubbles"],
    });
    r.handlers.loopIntervention({ loopType: "repeat", message: "stopped a loop" });
    expect(r.calls).toEqual(["flush", "clearAnswer", "add:assistant:🔁 **Loop guard** [repeat] — stopped a loop"]);
    expect(el.classList.contains("loop")).toBe(true);
  });

  it("writes the corrective harness nudge as a live bubble, tolerating no content", () => {
    rec.handlers.harnessNudge({ content: "do it differently" });
    rec.handlers.harnessNudge({});
    expect(rec.calls).toEqual([
      "flush",
      "clearAnswer",
      "harness:do it differently",
      "flush",
      "clearAnswer",
      "harness:",
    ]);
  });
});

describe("the user's own words, delivered by the host", () => {
  it("appends the queued message with its attachments and images, tolerating no content", () => {
    rec.handlers.userMessage({ content: "typed ahead", attachments: [{}], images: ["data:1"] });
    rec.handlers.userMessage({});
    expect(rec.calls).toEqual(["add:user:typed ahead:att:img", "add:user::-:-"]);
  });

  it("marks a delivered STEER as such — the same bubble, one class more", () => {
    const el = bubble();
    const r = setup({
      bubbles: {
        addMessage: (role: string, content: string) => {
          r.calls.push(`add:${role}:${content}`);
          return el;
        },
      } as unknown as StreamMessagesDeps["bubbles"],
    });
    r.handlers.steerApplied({ content: "actually, this" });
    r.handlers.steerApplied({});
    expect(r.calls).toEqual(["add:user:actually, this", "add:user:"]);
    expect(el.classList.contains("steer-msg")).toBe(true);
  });
});

describe("the pending footer", () => {
  it("renders the items and returns to the live edge when the list CHANGED", () => {
    rec.setPendingChanged(true);
    rec.handlers.pending({ items: [{ id: "a", mode: "queue" }] });
    expect(rec.calls).toEqual(["pending:a:queue", "pendingChanged:a:queue", "goLive"]);
  });

  it("names the whole set in ONE key, id and mode per item, in order", () => {
    // The turn remembers that key and answers whether anything moved: two lists that differ only
    // in a mode or an order are two different footers, and the separator keeps `a:1|b:2` apart
    // from `a:1:b:2`.
    rec.setPendingChanged(false);
    rec.handlers.pending({
      items: [
        { id: "a", mode: "queue" },
        { id: "b", mode: "steer" },
      ],
    });
    expect(rec.calls).toEqual(["pending:a:queue,b:steer", "pendingChanged:a:queue|b:steer"]);
  });

  it("primes the baseline WITHOUT moving the reader on the first list", () => {
    // On reload the host re-pushes the list: following it there would fight the restored reading
    // position, so the panel moves only when the turn says the set really CHANGED.
    rec.handlers.pending({ items: [{ id: "a", mode: "steer" }] });
    expect(rec.calls).toEqual(["pending:a:steer", "pendingChanged:a:steer"]);
  });

  it("renders an empty list when the message carries none (and asks about an empty key)", () => {
    rec.setPendingChanged(true);
    rec.handlers.pending({});
    expect(rec.calls).toEqual(["pending:", "pendingChanged:", "goLive"]);
  });
});

describe("the four ways a turn ends", () => {
  it("closes the turn on `done` and puts the caret back", () => {
    rec.handlers.done({});
    expect(rec.calls).toEqual(["flush", "finish", "endTurn", "focusPrompt"]);
  });

  it("keeps the partial output on an interrupt, writes the STOP line, then closes", () => {
    const el = bubble();
    const r = setup({
      bubbles: {
        addMessage: (role: string, content: string) => {
          r.calls.push(`add:${role}:${content}`);
          return el;
        },
      } as unknown as StreamMessagesDeps["bubbles"],
    });
    r.handlers.interrupted({});
    expect(r.calls).toEqual(["flush", "abort", "add:assistant:❌ ⏹ Processing interrupted.", "endTurn", "focusPrompt"]);
    expect(el.classList.contains("error")).toBe(true);
  });

  it("takes the optimistic bubble back on a refused SEND and closes the run", () => {
    const taken = bubble(["msg", "user"]);
    const removed: string[] = [];
    taken.remove = () => removed.push("removed");
    const r = setup({
      turn: {
        takeOptimistic: () => taken,
      } as unknown as StreamMessagesDeps["turn"],
      bubbles: {
        addMessage: (role: string, content: string) => {
          r.calls.push(`add:${role}:${content}`);
          return bubble();
        },
      } as unknown as StreamMessagesDeps["bubbles"],
    });
    r.handlers.denied({ action: "send", reason: "too long" });
    expect(removed).toEqual(["removed"]);
    expect(r.calls).toEqual(["reset", "syncLedger", "terminal", "add:assistant:❌ too long", "endTurn", "focusPrompt"]);
  });

  it("leaves a live run ALONE when the refusal was not a send", () => {
    // A mode the host will not store: the prompt in flight is not the thing that was refused.
    const r = setup({
      turn: { takeOptimistic: () => bubble() } as unknown as StreamMessagesDeps["turn"],
      bubbles: {
        addMessage: (role: string, content: string) => {
          r.calls.push(`add:${role}:${content}`);
          return bubble();
        },
      } as unknown as StreamMessagesDeps["bubbles"],
    });
    r.handlers.denied({ action: "setMode", reason: "not trusted" });
    expect(r.calls).toEqual(["add:assistant:❌ not trusted", "focusPrompt"]);
  });

  it("says the default reason when the refusal names none, and closes no run it never touched", () => {
    const r = setup({
      bubbles: {
        addMessage: (role: string, content: string) => {
          r.calls.push(`add:${role}:${content}`);
          return bubble();
        },
      } as unknown as StreamMessagesDeps["bubbles"],
    });
    r.handlers.denied({ action: "send" });
    expect(r.calls).toEqual(["add:assistant:❌ The action was refused.", "focusPrompt"]);
  });

  it("replaces the ANSWER bubble with the escaped error when there is one", () => {
    const answer = bubble(["msg", "assistant"]);
    const r = setup({
      turn: {
        answer: () => answer,
      } as unknown as StreamMessagesDeps["turn"],
    });
    r.handlers.error({ error: "<b>boom</b>" });
    expect(r.calls).toEqual(["flush", "hideWorking", "endTurn", "reset", "terminal", "focusPrompt"]);
    expect(answer.classList.contains("error")).toBe(true);
    expect(answer.innerHTML).toBe("<strong>&lt;b&gt;boom&lt;/b&gt;</strong>");
  });

  it("surfaces the error as a bubble when no answer was open, with a fallback word", () => {
    const els: HTMLDivElement[] = [];
    const r = setup({
      turn: { answer: () => null } as unknown as StreamMessagesDeps["turn"],
      bubbles: {
        addMessage: (role: string, content: string) => {
          r.calls.push(`add:${role}:${content}`);
          const el = bubble();
          els.push(el);
          return el;
        },
      } as unknown as StreamMessagesDeps["bubbles"],
    });
    r.handlers.error({ error: "kaboom" });
    r.handlers.error({});
    expect(r.calls).toEqual([
      "flush",
      "hideWorking",
      "add:assistant:❌ kaboom",
      "endTurn",
      "reset",
      "terminal",
      "focusPrompt",
      "flush",
      "hideWorking",
      "add:assistant:❌ error",
      "endTurn",
      "reset",
      "terminal",
      "focusPrompt",
    ]);
    expect(els.every((el) => el.classList.contains("error"))).toBe(true);
  });
});
