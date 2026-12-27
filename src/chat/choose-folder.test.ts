import { describe, it, expect } from "vitest";
import { chooseFolderFlow, type ChooseFolderDeps } from "./choose-folder";
import type { FolderPickOptions } from "./workspace-actions";

/** A picker that answers `answer`, recording every call in the order it happened. */
function harness(answer: string | undefined) {
  const calls: string[] = [];
  const picks: FolderPickOptions[] = [];
  const deps: ChooseFolderDeps = {
    pick: async (opts) => {
      picks.push(opts);
      calls.push("pick");
      return answer;
    },
    open: async (folder) => {
      calls.push(`open:${folder}`);
    },
    remember: async (folder, action) => {
      calls.push(`remember:${folder}:${action.kind}`);
    },
  };
  return { deps, calls, picks };
}

describe("chooseFolderFlow", () => {
  it("asks for a folder with a title that says what the folder is for", async () => {
    const h = harness("/p/one");

    await chooseFolderFlow(h.deps);

    expect(h.picks).toEqual([{ title: "Open a folder as the Harny workspace", openLabel: "Open folder" }]);
  });

  it("opens the chosen folder and answers it", async () => {
    const h = harness("/p/one");

    const chosen = await chooseFolderFlow(h.deps);

    expect(chosen).toBe("/p/one");
    expect(h.calls).toEqual(["pick", "open:/p/one"]);
  });

  it("a dismissed dialog opens nothing and remembers nothing", async () => {
    const h = harness(undefined);

    const chosen = await chooseFolderFlow(h.deps, { kind: "create" });

    expect(chosen).toBeUndefined();
    expect(h.calls).toEqual(["pick"]);
  });

  it("writes the pending action BEFORE the folder opens, since the open takes the host away", async () => {
    const h = harness("/p/one");

    await chooseFolderFlow(h.deps, { kind: "session", sessionId: "s1" });

    expect(h.calls).toEqual(["pick", "remember:/p/one:session", "open:/p/one"]);
  });

  it("a gesture with nothing to finish writes no marker", async () => {
    const h = harness("/p/one");

    await chooseFolderFlow(h.deps);

    expect(h.calls).toEqual(["pick", "open:/p/one"]);
  });
});
