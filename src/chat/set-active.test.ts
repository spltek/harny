import { describe, it, expect } from "vitest";
import { ActiveSession } from "./active-session";
import { setActiveFlow, type SetActiveDeps } from "./set-active";
import type { SessionRuntime } from "./session-registry";

/** A panel with `onScreen` open (or none) and `rt` in the registry under `rt.sessionId`. */
function harness(onScreen: string | undefined, rt: Partial<SessionRuntime> | undefined) {
  const calls: string[] = [];
  const active = new ActiveSession();
  if (onScreen !== undefined) active.show(onScreen);
  const runtime = rt ? ({ sessionId: rt.sessionId ?? "s1", ...rt } as SessionRuntime) : undefined;

  const deps: SetActiveDeps = {
    active,
    registry: { get: (id) => (runtime && id === runtime.sessionId ? runtime : undefined) },
    switching: (id) => calls.push(`switching:${id}`),
    modelLimits: {
      ensure: async (r, model, provider, alert) => {
        calls.push(`ensure:${r.sessionId}:${model}:${provider}:${alert}`);
      },
    },
    ensureToolScope: (r) => calls.push(`scope:${r.sessionId}`),
    resubscribe: () => calls.push("resubscribe"),
    rebuildTabs: async (changed) => {
      calls.push(`rebuild:${changed}`);
    },
  };
  return { deps, active, calls };
}

describe("setActiveFlow", () => {
  it("switches in order: veil first, then the tab, its scope, the tee, and the view state", async () => {
    const h = harness("s1", { sessionId: "s2" });

    await setActiveFlow(h.deps, "s2", true);

    expect(h.calls).toEqual(["switching:s2", "scope:s2", "resubscribe", "rebuild:true"]);
    expect(h.active.id).toBe("s2");
  });

  it("does NOTHING when the session is already the tab on screen", async () => {
    const h = harness("s1", { sessionId: "s1" });

    await setActiveFlow(h.deps, "s1", false);

    expect(h.calls).toEqual([]);
    expect(h.active.id).toBe("s1");
  });

  it("switches to a session whose runtime is gone: no scope to seed, no limits to adopt", async () => {
    const h = harness("s1", undefined);

    await setActiveFlow(h.deps, "s9", false);

    expect(h.calls).toEqual(["switching:s9", "resubscribe", "rebuild:false"]);
    expect(h.active.id).toBe("s9");
  });

  it("adopts the model's detected limits silently, for a session with no override yet", async () => {
    const h = harness("s1", { sessionId: "s2", model: "gpt-x", modelProvider: "openai" });

    await setActiveFlow(h.deps, "s2", false);

    expect(h.calls).toContain("ensure:s2:gpt-x:openai:false");
  });

  it("adopts when only the CONTEXT WINDOW is missing", async () => {
    const h = harness("s1", {
      sessionId: "s2",
      model: "gpt-x",
      modelProvider: "openai",
      outputTokens: 8_000,
    });

    await setActiveFlow(h.deps, "s2", false);

    expect(h.calls).toContain("ensure:s2:gpt-x:openai:false");
  });

  it("adopts when only ONE of the two limits is missing", async () => {
    const h = harness("s1", {
      sessionId: "s2",
      model: "gpt-x",
      contextWindow: 200_000,
    });

    await setActiveFlow(h.deps, "s2", false);

    expect(h.calls).toContain("ensure:s2:gpt-x:undefined:false");
  });

  it("leaves an explicit override alone, even when only one limit was set", async () => {
    const h = harness("s1", {
      sessionId: "s2",
      model: "gpt-x",
      modelProvider: "openai",
      contextWindow: 200_000,
      outputTokens: 8_000,
    });

    await setActiveFlow(h.deps, "s2", false);

    expect(h.calls).toEqual(["switching:s2", "scope:s2", "resubscribe", "rebuild:false"]);
  });

  it("adopts nothing for a session with no model on it", async () => {
    const h = harness("s1", { sessionId: "s2", contextWindow: undefined });

    await setActiveFlow(h.deps, "s2", false);

    expect(h.calls).toEqual(["switching:s2", "scope:s2", "resubscribe", "rebuild:false"]);
  });
});
