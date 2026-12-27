import { describe, it, expect } from "vitest";
import { ActiveSession } from "./active-session";
import { closeTabFlow, type TabCloseDeps } from "./tab-close";

/** A panel with `openIds` open and `onScreen` being read; `calls` records every effect in order. */
function harness(openIds: string[], onScreen: string | undefined) {
  const calls: string[] = [];
  const open = [...openIds];
  const active = new ActiveSession();
  if (onScreen !== undefined) active.show(onScreen);

  const deps: TabCloseDeps = {
    active,
    registry: {
      close: (id) => {
        calls.push(`close:${id}`);
        open.splice(open.indexOf(id), 1);
      },
      listOpenIds: () => [...open],
    },
    metric: {
      note: (id) => calls.push(`note:${id}`),
      flush: () => calls.push("flush"),
    },
    tee: { detach: (id) => calls.push(`detach:${id}`) },
    pending: { drop: (id) => calls.push(`drop-pending:${id}`) },
    resubscribe: () => calls.push("resubscribe"),
    rebuildTabs: async () => {
      calls.push("tabs");
    },
    pushManager: () => calls.push("manager"),
  };
  return { deps, active, calls };
}

describe("closeTabFlow", () => {
  it("writes the metric, forgets the runtime, then moves the tab and repaints", async () => {
    const h = harness(["a", "b"], "b");

    await closeTabFlow(h.deps, "b");

    expect(h.calls).toEqual([
      "note:b",
      "flush",
      "detach:b",
      "close:b",
      "drop-pending:b",
      "resubscribe",
      "tabs",
      "manager",
    ]);
    // The tab moved to what was still open AFTER the close, not before it.
    expect(h.active.id).toBe("a");
  });

  it("closing the last tab leaves nothing on screen, and still re-posts the view", async () => {
    const h = harness(["a"], "a");

    await closeTabFlow(h.deps, "a");

    expect(h.active.id).toBeUndefined();
    expect(h.calls).toContain("tabs");
    expect(h.calls.at(-1)).toBe("manager");
  });

  it("closing a background tab leaves the tab where the user is reading", async () => {
    const h = harness(["a", "b"], "a");

    await closeTabFlow(h.deps, "b");

    expect(h.active.id).toBe("a");
  });
});
