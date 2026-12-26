import { describe, expect, it } from "vitest";
import type { ChatMessage } from "../core/history/types";
import {
  CLEANUP_DELETE,
  CLEANUP_EMPTY,
  CLEANUP_REWIND,
  cleanupAnswer,
  cleanupAnswerFromPick,
  cleanupMessage,
  cleanupPanelRequest,
  cleanupPickItems,
  cleanupPlan,
  isRewindable,
  nameTaken,
  nameTakenAlert,
} from "./session-cleanup";

/** A plain message. */
function msg(text: string): ChatMessage {
  return { role: "user", content: text } as ChatMessage;
}

/** A compaction checkpoint: the label + the summary that opens the window on it. */
function checkpoint(): ChatMessage[] {
  return [
    { role: "user", content: "label", synthetic: true } as ChatMessage,
    { role: "user", content: "summary", synthetic: true } as ChatMessage,
  ];
}

describe("cleanupMessage", () => {
  it("names the session and explains all three answers", () => {
    expect(cleanupMessage("Fix the build")).toBe(
      'What do you want to do with "Fix the build"?\n\n' +
        "Rewind: keep the session up to its first compaction summary and drop everything after it.\n" +
        "Empty: keep the session and its settings, drop the whole transcript.\n" +
        "Delete: remove the session itself, transcript and settings included.",
    );
  });
});

describe("cleanupPickItems", () => {
  it("offers Rewind only when there is a summary to rewind to", () => {
    // The words themselves: the panel and the message box show these exact labels.
    expect(cleanupPickItems(true)).toEqual(["Delete", "Rewind to first summary", "Empty transcript"]);
    expect(cleanupPickItems(false)).toEqual(["Delete", "Empty transcript"]);
    expect(CLEANUP_DELETE).toBe("Delete");
    expect(CLEANUP_REWIND).toBe("Rewind to first summary");
    expect(CLEANUP_EMPTY).toBe("Empty transcript");
  });
});

describe("cleanupAnswerFromPick", () => {
  it("maps each window item to its answer", () => {
    expect(cleanupAnswerFromPick(CLEANUP_DELETE)).toBe("delete");
    expect(cleanupAnswerFromPick(CLEANUP_REWIND)).toBe("rewind");
    expect(cleanupAnswerFromPick(CLEANUP_EMPTY)).toBe("empty");
  });

  it("treats a dismissed dialog as no answer", () => {
    expect(cleanupAnswerFromPick(undefined)).toBeUndefined();
    expect(cleanupAnswerFromPick("something else")).toBeUndefined();
  });
});

describe("cleanupAnswer", () => {
  it("reads the panel's confirm button as Delete and its extra actions by value", () => {
    expect(cleanupAnswer(true)).toBe("delete");
    expect(cleanupAnswer("rewind")).toBe("rewind");
    expect(cleanupAnswer("empty")).toBe("empty");
  });

  it("treats a cancelled dialog as no answer", () => {
    expect(cleanupAnswer(false)).toBeUndefined();
    expect(cleanupAnswer(undefined)).toBeUndefined();
    expect(cleanupAnswer("nonsense")).toBeUndefined();
  });
});

