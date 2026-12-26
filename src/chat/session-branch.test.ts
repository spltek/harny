import { describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "../core/history/types";
import { estimateContextTokens } from "../core/sessions/compactor";
import type { SessionRuntime } from "./session-registry";
import { branchAtFlow, branchSessionFlow, truncateAtFlow, type BranchDeps } from "./session-branch";
import { branchEnd, cutConfirm, cutPlan } from "./transcript-edit";

function msg(text: string, role: ChatMessage["role"] = "user"): ChatMessage {
  return { role, content: text } as ChatMessage;
}

/** Two clean turns: u1 → a1, u2 → a2. */
const TURNS = [msg("u1"), msg("a1", "assistant"), msg("u2"), msg("a2", "assistant")];

interface Fakes {
  deps: BranchDeps;
  calls: string[];
  asked: string[];
  questions: ReturnType<typeof cutConfirm>[];
  store: {
    list: ReturnType<typeof vi.fn>;
    load: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    saveMessages: ReturnType<typeof vi.fn>;
    saveSettings: ReturnType<typeof vi.fn>;
  };
  rt: {
    sessionId: string;
    agent: { getMessages: ReturnType<typeof vi.fn> };
    history: { rebuild: ReturnType<typeof vi.fn>; conversation: ReturnType<typeof vi.fn> };
    contextTokens: number;
    cachedTokens: number;
    cachedWriteTokens: number;
  };
  working: ReturnType<typeof vi.fn>;
  active: ReturnType<typeof vi.fn>;
}

function makeFakes(
  over: {
    row?: Record<string, unknown> | undefined;
    /** Several rows, when it matters which one the branch copies from. */
    rows?: Record<string, unknown>[];
    messages?: ChatMessage[];
    name?: string | undefined;
    working?: boolean;
    active?: boolean;
    confirm?: boolean;
  } = {},
): Fakes {
  const calls: string[] = [];
  const asked: string[] = [];
  const questions: ReturnType<typeof cutConfirm>[] = [];
  const messages = over.messages ?? [msg("hello")];
  const rt = {
    sessionId: "s1",
    agent: { getMessages: vi.fn(() => messages) },
    history: {
      rebuild: vi.fn(() => calls.push("rebuild")),
      conversation: vi.fn(() => messages),
    },
    contextTokens: 11,
    cachedTokens: 22,
    cachedWriteTokens: 33,
  };
  const store = {
    list: vi.fn(() => over.rows ?? (over.row === undefined ? [] : [over.row])),
    load: vi.fn((_id: string) => ({ messages })),
    create: vi.fn((name: string) => {
      calls.push(`create:${name}`);
      return { id: "s2" };
    }),
    saveMessages: vi.fn(() => calls.push("saveMessages")),
    saveSettings: vi.fn(() => calls.push("saveSettings")),
  };
  const deps: BranchDeps = {
    sessions: store as unknown as BranchDeps["sessions"],
    working: vi.fn((_id: string) => over.working ?? false),
    active: vi.fn((): SessionRuntime | undefined =>
      over.active === false ? undefined : (rt as unknown as SessionRuntime),
    ),
    askName: async (id: string) => {
      asked.push(id);
      calls.push("askName");
      return "name" in over ? over.name : "Branch";
    },
    confirm: async (question) => {
      questions.push(question);
      calls.push("confirm");
      return over.confirm ?? true;
    },
  };
  return {
    deps,
    calls,
    asked,
    questions,
    store,
    rt,
    working: deps.working as unknown as ReturnType<typeof vi.fn>,
    active: deps.active as unknown as ReturnType<typeof vi.fn>,
  };
}

describe("branchSessionFlow", () => {
  it("opens a branch of the whole transcript, named as asked", async () => {
    const f = makeFakes({ row: { id: "s1", name: "First", model: "gpt-x" } });
    const outcome = await branchSessionFlow(f.deps, "s1");
    expect(outcome).toEqual({ action: "opened", id: "s2" });
    expect(f.store.create).toHaveBeenCalledWith("Branch");
    expect(f.store.saveMessages).toHaveBeenCalledWith("s2", [msg("hello")]);
  });

  it("carries EVERY per-session setting the source had, in one write", async () => {
    const f = makeFakes({ row: { id: "s1", name: "First", model: "gpt-x", temperature: 0.3 } });
    await branchSessionFlow(f.deps, "s1");
    expect(f.store.saveSettings).toHaveBeenCalledWith("s2", { model: "gpt-x", temperature: 0.3 });
    expect(f.calls.indexOf("create:Branch")).toBeLessThan(f.calls.indexOf("saveSettings"));
  });

  it("writes no settings when the source never set any", async () => {
    const f = makeFakes({ row: { id: "s1", name: "First" } });
    const outcome = await branchSessionFlow(f.deps, "s1");
    expect(outcome).toEqual({ action: "opened", id: "s2" });
    expect(f.store.saveSettings).not.toHaveBeenCalled();
  });

  it("saves no messages for an empty transcript", async () => {
    const f = makeFakes({ row: { id: "s1", name: "First" }, messages: [] });
    const outcome = await branchSessionFlow(f.deps, "s1");
    expect(outcome).toEqual({ action: "opened", id: "s2" });
    expect(f.store.saveMessages).not.toHaveBeenCalled();
  });

  it("copies no settings when the source row is gone by the time the copy is made", async () => {
    const f = makeFakes({ row: { id: "s1", name: "First", model: "gpt-x" } });
    // The shared core re-reads the row it is copying from: here it vanished in between.
    f.store.list.mockImplementationOnce(() => [{ id: "s1", name: "First", model: "gpt-x" }]);
    f.store.list.mockImplementation(() => []);
    const outcome = await branchSessionFlow(f.deps, "s1");
    expect(outcome).toEqual({ action: "opened", id: "s2" });
    expect(f.store.saveSettings).not.toHaveBeenCalled();
  });

  it("does nothing for an unknown session (and asks nothing)", async () => {
    const f = makeFakes();
    expect(await branchSessionFlow(f.deps, "nope")).toEqual({ action: "none" });
    expect(f.asked).toEqual([]);
    expect(f.store.create).not.toHaveBeenCalled();
  });

  it("does nothing when only OTHER sessions exist (a row is not a match by itself)", async () => {
    const f = makeFakes({ rows: [{ id: "other", name: "Other", model: "wrong-model" }] });
    expect(await branchSessionFlow(f.deps, "s1")).toEqual({ action: "none" });
    expect(f.store.create).not.toHaveBeenCalled();
  });

  it("inherits from the SOURCE row, not from whatever row comes first", async () => {
    const f = makeFakes({
      rows: [
        { id: "other", name: "Other", model: "wrong-model" },
        { id: "s1", name: "First", model: "gpt-x" },
      ],
    });
    const outcome = await branchSessionFlow(f.deps, "s1");
    expect(outcome).toEqual({ action: "opened", id: "s2" });
    expect(f.store.saveSettings).toHaveBeenCalledWith("s2", { model: "gpt-x" });
  });

  it("refuses SILENTLY while the session works", async () => {
    const f = makeFakes({ row: { id: "s1", name: "First" }, working: true });
    expect(await branchSessionFlow(f.deps, "s1")).toEqual({ action: "none" });
    expect(f.asked).toEqual([]);
    expect(f.store.create).not.toHaveBeenCalled();
  });

  it("stops at the question: a dismissed or refused name creates nothing", async () => {
    const f = makeFakes({ row: { id: "s1", name: "First" }, name: undefined });
    expect(await branchSessionFlow(f.deps, "s1")).toEqual({ action: "none" });
    expect(f.store.create).not.toHaveBeenCalled();
    expect(f.store.load).not.toHaveBeenCalled();
  });
});

describe("branchAtFlow", () => {
  it("copies the WHOLE turn the clicked reply belongs to, never half of it", async () => {
    const f = makeFakes({ row: { id: "s1", name: "First" }, messages: TURNS });
    const outcome = await branchAtFlow(f.deps, 1); // a1: the turn ends at u2
    expect(outcome).toEqual({ action: "opened", id: "s2" });
    expect(f.asked).toEqual(["s1"]); // the ACTIVE session, not the store's first row
    expect(f.store.saveMessages).toHaveBeenCalledWith("s2", TURNS.slice(0, branchEnd(TURNS, 1)));
    expect(f.store.saveMessages).toHaveBeenCalledWith("s2", TURNS.slice(0, 2));
  });

  it("accepts index 0 — the first bubble is a legitimate branch point", async () => {
    const f = makeFakes({ row: { id: "s1", name: "First" }, messages: TURNS });
    const outcome = await branchAtFlow(f.deps, 0);
    expect(outcome).toEqual({ action: "opened", id: "s2" });
    expect(f.store.saveMessages).toHaveBeenCalledWith("s2", TURNS.slice(0, branchEnd(TURNS, 0)));
  });

  it("copies everything when the clicked reply is in the last turn", async () => {
    const f = makeFakes({ row: { id: "s1", name: "First" }, messages: TURNS });
    await branchAtFlow(f.deps, 3);
    expect(f.store.saveMessages).toHaveBeenCalledWith("s2", TURNS);
  });

  it("does nothing without an active session", async () => {
    const f = makeFakes({ row: { id: "s1", name: "First" }, active: false });
    expect(await branchAtFlow(f.deps, 1)).toEqual({ action: "none" });
    expect(f.asked).toEqual([]);
  });

  it("refuses SILENTLY while the session works", async () => {
    const f = makeFakes({ row: { id: "s1", name: "First" }, messages: TURNS, working: true });
    expect(await branchAtFlow(f.deps, 1)).toEqual({ action: "none" });
    expect(f.asked).toEqual([]);
  });

  it.each([1.5, -1, Number.NaN])("ignores the index %s", async (index) => {
    const f = makeFakes({ row: { id: "s1", name: "First" }, messages: TURNS });
    expect(await branchAtFlow(f.deps, index)).toEqual({ action: "none" });
    expect(f.asked).toEqual([]);
  });

  it("treats a stale bubble (index past the end) as gone", async () => {
    const f = makeFakes({ row: { id: "s1", name: "First" }, messages: TURNS });
    expect(await branchAtFlow(f.deps, TURNS.length)).toEqual({ action: "none" });
    expect(f.store.create).not.toHaveBeenCalled();
  });

  it("stops at the question: no name, no copy", async () => {
    const f = makeFakes({ row: { id: "s1", name: "First" }, messages: TURNS, name: undefined });
    expect(await branchAtFlow(f.deps, 1)).toEqual({ action: "none" });
    expect(f.store.create).not.toHaveBeenCalled();
  });
});

describe("truncateAtFlow", () => {
  it("asks how much goes and rebuilds with what is kept", async () => {
    const f = makeFakes({ messages: TURNS });
    const outcome = await truncateAtFlow(f.deps, 3);
    const { kept, removed } = cutPlan(TURNS, 3);
    expect(outcome).toEqual({ action: "cut", rt: f.rt });
    expect(f.questions).toEqual([cutConfirm(removed)]);
    expect(f.rt.history.rebuild).toHaveBeenCalledWith(kept);
    expect(f.calls.indexOf("confirm")).toBeLessThan(f.calls.indexOf("rebuild"));
  });

  it("accepts index 0 — cutting from the first bubble drops the whole tail", async () => {
    const f = makeFakes({ messages: TURNS });
    const outcome = await truncateAtFlow(f.deps, 0);
    expect(outcome).toEqual({ action: "cut", rt: f.rt });
    expect(f.rt.history.rebuild).toHaveBeenCalledWith(cutPlan(TURNS, 0).kept);
    expect(f.rt.history.rebuild).toHaveBeenCalledWith([]);
  });

  it("re-measures the context metric from what is LEFT and persists it", async () => {
    const f = makeFakes({ messages: TURNS });
    await truncateAtFlow(f.deps, 3);
    const tokens = estimateContextTokens(TURNS); // `conversation()` answers the same messages
    expect(f.rt.contextTokens).toBe(tokens);
    expect(f.store.saveSettings).toHaveBeenCalledWith("s1", { contextTokens: tokens });
  });

  it("drops both reported cache counters (they describe the old layout)", async () => {
    const f = makeFakes({ messages: TURNS });
    await truncateAtFlow(f.deps, 3);
    expect(f.rt.cachedTokens).toBe(0);
    expect(f.rt.cachedWriteTokens).toBe(0);
  });

  it("touches nothing when the confirmation is refused", async () => {
    const f = makeFakes({ messages: TURNS, confirm: false });
    expect(await truncateAtFlow(f.deps, 3)).toEqual({ action: "none" });
    expect(f.rt.history.rebuild).not.toHaveBeenCalled();
    expect(f.store.saveSettings).not.toHaveBeenCalled();
    expect(f.rt.contextTokens).toBe(11);
    expect(f.rt.cachedTokens).toBe(22);
  });

  it("does nothing without an active session", async () => {
    const f = makeFakes({ messages: TURNS, active: false });
    expect(await truncateAtFlow(f.deps, 3)).toEqual({ action: "none" });
    expect(f.questions).toEqual([]);
  });

  it("refuses SILENTLY while the session works", async () => {
    const f = makeFakes({ messages: TURNS, working: true });
    expect(await truncateAtFlow(f.deps, 3)).toEqual({ action: "none" });
    expect(f.questions).toEqual([]);
  });

  it.each([1.5, -1, Number.NaN])("ignores the index %s", async (index) => {
    const f = makeFakes({ messages: TURNS });
    expect(await truncateAtFlow(f.deps, index)).toEqual({ action: "none" });
    expect(f.questions).toEqual([]);
  });

  it("treats a stale bubble (index past the end) as gone", async () => {
    const f = makeFakes({ messages: TURNS });
    expect(await truncateAtFlow(f.deps, TURNS.length)).toEqual({ action: "none" });
    expect(f.questions).toEqual([]);
  });
});
