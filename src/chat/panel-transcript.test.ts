import { describe, it, expect } from "vitest";
import { postTranscriptRefresh, type PanelTranscriptDeps } from "./panel-transcript";
import type { SessionRuntime } from "./session-registry";

type Live = { thinking: string; answer: string };

/** The narrowest runtime the payload reads: an id, the committed messages, the run's own facts. */
function runtime(facts: {
  streaming: boolean;
  live?: Live;
  messages?: unknown[];
  runMode?: string;
  runParallel?: boolean;
}): SessionRuntime {
  return {
    sessionId: "s1",
    engine: { projection: () => facts.live },
    agent: {
      getMessages: () => facts.messages ?? [],
      streaming: facts.streaming,
      runMode: facts.runMode,
      runParallel: facts.runParallel,
    },
  } as unknown as SessionRuntime;
}

function panel(): { deps: PanelTranscriptDeps; sent: Record<string, unknown>[]; skillCalls: () => number } {
  const sent: Record<string, unknown>[] = [];
  let skillCalls = 0;
  const deps: PanelTranscriptDeps = {
    post: (message) => sent.push(message as Record<string, unknown>),
    skills: () => {
      skillCalls++;
      return [{ name: "review", description: "the repo's review checklist" }];
    },
  };
  return { deps, sent, skillCalls: () => skillCalls };
}

describe("postTranscriptRefresh", () => {
  it("carries the session's own id, its committed messages and the streaming fact", () => {
    const p = panel();
    const messages = [{ role: "user", content: "q1", timestamp: 1 }];
    postTranscriptRefresh(p.deps, runtime({ streaming: false, messages }), false);

    expect(p.sent).toEqual([{ type: "refresh", sessionId: "s1", messages, streaming: false }]);
  });

  it("asks for the skills catalog ONLY when the rebuild wants it", () => {
    const p = panel();
    const rt = runtime({ streaming: false });

    postTranscriptRefresh(p.deps, rt, false);
    expect(p.skillCalls()).toBe(0);
    expect(p.sent[0]).not.toHaveProperty("skills");

    postTranscriptRefresh(p.deps, rt, true);
    expect(p.skillCalls()).toBe(1);
    expect(p.sent[1].skills).toEqual([{ name: "review", description: "the repo's review checklist" }]);
  });

  it("off the clock the run's policies are ABSENT, not defaulted", () => {
    // A panel that read `runParallel: false` as a fact about a run that does not exist would pin a
    // pill nothing is holding. Absent means "no run to describe" — and the live text, if any is
    // still around, is not replayed either: `streaming` is a fact of its own.
    const p = panel();
    postTranscriptRefresh(
      p.deps,
      runtime({ streaming: false, live: { thinking: "t", answer: "a" }, runMode: "analyze", runParallel: true }),
      false,
    );

    expect(p.sent[0]).toMatchObject({ type: "refresh", streaming: false });
    expect(p.sent[0]).not.toHaveProperty("runMode");
    expect(p.sent[0]).not.toHaveProperty("runParallel");
    expect(p.sent[0]).not.toHaveProperty("liveAnswer");
    expect(p.sent[0]).not.toHaveProperty("liveTurn");
  });

  it("mid-run the policies ride along WITH the streaming fact they qualify", () => {
    const p = panel();
    postTranscriptRefresh(p.deps, runtime({ streaming: true, runMode: "analyze", runParallel: true }), false);

    expect(p.sent[0]).toMatchObject({ streaming: true, runMode: "analyze", runParallel: true });
    // …but no live text exists yet, so nothing is replayed in its place.
    expect(p.sent[0]).not.toHaveProperty("liveThinking");
  });

  it("with live text, the in-flight turn rides along so the answer bubble is not wiped", () => {
    const p = panel();
    const live = { thinking: "because", answer: "therefore" };
    postTranscriptRefresh(p.deps, runtime({ streaming: true, live, runMode: "agent", runParallel: false }), false);

    expect(p.sent[0]).toMatchObject({
      streaming: true,
      runMode: "agent",
      runParallel: false,
      liveThinking: "because",
      liveAnswer: "therefore",
      liveTurn: live,
    });
  });
});
