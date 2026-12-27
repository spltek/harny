import { describe, it, expect } from "vitest";
import { stopAllForLostRoot, type LostRootDeps } from "./lost-root";
import { workspaceGoneRunNote } from "./workspace-gone-notes";
import type { SessionRegistry, SessionRuntime } from "./session-registry";

/** A registry that lists `ids`, where only the ones in `live` still have a runtime. */
function harness(ids: string[], live: string[]) {
  const aborted: { id: string; note: string }[] = [];
  const deps: LostRootDeps = {
    registry: {
      listOpenIds: () => [...ids],
      get: (id) => (live.includes(id) ? ({ sessionId: id } as unknown as SessionRuntime) : undefined),
    } as Pick<SessionRegistry, "listOpenIds" | "get">,
    abort: async (rt, note) => {
      aborted.push({ id: rt.sessionId, note });
      return true;
    },
  };
  return { deps, aborted };
}

describe("stopAllForLostRoot", () => {
  it("aborts every open session, each with the note naming the folder that vanished", async () => {
    const h = harness(["a", "b"], ["a", "b"]);

    await stopAllForLostRoot(h.deps, "/p/gone");

    expect(h.aborted).toEqual([
      { id: "a", note: workspaceGoneRunNote("/p/gone") },
      { id: "b", note: workspaceGoneRunNote("/p/gone") },
    ]);
  });

  it("skips a session that was listed but has no runtime any more", async () => {
    const h = harness(["a", "b", "c"], ["a", "c"]);

    await stopAllForLostRoot(h.deps, "/p/gone");

    expect(h.aborted.map((x) => x.id)).toEqual(["a", "c"]);
  });

  it("nothing open is nothing to stop", async () => {
    const h = harness([], []);

    await stopAllForLostRoot(h.deps, "/p/gone");

    expect(h.aborted).toEqual([]);
  });

  it("waits for one abort before starting the next", async () => {
    const order: string[] = [];
    const deps: LostRootDeps = {
      registry: {
        listOpenIds: () => ["a", "b"],
        get: (id) => ({ sessionId: id }) as unknown as SessionRuntime,
      } as Pick<SessionRegistry, "listOpenIds" | "get">,
      abort: async (rt) => {
        order.push(`start:${rt.sessionId}`);
        await Promise.resolve();
        order.push(`end:${rt.sessionId}`);
        return true;
      },
    };

    await stopAllForLostRoot(deps, "/p/gone");

    expect(order).toEqual(["start:a", "end:a", "start:b", "end:b"]);
  });
});
