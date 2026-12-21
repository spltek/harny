// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import { createCompositions, draftKey, MAX_PERSISTED_ATTACHMENT_BYTES, type Compositions } from "./composition";
import type { AttachedFile } from "./attachments";

/**
 * A session's draft, on its own: the text AND the attachments you had typed or picked for it.
 *
 * The rules worth pinning, because each of them is a bug the panel once had: an EMPTY box is not a
 * draft, a steer the run refused comes back into the composer of ITS session (never into the one on
 * screen by accident, never overwriting what is already there), a pasted screenshot's payload must
 * not travel with the webview state at full size, and a state written by an OLDER version (a bare
 * `drafts` map) must still load.
 */

let box: string;
let queued: AttachedFile[];
let activeId: string | undefined;
let state: Record<string, unknown> | undefined;
let resize: ReturnType<typeof vi.fn<() => void>>;
let focus: ReturnType<typeof vi.fn<() => void>>;
let comps: Compositions;

const file = (name: string, extra: Partial<AttachedFile> = {}): AttachedFile => ({
  name,
  path: `/here/${name}`,
  size: 10,
  isImage: false,
  ...extra,
});

beforeEach(() => {
  box = "";
  queued = [];
  activeId = "a";
  state = undefined;
  resize = vi.fn<() => void>();
  focus = vi.fn<() => void>();
  comps = createCompositions({
    activeId: () => activeId,
    text: () => box,
    setText: (text) => {
      box = text;
    },
    files: () => queued.slice(),
    replaceFiles: (files) => {
      queued = files.slice();
    },
    appendFiles: (files) => {
      queued = queued.concat(files);
    },
    resized: resize,
    focus,
    state: () => state,
    save: (next) => {
      state = next;
    },
  });
});

describe("draftKey", () => {
  it("keys the no-session slot as the empty string", () => {
    expect(draftKey(undefined)).toBe("");
    expect(draftKey("s1")).toBe("s1");
  });
});

describe("stash / restore", () => {
  it("parks text and files under the session and brings them back intact", () => {
    box = "half written";
    queued = [file("a.txt")];
    comps.stash("a");
    box = "";
    queued = [];
    comps.restore("a");
    expect(box).toBe("half written");
    expect(queued.map((f) => f.name)).toEqual(["a.txt"]);
    expect(resize).toHaveBeenCalled();
  });

  it("restores an empty box for a session that was never stashed", () => {
    box = "leftover";
    queued = [file("a.txt")];
    comps.restore("nobody");
    expect(box).toBe("");
    expect(queued).toEqual([]);
    expect(resize).toHaveBeenCalled();
  });

  it("gives the stashed files back as a copy, so editing the box cannot edit the draft", () => {
    queued = [file("a.txt")];
    comps.stash("a");
    queued = [];
    comps.restore("a");
    queued.push(file("intruder.txt"));
    queued = [];
    comps.restore("a");
    expect(queued.map((f) => f.name)).toEqual(["a.txt"]);
  });

  it("parks NOTHING for an empty box and drops what was parked there", () => {
    box = "old";
    comps.stash("a");
    box = "";
    queued = [];
    comps.stash("a");
    box = "other";
    comps.restore("a");
    expect(box).toBe("");
  });
});

describe("persist", () => {
  it("writes text and files into the webview state, keeping what the state already held", () => {
    state = { controlsCollapsed: true };
    box = "hello";
    queued = [file("a.txt", { content: "x" })];
    comps.stash("a");
    expect(state).toMatchObject({ controlsCollapsed: true });
    expect((state as { drafts: Record<string, string> }).drafts).toEqual({ a: "hello" });
    const files = (state as { draftFiles: Record<string, AttachedFile[]> }).draftFiles;
    expect(files.a).toEqual([{ name: "a.txt", path: "/here/a.txt", size: 10, isImage: false, content: "x" }]);
  });

  it("omits the text of a draft that has only files (and the files of one that has only text)", () => {
    box = "";
    queued = [file("a.txt")];
    comps.stash("a");
    expect((state as { drafts: Record<string, string> }).drafts).toEqual({});
    box = "text only";
    queued = [];
    comps.stash("b");
    const files = (state as { draftFiles: Record<string, AttachedFile[]> }).draftFiles;
    expect(Object.keys(files)).toEqual(["a"]);
  });

  it("keeps a payload that fits the budget", () => {
    box = "";
    const content = "x".repeat(MAX_PERSISTED_ATTACHMENT_BYTES);
    queued = [file("a.txt", { content })];
    comps.stash("a");
    const saved = (state as { draftFiles: Record<string, AttachedFile[]> }).draftFiles.a[0];
    expect(saved.content).toBe(content);
    expect(saved.needsReattach).toBeUndefined();
  });

  it("drops the payload past the budget but remembers the file, marked needsReattach", () => {
    box = "";
    const dataUri = `data:image/png;base64,${"x".repeat(MAX_PERSISTED_ATTACHMENT_BYTES)}`;
    queued = [file("shot.png", { isImage: true, dataUri, size: 4096 })];
    comps.stash("a");
    expect((state as { draftFiles: Record<string, AttachedFile[]> }).draftFiles.a[0]).toEqual({
      name: "shot.png",
      path: "/here/shot.png",
      size: 4096,
      isImage: true,
      needsReattach: true,
    });
  });

  it("keeps a dataUri that fits, and a file with no payload at all", () => {
    box = "";
    queued = [file("shot.png", { isImage: true, dataUri: "data:image/png;base64,AAAA" }), file("empty.txt")];
    comps.stash("a");
    const saved = (state as { draftFiles: Record<string, AttachedFile[]> }).draftFiles.a;
    expect(saved[0].dataUri).toBe("data:image/png;base64,AAAA");
    expect(saved[1].needsReattach).toBeUndefined();
    expect(saved[1].content).toBeUndefined();
  });
});

