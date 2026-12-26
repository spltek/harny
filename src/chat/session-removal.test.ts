import { describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "../core/history/types";
import { estimateContextTokens } from "../core/sessions/compactor";
import { debugLog } from "../logger";
import type { SessionRegistry, SessionRuntime } from "./session-registry";
import { deleteSessionFlow, rewriteTranscript, transcriptOf, type SessionRemovalDeps } from "./session-removal";
import type { CleanupAnswer } from "./session-cleanup";

vi.mock("../logger", () => ({ debugLog: vi.fn(), infoLog: vi.fn() }));

function msg(text: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  return { role: "user", content: text, ...extra } as ChatMessage;
}

function checkpoint(text = "summary"): ChatMessage {
  return msg(text, { synthetic: true });
}

interface Fakes {
  deps: SessionRemovalDeps;
  calls: string[];
  asked: { name: string; rewindable: boolean }[];
  alerts: { kind: string; title: string; message: string }[];
  store: {
    list: ReturnType<typeof vi.fn>;
    load: ReturnType<typeof vi.fn>;
    saveMessages: ReturnType<typeof vi.fn>;
    saveSettings: ReturnType<typeof vi.fn>;
    summary: ReturnType<typeof vi.fn>;
    remove: ReturnType<typeof vi.fn>;
  };
  registry: { get: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn>; listOpenIds: ReturnType<typeof vi.fn> };
  rt: {
    agent: { getMessages: ReturnType<typeof vi.fn> };
    history: { rebuild: ReturnType<typeof vi.fn>; replace: ReturnType<typeof vi.fn> };
    contextTokens: number;
    cachedTokens: number;
    cachedWriteTokens: number;
  } & Record<string, unknown>;
  lifecycle: {
    working: ReturnType<typeof vi.fn>;
    detach: ReturnType<typeof vi.fn>;
    drop: ReturnType<typeof vi.fn>;
  };
}

function makeFakes(over: { answer?: CleanupAnswer; open?: boolean; messages?: ChatMessage[] } = {}): Fakes {
  const calls: string[] = [];
  const asked: { name: string; rewindable: boolean }[] = [];
  const alerts: { kind: string; title: string; message: string }[] = [];
  const messages = over.messages ?? [msg("hello")];
  const rt = {
    agent: { getMessages: vi.fn(() => messages) },
    history: {
      rebuild: vi.fn(() => calls.push("rebuild")),
      replace: vi.fn(() => calls.push("replace")),
    },
    contextTokens: 11,
    cachedTokens: 22,
    cachedWriteTokens: 33,
  };
  const store = {
    list: vi.fn(() => [{ id: "s1", name: "First" }]),
    load: vi.fn((_id: string) => ({ messages })),
    saveMessages: vi.fn(() => calls.push("saveMessages")),
    saveSettings: vi.fn(() => calls.push("saveSettings")),
    summary: vi.fn((_id: string): { revision?: string } | undefined => ({ revision: "rev-7" })),
    remove: vi.fn(() => calls.push("remove")),
  };
  const registry = {
    get: vi.fn((_id: string): SessionRuntime | undefined =>
      over.open === false ? undefined : (rt as unknown as SessionRuntime),
    ),
    close: vi.fn(() => calls.push("close")),
    listOpenIds: vi.fn((): string[] => ["first-open", "other", "last"]),
  };
  const lifecycle = {
    working: vi.fn((_id: string) => false),
    detach: vi.fn((_id: string) => calls.push("detach")),
    drop: vi.fn((_id: string) => calls.push("drop")),
  };
  const deps: SessionRemovalDeps = {
    registry: registry as unknown as SessionRegistry,
    sessions: store as unknown as SessionRemovalDeps["sessions"],
    detach: lifecycle.detach,
    pending: { drop: lifecycle.drop },
    working: lifecycle.working,
    ask: async (name, rewindable) => {
      asked.push({ name, rewindable });
      calls.push("ask");
      return "answer" in over ? over.answer : "delete";
    },
    alert: (opts) => {
      alerts.push(opts);
    },
  };
  return { deps, calls, asked, alerts, store, registry, rt, lifecycle };
}

describe("transcriptOf", () => {
  it("reads the LIVE messages of an open session, not the store", () => {
    const f = makeFakes({ messages: [msg("live")] });
    expect(transcriptOf(f.deps, "s1")).toEqual([msg("live")]);
    expect(f.store.load).not.toHaveBeenCalled();
  });

  it("reads the stored ones for a closed session (the manager form acts on those too)", () => {
    const f = makeFakes({ open: false, messages: [msg("stored")] });
    expect(transcriptOf(f.deps, "s1")).toEqual([msg("stored")]);
    expect(f.store.load).toHaveBeenCalledWith("s1");
  });

  it("answers an empty transcript when the store cannot read it", () => {
    const f = makeFakes({ open: false });
    f.store.load.mockImplementation(() => {
      throw new Error("gone");
    });
    expect(transcriptOf(f.deps, "s1")).toEqual([]);
    expect(debugLog).toHaveBeenCalledWith("cannot read the transcript", "s1", expect.any(Error));
  });
});

describe("rewriteTranscript", () => {
  const kept = [checkpoint(), msg("kept")];

  it("rebuilds an OPEN session's history, then republishes it", () => {
    const f = makeFakes();
    rewriteTranscript(f.deps, "s1", kept);
    expect(f.rt.history.rebuild).toHaveBeenCalledWith(kept);
    expect(f.rt.history.replace).toHaveBeenCalledWith(kept);
    expect(f.store.saveMessages).not.toHaveBeenCalled();
    expect(f.calls.indexOf("rebuild")).toBeLessThan(f.calls.indexOf("replace"));
  });

  it("re-measures the context metric from what is LEFT, and drops the cache counters", () => {
    const f = makeFakes();
    rewriteTranscript(f.deps, "s1", kept);
    const tokens = estimateContextTokens(kept);
    expect(f.store.saveSettings).toHaveBeenCalledWith("s1", { contextTokens: tokens });
    expect(f.rt.contextTokens).toBe(tokens);
    expect(f.rt.cachedTokens).toBe(0);
    expect(f.rt.cachedWriteTokens).toBe(0);
  });

  it("writes a CLOSED session with replace + the revision on the row (no live history to touch)", () => {
    const f = makeFakes({ open: false });
    rewriteTranscript(f.deps, "s1", kept);
    expect(f.store.saveMessages).toHaveBeenCalledWith("s1", kept, { replace: true, revision: "rev-7" });
    expect(f.rt.history.rebuild).not.toHaveBeenCalled();
    expect(f.rt.history.replace).not.toHaveBeenCalled();
    expect(f.rt.contextTokens).toBe(11);
  });

  it("leaves the revision undefined when the row has no summary to read one from", () => {
    const f = makeFakes({ open: false });
    f.store.summary.mockReturnValue(undefined);
    rewriteTranscript(f.deps, "s1", kept);
    expect(f.store.saveMessages).toHaveBeenCalledWith("s1", kept, { replace: true, revision: undefined });
  });

  it("tells the caller nothing beyond the rewrite (painting is its job)", () => {
    const f = makeFakes();
    rewriteTranscript(f.deps, "s1", kept);
    expect(f.calls).toEqual(["rebuild", "saveSettings", "replace"]);
  });
});

describe("deleteSessionFlow — refusing before and after the question", () => {
  it("says nothing at all while the session works, not even asking", async () => {
    const f = makeFakes();
    f.lifecycle.working.mockReturnValue(true);
    expect(await deleteSessionFlow(f.deps, "s1")).toEqual({ action: "none" });
    expect(f.asked).toEqual([]);
    expect(f.calls).toEqual([]);
    expect(f.store.remove).not.toHaveBeenCalled();
  });

  it("asks with the session NAME and whether there is a checkpoint to rewind to", async () => {
    const f = makeFakes({ answer: undefined, messages: [msg("no summary here")] });
    await deleteSessionFlow(f.deps, "s1");
    expect(f.asked).toEqual([{ name: "First", rewindable: false }]);
  });

  it("falls back to the ID when the session is not in the list any more", async () => {
    const f = makeFakes({ answer: undefined, messages: [checkpoint()] });
    f.store.list.mockReturnValue([]);
    await deleteSessionFlow(f.deps, "s1");
    expect(f.asked).toEqual([{ name: "s1", rewindable: true }]);
  });

  it("asks about the RIGHT row when the list holds other sessions too", async () => {
    const f = makeFakes({ answer: undefined });
    f.store.list.mockReturnValue([
      { id: "s0", name: "Zero" },
      { id: "s1", name: "First" },
      { id: "s2", name: "Second" },
    ]);
    await deleteSessionFlow(f.deps, "s1");
    expect(f.asked).toEqual([{ name: "First", rewindable: false }]);
  });

  it("does nothing when the dialog is dismissed", async () => {
    const f = makeFakes({ answer: undefined });
    expect(await deleteSessionFlow(f.deps, "s1")).toEqual({ action: "none" });
    expect(f.calls).toEqual(["ask"]);
    expect(f.store.remove).not.toHaveBeenCalled();
  });

  it("refuses AGAIN after the dialog, because the session can start working during it", async () => {
    const f = makeFakes({ answer: "delete" });
    let calls = 0;
    f.lifecycle.working.mockImplementation(() => ++calls > 1);
    expect(await deleteSessionFlow(f.deps, "s1")).toEqual({ action: "none" });
    expect(f.lifecycle.working).toHaveBeenCalledTimes(2);
    expect(f.alerts).toEqual([
      {
        kind: "error",
        title: "Session is working",
        message: '"First" started working while the dialog was open. Stop it first, then try again.',
      },
    ]);
    expect(f.store.remove).not.toHaveBeenCalled();
    expect(f.calls).toEqual(["ask"]);
  });

  it("names the session by its ID in that alert too when the row is gone", async () => {
    const f = makeFakes({ answer: "empty" });
    f.store.list.mockReturnValue([]);
    let calls = 0;
    f.lifecycle.working.mockImplementation(() => ++calls > 1);
    expect(await deleteSessionFlow(f.deps, "s1")).toEqual({ action: "none" });
    expect(f.alerts[0]!.message).toBe('"s1" started working while the dialog was open. Stop it first, then try again.');
    expect(f.store.saveMessages).not.toHaveBeenCalled();
  });
});

describe("deleteSessionFlow — what each answer does", () => {
  it("deletes in the ONE order that cannot resurrect the row", async () => {
    const f = makeFakes({ answer: "delete" });
    expect(await deleteSessionFlow(f.deps, "s1")).toEqual({ action: "removed", nextActive: "last" });
    expect(f.calls).toEqual(["ask", "detach", "close", "drop", "remove"]);
    expect(f.store.remove).toHaveBeenCalledWith("s1");
  });

  it("names the LAST session still open as the tab to select", async () => {
    const f = makeFakes({ answer: "delete" });
    const out = await deleteSessionFlow(f.deps, "s1");
    expect(out).toEqual({ action: "removed", nextActive: "last" });
  });

  it("has nowhere to go when the deleted session was the only one open", async () => {
    const f = makeFakes({ answer: "delete" });
    f.registry.listOpenIds.mockReturnValue([]);
    expect(await deleteSessionFlow(f.deps, "s1")).toEqual({ action: "removed", nextActive: undefined });
  });

  it("empties the transcript: the session survives, nothing is closed or removed", async () => {
    const f = makeFakes({ answer: "empty" });
    expect(await deleteSessionFlow(f.deps, "s1")).toEqual({ action: "rewritten" });
    expect(f.rt.history.replace).toHaveBeenCalledWith([]);
    expect(f.store.remove).not.toHaveBeenCalled();
    expect(f.registry.close).not.toHaveBeenCalled();
  });

  it("rewinds to the FIRST summary only, keeping what it says", async () => {
    const f = makeFakes({
      answer: "rewind",
      messages: [checkpoint("first"), msg("after first"), checkpoint("second")],
    });
    expect(await deleteSessionFlow(f.deps, "s1")).toEqual({ action: "rewritten" });
    expect(f.rt.history.replace).toHaveBeenCalledWith([checkpoint("first")]);
    expect(f.store.remove).not.toHaveBeenCalled();
  });

  it("does NOTHING for a rewind with no checkpoint to land on (no silent empty)", async () => {
    const f = makeFakes({ answer: "rewind", messages: [msg("no summary")] });
    expect(await deleteSessionFlow(f.deps, "s1")).toEqual({ action: "none" });
    expect(f.calls).toEqual(["ask"]);
    expect(f.store.saveMessages).not.toHaveBeenCalled();
    expect(f.store.remove).not.toHaveBeenCalled();
  });

  it("works on the transcript AS IT IS NOW, not on the one read before the dialog", async () => {
    const f = makeFakes({ answer: "rewind", messages: [msg("no summary yet")] });
    // The dialog is human time: a compaction can land while the user reads the question.
    f.store.list.mockReturnValue([{ id: "s1", name: "First" }]);
    const ask = f.deps.ask;
    const deps: SessionRemovalDeps = {
      ...f.deps,
      ask: async (name, rewindable) => {
        const out = await ask(name, rewindable);
        f.rt.agent.getMessages.mockReturnValue([checkpoint("landed"), msg("later")]);
        return out;
      },
    };
    await deleteSessionFlow(deps, "s1");
    expect(f.asked).toEqual([{ name: "First", rewindable: false }]);
    expect(f.rt.history.replace).toHaveBeenCalledWith([checkpoint("landed")]);
  });

  it("acts on a CLOSED session too, straight on the store", async () => {
    const f = makeFakes({ answer: "empty", open: false });
    await deleteSessionFlow(f.deps, "s1");
    expect(f.store.saveMessages).toHaveBeenCalledWith("s1", [], { replace: true, revision: "rev-7" });
    expect(f.store.saveSettings).toHaveBeenCalledWith("s1", { contextTokens: 0 });
  });
});
