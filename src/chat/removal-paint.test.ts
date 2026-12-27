import { describe, it, expect } from "vitest";
import { ActiveSession } from "./active-session";
import { paintRemoval, type RemovalPaintDeps } from "./removal-paint";
import type { SessionRuntime } from "./session-registry";
import type { RemovalOutcome } from "./session-removal";

interface Harness {
  deps: RemovalPaintDeps;
  active: ActiveSession;
  calls: string[];
}

/** A panel with `onScreen` open (or none), one session runtime `rt` in the registry for `id`. */
function harness(onScreen: string | undefined, rt: SessionRuntime | undefined): Harness {
  const calls: string[] = [];
  const active = new ActiveSession();
  if (onScreen !== undefined) active.show(onScreen);
  const deps: RemovalPaintDeps = {
    active,
    vacuum: () => calls.push("vacuum"),
    pushConfig: () => calls.push("config"),
    refreshTranscript: (r) => calls.push(`transcript:${r.sessionId}`),
    registry: { get: (id) => (rt && id === rt.sessionId ? rt : undefined) },
    resubscribe: () => calls.push("resubscribe"),
    rebuildTabs: async () => {
      calls.push("tabs");
    },
    pushManager: () => calls.push("manager"),
  };
  return { deps, active, calls };
}

const rt = { sessionId: "s1" } as SessionRuntime;

describe("paintRemoval", () => {
  it("paints NOTHING when the user dismissed the question", async () => {
    const h = harness("s1", rt);

    await paintRemoval(h.deps, "s1", { action: "none" });

    expect(h.calls).toEqual([]);
  });

  it("repaints the transcript of the session ON SCREEN and the manager rows after a rewrite", async () => {
    const h = harness("s1", rt);

    await paintRemoval(h.deps, "s1", { action: "rewritten" });

    expect(h.calls).toEqual(["vacuum", "config", "transcript:s1", "manager"]);
    expect(h.active.id).toBe("s1");
  });

  it("leaves a background session's transcript alone — it is re-read when opened", async () => {
    const h = harness("other", rt);

    await paintRemoval(h.deps, "s1", { action: "rewritten" });

    expect(h.calls).toEqual(["vacuum", "manager"]);
  });

  it("a rewrite whose runtime is gone refreshes only the manager rows", async () => {
    const h = harness("s1", undefined);

    await paintRemoval(h.deps, "s1", { action: "rewritten" });

    expect(h.calls).toEqual(["vacuum", "manager"]);
  });

  it("a deletion moves the tab, re-subscribes, re-posts the view, then the manager", async () => {
    const h = harness("s1", rt);
    const outcome: RemovalOutcome = { action: "removed", nextActive: "s2" };

    await paintRemoval(h.deps, "s1", outcome);

    expect(h.calls).toEqual(["vacuum", "resubscribe", "tabs", "manager"]);
    expect(h.active.id).toBe("s2");
  });

  it("a deletion elsewhere leaves the tab where the user is reading", async () => {
    const h = harness("other", rt);

    await paintRemoval(h.deps, "s1", { action: "removed", nextActive: "s2" });

    expect(h.calls).toEqual(["vacuum", "resubscribe", "tabs", "manager"]);
    expect(h.active.id).toBe("other");
  });
});
