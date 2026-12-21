// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { vi } from "vitest";
import {
  posted,
  PARALLEL_ON,
  loadView,
  messagesElLastContent,
  hostMessage,
  setupFixture,
} from "../../../tests/helpers/view-harness.test-utils";
import { tipTextOf } from "./tips";

// ONE fixture for the whole panel: every test starts from the same clean DOM, empty outbox and
// fresh module (see setupFixture in the harness).
beforeEach(() => {
  setupFixture();
});

describe("view webview client — tools, diffs, syntax colouring and sub-agents", () => {
  it("renders the diff as a third section (Diff) inside the tool bubble", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    hostMessage({ type: "toolCall", id: "d1", name: "Edit", arguments: { path: "/workspace/src/a.js" } });
    hostMessage({
      type: "toolResult",
      toolCallId: "d1",
      output: "Applied edit a.js.\n\nDiff (+1/-1):\n```diff\n@@ -1,2 +1,2 @@\n-old\n+new\n```",
      isError: false,
    });
    // The OUTPUT pre keeps the plain feedback text, with the diff fence removed.
    const result = document.querySelector(".msg.tool .tool-result") as HTMLElement;
    expect(result?.textContent).toContain("Applied edit a.js.");
    expect(result?.textContent).not.toContain("```diff");
    // The Diff section sits INSIDE the tool bubble, in the collapsed details.
    const details = document.querySelector(".msg.tool .tool-details");
    const diff = details?.querySelector(".tool-diff");
    expect(diff).not.toBeNull();
    expect(diff?.querySelector(".fd-stat")?.textContent).toBe("+1/-1");
    expect(diff?.querySelector(".fd-add")?.textContent).toBe("+new");
    expect(diff?.querySelector(".fd-del")?.textContent).toBe("-old");
    expect(diff?.querySelector(".fd-hunk")?.textContent).toContain("@@");
    // Ordering inside the bubble: Input → Output → Diff.
    const sections = [...(details?.querySelectorAll(".tool-label") ?? [])].map((l) => l.textContent);
    expect(sections).toEqual(["Input", "Output", "Diff"]);
    // the tool header shows the target file path after the tool name
    const toolEl = document.querySelector(".msg.tool");
    expect(toolEl?.querySelector(".tool-path")?.textContent).toBe("/workspace/src/a.js");
    // NO separate diff bubble anymore
    expect(document.querySelector(".msg.file-diff")).toBeNull();
  });

  it("does NOT colorize a plain output that merely starts with '-' and adds no bubble", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    hostMessage({ type: "toolCall", id: "l1", name: "Shell", arguments: { command: "ls -la" } });
    hostMessage({
      type: "toolResult",
      toolCallId: "l1",
      output: "-rw-r--r-- 1 user staff 123 file.txt\n-rw-r--r-- 1 user staff 456 other.ts",
      isError: false,
    });
    const result = document.querySelector(".msg.tool .tool-result") as HTMLElement;
    expect(result?.textContent).toContain("-rw-r--r--");
    expect(document.querySelector(".tool-diff")).toBeNull();
    // a Shell call shows its command in the header chip
    expect(document.querySelector(".msg.tool .tool-path")?.textContent).toBe("ls -la");
  });

  it("colours a tool's INPUT (always JSON) and keeps the text the Diff parses", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    hostMessage({ type: "toolCall", id: "hl1", name: "Read", arguments: { path: "/w/a.ts", offset: 2 } });
    hostMessage({ type: "toolResult", toolCallId: "hl1", output: "nothing here", isError: false });
    const args = document.querySelector(".msg.tool .tool-args") as HTMLElement;
    // JSON properties are tokens, so the Input reads like the data it is…
    expect(args.querySelector(".token.property")?.textContent).toBe('"path"');
    // …and not one character moved: this is what `extractPath` parses to find the file (and thus
    // the language of the OUTPUT) and what the Diff section is built from.
    expect(JSON.parse(args.textContent!)).toEqual({ path: "/w/a.ts", offset: 2 });
    expect(document.querySelector(".msg.tool .tool-path")?.textContent).toBe("/w/a.ts");
  });

  it("colours an OUTPUT that IS JSON, even when no file is involved (an MCP call, a listing)", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    hostMessage({ type: "toolCall", id: "js1", name: "mcp__demo__list", arguments: { query: "x" } });
    hostMessage({
      type: "toolResult",
      toolCallId: "js1",
      output: '{\n  "items": [\n    { "id": 1, "name": "a" }\n  ]\n}',
      isError: false,
    });
    const result = document.querySelector(".msg.tool .tool-result") as HTMLElement;
    // No path anywhere on this bubble: the PROOF that it is JSON is the parse, and it is enough.
    expect(result.querySelector(".token.property")?.textContent).toBe('"items"');
    expect(JSON.parse(result.textContent!)).toMatchObject({ items: [{ id: 1, name: "a" }] });
  });

  it("colours a JSON ARRAY output too (the other half of what `JSON.parse` accepts)", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    hostMessage({ type: "toolCall", id: "js3", name: "mcp__demo__rows", arguments: {} });
    hostMessage({
      type: "toolResult",
      toolCallId: "js3",
      output: '[\n  { "id": 1 },\n  { "id": 2 }\n]',
      isError: false,
    });
    const result = document.querySelector(".msg.tool .tool-result") as HTMLElement;
    expect(result.querySelector(".token.property")?.textContent).toBe('"id"');
  });

  it("sees JSON behind LEADING whitespace (a shell answers with a blank line first)", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    hostMessage({ type: "toolCall", id: "js5", name: "mcp__demo__list", arguments: {} });
    hostMessage({ type: "toolResult", toolCallId: "js5", output: '\n  { "items": [] }', isError: false });
    const result = document.querySelector(".msg.tool .tool-result") as HTMLElement;
    expect(result.querySelector(".token.property")?.textContent).toBe('"items"');
  });

  it("does NOT colour a bare JSON SCALAR: `null` or `42` is a value, not a document", async () => {
    // `null` and `42` are valid JSON — which is exactly why the brace check exists: the rule is
    // "an object or an array", and a single token has nothing to paint.
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    hostMessage({ type: "toolCall", id: "js6", name: "mcp__demo__scalar", arguments: {} });
    hostMessage({ type: "toolResult", toolCallId: "js6", output: "null", isError: false });
    const result = document.querySelector(".msg.tool .tool-result") as HTMLElement;
    expect(result.querySelector(".token")).toBeNull();
    expect(result.textContent).toBe("null");
  });

  it("gives the FILE's language priority over the JSON it happens to contain", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    hostMessage({ type: "toolCall", id: "js4", name: "Read", arguments: { path: "a.ts" } });
    // A .ts file whose body is JSON: the FILE says TypeScript, and a file's extension is the
    // stronger fact — `tsconfig.json` is read as a .ts file, not guessed from its braces.
    hostMessage({ type: "toolResult", toolCallId: "js4", output: '{ "a": 1 }', isError: false });
    const result = document.querySelector(".msg.tool .tool-result") as HTMLElement;
    // Painted as TS (no JSON `property` token), and the text is intact either way.
    expect(result.textContent).toBe('{ "a": 1 }');
  });

  it("leaves an output that only LOOKS like JSON plain (a truncated object parses for nobody)", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    hostMessage({ type: "toolCall", id: "js2", name: "mcp__demo__stream", arguments: {} });
    hostMessage({ type: "toolResult", toolCallId: "js2", output: '{"items": [{"id": 1', isError: false });
    const result = document.querySelector(".msg.tool .tool-result") as HTMLElement;
    expect(result.querySelector(".token")).toBeNull();
    expect(result.textContent).toBe('{"items": [{"id": 1');
  });

  it("colours an OUTPUT only when the file it came from has a language the bundle knows", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    hostMessage({ type: "toolCall", id: "hl2", name: "Read", arguments: { path: "/w/a.ts" } });
    hostMessage({ type: "toolResult", toolCallId: "hl2", output: "const a = 1;", isError: false });
    const result = document.querySelector(".msg.tool .tool-result") as HTMLElement;
    expect(result.querySelector(".token.keyword")?.textContent).toBe("const");
    expect(result.textContent).toBe("const a = 1;");
  });

  it("leaves a Shell output PLAIN (stdout is not a language)", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    hostMessage({ type: "toolCall", id: "hl3", name: "Shell", arguments: { command: "cat a.ts" } });
    hostMessage({ type: "toolResult", toolCallId: "hl3", output: "const a = 1;", isError: false });
    const result = document.querySelector(".msg.tool .tool-result") as HTMLElement;
    // The INPUT has a language (it is JSON, always). The output does not: the command mentions a
    // file, and a command line is not a language declaration — that would be a guess.
    expect(result.querySelector(".token")).toBeNull();
    expect(result.textContent).toBe("const a = 1;");
  });

  it("keeps the `[Truncated: …]` trailer of a Read as TEXT, not as code", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    hostMessage({ type: "toolCall", id: "hl4", name: "Read", arguments: { path: "/w/a.ts" } });
    hostMessage({
      type: "toolResult",
      toolCallId: "hl4",
      output: "const a = 1;\n\n[Truncated: lines 1-2 of 900]",
      isError: false,
    });
    const result = document.querySelector(".msg.tool .tool-result") as HTMLElement;
    expect(result.querySelector(".token.keyword")?.textContent).toBe("const");
    // The note ABOUT the file is not the file: it must not come back painted as source.
    const tokens = [...result.querySelectorAll(".token")].map((t) => t.textContent).join("");
    expect(tokens).not.toContain("Truncated");
    expect(result.textContent).toBe("const a = 1;\n\n[Truncated: lines 1-2 of 900]");
  });

  it("shows the glob pattern after the tool name for Glob", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    hostMessage({ type: "toolCall", id: "g1", name: "Glob", arguments: { glob_pattern: "**/*.ts" } });
    hostMessage({
      type: "toolResult",
      toolCallId: "g1",
      output: "/w/a.ts\n/w/b.ts",
      isError: false,
    });
    expect(document.querySelector(".msg.tool .tool-path")?.textContent).toBe("**/*.ts");
  });

  it("a SUB-AGENT's tool calls live in its own log, not in the transcript", async () => {
    // A sub-agent's events arrive as `subagent_event` — nested lines in the Delegate's bubble — and
    // never as tool results of this conversation. That is the right ownership, and it was ACCIDENTAL
    // once: this test makes it a rule, so a refactor that funnels sub-agent results through the
    // common path cannot silently adopt a sub-agent's work as the orchestrator's own.
    await loadView();
    hostMessage({ type: "status", active: true });
    hostMessage({ type: "toolCall", id: "d1", name: "Delegate", arguments: { goal: "do things" } });
    hostMessage({
      type: "subagentEvent",
      toolCallId: "d1",
      event: { type: "tool_call", toolCall: { id: "s1", name: "Read", arguments: { path: "a.ts" } } },
    });
    hostMessage({
      type: "subagentEvent",
      toolCallId: "d1",
      event: {
        type: "tool_result",
        toolResult: { toolCallId: "s1", output: "const a = 1;", isError: false },
      },
    });
    // Not a bubble of its own in the transcript…
    expect(document.querySelectorAll("#messages .msg.tool:not(.subagent)")).toHaveLength(0);
    // …and not lost either: the call is a nested line in the sub-agent log.
    expect(document.querySelector(".sa-tool")).toBeTruthy();
  });

  it("a DESTRUCTIVE answer asks once more, in the same dialog, and only then posts it", async () => {
    // The trash asks delete / rewind / empty — three answers that cannot be undone. Picking one is
    // not an answer any more: it turns the dialog into "are you sure?", with the consequences named
    // and the SAFE button focused, so a doubled Enter cannot confirm.
    await loadView();
    hostMessage({
      type: "modal",
      kind: "alert",
      modalId: 7,
      alertKind: "confirm",
      title: "Delete or empty session",
      message: "What do you want to do?",
      confirmText: "Delete",
      danger: true,
      confirm: {
        title: "Delete the session permanently?",
        message: "There is no undo.",
        confirmText: "Yes, delete it",
      },
      extraActions: [
        {
          value: "empty",
          text: "Empty",
          confirm: { title: "Empty the transcript?", message: "There is no undo.", confirmText: "Yes, empty it" },
        },
        { value: "keep", text: "Keep", title: "no consequences" },
      ],
    });
    const ok = document.getElementById("alert-ok") as HTMLButtonElement;
    const cancel = document.getElementById("alert-cancel") as HTMLButtonElement;
    const extras = (): HTMLButtonElement[] => [
      ...document.querySelectorAll<HTMLButtonElement>("#alert-modal .alert-extra"),
    ];
    const title = (): string => document.getElementById("alert-title")!.textContent ?? "";
    const byText = (t: string): HTMLButtonElement => extras().find((b) => b.textContent === t)!;

    posted.length = 0;
    // 1. A DESTRUCTIVE answer does not execute: the dialog changes question.
    byText("Empty").click();
    expect(posted).toHaveLength(0); // nothing answered yet
    expect(title()).toBe("Empty the transcript?");
    expect(ok.textContent).toBe("Yes, empty it");
    expect(extras()).toHaveLength(0); // the other answers are gone: it is a different question
    expect(document.activeElement).toBe(cancel); // the safe choice has the focus

    // 2. Confirming posts THAT answer (not `true`).
    ok.click();
    expect(posted).toContainEqual({ type: "modalResponse", id: 7, value: "empty" });

    // 3. Cancelling the second step answers nothing at all: the host sees `false` and leaves the
    //    session alone. It must NOT fall back to the previous answer.
    hostMessage({
      type: "modal",
      kind: "alert",
      modalId: 8,
      alertKind: "confirm",
      title: "Delete or empty session",
      message: "What do you want to do?",
      confirmText: "Delete",
      danger: true,
      extraActions: [{ value: "empty", text: "Empty", confirm: { title: "Empty?", message: "No undo." } }],
    });
    posted.length = 0;
    byText("Empty").click();
    cancel.click();
    expect(posted).toContainEqual({ type: "modalResponse", id: 8, value: false });
  });

  it("the scale's explanation is a CATALOG KEY that the host's number fills", async () => {
    // The alert says WHY the range is what it is: detected (and then the slider can only lower it)
    // or unknown. The NUMBER is data and comes from the host; the SENTENCE is not, and lives in the
    // catalog with every other explanation — which is what lets these two fields sit above
    // `#alert-modal` (z-index 110) and still show a card: the card is the topmost layer (120).
    await loadView();
    const fields = (hintKey: string, hintArgs?: { tokens: number }) => [
      {
        key: "contextWindow",
        label: "Context window",
        min: 1000,
        max: 2_048_000,
        step: 1000,
        value: 128_000,
        hintKey,
        hintArgs,
      },
      {
        key: "outputTokens",
        label: "Max output tokens",
        min: 256,
        max: 512_000,
        step: 256,
        value: 16_384,
        hintKey: "alert.outUnknown",
      },
    ];
    const open = (payload: unknown[]): void => {
      hostMessage({
        type: "modal",
        kind: "alert",
        modalId: 22,
        alertKind: "info",
        title: "Model limits unknown",
        message: "set the two values",
        confirmText: "Apply",
        fields: payload,
      });
    };
    const targets = (): HTMLElement[] => [
      ...document.querySelectorAll<HTMLElement>("#alert-fields .num-range"),
      ...document.querySelectorAll<HTMLElement>("#alert-fields .num-input"),
    ];

    open(fields("alert.detected", { tokens: 128_000 }));
    // BOTH controls of a field wear the same explanation: the slider and the box are one control.
    expect(targets()).toHaveLength(4);
    expect(targets().map(tipTextOf)).toEqual([
      "Detected for this model: 128000 tokens. The slider can only lower it.",
      "Unknown: the response budget the server accepts. Too high and the request is refused.",
      "Detected for this model: 128000 tokens. The slider can only lower it.",
      "Unknown: the response budget the server accepts. Too high and the request is refused.",
    ]);

    // No `title` anywhere: a second copy of the sentence is exactly what the catalog exists to stop.
    expect(targets().filter((t) => t.hasAttribute("title"))).toEqual([]);

    // The unknown case is its OWN key, not the detected one with the number missing (a `{tokens}`
    // left in place would be a visible placeholder, and i18n records it as a hole).
    open(fields("alert.ctxUnknown"));
    expect(targets().map(tipTextOf)[0]).toBe(
      "Unknown: set the window the server really serves (the file name of a GGUF often says it).",
    );
    // …and a field with NO key shows no card at all, rather than an empty one.
    open(fields(""));
    expect(targets().map(tipTextOf)).toEqual([
      "",
      "Unknown: the response budget the server accepts. Too high and the request is refused.",
      "",
      "Unknown: the response budget the server accepts. Too high and the request is refused.",
    ]);
  });

  it("an alert can ASK for numbers: two sliders, answered as an object", async () => {
    await loadView();
    const reset = (): void => {
      posted.length = 0;
    };
    hostMessage({
      type: "modal",
      kind: "alert",
      modalId: 21,
      alertKind: "info",
      title: "Model limits unknown",
      message: "set the two values",
      confirmText: "Apply",
      fields: [
        { key: "contextWindow", label: "Context window", min: 1000, max: 2_048_000, step: 1000, value: 128_000 },
        { key: "outputTokens", label: "Max output tokens", min: 256, max: 512_000, step: 256, value: 16_384 },
      ],
    });
    const ok = document.getElementById("alert-ok") as HTMLButtonElement;
    const ranges = [...document.querySelectorAll<HTMLInputElement>("#alert-fields .num-range")];
    const values = (): string[] =>
      [...document.querySelectorAll<HTMLInputElement>("#alert-fields .num-input")].map((e) => e.value);
    const labels = (): string[] =>
      [...document.querySelectorAll("#alert-fields .alert-field-label")].map((e) => e.textContent ?? "");

    // Two sliders, each pre-filled with the value IN USE and showing its scale.
    expect(ranges).toHaveLength(2);
    expect(ranges[0].min).toBe("1000");
    expect(ranges[0].max).toBe("2048000");
    expect(ranges[1].min).toBe("256");
    expect(ranges[1].max).toBe("512000");
    expect(values()).toEqual(["128000", "16384"]);
    expect(labels()[0]).toContain("Context window");
    expect(labels()[0]).toContain("→");

    // Dragging updates the label live; OK answers with the TWO numbers, keyed as asked.
    ranges[0].value = "32000";
    ranges[0].dispatchEvent(new Event("input"));
    ranges[1].value = "4096";
    ranges[1].dispatchEvent(new Event("input"));
    expect(values()).toEqual(["32000", "4096"]);
    reset();
    ok.click();
    expect(posted).toContainEqual({
      type: "modalResponse",
      id: 21,
      value: { contextWindow: 32000, outputTokens: 4096 },
    });

    // The rows belong to the ALERT: the next plain one must not re-use them.
    hostMessage({ type: "modal", kind: "alert", modalId: 22, alertKind: "info", title: "Heads up", message: "done" });
    expect(document.querySelectorAll("#alert-fields .num-range")).toHaveLength(0);
    expect(document.getElementById("alert-fields")!.classList.contains("hidden")).toBe(true);
    reset();
    ok.click();
    expect(posted).toContainEqual({ type: "modalResponse", id: 22, value: true });
  });

  it("the PRIMARY answer has its second step too — and a plain alert keeps the old behaviour", async () => {
    await loadView();
    hostMessage({
      type: "modal",
      kind: "alert",
      modalId: 9,
      alertKind: "confirm",
      title: "Delete session",
      message: "Are you sure?",
      confirmText: "Delete",
      danger: true,
      confirm: { title: "Delete permanently?", message: "No undo.", confirmText: "Yes, delete it" },
    });
    const ok = document.getElementById("alert-ok") as HTMLButtonElement;
    posted.length = 0;
    ok.click();
    expect(posted).toHaveLength(0); // the first click only asks
    expect(document.getElementById("alert-title")!.textContent).toBe("Delete permanently?");
    ok.click();
    expect(posted).toContainEqual({ type: "modalResponse", id: 9, value: true });

    // No `confirm` declared = one click, as before: not every question is destructive.
    hostMessage({
      type: "modal",
      kind: "alert",
      modalId: 10,
      alertKind: "confirm",
      title: "Rename?",
      message: "sure?",
      confirmText: "OK",
    });
    posted.length = 0;
    (document.getElementById("alert-ok") as HTMLButtonElement).click();
    expect(posted).toContainEqual({ type: "modalResponse", id: 10, value: true });
  });

  it("shows a chip for the subject of a web search, a fetched URL and a linter check", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    hostMessage({ type: "toolCall", id: "ws", name: "WebSearch", arguments: { search_term: "harny vs code" } });
    hostMessage({ type: "toolResult", toolCallId: "ws", output: "results", isError: false });
    hostMessage({ type: "toolCall", id: "wf", name: "WebFetch", arguments: { url: "https://example.com" } });
    hostMessage({ type: "toolResult", toolCallId: "wf", output: "<html>", isError: false });
    hostMessage({ type: "toolCall", id: "rl", name: "ReadLints", arguments: { paths: ["a.ts", "b.ts"] } });
    hostMessage({ type: "toolResult", toolCallId: "rl", output: "No linter errors found.", isError: false });

    const chips = [...document.querySelectorAll(".msg.tool .tool-path")].map((c) => c.textContent);
    expect(chips).toEqual(["harny vs code", "https://example.com", "a.ts, b.ts"]);
  });

  it("renders a Write preview as an all-additions diff bubble", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    hostMessage({ type: "toolCall", id: "w1", name: "Write", arguments: { path: "/w/style.css" } });
    hostMessage({
      type: "toolResult",
      toolCallId: "w1",
      output:
        "Successfully wrote 12 bytes to /w/style.css\n\nDiff (+3/-0):\n```diff\n@@ -0,0 +1,3 @@\n+.a {}\n+.b {}\n+.c {}\n```",
      isError: false,
    });
    const diff = document.querySelector(".msg.tool .tool-diff");
    expect(diff).not.toBeNull();
    expect(diff?.querySelectorAll(".fd-add").length).toBe(3);
    expect(diff?.querySelectorAll(".fd-del").length).toBe(0);
    // the target path appears in the tool header path chip (not in a bubble header)
    expect(document.querySelector(".msg.tool .tool-path")?.textContent).toBe("/w/style.css");
  });

  it("applies syntax highlighting to code lines for a known language (.ts)", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    hostMessage({ type: "toolCall", id: "h1", name: "Edit", arguments: { path: "/w/component.ts" } });
    hostMessage({
      type: "toolResult",
      toolCallId: "h1",
      output: "Diff (+1/-1):\n```diff\n@@ -1,1 +1,1 @@\n-const old: number = 1;\n+const fresh: number = 2;\n```",
      isError: false,
    });
    const add = document.querySelector(".msg.tool .tool-diff .fd-add");
    expect(add).not.toBeNull();
    // the diff prefix stays plain text, the code is tokenized by Prism
    expect(add?.textContent).toContain("+const");
    expect(add?.querySelector(".token.keyword")?.textContent).toBe("const");
    expect(add?.querySelectorAll(".token").length ?? 0).toBeGreaterThan(1);
  });

  it("keeps plain text (no token spans) for unknown languages", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    hostMessage({ type: "toolCall", id: "t1", name: "Edit", arguments: { path: "/w/notes.txt" } });
    hostMessage({
      type: "toolResult",
      toolCallId: "t1",
      output: "Diff (+1/-1):\n```diff\n@@ -1,1 +1,1 @@\n-hello\n+world\n```",
      isError: false,
    });
    const add = document.querySelector(".msg.tool .tool-diff .fd-add") as HTMLElement;
    expect(add?.textContent).toBe("+world");
    expect(add?.querySelector(".token")).toBeNull();
  });

  it("keeps thinking collapsed and renders the tool name with collapsed details", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    expect((document.getElementById("working-bar") as HTMLElement).classList.contains("hidden")).toBe(false);

    hostMessage({ type: "thinkingDelta", content: "thinking" });
    const liveBlock = document.querySelector(".thinking-block") as HTMLElement;
    // Live: the collapsed thinking block pulses while it reasons.
    expect(liveBlock.classList.contains("streaming")).toBe(true);
    hostMessage({ type: "toolCall", id: "c1", name: "read_file", arguments: { path: "/x" } });
    // Switching to a tool phase settles the thinking (no more animation).
    expect(liveBlock.classList.contains("streaming")).toBe(false);
    expect(liveBlock.classList.contains("settling")).toBe(true);
    hostMessage({ type: "toolResult", toolCallId: "c1", output: "content", isError: false });
    hostMessage({ type: "textDelta", content: "Answers" });
    hostMessage({ type: "done" });

    // Thinking stays as a collapsed block even while/after streaming,
    // tool details collapsed, result last.
    const thinking = document.querySelector(".thinking-block .thinking-body") as HTMLElement;
    expect(thinking.classList.contains("collapsed")).toBe(true);
    expect((document.querySelector(".thinking-header .toggle") as HTMLElement).classList.contains("is-open")).toBe(
      false,
    );
    const tool = document.querySelector(".msg.tool") as HTMLElement;
    expect(tool.textContent).toContain("read_file");
    expect(tool.querySelector(".tool-details")?.classList.contains("collapsed")).toBe(true);
    expect(tool.querySelector(".tool-name")?.textContent).toContain("read_file");
    // …and the unknown mark is DRAWN now, not an emoji: one artwork family, same 13px box.
    expect(tool.querySelector(".tool-name svg")).toBeTruthy();
    expect(tool.querySelector(".tool-name")?.textContent).not.toContain("🔧");
    // final answer is the last assistant bubble
    expect(messagesElLastContent()).toContain("Answers");
  });

  it("gives a tool call the mark of ITS tool, not a generic wrench", async () => {
    await loadView();
    hostMessage({ type: "toolCall", id: "t1", name: "StrReplace", arguments: { path: "a.ts" } });
    hostMessage({ type: "toolCall", id: "t2", name: "mcp__fs__read_file", arguments: { path: "b.ts" } });
    const [swap, plug] = Array.from(document.querySelectorAll(".msg.tool .tool-name")) as HTMLElement[];

    // A known tool wears its own artwork and no emoji at all…
    expect(swap.querySelector("svg")).toBeTruthy();
    expect(swap.textContent).toContain("StrReplace");
    expect(swap.textContent).not.toContain("🔧");

    // …every MCP tool wears the same plug, whatever the server calls it…
    expect(plug.querySelector("svg")).toBeTruthy();
    expect(plug.querySelector("svg")?.innerHTML).toContain("M5.5 7.5h13"); // the plug body
    expect(plug.textContent).toContain("mcp__fs__read_file");
  });

  it("marks a name that carried the ARGUMENTS instead of painting it as a tool", async () => {
    // A real transcript: a provider handed over a second call named `Greplike" string="true`
    // (the arguments landed in the name field). Painted like any other tool, that bubble read
    // as "Grep has no icon" — it is not Grep, and it is not a tool at all.
    await loadView();
    hostMessage({ type: "toolCall", id: "bad", name: 'Greplike" string="true', arguments: {} });
    const card = document.querySelector(".msg.tool") as HTMLElement;
    const name = card.querySelector(".tool-name") as HTMLElement;

    // The wrongness is said in the header itself, not only in the output.
    expect(card.dataset.toolInvalid).toBe("1");
    expect(name.textContent).toContain('Greplike" string="true');
    // A real tool is NOT marked: the rule must not leak onto every bubble.
    hostMessage({ type: "toolCall", id: "good", name: "Grep", arguments: { pattern: "x" } });
    const cards = document.querySelectorAll(".msg.tool");
    expect((cards[cards.length - 1] as HTMLElement).dataset.toolInvalid).toBeUndefined();
  });

  it("clamps a runaway name but keeps the whole text in the title", async () => {
    // Unclamped, a 200-char "name" pushes the header apart and the reader cannot tell where
    // the name ends; the title is where the exact emission stays available.
    await loadView();
    const long = "Grep" + "x".repeat(200);
    hostMessage({ type: "toolCall", id: "long", name: long, arguments: {} });
    const name = document.querySelector(".msg.tool .tool-name") as HTMLElement;

    expect(name.textContent).toContain("…");
    expect(name.textContent).not.toContain(long);
    expect(name.getAttribute("title")).toBe(long);
  });

  it("labels BOTH writing accesses Build (one mode, one word) and keeps the raw access in the tooltip", async () => {
    await loadView();
    hostMessage(PARALLEL_ON);
    for (const [id, access] of [
      ["w1", "write"],
      ["c1", "create"],
    ] as const) {
      hostMessage({
        type: "toolCall",
        id,
        name: "Delegate",
        arguments: { id, goal: `Touch ${access} target`, access, resources: ["src/a.ts"] },
      });
    }
    const chips = [...document.querySelectorAll(".subagent-chip")].filter(
      (c) => !c.classList.contains("parallel") && !c.classList.contains("res"),
    ) as HTMLElement[];
    // Same label for both — the two would otherwise read as different kinds of sub-agent —
    // while the CLASS stays the raw access (that is what the colours are keyed on).
    expect(chips.map((c) => c.textContent)).toEqual(["Build", "Build"]);
    expect(chips[0].classList.contains("access-write")).toBe(true);
    expect(chips[1].classList.contains("access-create")).toBe(true);
    // The distinction is not thrown away: MODIFY vs CREATE is in the tooltip.
    expect(chips[0].getAttribute("title")).toContain("MODIFY");
    expect(chips[1].getAttribute("title")).toContain("CREATE");
  });

  it("renders a dedicated sub-agent bubble for Delegate calls with a live status", async () => {
    await loadView();
    hostMessage(PARALLEL_ON);
    hostMessage({
      type: "toolCall",
      id: "s1",
      name: "Delegate",
      arguments: {
        id: "A",
        goal: "Analyze src/fetch.ts",
        access: "read",
        resources: ["src/fetch.ts"],
        // `parallel` is RETIRED from the schema (nothing in the host ever read it;
        // batching is decided from resources + after). The panel still renders it
        // when a model sends it, because the argument block is a faithful
        // transcript of what the model wrote — this fixture keeps that path alive.
        parallel: "yes",
        role: "analyst",
      },
    });
    const bubble = document.querySelector(".msg.tool.subagent") as HTMLElement;
    expect(bubble).toBeTruthy();
    // A placeholder id ("A") is REPLACED by the goal snippet, so the header
    // says what the sub-agent does; the full goal stays in the title.
    expect(bubble.querySelector(".tool-name")?.textContent).toContain('Sub-agent "Analyze src/fetch.ts"');
    expect(bubble.querySelector(".subagent-name")?.textContent).toContain("Analyze src/fetch.ts");
    expect(bubble.querySelector(".subagent-role")?.textContent).toBe("analyst");
    expect(bubble.querySelector(".subagent-goal")?.textContent).toContain("Analyze src/fetch.ts");
    // A freshly-planned delegate is QUEUED (the cap may hold it back); it only
    // flips to running when the host says it actually started.
    expect(bubble.querySelector(".subagent-status")?.classList.contains("queued")).toBe(true);
    expect(bubble.querySelector(".subagent-chip.access-read")).toBeTruthy();
    // The chip says the MODE (the panel's own word), not the raw access the model asked for…
    const accessChip = bubble.querySelector(".subagent-chip.access-read") as HTMLElement;
    expect(accessChip.textContent).toBe("Analyze");
    // …and the precise permission behind it is one hover away.
    expect(accessChip.getAttribute("title")).toContain("read-only");
    expect(bubble.querySelector(".subagent-chip.parallel")).toBeTruthy();
    expect([...bubble.querySelectorAll(".subagent-chip.res")].map((c) => c.textContent)).toEqual(["src/fetch.ts"]);

    hostMessage({ type: "subagentStart", toolCallId: "s1" });
    expect(bubble.querySelector(".subagent-status")?.classList.contains("running")).toBe(true);
    // The BUBBLE pulses while running (phase-locked to the shared clock), not
    // the status chip.
    expect(bubble.classList.contains("subagent-running")).toBe(true);
    expect(bubble.style.animationDelay).not.toBe("");

    hostMessage({ type: "toolResult", toolCallId: "s1", output: '🔁 Sub-agent "A" report:\nfindings', isError: false });
    expect(bubble.querySelector(".subagent-status")?.classList.contains("done")).toBe(true);
    // Pulse settled: no longer running, fading back to its resting edge.
    expect(bubble.classList.contains("subagent-running")).toBe(false);
    expect(bubble.classList.contains("subagent-settling")).toBe(true);
    expect(bubble.style.animationDelay).toBe("");
    expect(bubble.querySelector(".tool-result")?.textContent).toContain("findings");
  });

  it("streams a sub-agent's live thinking/text/tools into its bubble", async () => {
    await loadView();
    hostMessage(PARALLEL_ON);
    hostMessage({
      type: "toolCall",
      id: "s1",
      name: "Delegate",
      arguments: { id: "A", goal: "g", access: "read", resources: ["a.ts"] },
    });
    hostMessage({ type: "subagentStart", toolCallId: "s1" });
    hostMessage({ type: "subagentEvent", toolCallId: "s1", event: { type: "thinking_delta", content: "reasoning" } });
    hostMessage({
      type: "subagentEvent",
      toolCallId: "s1",
      event: { type: "tool_call", toolCall: { id: "t1", name: "Read", arguments: { path: "a.ts" } } },
    });
    hostMessage({
      type: "subagentEvent",
      toolCallId: "s1",
      event: { type: "tool_result", toolResult: { toolCallId: "t1", output: "data", isError: false } },
    });
    hostMessage({ type: "subagentEvent", toolCallId: "s1", event: { type: "text_delta", content: "partial answer" } });

    const bubble = document.querySelector(".msg.tool.subagent") as HTMLElement;
    expect(bubble.querySelector(".sa-thinking")?.textContent).toContain("reasoning");
    // The TASK area is the Delegate's arguments: coloured as JSON, like a tool's Input — and the
    // text is untouched (Prism escapes what it emits), because the panel parses these args back.
    const task = bubble.querySelector(".tool-args") as HTMLElement;
    expect(task.querySelector(".token.property")?.textContent).toBe('"id"'); // the first key, coloured
    expect(JSON.parse(task.textContent!)).toMatchObject({ id: "A", goal: "g", access: "read" });

    const tool = bubble.querySelector(".sa-tool") as HTMLElement;
    expect(tool.textContent).toContain("Read");
    expect(tool.classList.contains("ok")).toBe(true);
    expect(bubble.querySelector(".sa-answer")?.textContent).toContain("partial answer");
  });

  it("keeps the nested answer in ONE block when the sub-agent reasons mid-answer (same rule as the chat)", async () => {
    // The nested stream and the main transcript must follow the SAME rule: a reasoning
    // phase never splits an answer. This one was already right (it accumulates into one
    // .sa-answer); the chat stream was not. Pinned here so they cannot drift apart again.
    await loadView();
    hostMessage(PARALLEL_ON);
    hostMessage({
      type: "toolCall",
      id: "s1",
      name: "Delegate",
      arguments: { id: "A", goal: "g", access: "read", resources: ["a.ts"] },
    });
    hostMessage({ type: "subagentStart", toolCallId: "s1" });

    hostMessage({
      type: "subagentEvent",
      toolCallId: "s1",
      event: { type: "text_delta", content: "I read the files and " },
    });
    hostMessage({
      type: "subagentEvent",
      toolCallId: "s1",
      event: { type: "thinking_delta", content: "now let me sort out my thoughts" },
    });
    hostMessage({
      type: "subagentEvent",
      toolCallId: "s1",
      event: { type: "text_delta", content: "I conclude it is fine." },
    });

    const answers = document.querySelectorAll(".sa-answer");
    expect(answers).toHaveLength(1);
    expect(answers[0].textContent).toContain("I read the files and I conclude it is fine.");
    expect(document.querySelector(".sa-thinking")?.textContent).toContain("now let me sort out my thoughts");
  });

  it("sub-agent bubbles are collapsed by default and expand on click", async () => {
    await loadView();
    hostMessage(PARALLEL_ON);
    hostMessage({
      type: "toolCall",
      id: "s1",
      name: "Delegate",
      arguments: { id: "A", goal: "g", access: "read", resources: ["a.ts"] },
    });
    const bubble = document.querySelector(".msg.tool.subagent") as HTMLElement;
    const body = bubble.querySelector(".subagent-body") as HTMLElement;
    expect(body.classList.contains("collapsed")).toBe(true);
    expect(bubble.querySelector(".tool-toggle")?.classList.contains("is-open") ?? false).toBe(false);

    (bubble.querySelector(".subagent-header") as HTMLElement).click();
    expect(body.classList.contains("collapsed")).toBe(false);
    expect(bubble.querySelector(".tool-toggle")?.classList.contains("is-open") ?? false).toBe(true);
  });

  it("marks a failed nested tool line in red", async () => {
    await loadView();
    hostMessage(PARALLEL_ON);
    hostMessage({
      type: "toolCall",
      id: "s1",
      name: "Delegate",
      arguments: { id: "A", goal: "g", access: "read", resources: ["a.ts"] },
    });
    hostMessage({
      type: "subagentEvent",
      toolCallId: "s1",
      event: { type: "tool_call", toolCall: { id: "t1", name: "Read", arguments: {} } },
    });
    hostMessage({
      type: "subagentEvent",
      toolCallId: "s1",
      event: { type: "tool_result", toolResult: { toolCallId: "t1", output: "boom", isError: true } },
    });
    const tool = document.querySelector(".sa-tool") as HTMLElement;
    expect(tool.classList.contains("err")).toBe(true);
  });

  it("ignores nested events for an unknown sub-agent (no crash, no log)", async () => {
    await loadView();
    expect(() =>
      hostMessage({ type: "subagentEvent", toolCallId: "nope", event: { type: "text_delta", content: "x" } }),
    ).not.toThrow();
    expect(document.querySelector(".sa-log")).toBe(null);
  });

  it("routes nested events to the right bubble when several sub-agents run", async () => {
    await loadView();
    hostMessage(PARALLEL_ON);
    hostMessage({
      type: "toolCall",
      id: "s1",
      name: "Delegate",
      arguments: { id: "A", goal: "a", access: "read", resources: ["a.ts"] },
    });
    hostMessage(PARALLEL_ON);
    hostMessage({
      type: "toolCall",
      id: "s2",
      name: "Delegate",
      arguments: { id: "B", goal: "b", access: "read", resources: ["b.ts"] },
    });
    hostMessage({ type: "subagentEvent", toolCallId: "s1", event: { type: "text_delta", content: "alpha" } });
    hostMessage({ type: "subagentEvent", toolCallId: "s2", event: { type: "text_delta", content: "beta" } });
    const bubbles = document.querySelectorAll(".msg.tool.subagent");
    expect(bubbles[0].querySelector(".sa-answer")?.textContent?.trim()).toBe("alpha");
    expect(bubbles[1].querySelector(".sa-answer")?.textContent?.trim()).toBe("beta");
  });

  it("flips a sub-agent to done as soon as its own done event arrives", async () => {
    await loadView();
    hostMessage(PARALLEL_ON);
    hostMessage({
      type: "toolCall",
      id: "s1",
      name: "Delegate",
      arguments: { id: "A", goal: "a", access: "read", resources: ["a.ts"] },
    });
    hostMessage({ type: "subagentStart", toolCallId: "s1" });
    const bubble = document.querySelector(".msg.tool.subagent") as HTMLElement;
    expect(bubble.querySelector(".subagent-status")?.classList.contains("running")).toBe(true);
    // No parent toolResult yet — the sub-agent's own done flips it.
    hostMessage({ type: "subagentEvent", toolCallId: "s1", event: { type: "done" } });
    expect(bubble.querySelector(".subagent-status")?.classList.contains("done")).toBe(true);
  });

  it("marks each sub-agent done individually when its own done arrives", async () => {
    await loadView();
    hostMessage(PARALLEL_ON);
    hostMessage({
      type: "toolCall",
      id: "s1",
      name: "Delegate",
      arguments: { id: "A", goal: "a", access: "read", resources: ["a.ts"] },
    });
    hostMessage(PARALLEL_ON);
    hostMessage({
      type: "toolCall",
      id: "s2",
      name: "Delegate",
      arguments: { id: "B", goal: "b", access: "read", resources: ["b.ts"] },
    });
    hostMessage({ type: "subagentStart", toolCallId: "s1" });
    hostMessage({ type: "subagentStart", toolCallId: "s2" });
    const bubbles = document.querySelectorAll(".msg.tool.subagent");
    hostMessage({ type: "subagentEvent", toolCallId: "s2", event: { type: "done" } });
    expect(bubbles[0].querySelector(".subagent-status")?.classList.contains("running")).toBe(true);
    expect(bubbles[1].querySelector(".subagent-status")?.classList.contains("done")).toBe(true);
  });

  it("marks a sub-agent failed on its own error event", async () => {
    await loadView();
    hostMessage(PARALLEL_ON);
    hostMessage({
      type: "toolCall",
      id: "s1",
      name: "Delegate",
      arguments: { id: "A", goal: "a", access: "read", resources: ["a.ts"] },
    });
    hostMessage({ type: "subagentEvent", toolCallId: "s1", event: { type: "error", error: "boom" } });
    const bubble = document.querySelector(".msg.tool.subagent") as HTMLElement;
    expect(bubble.querySelector(".subagent-status")?.classList.contains("failed")).toBe(true);
  });

  it("pulses a running sub-agent's bubble (phase-locked) and settles it on a terminal state", async () => {
    vi.useFakeTimers();
    try {
      await loadView();
      hostMessage(PARALLEL_ON);
      hostMessage({
        type: "toolCall",
        id: "s1",
        name: "Delegate",
        arguments: { id: "A", goal: "g", access: "read", resources: ["a.ts"] },
      });
      const bubble = document.querySelector(".msg.tool.subagent") as HTMLElement;
      // Queued: the bubble does NOT pulse yet.
      expect(bubble.classList.contains("subagent-running")).toBe(false);
      expect(bubble.classList.contains("subagent-settling")).toBe(false);

      hostMessage({ type: "subagentStart", toolCallId: "s1" });
      expect(bubble.classList.contains("subagent-running")).toBe(true);
      expect(bubble.style.animationDelay).not.toBe(""); // phase-locked to the shared clock

      // A terminal state (here: its own error) settles the pulse.
      hostMessage({ type: "subagentEvent", toolCallId: "s1", event: { type: "error", error: "boom" } });
      expect(bubble.classList.contains("subagent-running")).toBe(false);
      expect(bubble.classList.contains("subagent-settling")).toBe(true);
      expect(bubble.style.animationDelay).toBe("");

      // The settling class is removed once the ~0.7s fade is over.
      vi.advanceTimersByTime(750);
      expect(bubble.classList.contains("subagent-settling")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders markdown inside the sub-agent live stream (thinking + answer)", async () => {
    await loadView();
    hostMessage(PARALLEL_ON);
    hostMessage({
      type: "toolCall",
      id: "s1",
      name: "Delegate",
      arguments: { id: "A", goal: "g", access: "read", resources: ["a.ts"] },
    });
    hostMessage({ type: "subagentEvent", toolCallId: "s1", event: { type: "thinking_delta", content: "**plan**" } });
    hostMessage({
      type: "subagentEvent",
      toolCallId: "s1",
      event: { type: "text_delta", content: "result: `x`\n\n- a\n- b" },
    });

    const bubble = document.querySelector(".msg.tool.subagent") as HTMLElement;
    // Thinking + answer are rendered as Markdown (strong / inline code / list).
    expect(bubble.querySelector(".sa-thinking strong")?.textContent).toBe("plan");
    expect(bubble.querySelector(".sa-answer code")?.textContent).toBe("x");
    expect(bubble.querySelectorAll(".sa-answer li").length).toBe(2);
  });

  it("renders the sub-agent REPORT as markdown", async () => {
    await loadView();
    hostMessage(PARALLEL_ON);
    hostMessage({
      type: "toolCall",
      id: "s1",
      name: "Delegate",
      arguments: { id: "A", goal: "g", access: "read", resources: ["a.ts"] },
    });
    hostMessage({
      type: "toolResult",
      toolCallId: "s1",
      output: '🔁 Sub-agent "A" report:\n**findings** with `code` and\n\n- one\n- two',
      isError: false,
    });
    const bubble = document.querySelector(".msg.tool.subagent") as HTMLElement;
    const report = bubble.querySelector(".subagent-report") as HTMLElement;
    expect(report.querySelector("strong")?.textContent).toBe("findings");
    expect(report.querySelector("code")?.textContent).toBe("code");
    expect(report.querySelectorAll("li").length).toBe(2);
  });

  it("renders a Delegate call as a sub-agent bubble even before the Parallel config arrives (no race)", async () => {
    await loadView();
    // No config push yet: the Delegate call must STILL be a sub-agent bubble
    // (the host hides the tool when Parallel is off, so the UI never gates on it).
    hostMessage({
      type: "toolCall",
      id: "s1",
      name: "Delegate",
      arguments: { id: "A", goal: "g", access: "read", resources: ["a.ts"] },
    });
    expect(document.querySelector(".msg.tool.subagent")).toBeTruthy();
  });

  it("keeps the FULL sub-agent stream text (never trims from the top)", async () => {
    await loadView();
    hostMessage(PARALLEL_ON);
    hostMessage({
      type: "toolCall",
      id: "s1",
      name: "Delegate",
      arguments: { id: "A", goal: "g", access: "read", resources: ["a.ts"] },
    });
    hostMessage({
      type: "subagentEvent",
      toolCallId: "s1",
      event: { type: "text_delta", content: "HEAD-MARKER" + "x".repeat(3000) },
    });
    const a = document.querySelector(".sa-answer") as HTMLElement;
    expect(a.textContent).toContain("HEAD-MARKER");
    expect(a.textContent!.length).toBeGreaterThan(3000);
  });

  it("maps a stopped sub-agent to the single terminal 'aborted' state (legacy 'interrupted' too)", async () => {
    await loadView();
    hostMessage(PARALLEL_ON);
    hostMessage({
      type: "toolCall",
      id: "s1",
      name: "Delegate",
      arguments: { id: "A", goal: "g", access: "read", resources: ["a.ts"] },
    });
    hostMessage({ type: "subagentStart", toolCallId: "s1" });
    hostMessage({ type: "toolResult", toolCallId: "s1", output: '⏹ Sub-agent "A" interrupted.', isError: true });
    const bubble = document.querySelector(".msg.tool.subagent") as HTMLElement;
    expect(bubble.querySelector(".subagent-status")?.classList.contains("aborted")).toBe(true);
    // Terminal states settle the pulse too (it was running before the stop).
    expect(bubble.classList.contains("subagent-running")).toBe(false);
    expect(bubble.classList.contains("subagent-settling")).toBe(true);
  });

  it("marks an INDIVIDUALLY aborted sub-agent as aborted (not interrupted)", async () => {
    await loadView();
    hostMessage(PARALLEL_ON);
    hostMessage({
      type: "toolCall",
      id: "s1",
      name: "Delegate",
      arguments: { id: "A", goal: "g", access: "read", resources: ["a.ts"] },
    });
    hostMessage({ type: "subagentStart", toolCallId: "s1" });
    hostMessage({
      type: "toolResult",
      toolCallId: "s1",
      output: '⏹ Sub-agent "A" aborted by the user.',
      isError: true,
    });
    const bubble = document.querySelector(".msg.tool.subagent") as HTMLElement;
    expect(bubble.querySelector(".subagent-status")?.classList.contains("aborted")).toBe(true);
  });

  it("abort button on a running sub-agent posts abortSubAgent with its tool-call id", async () => {
    await loadView();
    hostMessage(PARALLEL_ON);
    hostMessage({
      type: "toolCall",
      id: "s1",
      name: "Delegate",
      arguments: { id: "A", goal: "g", access: "read", resources: ["a.ts"] },
    });
    hostMessage({ type: "subagentStart", toolCallId: "s1" });
    const bubble = document.querySelector(".msg.tool.subagent") as HTMLElement;
    const body = bubble.querySelector(".subagent-body") as HTMLElement;
    const btn = bubble.querySelector(".subagent-abort") as HTMLButtonElement;
    expect(btn.hidden).toBe(false);
    expect(body.classList.contains("collapsed")).toBe(true);
    btn.click();
    // Targets this sub-agent only, and does NOT toggle the collapsible body.
    expect(posted).toContainEqual({ type: "abortSubAgent", toolCallId: "s1" });
    expect(body.classList.contains("collapsed")).toBe(true);
    expect(btn.disabled).toBe(true);
  });

  it("hides the abort button once the sub-agent reaches a terminal state", async () => {
    await loadView();
    hostMessage(PARALLEL_ON);
    hostMessage({
      type: "toolCall",
      id: "s1",
      name: "Delegate",
      arguments: { id: "A", goal: "g", access: "read", resources: ["a.ts"] },
    });
    hostMessage({ type: "subagentStart", toolCallId: "s1" });
    hostMessage({ type: "toolResult", toolCallId: "s1", output: '🔁 Sub-agent "A" report:\ndone', isError: false });
    const bubble = document.querySelector(".msg.tool.subagent") as HTMLElement;
    expect((bubble.querySelector(".subagent-abort") as HTMLButtonElement).hidden).toBe(true);
  });

  it("shows the abort button while a sub-agent is still queued (before it starts)", async () => {
    await loadView();
    hostMessage(PARALLEL_ON);
    hostMessage({
      type: "toolCall",
      id: "s1",
      name: "Delegate",
      arguments: { id: "A", goal: "g", access: "read", resources: ["a.ts"] },
    });
    const bubble = document.querySelector(".msg.tool.subagent") as HTMLElement;
    const btn = bubble.querySelector(".subagent-abort") as HTMLButtonElement;
    expect(bubble.querySelector(".subagent-status")?.classList.contains("queued")).toBe(true);
    expect(btn.hidden).toBe(false);
    btn.click();
    expect(posted).toContainEqual({ type: "abortSubAgent", toolCallId: "s1" });
  });

  it("marks a queued (never-started) sub-agent as aborted", async () => {
    await loadView();
    hostMessage(PARALLEL_ON);
    hostMessage({
      type: "toolCall",
      id: "s1",
      name: "Delegate",
      arguments: { id: "A", goal: "g", access: "read", resources: ["a.ts"] },
    });
    // No subagentStart: it stayed queued, then Stop arrived.
    hostMessage({
      type: "toolResult",
      toolCallId: "s1",
      output: "⏹ aborted before running (Parallel stopped).",
      isError: true,
    });
    const bubble = document.querySelector(".msg.tool.subagent") as HTMLElement;
    expect(bubble.querySelector(".subagent-status")?.classList.contains("aborted")).toBe(true);
  });

  it("after Stop: finished -> done, running/queued -> aborted", async () => {
    await loadView();
    hostMessage(PARALLEL_ON);
    for (const id of ["s1", "s2", "s3"]) {
      hostMessage({
        type: "toolCall",
        id,
        name: "Delegate",
        arguments: { id, goal: "g", access: "read", resources: ["a.ts"] },
      });
    }
    hostMessage({ type: "subagentStart", toolCallId: "s1" });
    hostMessage({ type: "subagentStart", toolCallId: "s2" });
    // s1 finished before Stop; s2 was running; s3 was queued.
    hostMessage({ type: "toolResult", toolCallId: "s1", output: '🔁 Sub-agent "s1" report:\ndone', isError: false });
    hostMessage({ type: "toolResult", toolCallId: "s2", output: '⏹ Sub-agent "s2" interrupted.', isError: true });
    hostMessage({
      type: "toolResult",
      toolCallId: "s3",
      output: "⏹ aborted before running (Parallel stopped).",
      isError: true,
    });

    const bubbles = document.querySelectorAll(".msg.tool.subagent");
    expect(bubbles[0].querySelector(".subagent-status")?.classList.contains("done")).toBe(true);
    expect(bubbles[1].querySelector(".subagent-status")?.classList.contains("aborted")).toBe(true);
    expect(bubbles[2].querySelector(".subagent-status")?.classList.contains("aborted")).toBe(true);
  });

  it("uses a robot SVG icon in the sub-agent bubble header", async () => {
    await loadView();
    hostMessage(PARALLEL_ON);
    hostMessage({
      type: "toolCall",
      id: "s1",
      name: "Delegate",
      arguments: { id: "A", goal: "g", access: "read", resources: ["a.ts"] },
    });
    const bubble = document.querySelector(".msg.tool.subagent") as HTMLElement;
    const icon = bubble.querySelector(".tool-name .subagent-icon");
    expect(icon).toBeTruthy();
    expect(icon?.querySelector("rect")).toBeTruthy(); // robot body
  });

  it("keeps a DESCRIPTIVE sub-agent id and still shows its goal in the header", async () => {
    await loadView();
    hostMessage({
      type: "toolCall",
      id: "s2",
      name: "Delegate",
      arguments: { id: "login-ui", goal: "Build the login form", access: "create", resources: ["src/login.tsx"] },
    });
    const bubble = document.querySelector(".msg.tool.subagent") as HTMLElement;
    expect(bubble.querySelector(".tool-name")?.textContent).toContain('Sub-agent "login-ui"');
    // ...and the goal is right there, so it is clear what it does.
    expect(bubble.querySelector(".subagent-name")?.textContent).toContain("Build the login form");
  });

  it("shows the WHOLE goal in the header: no fixed character cut, the CSS clips it", async () => {
    // How much of the goal fits is a question about the PANEL width, so the preview
    // carries the full text and the ellipsis decides where to stop (it travels left
    // as the panel narrows). A 60-character cut would clip a wide panel for nothing
    // and still overflow a narrow one.
    await loadView();
    hostMessage(PARALLEL_ON);
    const goal =
      "Refactor the authentication module, extract the token store, add refresh-token support " +
      "and update every caller across the workspace including the tests";
    hostMessage({
      type: "toolCall",
      id: "s1",
      name: "Delegate",
      arguments: { id: "auth", goal, access: "write", resources: ["src/auth"] },
    });

    const preview = document.querySelector(".subagent-name") as HTMLElement;
    expect(preview.textContent).toBe(goal); // nothing removed, no ellipsis added
    expect(preview.textContent).not.toContain("…");
    // The full text stays one hover away.
    expect(preview.getAttribute("title")).toBe(goal);
  });

  it("marks a failed sub-agent as failed", async () => {
    await loadView();
    hostMessage(PARALLEL_ON);
    hostMessage({
      type: "toolCall",
      id: "s1",
      name: "Delegate",
      arguments: { id: "A", goal: "edit", access: "write", resources: ["a.ts"] },
    });
    hostMessage({ type: "toolResult", toolCallId: "s1", output: '🔁 Sub-agent "A" failed: boom', isError: true });
    const bubble = document.querySelector(".msg.tool.subagent") as HTMLElement;
    expect(bubble.querySelector(".subagent-status")?.classList.contains("failed")).toBe(true);
  });

  it("re-renders sub-agent bubbles from the transcript with a done status", async () => {
    await loadView();
    hostMessage(PARALLEL_ON);
    hostMessage({
      type: "refresh",
      messages: [
        { role: "user", content: "go", timestamp: 1 },
        {
          role: "assistant",
          content: "🔧 Tools: Delegate",
          timestamp: 2,
          toolCalls: [
            { id: "s1", name: "Delegate", arguments: { id: "A", goal: "do it", access: "read", resources: ["a.ts"] } },
          ],
        },
        { role: "tool", toolCallId: "s1", content: '🔁 Sub-agent "A" report:\ndone', timestamp: 3 },
        { role: "assistant", content: "final", timestamp: 4 },
      ],
    });
    const bubble = document.querySelector(".msg.tool.subagent") as HTMLElement;
    expect(bubble).toBeTruthy();
    expect(bubble.querySelector(".subagent-status")?.classList.contains("done")).toBe(true);
    expect(bubble.querySelector(".tool-result")?.textContent).toContain("done");
  });

  it("hides the abort button when replaying a finished sub-agent from the transcript", async () => {
    await loadView();
    hostMessage(PARALLEL_ON);
    hostMessage({
      type: "refresh",
      messages: [
        {
          role: "assistant",
          content: "🔧 Tools: Delegate",
          timestamp: 1,
          toolCalls: [
            { id: "s1", name: "Delegate", arguments: { id: "A", goal: "do it", access: "read", resources: ["a.ts"] } },
          ],
        },
        { role: "tool", toolCallId: "s1", content: '🔁 Sub-agent "A" report:\ndone', timestamp: 2 },
      ],
    });
    const bubble = document.querySelector(".msg.tool.subagent") as HTMLElement;
    expect(bubble.querySelector(".subagent-status")?.classList.contains("done")).toBe(true);
    expect((bubble.querySelector(".subagent-abort") as HTMLButtonElement).hidden).toBe(true);
  });
});