describe("load", () => {
  it("reads the historical text map (files untouched)", () => {
    state = { drafts: { a: "old text", b: "other" } };
    comps.load();
    comps.restore("a");
    expect(box).toBe("old text");
    expect(queued).toEqual([]);
    comps.restore("b");
    expect(box).toBe("other");
  });

  it("reads the attachments and keeps the text of the same key", () => {
    state = {
      drafts: { a: "with files" },
      draftFiles: { a: [{ name: "a.txt", path: "/here/a.txt", size: 3, isImage: false, content: "abc" }] },
    };
    comps.load();
    comps.restore("a");
    expect(box).toBe("with files");
    expect(queued).toEqual([{ name: "a.txt", path: "/here/a.txt", size: 3, isImage: false, content: "abc" }]);
  });

  it("revives a draft that has files only", () => {
    state = { draftFiles: { a: [{ name: "a.txt", path: "/p", size: 1, isImage: false }] } };
    comps.load();
    comps.restore("a");
    expect(box).toBe("");
    expect(queued.map((f) => f.name)).toEqual(["a.txt"]);
  });

  it("ignores a malformed entry and skips a key whose files were all malformed", () => {
    state = {
      draftFiles: {
        a: [{ path: "/no/name" }, null, "nope", { name: "ok.txt", path: 3, size: "big", isImage: "yes" }],
        b: [{ size: 1 }],
      },
    };
    comps.load();
    comps.restore("a");
    expect(queued).toEqual([{ name: "ok.txt", path: "", size: 0, isImage: false }]);
    queued = [file("kept.txt")];
    comps.restore("b");
    expect(queued).toEqual([]);
  });

  it("carries needsReattach across a reload", () => {
    state = { draftFiles: { a: [{ name: "gone.txt", path: "/gone", size: 9, isImage: false, needsReattach: true }] } };
    comps.load();
    comps.restore("a");
    expect(queued[0].needsReattach).toBe(true);
  });

  it("tolerates a state that is not an object, or has no drafts at all", () => {
    state = undefined;
    comps.load();
    state = { drafts: 7 as unknown as Record<string, string> };
    comps.load();
    comps.restore("a");
    expect(box).toBe("");
    expect(queued).toEqual([]);
  });
});

describe("returnSteer", () => {
  it("gives the words back to the LIVE box when it is their session, appending", () => {
    activeId = "a";
    box = "draft in progress";
    comps.returnSteer({ sessionId: "a", text: "the refused words", attachments: [file("a.txt")] });
    expect(box).toBe("draft in progress\n\nthe refused words");
    expect(queued.map((f) => f.name)).toEqual(["a.txt"]);
    expect(resize).toHaveBeenCalled();
    expect(focus).toHaveBeenCalled();
    // the live box is the session's draft: nothing is parked while you are still on it
    expect((state as { drafts?: Record<string, string> } | undefined)?.drafts).toBeUndefined();
  });

  it("puts the words in the box as-is when it is empty", () => {
    activeId = "a";
    comps.returnSteer({ sessionId: "a", text: "words" });
    expect(box).toBe("words");
    expect(queued).toEqual([]);
  });

  it("parks the words under their OWN session when it is in the background, without touching the box", () => {
    activeId = "a";
    box = "on screen";
    comps.returnSteer({ sessionId: "b", text: "background words", attachments: [file("b.txt")] });
    expect(box).toBe("on screen");
    expect(queued).toEqual([]);
    expect(focus).not.toHaveBeenCalled();
    activeId = "b";
    comps.restore("b");
    expect(box).toBe("background words");
    expect(queued.map((f) => f.name)).toEqual(["b.txt"]);
  });

  it("appends to a background session's parked draft instead of replacing it", () => {
    box = "first";
    comps.stash("b");
    comps.returnSteer({ sessionId: "b", text: "second" });
    comps.restore("b");
    expect(box).toBe("first\n\nsecond");
  });

  it("ignores a hand-back with neither words nor files", () => {
    activeId = "a";
    box = "on screen";
    comps.returnSteer({ sessionId: "a" });
    comps.returnSteer({ sessionId: "a", text: "", attachments: [] });
    comps.returnSteer({});
    expect(box).toBe("on screen");
    expect(focus).not.toHaveBeenCalled();
    expect((state as { drafts?: unknown } | undefined)?.drafts).toBeUndefined();
  });

  it("tolerates a hand-back with a malformed attachments field", () => {
    activeId = "a";
    comps.returnSteer({ sessionId: "a", text: "words", attachments: "nope" as unknown as AttachedFile[] });
    expect(box).toBe("words");
    expect(queued).toEqual([]);
  });
});

describe("clear / prune", () => {
  it("drops the draft of a session whose message was sent", () => {
    box = "gone soon";
    comps.stash("a");
    comps.clear("a");
    comps.restore("a");
    expect(box).toBe("");
    expect((state as { drafts: Record<string, string> }).drafts).toEqual({});
  });

  it("clears the no-session slot too", () => {
    box = "orphan";
    comps.stash(undefined);
    comps.clear(undefined);
    comps.restore(undefined);
    expect(box).toBe("");
  });

  it("frees the drafts of closed sessions and keeps the open ones", () => {
    box = "one";
    comps.stash("a");
    box = "two";
    comps.stash("b");
    box = "no session";
    comps.stash(undefined);
    comps.prune(["b"]);
    comps.restore("a");
    expect(box).toBe("");
    comps.restore("b");
    expect(box).toBe("two");
    comps.restore(undefined);
    expect(box).toBe("no session");
  });
});
