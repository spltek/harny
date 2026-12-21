// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import { createToolOutput, type ToolOutputDeps } from "./tool-output";

/**
 * THE TOOL BUBBLE'S OUTPUT, on its own: a diff fence becomes the third section of the bubble, the
 * truncated-read trailer stays plain text, and colouring happens only when the language can be
 * PROVED (the file the call named, or text that parses as JSON).
 */

let deps: ToolOutputDeps & { syncLedger: ReturnType<typeof vi.fn<() => void>> };
let out: ReturnType<typeof createToolOutput>;

function bubble(args: unknown): { pre: HTMLPreElement; details: HTMLElement } {
  const el = document.createElement("div");
  el.className = "msg tool";
  const argsEl = document.createElement("div");
  argsEl.className = "tool-args";
  argsEl.textContent = JSON.stringify(args);
  const details = document.createElement("div");
  details.className = "tool-details";
  const output = document.createElement("div");
  output.className = "tool-output";
  const pre = document.createElement("pre");
  const section = document.createElement("div");
  section.className = "tool-result";
  section.appendChild(pre);
  output.appendChild(section);
  details.appendChild(argsEl);
  details.appendChild(output);
  el.appendChild(details);
  document.body.appendChild(el);
  return { pre, details };
}

beforeEach(() => {
  document.body.innerHTML = "";
  deps = { syncLedger: vi.fn<() => void>() };
  out = createToolOutput(deps);
});

describe("the fence", () => {
  const text = "one\ntwo\n```diff\n@@ -1 +1 @@\n-a\n+b\n```\nthree";

  it("a ```diff fence is REMOVED from the output and becomes its own section", () => {
    const { pre, details } = bubble({ path: "src/a.ts" });
    out.renderToolOutput(pre, text);
    expect(pre.textContent).not.toContain("@@ -1 +1 @@");
    expect(pre.textContent).toContain("one");
    expect(pre.textContent).toContain("three");
    const diff = details.querySelector(".tool-diff")!;
    expect(diff).not.toBeNull();
    expect(diff.textContent).toContain("Diff");
    expect(diff.querySelector(".fd-add")!.textContent).toBe("+b");
    expect(diff.querySelector(".fd-del")!.textContent).toBe("-a");
  });

  it("a degenerate fence with no body leaves the raw text alone and creates no section", () => {
    const { pre, details } = bubble({ path: "src/a.ts" });
    out.renderToolOutput(pre, "```diff\n\n```");
    expect(details.querySelector(".tool-diff")).toBeNull();
    expect(pre.textContent).toBe("```diff\n\n```");
  });

  it("the stat the fence carries wins over the counted one, and its label line is eaten", () => {
    const { pre, details } = bubble({ path: "src/a.ts" });
    out.renderToolOutput(pre, "Edited src/a.ts\nDiff (+7/-2):\n```diff\n-a\n+b\n```");
    expect(details.querySelector(".fd-stat")!.textContent).toBe("+7/-2");
    expect(pre.textContent).toBe("Edited src/a.ts");
  });

  it("with no stat the counts are computed from the body", () => {
    const { pre, details } = bubble({ path: "src/a.ts" });
    out.renderToolOutput(pre, text);
    expect(details.querySelector(".fd-stat")!.textContent).toBe("+1/−1");
  });

  it("re-rendering the same bubble replaces the section instead of stacking a second one", () => {
    const { pre, details } = bubble({ path: "src/a.ts" });
    out.renderToolOutput(pre, text);
    out.renderToolOutput(pre, text);
    expect(details.querySelectorAll(".tool-diff").length).toBe(1);
  });

  it("every rebuilt section tells the ledger the box moved", () => {
    const { pre } = bubble({ path: "src/a.ts" });
    out.renderToolOutput(pre, text);
    expect(deps.syncLedger).toHaveBeenCalledTimes(1);
  });

  it("no tool-details means no section is written anywhere", () => {
    const pre = document.createElement("pre");
    document.body.appendChild(pre);
    out.renderToolOutput(pre, text);
    expect(document.querySelector(".tool-diff")).toBeNull();
  });

  it("lines are coloured by the language of the file the call named", () => {
    const { pre, details } = bubble({ path: "src/a.ts" });
    out.renderToolOutput(pre, "```diff\n@@ -1 +1 @@\n-const a = 1;\n+const b = 2;\n```");
    const add = details.querySelector(".fd-add")!;
    expect(add.querySelector("span")).not.toBeNull(); // Prism tokens, not bare text
    expect(details.querySelector(".fd-hunk")!.textContent).toBe("@@ -1 +1 @@");
  });

  it("an unknown extension falls back to plain diff colouring", () => {
    const { pre, details } = bubble({ path: "notes.zzz" });
    out.renderToolOutput(pre, "```diff\n-a\n+b\n```");
    const add = details.querySelector(".fd-add")!;
    expect(add.querySelector("span")).toBeNull();
    expect(add.textContent).toBe("+b");
  });
});

