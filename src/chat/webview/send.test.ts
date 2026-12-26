// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import { createSend, type SendDeps } from "./send";
import type { AttachedFile } from "./attachments";
import type { SessionInfo } from "./state";

function file(over: Partial<AttachedFile> = {}): AttachedFile {
  return { name: "notes.txt", path: "/w/notes.txt", size: 12, isImage: false, ...over };
}

interface Harness {
  /** Every side effect, in the order it happened. */
  calls: string[];
  /** What went to the host. */
  posts: Record<string, unknown>[];
  /** The bubbles the send painted: role, content, attachments — and the element itself. */
  painted: { role: string; content: string; attachments?: AttachedFile[]; el: HTMLElement }[];
  /** The element the turn must be able to take back. */
  optimistic: HTMLElement[];
  /** The action pill put on the live bubble. */
  pills: { el: HTMLElement; index: number; text: string; kind: string }[];
  press(): void;
  setText(text: string): void;
  setFiles(files: AttachedFile[]): void;
  setActive(active: boolean): void;
  setActiveId(id: string | undefined): void;
  setSessions(sessions: SessionInfo[]): void;
  setMode(mode: "queue" | "steer"): void;
}

function setup(over: Partial<SendDeps> = {}): Harness {
  const calls: string[] = [];
  const posts: Record<string, unknown>[] = [];
  const painted: { role: string; content: string; attachments?: AttachedFile[]; el: HTMLElement }[] = [];
  const optimistic: HTMLElement[] = [];
  const pills: { el: HTMLElement; index: number; text: string; kind: string }[] = [];
  let text = "hello";
  let files: AttachedFile[] = [];
  let active = false;
  let activeId: string | undefined = "s1";
  let sessions: SessionInfo[] = [{ id: "s1", name: "One", createdAt: 0, updatedAt: 0, messageCount: 0 }];
  let mode: "queue" | "steer" = "queue";

  const base: SendDeps = {
    clock: {
      activeId: () => activeId,
      sessions: () => sessions,
    },
    prompt: {
      text: () => text,
      clear: () => {
        calls.push("clearPrompt");
        text = "";
      },
    },
    files: {
      files: () => files,
      clear: () => {
        calls.push("clearFiles");
        files = [];
      },
    },
    drafts: {
      clear: (id: string | undefined) => calls.push("clearDraft:" + String(id)),
    },
    paint: {
      addMessage: (role, content, attachments) => {
        calls.push(`addMessage:${role}`);
        const el = document.createElement("div");
        painted.push({ role, content, attachments, el });
        return el;
      },
      attachActions: (el, index, content, kind) => {
        calls.push("attachActions");
        pills.push({ el, index, text: content, kind });
      },
    },
    turn: {
      begin: () => calls.push("begin"),
      markOptimistic: (el) => {
        calls.push("markOptimistic");
        optimistic.push(el);
      },
      takeHistoryIndex: () => {
        calls.push("takeHistoryIndex");
        return 7;
      },
      showWorking: () => calls.push("showWorking"),
    },
    run: {
      active: () => active,
      start: () => calls.push("startRun"),
    },
    wire: {
      post: (message) => {
        calls.push("post");
        posts.push(message as Record<string, unknown>);
      },
      nextPendingId: () => {
        calls.push("nextPendingId");
        return "p3";
      },
      mode: () => mode,
      renderHint: () => calls.push("renderHint"),
    },
    ...over,
  };
  const send = createSend(base);
  return {
    calls,
    posts,
    painted,
    optimistic,
    pills,
    press: () => send.press(),
    setText: (t) => (text = t),
    setFiles: (f) => (files = f),
    setActive: (a) => (active = a),
    setActiveId: (id) => (activeId = id),
    setSessions: (s) => (sessions = s),
    setMode: (m) => (mode = m),
  };
}

