// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import { createThinkingBlock } from "./thinking-block";
import { THINKING_LABEL } from "./transcript-render";

/**
 * A THINKING BLOCK is either live or history, and the two must not be confused: only the live one
 * pulses and is offered to Focus. A re-render that pulses forever, or that re-opens half the
 * transcript on a `refresh`, is the bug this rule exists to prevent.
 */
function harness() {
  const block = document.createElement("div");
  const thinking = vi.fn(() => block);
  const pulse = vi.fn();
  const focus = vi.fn();
  const add = createThinkingBlock({ thinking, pulse, focus });
  return { block, thinking, pulse, focus, add };
}

describe("the label and the arguments the transcript gets", () => {
  it("defaults to the panel's own label, and passes the text and the slot through", () => {
    const { thinking, add } = harness();
    const before = document.createElement("p");
    add("step by step", before);
    expect(thinking).toHaveBeenCalledWith(THINKING_LABEL, "step by step", before);
  });

  it("takes the caller's label when one is given, even an empty one", () => {
    const { thinking, add } = harness();
    add("why", null, { label: "Reasoning" });
    expect(thinking).toHaveBeenCalledWith("Reasoning", "why", null);
    const empty = harness();
    empty.add("why", null, { label: "" });
    expect(empty.thinking).toHaveBeenCalledWith("", "why", null);
  });

  it("returns the block it built", () => {
    const { block, add } = harness();
    expect(add("text")).toBe(block);
  });
});

describe("a live block", () => {
  it("pulses, is marked streaming and is offered to Focus", () => {
    const { block, pulse, focus, add } = harness();
    add("thinking…");
    expect(block.classList.contains("streaming")).toBe(true);
    expect(pulse).toHaveBeenCalledWith(block);
    expect(focus).toHaveBeenCalledWith(block);
  });

  it("does the same when the caller only asks for the label", () => {
    const { pulse, focus, add } = harness();
    add("thinking…", null, { label: "Reasoning" });
    expect(pulse).toHaveBeenCalledTimes(1);
    expect(focus).toHaveBeenCalledTimes(1);
  });
});

describe("a block replayed from history", () => {
  it("stays quiet: no pulse, no streaming class, and Focus never sees it", () => {
    const { block, pulse, focus, add } = harness();
    add("what it said before", null, { pulse: false });
    expect(block.classList.contains("streaming")).toBe(false);
    expect(pulse).not.toHaveBeenCalled();
    expect(focus).not.toHaveBeenCalled();
  });

  it("still gets built and placed — only the live machinery is skipped", () => {
    const { thinking, add } = harness();
    const before = document.createElement("p");
    const out = add("what it said before", before, { pulse: false });
    expect(thinking).toHaveBeenCalledWith(THINKING_LABEL, "what it said before", before);
    expect(out).toBeInstanceOf(HTMLDivElement);
  });
});
