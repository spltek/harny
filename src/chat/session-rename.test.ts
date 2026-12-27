import { describe, it, expect, vi } from "vitest";
import { renameSessionFlow, type SessionRenameDeps } from "./session-rename";
import { renameMessage, type NamingDeps } from "./session-naming";
import type { SessionSummary } from "../core/sessions/types";

/** A panel with one session `s1` named "Current", and every effect recorded. */
function harness(over: { working?: boolean; answer?: unknown } = {}) {
  const calls: string[] = [];
  const renamed: { id: string; name: string }[] = [];
  const posts: Record<string, unknown>[] = [];
  const summary = { id: "s1", name: "x", createdAt: 111, updatedAt: 222 } as unknown as SessionSummary;

  const naming: NamingDeps = {
    hasPanel: () => true,
    currentName: () => "Current",
    panelModal: vi.fn(async (req: Record<string, unknown>) => {
      calls.push(`modal:${String(req.mode)}:${String(req.id)}:${String(req.current)}`);
      return "answer" in over ? over.answer : "Refactor";
    }),
    nativeInput: vi.fn(async () => "From box"),
    // Same-name renames are NOT collisions, so the session must be excluded from the check.
    taken: (name, excludeId) => excludeId === undefined && name === "Current",
    alert: vi.fn(async () => true),
  };

  const deps: SessionRenameDeps = {
    isWorking: (id) => {
      calls.push(`working:${id}`);
      return over.working === true;
    },
    naming,
    rename: (id, name) => {
      calls.push(`rename:${id}:${name}`);
      renamed.push({ id, name });
      return summary;
    },
    post: (msg) => {
      calls.push("post");
      posts.push(msg);
    },
  };
  return { deps, calls, renamed, posts, summary, naming };
}

describe("renameSessionFlow", () => {
  it("a working session is not renamed, and nobody is asked", async () => {
    const h = harness({ working: true });

    await renameSessionFlow(h.deps, "s1");

    expect(h.calls).toEqual(["working:s1"]);
    expect(h.naming.panelModal).not.toHaveBeenCalled();
  });

  it("asks the rename question about THAT session, with its current name", async () => {
    const h = harness();

    await renameSessionFlow(h.deps, "s1");

    expect(h.calls[1]).toBe("modal:rename:s1:Current");
  });

  it("writes the new name and repaints that ONE row, with the store's fresh dates", async () => {
    const h = harness();

    await renameSessionFlow(h.deps, "s1");

    expect(h.renamed).toEqual([{ id: "s1", name: "Refactor" }]);
    expect(h.posts).toEqual([renameMessage("s1", "Refactor", h.summary)]);
  });

  it("keeping its OWN name is not a collision", async () => {
    const h = harness({ answer: "Current" });

    await renameSessionFlow(h.deps, "s1");

    expect(h.renamed).toEqual([{ id: "s1", name: "Current" }]);
  });

  it("a dismissed question changes nothing", async () => {
    const h = harness({ answer: undefined });

    await renameSessionFlow(h.deps, "s1");

    expect(h.renamed).toEqual([]);
    expect(h.posts).toEqual([]);
  });

  it("a name already taken changes nothing", async () => {
    const h = harness({ answer: "Taken" });
    // "Taken" collides with another session of the workspace.
    h.deps.naming.taken = (name) => name === "Taken";

    await renameSessionFlow(h.deps, "s1");

    expect(h.renamed).toEqual([]);
    expect(h.posts).toEqual([]);
  });
});
