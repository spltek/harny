import { describe, it, expect, vi, beforeEach } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  state,
  makeStore,
  type FakeView,
  buildHarness,
  resolveWith,
  resetSharedState,
} from "../../tests/helpers/chat-view-harness";
import { estimateContextTokens } from "../core/sessions/compactor";
import type { ChatMessage } from "../core/history/types";

vi.mock("../logger", () => ({ infoLog: vi.fn(), debugLog: vi.fn() }));
vi.mock("vscode", async () => (await import("../../tests/helpers/chat-view-mock-state")).vscodeModule());

/**
 * The session-lifecycle suite: rename, delete, the one trash modal (delete / rewind / empty) and
 * the busy guards that refuse all of them while a send preamble or a turn is still running.
 *
 * Split out of `chat-view.test.ts`. The harness (the vscode mock state, the store, the provider)
 * is shared, see `tests/helpers/chat-view-harness.ts`.
 */
beforeEach(() => resetSharedState());

describe("ChatViewProvider session lifecycle", () => {
  it("renameSession renames via the in-panel modal", async () => {
    const { store, provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    state.autoName = "Refactor auth";
    try {
      await provider.createNew(); // auto-named "Refactor auth"
      view.webview.postMessage.mockClear();
      await handler({ type: "renameSession", id: "s1" });
      expect(view.webview.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: "modal", kind: "name", mode: "rename", id: "s1" }),
      );
      expect(store.rename).toHaveBeenCalledWith("s1", "Refactor auth");
    } finally {
      state.autoName = "New Session";
    }
  });

  it("deleteSession closes the runtime and removes the persisted session", async () => {
    const { store, sessions, registry, provider } = buildHarness();
    const { handler } = resolveWith(provider);
    await provider.createNew();
    await handler({ type: "deleteSession", id: "s1" });
    expect(registry.isOpen("s1")).toBe(false);
    expect(store.remove).toHaveBeenCalledWith("s1");
    expect(sessions.list()).toEqual([]);
  });

  // ── The 🗑 question: delete / rewind / empty ──
  // The trash asks ONE question with three answers. These tests answer it by hand
  // (`state.noAutoAlert`) because the auto-reply can only say true/false.
  const cleanupModal = (view: FakeView) =>
    view.webview.postMessage.mock.calls
      .map((c: any[]) => c[0] as any)
      .filter((m) => m.type === "modal" && m.kind === "alert")
      .pop();

  it("the trash asks delete / rewind / empty in ONE modal, rewind disabled without a summary", async () => {
    const { provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1: never compacted, so there is nothing to rewind to
    state.noAutoAlert = true;
    try {
      const p = handler({ type: "deleteSession", id: "s1" });
      const modal = cleanupModal(view);
      expect(modal.confirmText).toBe("Delete");
      expect(modal.danger).toBe(true);
      expect(modal.extraActions.map((a: any) => a.value)).toEqual(["rewind", "empty"]);
      // Disabled, NOT hidden: the answer set must not move between two sessions.
      expect(modal.extraActions[0].disabled).toBe(true);
      expect(modal.extraActions[1].disabled).toBeFalsy();
      expect(modal.message).toContain("first compaction summary");
      await handler({ type: "modalResponse", id: modal.modalId, value: false });
      await p;
    } finally {
      state.noAutoAlert = false;
    }
  });

  it("the trash can EMPTY a session: the session and its settings stay, the transcript goes", async () => {
    const { store, registry, provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    rt.history.replace([
      { role: "user", content: "q", timestamp: 1 },
      { role: "assistant", content: "a", timestamp: 2 },
    ]);
    rt.contextTokens = 4242;
    rt.cachedTokens = 900;
    state.noAutoAlert = true;
    try {
      const p = handler({ type: "deleteSession", id: "s1" });
      const modal = cleanupModal(view);
      await handler({ type: "modalResponse", id: modal.modalId, value: "empty" });
      await p;
    } finally {
      state.noAutoAlert = false;
    }
    expect(store.remove).not.toHaveBeenCalled();
    expect(registry.isOpen("s1")).toBe(true);
    expect(rt.history.all()).toEqual([]);
    expect(store.saveMessages).toHaveBeenCalledWith("s1", [], { replace: true });
    // The metric belonged to the transcript that was just dropped.
    expect(rt.contextTokens).toBe(0);
    expect(rt.cachedTokens).toBe(0);
    expect(store.saveSettings).toHaveBeenCalledWith("s1", { contextTokens: 0 });
  });

  it("EMPTYING and REWINDING rewrite the transcript and never touch a file", async () => {
    // A file the user attached from disk is THEIRS: it lives where the user put it and Harny only
    // ever recorded its PATH. Dropping the messages that point at it is an edit of the transcript,
    // not a delete of the bytes — the old code deleted on the user's behalf, which is the kind of
    // helpfulness nobody can undo.
    const sessionId = "3f0a1c62-5d4b-4f27-9d3e-0b1a2c3d4e5f";
    const home = mkdtempSync(join(tmpdir(), "harny-trash-"));
    const theirs = mkdtempSync(join(tmpdir(), "harny-userfile-"));
    const shot = join(theirs, "shot.png");
    writeFileSync(shot, "hi");
    const store = makeStore();
    (store.create as any).mockImplementation((name?: string) => ({
      id: sessionId,
      name: name?.trim() || "New Session",
      createdAt: 1,
      updatedAt: 1,
      messageCount: 0,
    }));
    const { provider, registry } = buildHarness({ store, configHome: home });
    const { handler, view } = resolveWith(provider);
    await provider.createNew();
    const rt = registry.get(sessionId)!;
    rt.history.replace([
      { role: "user", content: "old", timestamp: 1, attachments: [{ name: "shot.png", path: shot, size: 2 }] },
      { role: "user", content: "Summary of past interactions", timestamp: 2, synthetic: true },
      { role: "assistant", content: "## Goal\nship", timestamp: 3, synthetic: true },
      { role: "user", content: "after", timestamp: 4 },
    ]);
    state.noAutoAlert = true;
    try {
      // REWIND: the tail goes, the file stays.
      const rewinding = handler({ type: "deleteSession", id: sessionId });
      const first = cleanupModal(view);
      await handler({ type: "modalResponse", id: first.modalId, value: "rewind" });
      await rewinding;
      expect(rt.history.all()).toHaveLength(3);
      expect(readFileSync(shot, "utf8")).toBe("hi");

      // EMPTY: same session, same settings, and still the user's file.
      const emptying = handler({ type: "deleteSession", id: sessionId });
      const second = cleanupModal(view);
      await handler({ type: "modalResponse", id: second.modalId, value: "empty" });
      await emptying;
      expect(store.remove).not.toHaveBeenCalled();
      expect(rt.history.all()).toEqual([]);
      expect(readFileSync(shot, "utf8")).toBe("hi");
      // And nothing was written under the home while doing it: deleting a session needs no folder.
      expect(existsSync(join(home, "data"))).toBe(false);
      expect(existsSync(join(home, "cache"))).toBe(false);
    } finally {
      state.noAutoAlert = false;
      rmSync(home, { recursive: true, force: true });
      rmSync(theirs, { recursive: true, force: true });
    }
  });

  it("the trash can REWIND to the first summary: the summary stays, everything after it goes", async () => {
    const { store, registry, provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    const pair: ChatMessage[] = [
      { role: "user", content: "Summary of past interactions", timestamp: 3, synthetic: true },
      { role: "assistant", content: "## Goal\nship it", timestamp: 4, synthetic: true },
    ];
    const msgs: ChatMessage[] = [
      { role: "user", content: "q", timestamp: 1 },
      { role: "assistant", content: "a", timestamp: 2 },
      ...pair,
      { role: "user", content: "after", timestamp: 5 },
      { role: "assistant", content: "after-a", timestamp: 6 },
    ];
    rt.history.replace(msgs);
    rt.contextTokens = 99999;
    state.noAutoAlert = true;
    try {
      const p = handler({ type: "deleteSession", id: "s1" });
      const modal = cleanupModal(view);
      expect(modal.extraActions[0].disabled).toBe(false);
      await handler({ type: "modalResponse", id: modal.modalId, value: "rewind" });
      await p;
    } finally {
      state.noAutoAlert = false;
    }
    const kept = msgs.slice(0, 4);
    expect(store.remove).not.toHaveBeenCalled();
    expect(registry.isOpen("s1")).toBe(true);
    expect(rt.history.all()).toEqual(kept);
    expect(store.saveMessages).toHaveBeenCalledWith("s1", kept, { replace: true });
    // The window now OPENS on the kept summary: the metric is that state document,
    // not the tail that was dropped.
    expect(rt.contextTokens).toBe(estimateContextTokens(pair));
    expect(store.saveSettings).toHaveBeenCalledWith("s1", { contextTokens: rt.contextTokens });
  });

  it("a rewind without a summary is refused instead of emptying the session", async () => {
    // The answer is sent DISABLED, so a stale or scripted client cannot turn
    // "rewind" into a wipe: no checkpoint means no rewrite at all.
    const { store, registry, provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1: never compacted
    const msgs: ChatMessage[] = [
      { role: "user", content: "q", timestamp: 1 },
      { role: "assistant", content: "a", timestamp: 2 },
    ];
    const rt = registry.get("s1")!;
    rt.history.replace(msgs);
    state.noAutoAlert = true;
    try {
      const p = handler({ type: "deleteSession", id: "s1" });
      const modal = cleanupModal(view);
      await handler({ type: "modalResponse", id: modal.modalId, value: "rewind" });
      await p;
    } finally {
      state.noAutoAlert = false;
    }
    expect(rt.history.all()).toEqual(msgs);
    expect(store.saveMessages).not.toHaveBeenCalled();
    expect(store.remove).not.toHaveBeenCalled();
  });

  it("cancelling the trash question changes nothing", async () => {
    const { store, registry, provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    const msgs: ChatMessage[] = [
      { role: "user", content: "q", timestamp: 1 },
      { role: "assistant", content: "a", timestamp: 2 },
    ];
    const rt = registry.get("s1")!;
    rt.history.replace(msgs);
    state.noAutoAlert = true;
    try {
      const p = handler({ type: "deleteSession", id: "s1" });
      const modal = cleanupModal(view);
      await handler({ type: "modalResponse", id: modal.modalId, value: undefined });
      await p;
    } finally {
      state.noAutoAlert = false;
    }
    expect(store.remove).not.toHaveBeenCalled();
    expect(registry.isOpen("s1")).toBe(true);
    expect(rt.history.all()).toEqual(msgs);
    expect(store.saveMessages).not.toHaveBeenCalled();
  });

  it("refuses to delete and rename a session whose SEND PREAMBLE is still running", async () => {
    // "Working" used to mean `agent.streaming` only: during the preamble (attachment
    // build, pre-request auto-compaction — seconds) the destructive actions looked
    // available and only the host's silent guard stood between them and a runtime
    // that already had a run on the way. `workingIds`/the guards now use `isWorking`.
    const { store, registry, provider } = buildHarness();
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    registry.get("s1")!.engine.beginSend();
    try {
      await handler({ type: "deleteSession", id: "s1" });
      expect(registry.isOpen("s1")).toBe(true);
      expect(store.remove).not.toHaveBeenCalled();

      await handler({ type: "renameSession", id: "s1" });
      expect(store.rename).not.toHaveBeenCalled(); // the name modal never opened
    } finally {
      registry.get("s1")?.engine.endSend();
    }
  });

  it("reports a session as BUSY (workingIds) while its send preamble runs", async () => {
    const { registry, provider, store } = buildHarness();
    const { view } = resolveWith(provider);
    await provider.createNew(); // s1
    // A second OPEN tab, so `setActive("s1")` below is a switch and not the no-op guard.
    const other = store.create("Other");
    provider.openSession(other.id);
    await vi.waitFor(() => expect(registry.listOpenIds()).toContain(other.id));
    await new Promise((r) => setTimeout(r, 30)); // let the other open's tail finish (see above)
    registry.get("s1")!.engine.beginSend();
    try {
      view.webview.postMessage.mockClear();
      await provider.setActive("s1");
      const last = view.webview.postMessage.mock.calls.slice(-1)[0][0];
      expect(last.type).toBe("switchView");
      // The tab × , the row actions and the manager all read workingIds: it must
      // agree with the host about what "busy" means.
      expect(last.workingIds).toContain("s1");
    } finally {
      registry.get("s1")!.engine.endSend();
    }
  });

  it("refuses to delete a session that is still working", async () => {
    const { store, registry, provider } = buildHarness();
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    (rt.agent as { streaming: boolean }).streaming = true;

    await handler({ type: "deleteSession", id: "s1" });

    expect(registry.isOpen("s1")).toBe(true);
    expect(store.remove).not.toHaveBeenCalled();
  });

  it("a turn that starts while the trash dialog is open is NOT deleted (the guard is asked twice)", async () => {
    // The dialog is human time: a parked message resumes, a timer fires, another panel
    // sends — and deleting (or rewinding!) a transcript under a live run is how a deleted
    // session came back with its row recreated by the run that kept writing.
    const { store, registry, provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    state.noAutoAlert = true;
    try {
      const p = handler({ type: "deleteSession", id: "s1" });
      const modal = cleanupModal(view);
      expect(modal).toBeTruthy();
      // The trash is answered by hand; everything AFTER it (the explanation) is auto-answered,
      // and a page waiting behind an unanswered modal defers its rebuilds (#3).
      state.noAutoAlert = false;

      rt.engine.beginSend(); // the session starts working while the question is on screen
      // `true` = the Delete answer (the panel's confirm maps to it; `rewind`/`empty` are the
      // extra actions).
      await handler({ type: "modalResponse", id: modal.modalId, value: true });
      await p;
    } finally {
      registry.get("s1")?.engine.endSend();
      state.noAutoAlert = false;
    }

    expect(store.remove).not.toHaveBeenCalled();
    expect(store.saveMessages).not.toHaveBeenCalled();
    expect(registry.isOpen("s1")).toBe(true);
    // …and the refusal is SAID, not a dead button that appears to have done nothing.
    const alerts = view.webview.postMessage.mock.calls
      .map((c: any[]) => c[0] as any)
      .filter((m) => m.type === "modal" && m.kind === "alert");
    expect(alerts.some((m) => m.title === "Session is working")).toBe(true);
  });

  it("names the session on every session-scoped post (a background compaction cannot hit the wrong tab)", async () => {
    const { provider } = buildHarness();
    const { handler, view } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "compact" });

    const posts = view.webview.postMessage.mock.calls.map((c: any[]) => c[0] as any);
    const start = posts.find((m) => m.type === "compactStart");
    const done = posts.find((m) => m.type === "compactDone");
    expect(start?.sessionId).toBe("s1");
    expect(done?.sessionId).toBe("s1");
  });

  it("refuses to rename a session that is still working", async () => {
    const { store, registry, provider } = buildHarness();
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    const rt = registry.get("s1")!;
    (rt.agent as { streaming: boolean }).streaming = true;

    await handler({ type: "renameSession", id: "s1" });

    expect(store.rename).not.toHaveBeenCalled();
  });
});