describe("branch from assistant bubble", () => {
  it("adds a ⎇ key to every visible assistant bubble and posts branchAt with its index", async () => {
    await loadView();
    hostMessage({
      type: "refresh",
      messages: [
        { role: "user", content: "q1", timestamp: 1 },
        { role: "assistant", content: "a1", timestamp: 2 },
        { role: "user", content: "q2", timestamp: 3 },
        { role: "assistant", content: "a2", timestamp: 4 },
        { role: "assistant", content: "", thinking: "thought", toolCalls: [], timestamp: 5 },
      ],
    });
    const keys = document.querySelectorAll(".msg.assistant .branch-at");
    // Two visible bubbles (a1 at index 1, a2 at index 3); the thinking-only
    // bubble renders blocks but no answer bubble, so no key there.
    expect(keys.length).toBe(2);
    // Inline SVG icon (not a text glyph).
    expect(keys[0].querySelector("svg path")).toBeTruthy();
    (keys[0] as HTMLButtonElement).click();
    expect(posted).toContainEqual({ type: "branchAt", index: 1 });
    (keys[1] as HTMLButtonElement).click();
    expect(posted).toContainEqual({ type: "branchAt", index: 3 });
  });

  it("disables the branch keys while the session is working", async () => {
    await loadView();
    hostMessage({
      type: "refresh",
      messages: [
        { role: "user", content: "q", timestamp: 1 },
        { role: "assistant", content: "a", timestamp: 2 },
      ],
    });
    const key = document.querySelector(".msg.assistant .branch-at") as HTMLButtonElement;
    expect(key.disabled).toBe(false);
    hostMessage({ type: "status", active: true });
    expect(key.disabled).toBe(true);
    hostMessage({ type: "status", active: false });
    expect(key.disabled).toBe(false);
  });
});
describe("cut from user prompt bubble", () => {
  it("adds a ✂ key to every USER prompt bubble and posts truncateAt with its index", async () => {
    await loadView();
    hostMessage({
      type: "refresh",
      messages: [
        { role: "user", content: "q1", timestamp: 1 },
        { role: "assistant", content: "a1", timestamp: 2 },
        { role: "user", content: "q2", timestamp: 3 },
        { role: "assistant", content: "a2", timestamp: 4 },
      ],
    });
    const keys = document.querySelectorAll(".msg.user .truncate-at");
    // The prompt bubbles: q1 at index 0, q2 at index 2.
    expect(keys.length).toBe(2);
    expect(keys[0].querySelector("svg")).toBeTruthy(); // inline scissors icon
    // Assistant replies keep the ⎇ but must NOT carry the ✂.
    expect(document.querySelector(".msg.assistant .truncate-at")).toBeNull();
    (keys[0] as HTMLButtonElement).click();
    expect(posted).toContainEqual({ type: "truncateAt", index: 0 });
    (keys[1] as HTMLButtonElement).click();
    expect(posted).toContainEqual({ type: "truncateAt", index: 2 });
  });

  it("does not add the ✂ key to assistant loop notices (system annotations)", async () => {
    await loadView();
    hostMessage({
      type: "refresh",
      messages: [
        { role: "assistant", content: "🔁 **Loop guard** [empty] — empty turn nudged.", timestamp: 1, uiOnly: true },
      ],
    });
    const el = document.querySelector(".msg.assistant.loop") as HTMLElement;
    expect(el).toBeTruthy();
    expect(el.querySelector(".truncate-at")).toBeNull();
  });

  it("disables the ✂ key while the session is working", async () => {
    await loadView();
    hostMessage({
      type: "refresh",
      messages: [
        { role: "user", content: "q", timestamp: 1 },
        { role: "assistant", content: "a", timestamp: 2 },
      ],
    });
    const key = document.querySelector(".msg.user .truncate-at") as HTMLButtonElement;
    expect(key.disabled).toBe(false);
    hostMessage({ type: "status", active: true });
    expect(key.disabled).toBe(true);
    hostMessage({ type: "status", active: false });
    expect(key.disabled).toBe(false);
  });
});
describe("copy from any bubble", () => {
  /** A clipboard the test can read back: jsdom ships none, and the panel's first path is async. */
  function stubClipboard(): string[] {
    const written: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: (text: string) => {
          written.push(text);
          return Promise.resolve();
        },
      },
    });
    return written;
  }
  /** Let the microtasks of `copyBubbleText(...).then(...)` run. */
  async function settle(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  }
  afterEach(() => {
    delete (navigator as unknown as Record<string, unknown>).clipboard;
    vi.useRealTimers();
  });

  const TWO = [
    { role: "user", content: "q", timestamp: 1 },
    { role: "assistant", content: "a", timestamp: 2 },
  ];

  it("puts the copy key BESIDE the action key, in ONE pill, copy on the left", async () => {
    await loadView();
    hostMessage({ type: "refresh", messages: TWO });
    const userPill = document.querySelector(".msg.user .msg-actions") as HTMLElement;
    const replyPill = document.querySelector(".msg.assistant .msg-actions") as HTMLElement;
    // Three children: the copy key, the hairline that says "two actions", the bubble's own key.
    expect(userPill.children).toHaveLength(3);
    expect(userPill.children[0].classList.contains("msg-copy")).toBe(true);
    expect(userPill.children[1].classList.contains("msg-actions-sep")).toBe(true);
    expect(userPill.children[2].classList.contains("truncate-at")).toBe(true);
    expect(replyPill.children[0].classList.contains("msg-copy")).toBe(true);
    expect(replyPill.children[2].classList.contains("branch-at")).toBe(true);
    // Artwork, in the same slot as the key beside it, and it explains itself like every control.
    expect(replyPill.querySelector(".msg-copy svg")).toBeTruthy();
    expect(replyPill.querySelector(".msg-copy")?.getAttribute("data-tip")).toBe("message.copy");
  });

  it("the two keys SAY which is which — in words, and in artwork", async () => {
    // A copy key that wears the scissors' glyph, or a cut key tipped `message.branch`, is invisible
    // to every class assertion and to `textContent` alike: the pill is artwork plus a tip. A GLYPH
    // is pinned, not a name, so the swap cannot hide — the two fragments are the first stroke of
    // `media/icons/scissors.svg` and `media/icons/branch.svg` (the artwork itself is `icons.test.ts`'s
    // to guard; this only says which file each key wears).
    const SCISSORS = "M20 4 8.12";
    const BRANCH = "M6 3v12";
    await loadView();
    hostMessage({ type: "refresh", messages: TWO });
    const cut = document.querySelector(".msg.user .truncate-at") as HTMLButtonElement;
    const branch = document.querySelector(".msg.assistant .branch-at") as HTMLButtonElement;
    expect(cut.getAttribute("data-tip")).toBe("message.cut");
    expect(branch.getAttribute("data-tip")).toBe("message.branch");
    // Scissors on the prompt, branch on the reply — in that order, not swapped.
    expect(cut.querySelector("svg")!.innerHTML).toContain(SCISSORS);
    expect(branch.querySelector("svg")!.innerHTML).toContain(BRANCH);
    expect(cut.querySelector("svg")!.innerHTML).not.toContain(BRANCH);
  });

  it("a click on a key stops AT the key — the bubble is not a control", async () => {
    // Everything above a bubble listens: `#messages` runs a full lock pass on any click ("a section
    // header may have toggled") and the document closes popovers. A key that let its click through
    // would therefore read as "somebody clicked the transcript" — so all three of them consume it.
    stubClipboard();
    await loadView();
    hostMessage({ type: "refresh", messages: TWO });
    const seen: string[] = [];
    const transcript = document.getElementById("messages")!;
    transcript.addEventListener("click", () => seen.push("messages"));
    document.addEventListener("click", () => seen.push("document"));
    (document.querySelector(".msg.user .msg-copy") as HTMLButtonElement).click();
    (document.querySelector(".msg.user .truncate-at") as HTMLButtonElement).click();
    (document.querySelector(".msg.assistant .branch-at") as HTMLButtonElement).click();
    await settle();
    expect(seen).toEqual([]);
    // …and the probe is real: a click on the bubble itself DOES travel, so an empty list above
    // would have meant a broken listener rather than a consumed click.
    (document.querySelector(".msg.assistant") as HTMLElement).click();
    expect(seen).toEqual(["messages", "document"]);
  });

  it("copies the SOURCE of the bubble, not the rendered DOM", async () => {
    const written = stubClipboard();
    await loadView();
    hostMessage({
      type: "refresh",
      messages: [
        // `displayText` is what the bubble shows; `content` is what carries the prompt + its
        // attachment blocks — the copy key follows the SCREEN, so this one copies "q typed".
        { role: "user", content: "**q** raw", displayText: "q typed", timestamp: 1 },
        { role: "assistant", content: "## a\n\n- one", timestamp: 2 },
      ],
    });
    (document.querySelector(".msg.assistant .msg-copy") as HTMLButtonElement).click();
    (document.querySelector(".msg.user .msg-copy") as HTMLButtonElement).click();
    await settle();
    // The markdown of the reply, the prompt as it was typed: a copy you cannot paste back into a
    // prompt is not the copy this key promises.
    expect(written).toEqual(["## a\n\n- one", "q typed"]);
    // …and copying is not an action on the SESSION: nothing is posted.
    expect(posted.some((m) => ["branchAt", "truncateAt"].includes((m as { type?: string }).type ?? ""))).toBe(false);
  });

  it("stays live while a run disables the key beside it", async () => {
    const written = stubClipboard();
    await loadView();
    hostMessage({ type: "refresh", messages: TWO });
    const copy = document.querySelector(".msg.assistant .msg-copy") as HTMLButtonElement;
    const branch = document.querySelector(".msg.assistant .branch-at") as HTMLButtonElement;
    hostMessage({ type: "status", active: true });
    expect(branch.disabled).toBe(true);
    expect(copy.disabled).toBe(false);
    copy.click();
    await settle();
    expect(written).toEqual(["a"]);
  });

  it("answers with a tick in the SAME slot, then goes back to the copy mark", async () => {
    stubClipboard();
    vi.useFakeTimers();
    await loadView();
    hostMessage({ type: "refresh", messages: [{ role: "assistant", content: "a", timestamp: 1 }] });
    const copy = document.querySelector(".msg.assistant .msg-copy") as HTMLButtonElement;
    expect(copy.getAttribute("data-tip")).toBe("message.copy");
    copy.click();
    await settle();
    expect(copy.getAttribute("data-tip")).toBe("message.copied");
    // One glyph, swapped: the pill must not move under the pointer that just clicked it.
    expect(copy.querySelectorAll("svg")).toHaveLength(1);
    vi.advanceTimersByTime(1199);
    expect(copy.getAttribute("data-tip")).toBe("message.copied");
    vi.advanceTimersByTime(1);
    expect(copy.getAttribute("data-tip")).toBe("message.copy");
  });

  it("copies twice, and the tick runs from the LAST click", async () => {
    // Two copies in a row are two ticks, not one: the first timer is cancelled when the second
    // copy lands, or the tick vanishes early — over a key that DID just copy, which reads as a
    // failure. Fat-fingered double copies are the normal way to reach this.
    const written = stubClipboard();
    vi.useFakeTimers();
    await loadView();
    hostMessage({ type: "refresh", messages: [{ role: "assistant", content: "a", timestamp: 1 }] });
    const copy = document.querySelector(".msg.assistant .msg-copy") as HTMLButtonElement;
    copy.click();
    await settle();
    vi.advanceTimersByTime(600);
    copy.click();
    await settle();
    expect(copy.getAttribute("data-tip")).toBe("message.copied");
    // 1300 ms after the FIRST click, 700 after the second: the first timer must be gone.
    vi.advanceTimersByTime(700);
    expect(copy.getAttribute("data-tip")).toBe("message.copied");
    vi.advanceTimersByTime(500);
    expect(copy.getAttribute("data-tip")).toBe("message.copy");
    expect(written).toEqual(["a", "a"]);
  });

  it("a bubble with nothing of its OWN to say refuses to copy, and does not pretend", async () => {
    // The guard that closes the last lie a copy key could tell. A bubble exists for messages the
    // transcript does not skip, so its own text can be empty: an image-only prompt (what was TYPED
    // is `""`, the bubble is the preview) or a prompt that is only whitespace. Copying `""` would
    // replace whatever the reader had on the clipboard with nothing and tick as if it had gone
    // well, and `"   "` would do exactly the same.
    const written = stubClipboard();
    await loadView();
    hostMessage({
      type: "refresh",
      messages: [
        { role: "user", content: "", displayText: "", timestamp: 1 },
        { role: "user", content: "   ", timestamp: 2 },
      ],
    });
    const copies = [...document.querySelectorAll(".msg.user .msg-copy")] as HTMLButtonElement[];
    expect(copies).toHaveLength(2);
    const armed = vi.spyOn(window, "setTimeout");
    for (const copy of copies) {
      const mark = copy.innerHTML;
      copy.click();
      await settle();
      expect(copy.getAttribute("data-tip")).toBe("message.copy");
      expect(copy.innerHTML).toBe(mark);
    }
    // Nothing reached the clipboard at all — not even the empty string.
    expect(written).toEqual([]);
    // …and no timer was armed: the key never entered the "copied" state it would have to leave.
    expect(armed).not.toHaveBeenCalled();
    armed.mockRestore();
  });

  it("the LIVE bubble gets one too, and it copies what was typed", async () => {
    // The pill is attached where the bubble is created (a just-sent prompt, before the host has
    // echoed anything back): that call site is a second one, and it is the one you can actually
    // reach first in a real session. The fixture seeds a `hello` prompt, so the bubble under test
    // is the LAST one — and it must be the last one for a reason, not by luck.
    const written = stubClipboard();
    await loadView();
    const seeded = document.querySelectorAll("#messages .msg.user").length;
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "just typed";
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    const users = [...document.querySelectorAll("#messages .msg.user")] as HTMLElement[];
    expect(users).toHaveLength(seeded + 1);
    const live = users[users.length - 1];
    expect(live.textContent).toContain("just typed");
    expect(live.querySelectorAll(".msg-actions")).toHaveLength(1);
    const copy = live.querySelector(".msg-copy") as HTMLButtonElement;
    expect(copy).toBeTruthy();
    copy.click();
    await settle();
    expect(written).toEqual(["just typed"]);
    // …and the host echo REPLACES the optimistic bubble with the real one, not a second pill.
    hostMessage({
      type: "refresh",
      messages: [{ role: "user", content: "just typed", timestamp: 1 }],
    });
    expect(document.querySelectorAll("#messages .msg.user")).toHaveLength(1);
    expect(document.querySelectorAll("#messages .msg-actions")).toHaveLength(1);
  });

  it("with no clipboard API, the legacy path is handed the TEXT — never the selection", async () => {
    // The reason `copyBubbleText` is not `copyText`: that one's fallback copies the SELECTION, so a
    // refused async write would have put whatever the reader had highlighted on the clipboard and
    // called it a success. Here the payload is a textarea nobody paints, holding the string.
    await loadView();
    hostMessage({ type: "refresh", messages: [{ role: "assistant", content: "## a\n\n- one", timestamp: 1 }] });
    // Something else entirely is selected: if this ends up on the clipboard, the test fails.
    const range = document.createRange();
    range.selectNodeContents(document.querySelector(".msg.assistant")!);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    const payloads: (string | undefined)[] = [];
    // OBSERVATIONS, not assertions: anything thrown in here is swallowed by the `catch` that
    // `copyBubbleText` wraps around this very call, so an assertion would report a green test over
    // a broken holder — the mutation run survived three mutants that way before these moved out.
    const holders: { where: string; start: number | null; end: number | null; size: number }[] = [];
    const realExec = document.execCommand;
    (document as unknown as { execCommand: (c: string) => boolean }).execCommand = (c: string) => {
      // jsdom has no clipboard: the holder is the only readonly textarea in the document.
      const holder = document.querySelector("textarea[readonly]") as HTMLTextAreaElement | null;
      payloads.push(c === "copy" ? holder?.value : undefined);
      holders.push({
        where: `${holder?.style.position}|${holder?.style.top}|${holder?.style.opacity}`,
        start: holder?.selectionStart ?? null,
        end: holder?.selectionEnd ?? null,
        size: holder?.value.length ?? -1,
      });
      return true;
    };
    try {
      (document.querySelector(".msg.assistant .msg-copy") as HTMLButtonElement).click();
      await settle();
      expect(payloads).toEqual(["## a\n\n- one"]);
      // The holder must be somewhere nobody looks — fixed, off-screen, transparent — or the page
      // grows a textarea at its end for a frame, and the reader sees it flash.
      expect(holders[0].where).toBe("fixed|-1000px|0");
      // …and SELECTED for the length of the call: `execCommand("copy")` copies the SELECTION, so
      // without `select()` the clipboard would keep the range that happened to be selected instead.
      expect(holders[0].start).toBe(0);
      expect(holders[0].end).toBe(holders[0].size);
      // …and the holder never stays behind in the document.
      expect(document.querySelector("textarea[readonly]")).toBeNull();
    } finally {
      (document as unknown as { execCommand: unknown }).execCommand = realExec;
    }
  });

  it("a copy that FAILS says nothing: no tick, and the tip stays the one you pressed", async () => {
    // The failure a copy button must not have: claiming a copy that did not happen. A refusing
    // execCommand is the whole fallback gone, so the key must look exactly as it did before.
    await loadView();
    hostMessage({ type: "refresh", messages: [{ role: "assistant", content: "a", timestamp: 1 }] });
    vi.useFakeTimers();
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: () => Promise.reject(new Error("not focused")) },
    });
    const realExec = document.execCommand;
    (document as unknown as { execCommand: () => boolean }).execCommand = () => false;
    try {
      const copy = document.querySelector(".msg.assistant .msg-copy") as HTMLButtonElement;
      const mark = copy.innerHTML;
      copy.click();
      await settle();
      expect(copy.getAttribute("data-tip")).toBe("message.copy");
      // The glyph it wore before the click, unchanged: no tick for a copy that did not happen.
      expect(copy.innerHTML).toBe(mark);
      // No timer was armed either: the key does not "un-tick" a tick it never showed.
      vi.advanceTimersByTime(5000);
      expect(copy.getAttribute("data-tip")).toBe("message.copy");
    } finally {
      (document as unknown as { execCommand: unknown }).execCommand = realExec;
    }
  });

  it("a legacy copy that THROWS is a failure too, and the holder still goes away", async () => {
    // The last way a copy can fail: `execCommand` does not answer false, it throws (a document
    // without a clipboard, a webview that refuses). Same answer as a refusal — no tick — and the
    // textarea must not survive the throw: it is removed in a `finally`, not after the return.
    await loadView();
    hostMessage({ type: "refresh", messages: [{ role: "assistant", content: "a", timestamp: 1 }] });
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    const realExec = document.execCommand;
    (document as unknown as { execCommand: () => boolean }).execCommand = () => {
      throw new Error("refused");
    };
    try {
      const copy = document.querySelector(".msg.assistant .msg-copy") as HTMLButtonElement;
      const mark = copy.innerHTML;
      copy.click();
      await settle();
      expect(copy.getAttribute("data-tip")).toBe("message.copy");
      expect(copy.innerHTML).toBe(mark);
      expect(document.querySelector("textarea[readonly]")).toBeNull();
    } finally {
      (document as unknown as { execCommand: unknown }).execCommand = realExec;
    }
  });
});
