import { describe, expect, it, vi } from "vitest";
import type { AttachmentContext } from "./attachment-service";
import type { AttachmentInfo } from "./attachment-types";
import { PendingInputQueue } from "./pending-input-queue";
import type { SessionRuntime } from "./session-registry";

/** A fake runtime: the queue only touches `sessionId` + `agent`. */
function fakeRt(id = "s1"): {
  rt: SessionRuntime;
  agent: { streaming: boolean; steer: ReturnType<typeof vi.fn>; cancelSteer: ReturnType<typeof vi.fn> };
  setCompacting: (v: boolean) => void;
} {
  const agent = { streaming: true, steer: vi.fn(), cancelSteer: vi.fn() };
  let compacting = false;
  // The engine owns the ONE busy predicate (streaming OR sending OR compacting), and the queue
  // asks IT — not `agent.streaming` — whether a send may start.
  const engine = {
    get working() {
      return agent.streaming || compacting;
    },
  };
  const rt = { sessionId: id, agent, engine, history: {} } as unknown as SessionRuntime;
  return {
    rt,
    agent,
    setCompacting: (v: boolean) => {
      compacting = v;
    },
  };
}

type ContextBuilder = (files: AttachmentInfo[]) => Promise<AttachmentContext>;

function makeQueue(buildContext: ContextBuilder = vi.fn(async () => ({ text: "", images: [], parts: [] }))) {
  const posted: { sessionId: string; items: { id: string }[] }[] = [];
  const queue = new PendingInputQueue({
    buildContext,
    post: (sessionId, items) => posted.push({ sessionId, items: items.map((i) => ({ id: i.id })) }),
  });
  return { queue, posted, buildContext };
}

