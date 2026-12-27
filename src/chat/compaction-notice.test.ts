import { describe, expect, it } from "vitest";
import type { CompactionEvent } from "./compaction-service";
import type { SessionRuntime } from "./session-registry";
import { notifyCompaction, type CompactionNoticeDeps } from "./compaction-notice";

const ON = "on";
const OFF = "off";

const rtOf = (sessionId: string): SessionRuntime => ({ sessionId }) as SessionRuntime;

/** One recorder for everything the panel is told, so the ORDER and the silences both show. */
const panel = () => {
  const calls: string[] = [];
  const posted: unknown[] = [];
  const transcripts: string[] = [];
  const deps: CompactionNoticeDeps = {
    active: (rt) => rt.sessionId === ON,
    post: (message) => {
      calls.push("post");
      posted.push(message);
    },
    soon: () => calls.push("soon"),
    now: () => calls.push("now"),
    transcript: (rt) => {
      calls.push("transcript");
      transcripts.push(rt.sessionId);
    },
  };
  return { deps, calls, posted, transcripts };
};

describe("notifyCompaction", () => {
  it("raises the meter when a run starts, and says nothing else", () => {
    const p = panel();
    notifyCompaction(p.deps, { type: "runStarted", rt: rtOf(ON) });
    expect(p.calls).toEqual(["post"]);
    expect(p.posted).toEqual([{ type: "compactStart", sessionId: ON }]);
  });

  it("pushes the config, coalesced, when the window is adopted", () => {
    const p = panel();
    notifyCompaction(p.deps, { type: "contextAdopted", rt: rtOf(ON) });
    expect(p.calls).toEqual(["soon"]);
  });

  it("redraws and pushes NOW when an overflow ended in a real compaction", () => {
    const p = panel();
    notifyCompaction(p.deps, { type: "overflowFinished", rt: rtOf(ON), compacted: true });
    expect(p.calls).toEqual(["transcript", "now"]);
    expect(p.transcripts).toEqual([ON]);
  });

  it("leaves an overflow that compacted nothing alone", () => {
    const p = panel();
    notifyCompaction(p.deps, { type: "overflowFinished", rt: rtOf(ON), compacted: false });
    expect(p.calls).toEqual([]);
  });

  it("lowers the meter with the verdict and redraws a compacted run", () => {
    const p = panel();
    notifyCompaction(p.deps, { type: "runFinished", rt: rtOf(ON), compacted: true });
    expect(p.calls).toEqual(["transcript", "post", "soon"]);
    expect(p.posted).toEqual([{ type: "compactDone", ok: true, sessionId: ON }]);
  });

  it("still lowers the meter when the compaction failed — or it would stay up for ever", () => {
    const p = panel();
    notifyCompaction(p.deps, { type: "runFinished", rt: rtOf(ON), compacted: false });
    expect(p.calls).toEqual(["post", "soon"]);
    expect(p.posted).toEqual([{ type: "compactDone", ok: false, sessionId: ON }]);
    expect(p.transcripts).toEqual([]);
  });

  it("says nothing at all about a session that is not on screen", () => {
    const events: CompactionEvent[] = [
      { type: "runStarted", rt: rtOf(OFF) },
      { type: "contextAdopted", rt: rtOf(OFF) },
      { type: "overflowFinished", rt: rtOf(OFF), compacted: true },
      { type: "runFinished", rt: rtOf(OFF), compacted: true },
      { type: "runFinished", rt: rtOf(OFF), compacted: false },
    ];
    for (const event of events) {
      const p = panel();
      notifyCompaction(p.deps, event);
      expect(p.calls, event.type).toEqual([]);
    }
  });
});
