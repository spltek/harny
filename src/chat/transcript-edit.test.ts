import { describe, expect, it } from "vitest";
import type { ChatMessage } from "../core/history/types";
import { SESSION_SETTING_KEYS } from "../core/sessions/types";
import { branchEnd, branchSettings, contextTokensOf, cutConfirm, cutPlan } from "./transcript-edit";

const user = (content = "u"): ChatMessage => ({ role: "user", content, timestamp: 1 });
const answer = (content = "a"): ChatMessage => ({ role: "assistant", content, timestamp: 2 });
const call = (...ids: string[]): ChatMessage => ({
  role: "assistant",
  content: "",
  toolCalls: ids.map((id) => ({ id, name: "Shell", arguments: {} })),
  timestamp: 2,
});
const result = (toolCallId: string): ChatMessage => ({
  role: "tool",
  content: "out",
  toolCallId,
  timestamp: 3,
});

describe("branchEnd", () => {
  it("copies the WHOLE turn the clicked reply belongs to", () => {
    // input(0) → call(1) → result(2) → answer(3), then the next turn starts at 4.
    const messages = [user(), call("c1"), result("c1"), answer(), user("next"), answer("after")];
    // Clicking any message of the first turn copies the four messages of the turn.
    for (const index of [0, 1, 2, 3]) expect(branchEnd(messages, index)).toBe(4);
    // Clicking the second turn's input reaches the end of the conversation.
    expect(branchEnd(messages, 4)).toBe(6);
  });

  it("stops at the end when the clicked message is the last turn", () => {
    const messages = [user(), answer()];
    expect(branchEnd(messages, 1)).toBe(2);
  });

  it("stops at the turn's INPUT when the turn itself is damaged", () => {
    // A broken history (a call with no results, written before the pairing rule):
    // the damage must not be copied, so the copy stops before the turn.
    const messages = [user("first"), answer("ok"), user("bad turn"), call("c1"), answer("interrupted")];
    expect(branchEnd(messages, 3)).toBe(2);
    // A turn ABOVE the damage is copied whole: the hurt turn is below the copy, not in it.
    expect(branchEnd(messages, 1)).toBe(2);
  });
});

describe("cutPlan", () => {
  it("drops the clicked message and the whole tail, snapping to the turn's input", () => {
    const messages = [user("first"), answer("ok"), user("second"), call("c1"), result("c1"), answer("done")];
    // Clicking anywhere inside the second turn cuts from its INPUT.
    for (const index of [2, 3, 4, 5]) {
      const plan = cutPlan(messages, index);
      expect(plan.kept).toEqual(messages.slice(0, 2));
      expect(plan.removed).toBe(4);
    }
  });

  it("removes everything when the cut lands on the first turn", () => {
    const messages = [user(), answer()];
    const plan = cutPlan(messages, 0);
    expect(plan.kept).toEqual([]);
    expect(plan.removed).toBe(2);
  });
});

describe("cutConfirm", () => {
  it("names a single removed message in the singular", () => {
    expect(cutConfirm(1)).toEqual({
      kind: "confirm",
      title: "Cut the conversation here?",
      message:
        "This permanently removes 1 message from this session (this message and everything after it). " +
        "The removed part is NOT kept — branch this session first if you want to preserve it.",
      confirmText: "Cut",
      danger: true,
    });
  });

  it("uses the plural for more than one", () => {
    expect(cutConfirm(3).message).toContain("removes 3 messages from this session");
  });

  it("uses the plural for zero too, so the text never reads '0 message'", () => {
    expect(cutConfirm(0).message).toContain("removes 0 messages from this session");
  });
});

describe("branchSettings", () => {
  it("copies EVERY per-session setting the source set, and only those", () => {
    const source: Record<string, unknown> = { id: "s1", name: "Docs", createdAt: 1 };
    for (const key of SESSION_SETTING_KEYS) source[key] = `value of ${key}`;
    const settings = branchSettings(source) as Record<string, unknown>;
    expect(Object.keys(settings).sort()).toEqual([...SESSION_SETTING_KEYS].sort());
    expect(settings[SESSION_SETTING_KEYS[0]]).toBe(`value of ${SESSION_SETTING_KEYS[0]}`);
  });

  it("leaves a field the source never set ABSENT, not written as a CLEAR", () => {
    const settings = branchSettings({ id: "s1", name: "Docs" }) as Record<string, unknown>;
    expect(settings).toEqual({});
    expect(Object.keys(settings)).toHaveLength(0);
  });

  it("keeps a falsy value, because it was SET", () => {
    const key = SESSION_SETTING_KEYS[0];
    const settings = branchSettings({ [key]: false }) as Record<string, unknown>;
    expect(settings).toEqual({ [key]: false });
  });

  it("copies nothing from an empty source", () => {
    expect(branchSettings({})).toEqual({});
  });
});

describe("contextTokensOf", () => {
  it("counts nothing for an empty transcript", () => {
    expect(contextTokensOf([])).toBe(0);
  });

  it("measures from the newest checkpoint, dropping UI-only rows", () => {
    // The window opens at the label of the newest checkpoint: what came before
    // it is not sent, so it must not count towards the metric.
    const before = [user("a".repeat(4000)), answer("b".repeat(4000))];
    const kept = [
      ...before,
      { role: "user", content: "label", synthetic: true, timestamp: 4 } as ChatMessage,
      { role: "assistant", content: "summary", synthetic: true, timestamp: 5 } as ChatMessage,
    ];
    const withoutCheckpoint = contextTokensOf(before);
    const withCheckpoint = contextTokensOf(kept);
    expect(withoutCheckpoint).toBeGreaterThan(0);
    expect(withCheckpoint).toBeGreaterThan(0);
    expect(withCheckpoint).toBeLessThan(withoutCheckpoint);
    // A UI-only notice after the checkpoint never reaches the provider.
    const notice: ChatMessage = { role: "assistant", content: "x".repeat(4000), timestamp: 6, uiOnly: true };
    expect(contextTokensOf([...kept, notice])).toBe(withCheckpoint);
  });
});