describe("PendingInputQueue", () => {
  it("queues a message and posts the list", () => {
    const { queue, posted } = makeQueue();
    const { rt } = fakeRt();

    queue.enqueue(rt, { mode: "queue", id: "q1", text: "later" });

    expect(queue.items("s1").map((p) => p.id)).toEqual(["q1"]);
    expect(posted.at(-1)).toEqual({ sessionId: "s1", items: [{ id: "q1" }] });
  });

  it("keeps each steer as its OWN item and hands it to the agent", async () => {
    const { queue } = makeQueue();
    const { rt, agent } = fakeRt();

    queue.enqueue(rt, { mode: "steer", id: "sA", text: "one" });
    queue.enqueue(rt, { mode: "steer", id: "sB", text: "two" });

    await vi.waitFor(() => expect(agent.steer).toHaveBeenCalledTimes(2));
    expect(queue.items("s1").map((p) => p.id)).toEqual(["sA", "sB"]);
    expect(agent.steer).toHaveBeenNthCalledWith(1, "sA", "one", expect.objectContaining({}));
    expect(agent.steer).toHaveBeenNthCalledWith(2, "sB", "two", expect.objectContaining({}));
  });

  it("ignores an empty message (no text, no attachments)", () => {
    const { queue } = makeQueue();
    const { rt } = fakeRt();
    queue.enqueue(rt, { mode: "queue", text: "   " });
    expect(queue.items("s1")).toEqual([]);
  });

  it("cancel drops a queued item without touching the agent", () => {
    const { queue } = makeQueue();
    const { rt, agent } = fakeRt();
    queue.enqueue(rt, { mode: "queue", id: "q1", text: "later" });

    queue.cancel(rt, "q1");

    expect(queue.items("s1")).toEqual([]);
    expect(agent.cancelSteer).not.toHaveBeenCalled();
  });

  it("cancel drops a steer and cancels it on the agent", async () => {
    const { queue } = makeQueue();
    const { rt, agent } = fakeRt();
    queue.enqueue(rt, { mode: "steer", id: "sA", text: "x" });
    await vi.waitFor(() => expect(agent.steer).toHaveBeenCalled());

    queue.cancel(rt, "sA");

    expect(queue.items("s1")).toEqual([]);
    expect(agent.cancelSteer).toHaveBeenCalledWith("sA");
  });

  it("clear cancels every steer and empties the list", async () => {
    const { queue } = makeQueue();
    const { rt, agent } = fakeRt();
    queue.enqueue(rt, { mode: "steer", id: "sA", text: "x" });
    queue.enqueue(rt, { mode: "queue", id: "q1", text: "y" });
    await vi.waitFor(() => expect(agent.steer).toHaveBeenCalled());

    queue.clear(rt);

    expect(queue.items("s1")).toEqual([]);
    expect(agent.cancelSteer).toHaveBeenCalledWith("sA");
  });

  it("onSteerApplied removes the consumed ids", () => {
    const { queue } = makeQueue();
    const { rt } = fakeRt();
    queue.enqueue(rt, { mode: "steer", id: "sA", text: "x" });
    queue.enqueue(rt, { mode: "steer", id: "sB", text: "y" });

    queue.onSteerApplied("s1", ["sA"]);

    expect(queue.items("s1").map((p) => p.id)).toEqual(["sB"]);
  });

  it("drain runs queued messages FIFO via the dispatch callback", async () => {
    const { queue } = makeQueue();
    const { rt, agent } = fakeRt();
    const calls: string[] = [];
    queue.enqueue(rt, { mode: "queue", id: "q1", text: "one" });
    queue.enqueue(rt, { mode: "queue", id: "q2", text: "two" });
    agent.streaming = false;

    await queue.drain(rt, async (item) => {
      calls.push(item.text);
      return true;
    });

    expect(calls).toEqual(["one", "two"]);
    expect(queue.items("s1")).toEqual([]);
  });

  it("drain runs orphan steers BEFORE queued messages (grouped order)", async () => {
    const { queue } = makeQueue();
    const { rt, agent } = fakeRt();
    const calls: string[] = [];
    queue.enqueue(rt, { mode: "queue", id: "q1", text: "queue-one" });
    queue.enqueue(rt, { mode: "steer", id: "s1", text: "steer-one" });
    queue.enqueue(rt, { mode: "queue", id: "q2", text: "queue-two" });
    agent.streaming = false;

    await queue.drain(rt, async (item) => {
      calls.push(item.text);
      return true;
    });

    expect(calls).toEqual(["steer-one", "queue-one", "queue-two"]);
  });

  it("returnSteers takes the steers back without dispatching, and leaves the QUEUE parked", async () => {
    // The hand-back exists for a run that ended by POLICY (the dry run was ready): the steers were
    // corrections for a turn boundary that will never come, and `drain` would send them FIRST as a
    // brand-new Analyze run right under the "switch to Build" prompt. The queued messages stay:
    // they were meant for "after", and "after" is now after the switch.
    const { queue, posted } = makeQueue();
    const { rt, agent } = fakeRt();
    queue.enqueue(rt, { mode: "queue", id: "q1", text: "later" });
    queue.enqueue(rt, { mode: "steer", id: "s1", text: "actually, use tabs" });
    agent.streaming = false;

    const back = queue.returnSteers(rt);

    expect(back.map((p) => p.text)).toEqual(["actually, use tabs"]);
    // Gone from the list (so nothing can dispatch it), cancelled in the agent too (a steer can be
    // mid-apply at the boundary), and the panel was told: the bubble disappears, the text moves.
    expect(queue.items("s1").map((p) => p.id)).toEqual(["q1"]);
    expect(agent.cancelSteer).toHaveBeenCalledWith("s1");
    expect(posted.at(-1)).toEqual({ sessionId: "s1", items: [{ id: "q1" }] });

    const calls: string[] = [];
    await queue.drain(rt, async (item) => {
      calls.push(item.text);
      return true;
    });
    expect(calls).toEqual(["later"]); // the steer never becomes a send
  });

  it("returnSteers with nothing to hand back is a no-op (no post, no cancel)", () => {
    const { queue, posted } = makeQueue();
    const { rt, agent } = fakeRt();
    queue.enqueue(rt, { mode: "queue", id: "q1", text: "later" });

    expect(queue.returnSteers(rt)).toEqual([]);
    expect(agent.cancelSteer).not.toHaveBeenCalled();
    expect(posted.filter((p) => p.items.length === 1)).toHaveLength(1); // only the enqueue's post
    expect(queue.items("s1").map((p) => p.id)).toEqual(["q1"]);
  });

  it("does not dispatch into a compaction (the history is being rewritten)", async () => {
    const { queue } = makeQueue();
    const { rt, agent, setCompacting } = fakeRt();
    const calls: string[] = [];
    queue.enqueue(rt, { mode: "queue", id: "q1", text: "one" });
    agent.streaming = false; // the run is over…
    setCompacting(true); // …but the post-run summary is still rebuilding the history

    await queue.drain(rt, async (item) => {
      calls.push(item.text);
      return true;
    });
    expect(calls).toEqual([]); // nothing ran under a rewrite in progress
    expect(queue.items("s1")).toHaveLength(1); // and the message is still there

    setCompacting(false);
    await queue.drain(rt, async (item) => {
      calls.push(item.text);
      return true;
    });
    expect(calls).toEqual(["one"]);
  });

  it("a dispatch that says STOP leaves the rest parked — the policy stop has no second run", async () => {
    // The case this exists for: two queued messages, and the first one's run prepared the change
    // and stopped. Dispatching the second would be a fresh Analyze run UNDER the switch prompt,
    // producing previews thrown away by definition. The caller answers "no more"; the queue keeps
    // the rest for after the switch, and the tail drain must not sneak one in either.
    const { queue } = makeQueue();
    const { rt, agent } = fakeRt();
    const calls: string[] = [];
    queue.enqueue(rt, { mode: "queue", id: "q1", text: "one" });
    queue.enqueue(rt, { mode: "queue", id: "q2", text: "two" });
    agent.streaming = false;

    await queue.drain(rt, async (item) => {
      calls.push(item.text);
      // A message that arrives WHILE the last one ran must not be a way back in.
      queue.enqueue(rt, { mode: "queue", id: "q3", text: "three" });
      return false;
    });

    expect(calls).toEqual(["one"]);
    expect(queue.items("s1").map((p) => p.id)).toEqual(["q2", "q3"]);
  });

  it("isDraining is true during a drain and false after", async () => {
    const { queue } = makeQueue();
    const { rt, agent } = fakeRt();
    queue.enqueue(rt, { mode: "queue", id: "q1", text: "one" });
    agent.streaming = false;

    let during = false;
    await queue.drain(rt, async () => {
      during = queue.isDraining("s1");
      return true;
    });

    expect(during).toBe(true);
    expect(queue.isDraining("s1")).toBe(false);
  });

  describe("setMode — converting a pending message between queue and steer", () => {
    it("queue -> steer hands it to the RUNNING loop, exactly like typing a steer", async () => {
      const { queue } = makeQueue();
      const { rt, agent } = fakeRt(); // streaming: a run is in flight
      queue.enqueue(rt, { mode: "queue", id: "q1", text: "wait" });
      expect(agent.steer).not.toHaveBeenCalled();

      queue.setMode(rt, "q1", "steer");

      await vi.waitFor(() => expect(agent.steer).toHaveBeenCalledTimes(1));
      expect(agent.steer).toHaveBeenCalledWith("q1", "wait", expect.objectContaining({}));
      // The badge in the UI follows the mode.
      expect(queue.items("s1").map((p) => p.mode)).toEqual(["steer"]);
    });

    it("steer -> queue WITHDRAWS the draft from the agent (the delicate direction)", async () => {
      // Without this the message the user just "put back in the queue" would still
      // be injected into the running loop as a steer: the button would lie.
      const { queue } = makeQueue();
      const { rt, agent } = fakeRt();
      queue.enqueue(rt, { mode: "steer", id: "s1", text: "steer me" });
      await vi.waitFor(() => expect(agent.steer).toHaveBeenCalledTimes(1));

      queue.setMode(rt, "s1", "queue");

      expect(agent.cancelSteer).toHaveBeenCalledWith("s1");
      expect(queue.items("s1").map((p) => p.mode)).toEqual(["queue"]);
    });

    it("steer -> queue survives an IN-FLIGHT apply (attachment context still building)", async () => {
      // The conversion must also supersede an apply that is mid-await, otherwise
      // the draft is delivered after the user converted it.
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const buildContext = vi.fn(async () => {
        await gate;
        return { text: "attachment text", images: [], parts: [] };
      });
      const { queue } = makeQueue(buildContext);
      const { rt, agent } = fakeRt();
      queue.enqueue(rt, {
        mode: "steer",
        id: "s1",
        text: "see file",
        attachments: [{ name: "a.txt", path: "/tmp/a.txt", size: 2, isImage: false }],
      });

      queue.setMode(rt, "s1", "queue");
      release(); // the context finishes building AFTER the conversion
      await vi.waitFor(() => expect(buildContext).toHaveBeenCalled());
      await Promise.resolve();

      expect(agent.steer).not.toHaveBeenCalled(); // never delivered as a steer
      expect(agent.cancelSteer).toHaveBeenCalledWith("s1");
    });

    it("changes the DRAIN order: a converted steer no longer goes first", async () => {
      const { queue } = makeQueue();
      const { rt, agent } = fakeRt();
      const calls: string[] = [];
      queue.enqueue(rt, { mode: "queue", id: "q1", text: "queued-first" });
      queue.enqueue(rt, { mode: "steer", id: "s1", text: "was-a-steer" });
      queue.setMode(rt, "s1", "queue");
      agent.streaming = false;

      await queue.drain(rt, async (item) => {
        calls.push(item.text);
        return true;
      });

      // Arrival order, no jump: the conversion really changed the destination.
      expect(calls).toEqual(["queued-first", "was-a-steer"]);
    });

    it("queue -> steer while IDLE still moves it ahead of the queued ones", async () => {
      // No run in flight: nothing to inject, but the grouped drain order (steers
      // first) still honours the choice.
      const { queue } = makeQueue();
      const { rt, agent } = fakeRt();
      const calls: string[] = [];
      agent.streaming = false;
      queue.enqueue(rt, { mode: "queue", id: "q1", text: "queued" });
      queue.enqueue(rt, { mode: "queue", id: "q2", text: "promoted" });

      queue.setMode(rt, "q2", "steer");
      await queue.drain(rt, async (item) => {
        calls.push(item.text);
        return true;
      });

      expect(calls).toEqual(["promoted", "queued"]);
    });

    it("queue -> steer while IDLE does not even build the attachment context", () => {
      // No run to inject into: reading the files would be work thrown away.
      const buildContext: ContextBuilder = vi.fn(async () => ({
        text: "ctx",
        images: [],
        parts: [],
      }));
      const { queue } = makeQueue(buildContext);
      const { rt, agent } = fakeRt();
      agent.streaming = false;
      queue.enqueue(rt, {
        mode: "queue",
        id: "q1",
        text: "wait",
        attachments: [{ name: "a.txt", path: "/tmp/a.txt", size: 2, isImage: false }],
      });

      queue.setMode(rt, "q1", "steer");

      expect(buildContext).not.toHaveBeenCalled();
      expect(agent.steer).not.toHaveBeenCalled();
    });

    it("does nothing for an unknown id or for the mode it already has", () => {
      const { queue, posted } = makeQueue();
      const { rt, agent } = fakeRt();
      queue.enqueue(rt, { mode: "queue", id: "q1", text: "one" });
      const postsBefore = posted.length;

      queue.setMode(rt, "nope", "steer");
      queue.setMode(rt, "q1", "queue");

      expect(posted.length).toBe(postsBefore); // no pointless re-render
      expect(queue.items("s1").map((p) => p.mode)).toEqual(["queue"]);
      expect(agent.steer).not.toHaveBeenCalled();
      expect(agent.cancelSteer).not.toHaveBeenCalled();
    });

    it("posts the list on a real conversion, so the badge updates", () => {
      const { queue, posted } = makeQueue();
      const { rt } = fakeRt();
      queue.enqueue(rt, { mode: "queue", id: "q1", text: "one" });

      queue.setMode(rt, "q1", "steer");

      expect(posted.at(-1)).toEqual({ sessionId: "s1", items: [{ id: "q1" }] });
    });

    it("cancel still works on a converted item (and never steers it)", () => {
      const { queue } = makeQueue();
      const { rt, agent } = fakeRt();
      queue.enqueue(rt, { mode: "steer", id: "s1", text: "one" });
      queue.setMode(rt, "s1", "queue");

      queue.cancel(rt, "s1");

      expect(queue.items("s1")).toEqual([]);
      // Called once by the conversion, not twice by the cancel.
      expect(agent.cancelSteer).toHaveBeenCalledTimes(1);
    });
  });

  it("a steer with attachments builds the context and forwards it", async () => {
    const buildContext = vi.fn(async () => ({
      text: 'Attached file "a.txt":\n```\nhi\n```',
      images: [],
      parts: [],
    }));
    const { queue } = makeQueue(buildContext);
    const { rt, agent } = fakeRt();

    queue.enqueue(rt, {
      mode: "steer",
      id: "sA",
      text: "use this",
      attachments: [{ name: "a.txt", path: "/tmp/a.txt", size: 2, isImage: false }],
    });

    await vi.waitFor(() =>
      expect(agent.steer).toHaveBeenCalledWith(
        "sA",
        expect.stringContaining("Attached file"),
        expect.objectContaining({ displayText: "use this" }),
      ),
    );
    expect(buildContext).toHaveBeenCalled();
  });

  it("does NOT deliver a steer whose run ended while the context was building", async () => {
    const { rt, agent } = fakeRt();
    const buildContext = vi.fn(async () => {
      agent.streaming = false; // the run ended mid-build
      return { text: "ctx", images: [], parts: [] };
    });
    const { queue } = makeQueue(buildContext);

    queue.enqueue(rt, {
      mode: "steer",
      id: "sA",
      text: "too late",
      attachments: [{ name: "a.txt", path: "/tmp/a.txt", size: 2, isImage: false }],
    });
    await vi.waitFor(() => expect(buildContext).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));

    expect(agent.steer).not.toHaveBeenCalled();
    expect(queue.items("s1").map((p) => p.id)).toEqual(["sA"]);
  });

  it("items() is empty for an unknown session", () => {
    const { queue } = makeQueue();
    expect(queue.items("nope")).toEqual([]);
  });

  describe("enqueue — what the stored item looks like", () => {
    const att: AttachmentInfo = { name: "a.txt", path: "/tmp/a.txt", size: 2, isImage: false };

    it("keeps an attachment-only message and defaults the missing text to empty", () => {
      // The text field is optional on the wire: a pasted image with no words is still a message.
      const { queue, posted } = makeQueue();
      const { rt } = fakeRt();

      queue.enqueue(rt, { mode: "queue", attachments: [att] });

      expect(queue.items("s1")).toEqual([{ id: "p-1", mode: "queue", text: "", attachments: [att] }]);
      expect(posted.at(-1)).toEqual({ sessionId: "s1", items: [{ id: "p-1" }] });
    });

    it("numbers the fallback ids per queue, with a prefix per mode", () => {
      const { queue } = makeQueue();
      const { rt } = fakeRt();

      queue.enqueue(rt, { mode: "queue", text: "one" });
      queue.enqueue(rt, { mode: "steer", text: "two" });
      queue.enqueue(rt, { mode: "queue", text: "three" });

      expect(queue.items("s1").map((p) => `${p.mode}:${p.id}`)).toEqual(["queue:p-1", "steer:s-2", "queue:p-3"]);
    });

    it("uses the id the view sent, and falls back when it is absent or empty", () => {
      const { queue } = makeQueue();
      const { rt } = fakeRt();

      queue.enqueue(rt, { mode: "queue", id: "q1", text: "a" });
      queue.enqueue(rt, { mode: "queue", id: "", text: "b" });
      queue.enqueue(rt, { mode: "queue", text: "c" });

      // An EMPTY id is not an id: an item keyed by "" could never be cancelled.
      expect(queue.items("s1").map((p) => p.id)).toEqual(["q1", "p-1", "p-2"]);
    });

    it("a steer with no usable id falls back to the s- prefix", () => {
      const { queue } = makeQueue();
      const { rt } = fakeRt();

      queue.enqueue(rt, { mode: "steer", id: "", text: "steer" });

      expect(queue.items("s1").map((p) => p.id)).toEqual(["s-1"]);
    });

    it("a non-string id (a malformed message) falls back instead of becoming the key", () => {
      const { queue } = makeQueue();
      const { rt } = fakeRt();

      queue.enqueue(rt, { mode: "queue", id: 42 as unknown as string, text: "a" });
      queue.enqueue(rt, { mode: "steer", id: 43 as unknown as string, text: "b" });

      expect(queue.items("s1").map((p) => p.id)).toEqual(["p-1", "s-2"]);
    });

    it("omits the attachments key entirely when there are none", () => {
      const { queue } = makeQueue();
      const { rt } = fakeRt();

      queue.enqueue(rt, { mode: "queue", id: "q1", text: "one", attachments: [] });
      queue.enqueue(rt, { mode: "steer", id: "s1", text: "two" });

      expect(queue.items("s1")).toHaveLength(2);
      expect("attachments" in queue.items("s1")[0]).toBe(false);
      expect("attachments" in queue.items("s1")[1]).toBe(false);
    });

    it("a steer with attachments keeps them on its own item", () => {
      const { queue } = makeQueue();
      const { rt } = fakeRt();

      queue.enqueue(rt, { mode: "steer", id: "s1", text: "look", attachments: [att] });

      expect(queue.items("s1")[0].attachments).toEqual([att]);
    });

    it("posts after a steer and after a queued message, so the panel shows both", () => {
      const { queue, posted } = makeQueue();
      const { rt } = fakeRt();

      queue.enqueue(rt, { mode: "steer", id: "s1", text: "one" });
      expect(posted).toEqual([{ sessionId: "s1", items: [{ id: "s1" }] }]);

      queue.enqueue(rt, { mode: "queue", id: "q1", text: "two" });
      expect(posted.at(-1)).toEqual({ sessionId: "s1", items: [{ id: "s1" }, { id: "q1" }] });
    });
  });

  describe("guards — a session with nothing pending", () => {
    it("setMode, cancel and clear are no-ops: no throw, no post, no agent call", () => {
      const { queue, posted } = makeQueue();
      const { rt, agent } = fakeRt();

      expect(() => queue.setMode(rt, "x", "steer")).not.toThrow();
      expect(() => queue.cancel(rt, "x")).not.toThrow();
      expect(() => queue.clear(rt)).not.toThrow();

      expect(posted).toEqual([]);
      expect(agent.cancelSteer).not.toHaveBeenCalled();
      expect(agent.steer).not.toHaveBeenCalled();
    });

    it("cancel ignores an id that is not in the list (list untouched, no post)", () => {
      const { queue, posted } = makeQueue();
      const { rt } = fakeRt();
      queue.enqueue(rt, { mode: "queue", id: "q1", text: "one" });
      const posts = posted.length;

      queue.cancel(rt, "nope");

      expect(queue.items("s1").map((p) => p.id)).toEqual(["q1"]);
      expect(posted.length).toBe(posts);
    });

    it("cancel removes ONLY the given id and posts the survivors", () => {
      const { queue, posted } = makeQueue();
      const { rt } = fakeRt();
      queue.enqueue(rt, { mode: "queue", id: "q1", text: "one" });
      queue.enqueue(rt, { mode: "queue", id: "q2", text: "two" });

      queue.cancel(rt, "q1");

      expect(queue.items("s1").map((p) => p.id)).toEqual(["q2"]);
      expect(posted.at(-1)).toEqual({ sessionId: "s1", items: [{ id: "q2" }] });
    });

    it("clear with only queued items cancels no steer but still empties and posts", () => {
      const { queue, posted } = makeQueue();
      const { rt, agent } = fakeRt();
      queue.enqueue(rt, { mode: "queue", id: "q1", text: "one" });

      queue.clear(rt);

      expect(queue.items("s1")).toEqual([]);
      expect(agent.cancelSteer).not.toHaveBeenCalled();
      expect(posted.at(-1)).toEqual({ sessionId: "s1", items: [] });
    });

    it("clear on an already empty list posts nothing", () => {
      const { queue, posted } = makeQueue();
      const { rt } = fakeRt();
      queue.enqueue(rt, { mode: "queue", id: "q1", text: "one" });
      queue.clear(rt);
      const posts = posted.length;

      queue.clear(rt);

      expect(posted.length).toBe(posts);
    });

    it("onSteerApplied on an unknown session is a no-op", () => {
      const { queue, posted } = makeQueue();

      expect(() => queue.onSteerApplied("nope", ["x"])).not.toThrow();
      expect(posted).toEqual([]);
    });

    it("onSteerApplied posts the surviving list", () => {
      const { queue, posted } = makeQueue();
      const { rt } = fakeRt();
      queue.enqueue(rt, { mode: "steer", id: "sA", text: "x" });
      queue.enqueue(rt, { mode: "steer", id: "sB", text: "y" });

      queue.onSteerApplied("s1", ["sA"]);

      expect(posted.at(-1)).toEqual({ sessionId: "s1", items: [{ id: "sB" }] });
    });

    it("returnSteers on a session with nothing pending: [] and no post", () => {
      const { queue, posted } = makeQueue();
      const { rt, agent } = fakeRt();

      expect(queue.returnSteers(rt)).toEqual([]);
      expect(posted).toEqual([]);
      expect(agent.cancelSteer).not.toHaveBeenCalled();
    });

    it("returnSteers on a list holding no steer leaves it alone (no post)", () => {
      const { queue, posted } = makeQueue();
      const { rt } = fakeRt();
      queue.enqueue(rt, { mode: "queue", id: "q1", text: "later" });
      const posts = posted.length;

      expect(queue.returnSteers(rt)).toEqual([]);

      expect(posted.length).toBe(posts);
      expect(queue.items("s1").map((p) => p.id)).toEqual(["q1"]);
    });

    it("drop forgets the pending list AND the steer version (a fresh session starts clean)", () => {
      const { queue } = makeQueue();
      const { rt } = fakeRt();
      queue.enqueue(rt, { mode: "steer", id: "s-1", text: "x" });

      queue.drop("s1");
      // Reusing the session id must not resurrect anything from the closed tab.
      expect(queue.items("s1")).toEqual([]);
      queue.enqueue(rt, { mode: "steer", text: "fresh" });
      expect(queue.items("s1").map((p) => p.text)).toEqual(["fresh"]);
    });
  });

  describe("drain — re-entrancy, an empty queue and the list refresh", () => {
    it("a drain with nothing pending dispatches nothing", async () => {
      const { queue } = makeQueue();
      const { rt, agent } = fakeRt();
      agent.streaming = false;
      const dispatch = vi.fn(async () => true);

      await queue.drain(rt, dispatch);

      expect(dispatch).not.toHaveBeenCalled();
      expect(queue.isDraining("s1")).toBe(false);
    });

    it("a drain started from INSIDE a dispatch is ignored (one drain per session)", async () => {
      const { queue } = makeQueue();
      const { rt, agent } = fakeRt();
      queue.enqueue(rt, { mode: "queue", id: "q1", text: "one" });
      queue.enqueue(rt, { mode: "queue", id: "q2", text: "two" });
      agent.streaming = false;
      const inner = vi.fn(async () => true);
      const calls: string[] = [];

      await queue.drain(rt, async (item) => {
        calls.push(item.id);
        // A nested drain would take the NEXT item while the outer one is still running it.
        if (item.id === "q1") await queue.drain(rt, inner);
        return true;
      });

      expect(inner).not.toHaveBeenCalled();
      expect(calls).toEqual(["q1", "q2"]);
    });

    it("posts the list with the item already taken, before dispatching it", async () => {
      const { queue, posted } = makeQueue();
      const { rt, agent } = fakeRt();
      queue.enqueue(rt, { mode: "queue", id: "q1", text: "one" });
      queue.enqueue(rt, { mode: "queue", id: "q2", text: "two" });
      agent.streaming = false;
      const seen: { id: string }[][] = [];

      await queue.drain(rt, async () => {
        seen.push(posted.at(-1)?.items ?? []);
        return true;
      });

      // Each dispatch sees the list WITHOUT the item it is about to run.
      expect(seen).toEqual([[{ id: "q2" }], []]);
    });

    it("picks up a message enqueued WHILE the previous one was being sent", async () => {
      const { queue } = makeQueue();
      const { rt, agent } = fakeRt();
      const calls: string[] = [];
      queue.enqueue(rt, { mode: "queue", id: "q1", text: "one" });
      agent.streaming = false;

      await queue.drain(rt, async (item) => {
        calls.push(item.id);
        if (item.id === "q1") queue.enqueue(rt, { mode: "queue", id: "q2", text: "two" });
        return true;
      });

      expect(calls).toEqual(["q1", "q2"]);
      expect(queue.items("s1")).toEqual([]);
    });

    it("stops when the session is dropped mid-drain (a closed tab runs nothing more)", async () => {
      const { queue } = makeQueue();
      const { rt, agent } = fakeRt();
      queue.enqueue(rt, { mode: "queue", id: "q1", text: "one" });
      queue.enqueue(rt, { mode: "queue", id: "q2", text: "two" });
      agent.streaming = false;
      const calls: string[] = [];

      await queue.drain(rt, async (item) => {
        calls.push(item.id);
        queue.drop("s1");
        return true;
      });

      expect(calls).toEqual(["q1"]);
    });
  });

  describe("applySteer — the context handed to the agent", () => {
    const att: AttachmentInfo = { name: "a.txt", path: "/tmp/a.txt", size: 2, isImage: false };

    it("composes the context text, forwards images and parts, keeps the draft for display", async () => {
      const buildContext: ContextBuilder = vi.fn(async () => ({
        text: "Attached file a.txt",
        images: ["data:image/png;base64,AA"],
        parts: [{ name: "a.txt", isImage: false, text: "hi" }],
      }));
      const { queue } = makeQueue(buildContext);
      const { rt, agent } = fakeRt();

      queue.enqueue(rt, { mode: "steer", id: "s1", text: "explain", attachments: [att] });
      await vi.waitFor(() => expect(agent.steer).toHaveBeenCalled());

      expect(agent.steer).toHaveBeenCalledWith("s1", "Attached file a.txt\n\nexplain", {
        images: ["data:image/png;base64,AA"],
        attachments: [att],
        displayText: "explain",
        attachmentParts: [{ name: "a.txt", isImage: false, text: "hi" }],
      });
    });

    it("with an EMPTY context text the draft is sent alone", async () => {
      const buildContext: ContextBuilder = vi.fn(async () => ({
        text: "",
        images: [],
        parts: [],
      }));
      const { queue } = makeQueue(buildContext);
      const { rt, agent } = fakeRt();

      queue.enqueue(rt, { mode: "steer", id: "s1", text: "explain", attachments: [att] });
      await vi.waitFor(() => expect(agent.steer).toHaveBeenCalled());

      const [, text] = agent.steer.mock.calls[0] as [string, string];
      expect(text).toBe("explain"); // no leading separator
    });

    it("no images in the context means NO images field, not an empty one", async () => {
      const buildContext: ContextBuilder = vi.fn(async () => ({
        text: "ctx",
        images: [],
        parts: [],
      }));
      const { queue } = makeQueue(buildContext);
      const { rt, agent } = fakeRt();

      queue.enqueue(rt, { mode: "steer", id: "s1", text: "explain", attachments: [att] });
      await vi.waitFor(() => expect(agent.steer).toHaveBeenCalled());

      const opts = agent.steer.mock.calls[0][2] as { images?: string[] };
      expect(opts.images).toBeUndefined();
    });

    it("does NOT deliver a steer the agent ALREADY applied while its context was building", async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const buildContext: ContextBuilder = vi.fn(async () => {
        await gate;
        return { text: "ctx", images: [], parts: [] };
      });
      const { queue } = makeQueue(buildContext);
      const { rt, agent } = fakeRt();

      queue.enqueue(rt, { mode: "steer", id: "s1", text: "one", attachments: [att] });
      queue.enqueue(rt, { mode: "queue", id: "q1", text: "two" }); // a sibling keeps the list alive
      queue.onSteerApplied("s1", ["s1"]); // the agent merged it at the boundary
      release();
      await vi.waitFor(() => expect(buildContext).toHaveBeenCalled());
      await new Promise((r) => setTimeout(r, 0));

      expect(agent.steer).not.toHaveBeenCalled();
    });

    it("does NOT deliver a steer whose session was DROPPED while the context was building", async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const buildContext: ContextBuilder = vi.fn(async () => {
        await gate;
        return { text: "ctx", images: [], parts: [] };
      });
      const { queue } = makeQueue(buildContext);
      const { rt, agent } = fakeRt();

      queue.enqueue(rt, { mode: "steer", id: "s1", text: "too late", attachments: [att] });
      queue.drop("s1"); // the tab closed (the pending map no longer holds the session)
      release();
      await vi.waitFor(() => expect(buildContext).toHaveBeenCalled());
      await new Promise((r) => setTimeout(r, 0));

      expect(agent.steer).not.toHaveBeenCalled();
    });
  });

  it("drop forgets a session's pending state (reopen shows nothing stale)", () => {
    const { queue } = makeQueue();
    const { rt } = fakeRt();
    queue.enqueue(rt, { mode: "queue", id: "q1", text: "later" });
    expect(queue.items("s1")).toHaveLength(1);

    queue.drop("s1");

    expect(queue.items("s1")).toEqual([]);
  });
});
