import { describe, expect, it, vi } from "vitest";
import { openTab, type TabOpenDeps } from "./tab-open";
import type { SessionRuntime } from "./session-registry";

/**
 * Opening a session is mostly refusals: a session whose folder is gone cannot be opened, and the one
 * already on screen is not something to open (re-entering would rebuild the transcript under the
 * veil it just raised). What is left is an ORDER — activate, re-send the list, refresh the form,
 * and only then say the load salvaged something.
 */

const RT = { sessionId: "s1" } as unknown as SessionRuntime;

function make(
  over: {
    sessions?: { id: string; folderMissing?: boolean }[];
    showing?: boolean;
  } = {},
) {
  const order: string[] = [];
  const deps: TabOpenDeps = {
    sessions: vi.fn(() => over.sessions ?? [{ id: "s0" }, { id: "s1" }]),
    showing: vi.fn(() => over.showing ?? false),
    open: vi.fn(() => {
      order.push("open");
      return RT;
    }),
    activate: vi.fn(async () => {
      order.push("activate");
    }),
    post: vi.fn(async () => {
      order.push("post");
    }),
    manager: vi.fn(() => {
      order.push("manager");
    }),
    report: vi.fn(async () => {
      order.push("report");
    }),
  };
  return { deps, order };
}

describe("openTab", () => {
  it("refuses a session whose folder is missing, and touches nothing else", async () => {
    const f = make({ sessions: [{ id: "s0" }, { id: "s1", folderMissing: true }] });
    await openTab(f.deps, "s1");
    expect(f.order).toEqual([]);
    expect(f.deps.showing).not.toHaveBeenCalled();
  });

  it("looks the row up by id, not by position", async () => {
    const f = make({ sessions: [{ id: "s1" }, { id: "s0", folderMissing: true }] });
    await openTab(f.deps, "s1");
    expect(f.order).toEqual(["open", "activate", "post", "manager", "report"]);
  });

  it("opens a session the store does not list (nothing to say it is missing)", async () => {
    const f = make({ sessions: [] });
    await openTab(f.deps, "s1");
    expect(f.order).toEqual(["open", "activate", "post", "manager", "report"]);
  });

  it("refuses a session that is ALREADY the one on screen", async () => {
    const f = make({ showing: true });
    await openTab(f.deps, "s1");
    expect(f.deps.showing).toHaveBeenCalledWith("s1");
    expect(f.order).toEqual([]);
  });

  it("does the four steps in the one order that reads right", async () => {
    const f = make();
    await openTab(f.deps, "s1");
    expect(f.order).toEqual(["open", "activate", "post", "manager", "report"]);
  });

  it("re-sends the list as CHANGED — an open session can add a row", async () => {
    const f = make();
    await openTab(f.deps, "s1");
    expect(f.deps.post).toHaveBeenCalledWith(true);
  });

  it("waits for the activation before re-sending the list", async () => {
    const seen: string[] = [];
    const f = make();
    (f.deps.activate as unknown as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      await Promise.resolve();
      seen.push("activate-done");
    });
    (f.deps.post as unknown as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      seen.push("post");
    });
    await openTab(f.deps, "s1");
    expect(seen).toEqual(["activate-done", "post"]);
  });

  it("reports on the runtime the open handed back", async () => {
    const f = make();
    await openTab(f.deps, "s1");
    expect(f.deps.report).toHaveBeenCalledWith(RT);
    expect(f.deps.open).toHaveBeenCalledWith("s1");
  });
});