describe("cleanupPanelRequest", () => {
  it("asks the same question as the window dialog, with a second step per answer", () => {
    const req = cleanupPanelRequest("Docs", true);
    expect(req.kind).toBe("alert");
    expect(req.alertKind).toBe("confirm");
    expect(req.title).toBe("Delete or empty session");
    expect(req.message).toBe(cleanupMessage("Docs"));
    expect(req.confirmText).toBe("Delete");
    expect(req.danger).toBe(true);
    expect(req.confirm).toEqual({
      title: "Delete the session permanently?",
      message:
        '"Docs" is removed with its transcript and its settings, and it disappears from every list. There is no undo.',
      confirmText: "Yes, delete it",
    });
  });

  it("enables Rewind and says what it keeps when there is a summary", () => {
    const actions = cleanupPanelRequest("Docs", true).extraActions as Record<string, unknown>[];
    expect(actions).toHaveLength(2);
    expect(actions[0]).toEqual({
      value: "rewind",
      text: "Rewind",
      title: "Keep everything up to the first compaction summary and drop what came after it",
      disabled: false,
      confirm: {
        title: "Rewind to the first summary?",
        message:
          'Everything after the first compaction summary of "Docs" is dropped. The summary itself and what came before it stay. There is no undo.',
        confirmText: "Yes, rewind",
      },
    });
  });

  it("shows Rewind DISABLED and says why when there is no summary", () => {
    // Hidden in the window dialog, disabled in the panel: the set of answers must not move.
    const actions = cleanupPanelRequest("Docs", false).extraActions as Record<string, unknown>[];
    expect(actions[0].disabled).toBe(true);
    expect(actions[0].title).toBe("This session has no summary to rewind to yet");
  });

  it("always offers Empty, with its own second step", () => {
    const actions = cleanupPanelRequest("Docs", false).extraActions as Record<string, unknown>[];
    expect(actions[1]).toEqual({
      value: "empty",
      text: "Empty",
      title: "Keep the session and its settings, drop the whole transcript",
      confirm: {
        title: "Empty the transcript?",
        message:
          '"Docs" keeps its name, its settings and its place in the list, but every message is dropped. There is no undo.',
        confirmText: "Yes, empty it",
      },
    });
  });
});

describe("isRewindable", () => {
  it("needs a checkpoint in the transcript", () => {
    expect(isRewindable([msg("hello")])).toBe(false);
    expect(isRewindable([msg("hello"), ...checkpoint(), msg("after")])).toBe(true);
  });

  it("is false for an empty transcript", () => {
    expect(isRewindable([])).toBe(false);
  });
});

describe("cleanupPlan", () => {
  it("empties the transcript", () => {
    expect(cleanupPlan("empty", [msg("a"), msg("b")])).toEqual({ action: "rewrite", messages: [] });
  });

  it("rewinds to the END of the first checkpoint, keeping it and what came before", () => {
    const current = [msg("before"), ...checkpoint(), msg("after")];
    const plan = cleanupPlan("rewind", current);
    expect(plan).toEqual({ action: "rewrite", messages: current.slice(0, 3) });
  });

  it("refuses a rewind when there is no checkpoint, rather than emptying", () => {
    // A rewind that landed at 0 would be an EMPTY wearing another name.
    expect(cleanupPlan("rewind", [msg("a")])).toEqual({ action: "none" });
  });

  it("deletes the session", () => {
    expect(cleanupPlan("delete", [msg("a")])).toEqual({ action: "delete" });
  });
});

describe("nameTaken", () => {
  const sessions = [{ id: "a", name: "Fix the build" }, { id: "b", name: "Docs" }, { id: "c" }];

  it("matches ignoring case and surrounding space", () => {
    expect(nameTaken(sessions, "  fix THE build ")).toBe(true);
  });

  it("ignores case and space on the STORED name too", () => {
    expect(nameTaken([{ id: "a", name: "  Docs  " }], "docs")).toBe(true);
  });

  it("excludes the session being renamed, so a same-name rename is allowed", () => {
    expect(nameTaken(sessions, "Fix the build", "a")).toBe(false);
    expect(nameTaken(sessions, "Docs", "a")).toBe(true);
  });

  it("treats a session with no stored name as an empty name", () => {
    // `(s.name || "")`, exactly as before the extraction: an empty name does collide with it.
    expect(nameTaken(sessions, "")).toBe(true);
    expect(nameTaken(sessions, "Docs")).toBe(true);
  });

  it("does not count a name that is nowhere in the list", () => {
    expect(nameTaken(sessions, "Other")).toBe(false);
  });

  it("says nothing is taken in an empty list", () => {
    expect(nameTaken([], "Docs")).toBe(false);
  });
});

describe("nameTakenAlert", () => {
  it("names the collision in the error", () => {
    expect(nameTakenAlert("Docs")).toEqual({
      kind: "error",
      title: "Name already in use",
      message: 'A session named "Docs" already exists in this workspace. Pick another name.',
    });
  });
});
