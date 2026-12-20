import { describe, expect, it } from "vitest";
import {
  compactTokens,
  contextOverAlert,
  contextOverSendNote,
  overContext,
  type ContextOverFacts,
} from "./context-over-notes";

const BLOCKED: ContextOverFacts = { used: 400_000, window: 144_000, reserve: 16_000, usable: 128_000 };

describe("context-over-notes", () => {
  it("prints token counts the way the footer does", () => {
    expect(compactTokens(0)).toBe("0");
    expect(compactTokens(999)).toBe("999");
    expect(compactTokens(1_000)).toBe("1k");
    expect(compactTokens(412_000)).toBe("412k");
    expect(compactTokens(1_500_000)).toBe("1.5M");
    expect(compactTokens(1_000_000)).toBe("1M");
  });

  it("is over the context only when the fill is STRICTLY above what it can read", () => {
    expect(overContext(BLOCKED)).toBe(true);
    expect(overContext({ ...BLOCKED, used: BLOCKED.usable })).toBe(false);
    expect(overContext({ ...BLOCKED, used: BLOCKED.usable - 1 })).toBe(false);
  });

  it("guards nothing when the context has no usable room at all", () => {
    // usable 0 means the numbers have not landed (or the window is all reserve): there is
    // nothing to compare against, so the panel must not refuse everything.
    expect(overContext({ used: 1, window: 0, reserve: 0, usable: 0 })).toBe(false);
  });

  it("says the numbers out loud in the refused-send note", () => {
    const note = contextOverSendNote(BLOCKED);
    expect(note).toContain("400k");
    expect(note).toContain("128k");
    expect(note).toContain("144k");
    expect(note).toContain("16k");
    expect(note).toContain("not sent");
  });

  it("puts the compaction BEFORE shrinking the context in the dialog", () => {
    // A compaction is refused while the span is bigger than the model can read, so the order
    // is not cosmetic: the smaller context is the LAST step, not the first.
    const { title, message } = contextOverAlert(BLOCKED);
    expect(title.length).toBeGreaterThan(0);
    expect(message).toContain("400k");
    expect(message).toContain("128k");
    const compact = message.indexOf("Compact");
    const shrink = message.indexOf("use a bigger model or context");
    expect(compact).toBeGreaterThan(-1);
    expect(shrink).toBeGreaterThan(compact);
  });
});