describe("the output itself", () => {
  it("plain output stays plain text", () => {
    const { pre } = bubble({ command: "ls -la" });
    out.renderToolOutput(pre, "total 0\ndrwxr-xr-x  2 me staff 64");
    expect(pre.innerHTML).not.toContain("<span");
    expect(pre.textContent).toContain("total 0");
  });

  it("a file with a known language is tokenized", () => {
    const { pre } = bubble({ path: "src/a.ts" });
    out.renderToolOutput(pre, "const a = 1;\n");
    expect(pre.querySelector("span")).not.toBeNull();
  });

  it("the truncated-read trailer stays TEXT, after the tokens", () => {
    const { pre } = bubble({ path: "src/a.ts" });
    const trailer = "\n\n[Truncated: lines 1-5 of 40]";
    out.renderToolOutput(pre, "const a = 1;" + trailer);
    expect(pre.textContent).toContain("[Truncated: lines 1-5 of 40]");
    // …and it is not inside a token: the last child text node carries it verbatim.
    expect(pre.innerHTML.endsWith("[Truncated: lines 1-5 of 40]")).toBe(true);
  });

  it("the trailer is recognised whatever the size of its numbers", () => {
    const { pre } = bubble({ path: "src/a.ts" });
    const trailer = "[Truncated: lines 12-345 of 6789]";
    out.renderToolOutput(pre, "const a = 1;\n\n" + trailer);
    // A three-group pattern that only matched single digits would leave the note inside the
    // tokens — where the last character of the HTML is a tag, not the note.
    expect(pre.innerHTML.endsWith(trailer)).toBe(true);
  });

  it("only a trailer at the very END of the output is a trailer", () => {
    const { pre } = bubble({ path: "src/a.ts" });
    // Same text, mid-output: the note is ordinary output, and the renderer must hand back
    // exactly the text it was given (slicing a match that is not the tail eats the end).
    const text = "const a = 1;\n\n[Truncated: lines 1-5 of 40]\nafter";
    out.renderToolOutput(pre, text);
    expect(pre.textContent).toBe(text);
  });

  it("JSON proves itself: an object with no file hint is still coloured", () => {
    const { pre } = bubble({ tool: "x" });
    out.renderToolOutput(pre, '{"a": 1}');
    expect(pre.querySelector("span")).not.toBeNull();
  });

  it("a bare text that only STARTS like JSON is not coloured", () => {
    const { pre } = bubble({ tool: "x" });
    out.renderToolOutput(pre, "{not json at all");
    expect(pre.querySelector("span")).toBeNull();
    expect(pre.textContent).toBe("{not json at all");
  });
});

describe("the language hint", () => {
  it("the file's language wins over the text's", () => {
    const { pre } = bubble({ path: "src/a.ts" });
    expect(out.langHintOf(pre, '{"a":1}')).toBe("typescript");
  });

  it("no path: JSON or nothing — a shell listing is not a language", () => {
    const { pre } = bubble({ command: "ls" });
    expect(out.langHintOf(pre, '{"a":1}')).toBe("json");
    expect(out.langHintOf(pre, "hello")).toBeUndefined();
  });

  it("the path comes from THIS bubble's own args", () => {
    const { pre } = bubble({ path: "" });
    expect(out.extractPath(pre)).toBeUndefined();
  });
});

describe("looksLikeJson", () => {
  it("accepts an object and an array, parses them, rejects everything else", () => {
    expect(out.looksLikeJson('{"a":1}')).toBe(true);
    expect(out.looksLikeJson("  [1,2]")).toBe(true);
    expect(out.looksLikeJson("plain")).toBe(false);
    expect(out.looksLikeJson("{oops}")).toBe(false);
    expect(out.looksLikeJson('"a string"')).toBe(false);
  });
});
