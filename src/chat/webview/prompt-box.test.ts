// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import { createPromptBox } from "./prompt-box";

/**
 * THE PROMPT BOX: it grows to its content and scrolls past the cap, a swallowed gesture gets its
 * text back at the caret (undo stack intact), and focus is one call.
 *
 * The height cases use a fake box because jsdom has no layout (scrollHeight is always 0), and a
 * real textarea for the caret, because `setRangeText` is the whole point of `insert`.
 */
function fakeBox(opts: { scrollHeight?: number; value?: string; start?: number | null; end?: number | null } = {}) {
  const style: Record<string, string> = {};
  const box = {
    style,
    value: opts.value ?? "",
    scrollHeight: opts.scrollHeight ?? 0,
    selectionStart: opts.start === undefined ? 0 : opts.start,
    selectionEnd: opts.end === undefined ? 0 : opts.end,
    setRangeText: vi.fn(),
    focus: vi.fn(),
  };
  const slash = { update: vi.fn() };
  const prompt = createPromptBox({ input: box as unknown as HTMLTextAreaElement, slash });
  return { box, style, slash, prompt };
}

describe("the height", () => {
  it("measures from scratch every time — the old height cannot hold the box open", () => {
    const { box, style, prompt } = fakeBox({ scrollHeight: 90 });
    style.height = "200px";
    prompt.resize();
    expect(box.style.height).toBe("90px");
  });

  it("keeps the content height while it is under the cap, and stays hidden-scroll", () => {
    const { style, prompt } = fakeBox({ scrollHeight: 90 });
    prompt.resize();
    expect(style.height).toBe("90px");
    expect(style.overflowY).toBe("hidden");
  });

  it("stops AT the cap and scrolls once the content reaches it", () => {
    const { style, prompt } = fakeBox({ scrollHeight: 900 });
    prompt.resize();
    expect(style.height).toBe("240px");
    expect(style.overflowY).toBe("auto");
  });

  it("treats the cap itself as reached: exactly 240px already scrolls", () => {
    const { style, prompt } = fakeBox({ scrollHeight: 240 });
    prompt.resize();
    expect(style.height).toBe("240px");
    expect(style.overflowY).toBe("auto");
  });

  it("one pixel under the cap does not scroll yet", () => {
    const { style, prompt } = fakeBox({ scrollHeight: 239 });
    prompt.resize();
    expect(style.height).toBe("239px");
    expect(style.overflowY).toBe("hidden");
  });

  it("resets to `auto` BEFORE measuring, or it would measure the height it just set", () => {
    // A box whose scrollHeight is only honest while its inline height says `auto`: measuring the
    // 200px left over from the last resize would report a much taller box than there is.
    const writes: string[] = [];
    const style: Record<string, string> = {};
    Object.defineProperty(style, "height", {
      get: () => writes[writes.length - 1] ?? "",
      set: (value: string) => writes.push(value),
    });
    const box = {
      style,
      value: "",
      get scrollHeight() {
        return style.height === "auto" ? 90 : 700;
      },
      selectionStart: 0,
      selectionEnd: 0,
      setRangeText: vi.fn(),
      focus: vi.fn(),
    };
    createPromptBox({
      input: box as unknown as HTMLTextAreaElement,
      slash: { update: vi.fn() },
    }).resize();
    expect(writes[0]).toBe("auto");
    expect(style.height).toBe("90px");
    expect(style.overflowY).toBe("hidden");
  });
});

describe("inserting text at the caret", () => {
  it("puts the text between the selection and leaves the caret after it", () => {
    const input = document.createElement("textarea");
    input.value = "hello world";
    input.setSelectionRange(6, 11);
    const slash = { update: vi.fn() };
    createPromptBox({ input, slash }).insert("there");
    expect(input.value).toBe("hello there");
    expect(input.selectionStart).toBe(11);
  });

  it("replaces the selected range, never appending silently", () => {
    const input = document.createElement("textarea");
    input.value = "abcdef";
    input.setSelectionRange(1, 4);
    createPromptBox({ input, slash: { update: vi.fn() } }).insert("X");
    expect(input.value).toBe("aXef");
  });

  it("an empty string changes nothing and wakes nobody", () => {
    const { box, slash, prompt } = fakeBox({ value: "kept", start: 2, end: 2 });
    prompt.insert("");
    expect(box.setRangeText).not.toHaveBeenCalled();
    expect(slash.update).not.toHaveBeenCalled();
    expect(box.focus).not.toHaveBeenCalled();
  });

  it("resizes, re-reads the slash menu and focuses — in that order", () => {
    const input = document.createElement("textarea");
    input.value = "ab";
    input.setSelectionRange(2, 2);
    const order: string[] = [];
    const slash = {
      update: vi.fn(() => {
        order.push("slash");
      }),
    };
    const focus = vi.spyOn(input, "focus").mockImplementation(() => {
      order.push("focus");
    });
    createPromptBox({ input, slash }).insert("c");
    expect(slash.update).toHaveBeenCalledTimes(1);
    expect(focus).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["slash", "focus"]);
  });

  it("with no caret at all, the text lands at the END of what is there", () => {
    const { box, prompt } = fakeBox({ value: "abc", start: null, end: null });
    prompt.insert("d");
    expect(box.setRangeText).toHaveBeenCalledWith("d", 3, 3, "end");
  });

  it("a collapsed caret with no end falls back to the start it just read", () => {
    const { box, prompt } = fakeBox({ value: "abcdef", start: 4, end: null });
    prompt.insert("Z");
    expect(box.setRangeText).toHaveBeenCalledWith("Z", 4, 4, "end");
  });
});

describe("focus", () => {
  it("is a plain focus on the box", () => {
    const { box, prompt } = fakeBox();
    prompt.focus();
    expect(box.focus).toHaveBeenCalledTimes(1);
  });
});