describe("createSend — the gesture", () => {
  it("does nothing at all with no session on screen", () => {
    const h = setup();
    h.setActiveId(undefined);
    h.press();
    expect(h.calls).toEqual([]);
    expect(h.posts).toEqual([]);
  });

  it("re-points a dead folder instead of sending", () => {
    const h = setup();
    h.setSessions([
      { id: "s1", name: "One", createdAt: 0, updatedAt: 0, messageCount: 0, folderMissing: true },
      { id: "s2", name: "Two", createdAt: 0, updatedAt: 0, messageCount: 0 },
    ]);
    h.press();
    expect(h.posts).toEqual([{ type: "openSessionFolder", id: "s1" }]);
    // Nothing was consumed: the box, its chips and the draft are still there for the retry.
    expect(h.calls).toEqual(["post"]);
  });

  it("sends normally when ANOTHER session is the one with a dead folder", () => {
    const h = setup();
    h.setSessions([
      { id: "s9", name: "Nine", createdAt: 0, updatedAt: 0, messageCount: 0, folderMissing: true },
      { id: "s1", name: "One", createdAt: 0, updatedAt: 0, messageCount: 0 },
    ]);
    h.press();
    expect(h.posts[0]).toMatchObject({ type: "send", text: "hello" });
  });

  it("sends normally when the session on screen is not in the list at all", () => {
    const h = setup();
    h.setSessions([]);
    h.press();
    expect(h.posts[0]).toMatchObject({ type: "send", text: "hello" });
  });

  it("asks again for a chip whose payload could not survive a reload — and sends nothing", () => {
    const h = setup();
    h.setText("look at this");
    h.setFiles([file({ name: "big.bin", needsReattach: true }), file({ name: "ok.txt" })]);
    h.press();
    expect(h.painted).toHaveLength(1);
    expect(h.painted[0].role).toBe("assistant");
    expect(h.painted[0].content).toBe('❌ Re-attach "big.bin": it was too large to keep across a reload.');
    // A LOCAL refusal: no host round-trip, and the box keeps what was typed.
    expect(h.posts).toEqual([]);
    expect(h.calls).not.toContain("clearPrompt");
    expect(h.calls).not.toContain("clearFiles");
    expect(h.calls).not.toContain("clearDraft:s1");
  });

  it("does not send an empty box — whitespace is not text", () => {
    const h = setup();
    h.setText("   ");
    h.press();
    expect(h.calls).toEqual([]);
  });

  it("sends chips alone when the box is empty", () => {
    const h = setup();
    h.setText("");
    h.setFiles([file()]);
    h.press();
    expect(h.posts[0]).toMatchObject({ type: "send", attachments: [file()] });
  });
});

describe("createSend — a session that works queues the message", () => {
  it("posts a pending message with an id and the steer mode, and paints nothing", () => {
    const h = setup();
    h.setActive(true);
    h.setMode("steer");
    h.setText("  carry on  ");
    h.press();
    expect(h.posts).toEqual([{ type: "send", mode: "steer", id: "p3", text: "carry on" }]);
    // No attachments key at all — the host must not receive an empty one.
    expect("attachments" in h.posts[0]).toBe(false);
    // The HOST owns the pending bubble: no optimistic bubble, no turn, no run started here.
    expect(h.painted).toEqual([]);
    expect(h.optimistic).toEqual([]);
    expect(h.calls).toEqual(["clearPrompt", "clearFiles", "clearDraft:s1", "nextPendingId", "post", "renderHint"]);
  });

  it("carries the chips when there are any", () => {
    const h = setup();
    h.setActive(true);
    h.setFiles([file({ name: "a.png", isImage: true })]);
    h.press();
    expect(h.posts[0]).toMatchObject({ attachments: [file({ name: "a.png", isImage: true })] });
  });
});

describe("createSend — a stopped session paints and starts the run", () => {
  it("runs the whole optimistic path in order", () => {
    const h = setup();
    h.setText("  hello  ");
    h.press();
    expect(h.calls).toEqual([
      "clearPrompt",
      "clearFiles",
      "clearDraft:s1",
      "begin",
      "addMessage:user",
      "markOptimistic",
      "takeHistoryIndex",
      "attachActions",
      "showWorking",
      "post",
      "startRun",
    ]);
    expect(h.posts).toEqual([{ type: "send", text: "hello" }]);
    // The bubble the turn may have to take back is the one just painted, the ONE instance.
    expect(h.painted).toHaveLength(1);
    expect(h.painted[0]).toMatchObject({ role: "user", content: "hello" });
    expect(h.optimistic).toHaveLength(1);
    expect(h.optimistic[0]).toBe(h.painted[0].el);
    // The pill carries the history index the host is about to append it at, and the ✂ kind.
    expect(h.pills).toHaveLength(1);
    expect(h.pills[0]).toMatchObject({ index: 7, text: "hello", kind: "cut" });
    expect(h.pills[0].el).toBe(h.painted[0].el);
  });

  it("sends the chips with the message and passes them to the bubble", () => {
    const h = setup();
    const chips = [file()];
    h.setFiles(chips);
    h.press();
    expect(h.posts).toEqual([{ type: "send", text: "hello", attachments: chips }]);
    expect(h.painted[0].attachments).toEqual(chips);
  });
});
