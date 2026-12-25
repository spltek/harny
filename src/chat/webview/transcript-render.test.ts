// @vitest-environment jsdom
import { describe, it, expect, afterEach } from "vitest";
import { createTranscriptRender, THINKING_LABEL, type TranscriptRenderDeps } from "./transcript-render";
import type { ChatMsg } from "./state";

interface Recorder {
  deps: TranscriptRenderDeps;
  messages: HTMLDivElement;
  sizes: Array<[string | undefined, number]>;
  histories: number[];
  banners: string[];
  harness: string[];
  actions: Array<[HTMLElement, number, string, string]>;
  subAdds: unknown[];
  subStatuses: Array<[HTMLElement, string]>;
  toolOutputs: Array<[HTMLPreElement, string]>;
  badges: Array<[HTMLElement, unknown]>;
  rendered: Array<[string, string, number | undefined, number | undefined]>;
}

function setup(activeId: string | undefined = "s1"): Recorder {
  const messages = document.createElement("div");
  messages.id = "messages";
  document.body.appendChild(messages);
  const rec: Recorder = {
    messages,
    sizes: [],
    histories: [],
    banners: [],
    harness: [],
    actions: [],
    subAdds: [],
    subStatuses: [],
    toolOutputs: [],
    badges: [],
    rendered: [],
    deps: undefined as unknown as TranscriptRenderDeps,
  };
  rec.deps = {
    messages,
    viewMemory: { noteSize: (id, size) => rec.sizes.push([id, size]) },
    turn: { noteHistory: (size) => rec.histories.push(size) },
    clock: { activeId: () => activeId },
    bubbles: {
      addMessage: (role, content, attachments, images) => {
        rec.rendered.push([role, content, attachments?.length, images?.length]);
        const el = document.createElement("div");
        el.className = "msg " + role;
        const avatar = document.createElement("div");
        avatar.className = "user-avatar";
        el.appendChild(avatar);
        const body = document.createElement("div");
        body.className = "body";
        body.textContent = content;
        el.appendChild(body);
        messages.appendChild(el);
        return el;
      },
      addSwitchToBuildBanner: (reason) => rec.banners.push(reason),
      addHarnessMessage: (content) => {
        rec.harness.push(content);
        const el = document.createElement("div");
        el.className = "msg harness";
        el.textContent = content;
        messages.appendChild(el);
        return el;
      },
      metaBadge: (meta) => {
        const el = document.createElement("div");
        el.className = "meta-badge";
        el.textContent = String((meta as { tokens?: number }).tokens ?? "");
        rec.badges.push([el, meta]);
        return el;
      },
    },
    bubbleActions: { attach: (el, index, text, kind) => rec.actions.push([el, index, text, kind]) },
    subAgents: {
      add: (args) => {
        rec.subAdds.push(args);
        const el = document.createElement("div");
        el.className = "msg tool subagent";
        const out = document.createElement("pre");
        out.className = "tool-result";
        el.appendChild(out);
        messages.appendChild(el);
        return el;
      },
      setStatus: (el, status) => rec.subStatuses.push([el, status]),
    },
    toolOutput: {
      renderToolOutput: (out, text) => {
        rec.toolOutputs.push([out, text]);
        out.textContent = text;
      },
    },
  };
  return rec;
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("the thinking block", () => {
  it("starts COLLAPSED, announces itself as a button, and paints its body through markdown", () => {
    const { deps, messages } = setup();
    const t = createTranscriptRender(deps);
    const block = t.thinking("Note", "**hello**");
    expect(block.className).toBe("thinking-block");
    expect(messages.lastElementChild).toBe(block);
    const header = block.querySelector(".thinking-header") as HTMLElement;
    expect(header.getAttribute("role")).toBe("button");
    expect(header.getAttribute("tabindex")).toBe("0");
    expect(header.getAttribute("aria-expanded")).toBe("false");
    expect(header.textContent).toContain("Note");
    const body = block.querySelector(".thinking-body") as HTMLElement;
    expect(body.classList.contains("collapsed")).toBe(true);
    expect(body.innerHTML).toContain("<strong>hello</strong>");
  });

  it("a click opens the body and a second one folds it back", () => {
    const { deps } = setup();
    const t = createTranscriptRender(deps);
    const block = t.thinking("Note", "text");
    const header = block.querySelector(".thinking-header") as HTMLElement;
    const body = block.querySelector(".thinking-body") as HTMLElement;
    header.click();
    expect(body.classList.contains("collapsed")).toBe(false);
    expect(header.getAttribute("aria-expanded")).toBe("true");
    header.click();
    expect(body.classList.contains("collapsed")).toBe(true);
    expect(header.getAttribute("aria-expanded")).toBe("false");
  });

  it("an Enter on the header does what a click does", () => {
    const { deps } = setup();
    const t = createTranscriptRender(deps);
    const block = t.thinking("Note", "text");
    const header = block.querySelector(".thinking-header") as HTMLElement;
    header.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(block.querySelector(".thinking-body")?.classList.contains("collapsed")).toBe(false);
  });

  it("a HOST is painted in place: it is not appended anywhere else", () => {
    const { deps, messages } = setup();
    const t = createTranscriptRender(deps);
    const host = document.createElement("div");
    const block = t.thinking("Thinking", "x", host);
    expect(block).toBe(host);
    expect(messages.children.length).toBe(0);
    expect(host.className).toBe("thinking-block");
  });

  it("`beforeEl` puts the block ABOVE it instead of at the bottom", () => {
    const { deps, messages } = setup();
    const t = createTranscriptRender(deps);
    const anchor = document.createElement("div");
    messages.appendChild(anchor);
    t.thinking("Note", "first");
    const block = t.thinking("Note", "above", null, anchor);
    expect(messages.children[0]).toBe(block);
    expect(messages.children[1]).toBe(anchor);
  });
});

describe("the tool bubble", () => {
  it("lands PENDING: the spinner is in the Output slot and the fold is shut", () => {
    const { deps, messages } = setup();
    const t = createTranscriptRender(deps);
    const div = t.toolCall("Read", { file_path: "/tmp/a.ts" });
    expect(div.className).toContain("tool-call-pending");
    expect(div.dataset.tool).toBe("Read");
    expect(messages.lastElementChild).toBe(div);
    const out = div.querySelector(".tool-result") as HTMLElement;
    expect(out.innerHTML).toContain("harny-spinner");
    expect(out.textContent).toContain("running…");
    expect(div.querySelector(".tool-details")?.classList.contains("collapsed")).toBe(true);
  });

  it("names the SUBJECT of the call as its target, and colours the Input as JSON", () => {
    const { deps } = setup();
    const t = createTranscriptRender(deps);
    const div = t.toolCall("Read", { path: "/tmp/a.ts" });
    const path = div.querySelector(".tool-path") as HTMLElement;
    expect(path.textContent).toBe("/tmp/a.ts");
    expect(path.getAttribute("title")).toBe("/tmp/a.ts");
    const args = div.querySelector(".tool-args") as HTMLElement;
    // `highlightToHtml` wraps the JSON in coloured spans; the text is the arguments all the same.
    expect(args.textContent).toContain("/tmp/a.ts");
    expect(args.querySelector("span")?.className).toBeTruthy();
  });

  it("a call with no recognizable target shows no target at all", () => {
    const { deps } = setup();
    const t = createTranscriptRender(deps);
    const div = t.toolCall("Read", {});
    expect(div.querySelector(".tool-path")).toBeNull();
  });

  it("a name no tool could have is marked INVALID, and a clamped label keeps the whole name in the title", () => {
    const { deps } = setup();
    const t = createTranscriptRender(deps);
    const bogus = t.toolCall('Greplike" string="true"', {});
    expect(bogus.dataset.toolInvalid).toBe("1");
    const long = "x".repeat(60);
    const clamped = t.toolCall(long, {});
    expect(clamped.dataset.toolInvalid).toBeUndefined();
    const name = clamped.querySelector(".tool-name") as HTMLElement;
    expect(name.getAttribute("title")).toBe(long);
    expect(name.textContent).toContain("…");
  });

  it("a valid, short name carries NO title: the label is the name", () => {
    const { deps } = setup();
    const t = createTranscriptRender(deps);
    const div = t.toolCall("Read", { file_path: "a" });
    expect((div.querySelector(".tool-name") as HTMLElement).getAttribute("title")).toBeNull();
  });

  it("the header is a fold: clicking opens the details and clicking again shuts them", () => {
    const { deps } = setup();
    const t = createTranscriptRender(deps);
    const div = t.toolCall("Read", { file_path: "a" });
    const header = div.querySelector(".tool-header") as HTMLElement;
    const details = div.querySelector(".tool-details") as HTMLElement;
    header.click();
    expect(details.classList.contains("collapsed")).toBe(false);
    expect(header.getAttribute("aria-expanded")).toBe("true");
    header.click();
    expect(details.classList.contains("collapsed")).toBe(true);
  });

  it("`beforeEl` puts the bubble ABOVE it", () => {
    const { deps, messages } = setup();
    const t = createTranscriptRender(deps);
    const anchor = document.createElement("div");
    messages.appendChild(anchor);
    const div = t.toolCall("Read", { file_path: "a" }, anchor);
    expect(messages.children[0]).toBe(div);
    expect(messages.children[1]).toBe(anchor);
  });
});

describe("a rebuild", () => {
  it("tells the memory and the live turn how long the history now is, keyed by the active session", () => {
    const { deps, sizes, histories } = setup("abc");
    const t = createTranscriptRender(deps);
    t.render([
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
    ]);
    expect(sizes).toEqual([["abc", 2]]);
    expect(histories).toEqual([2]);
  });

  it("an empty transcript is NOT visible; a session with a stopped message still is", () => {
    const { deps } = setup();
    const t = createTranscriptRender(deps);
    expect(t.render([])).toBe(false);
    expect(
      t.render([
        { role: "system", content: "x" },
        { role: "tool", content: "y" },
      ]),
    ).toBe(false);
    expect(t.render([{ role: "user", content: "" }])).toBe(true);
  });

  it("paints the answer BEFORE its tool bubbles, and hands the result over by toolCallId", () => {
    const { deps, messages, toolOutputs } = setup();
    const t = createTranscriptRender(deps);
    const msgs: ChatMsg[] = [
      { role: "user", content: "read" },
      { role: "tool", toolCallId: "c1", content: "content" },
      {
        role: "assistant",
        content: "here",
        toolCalls: [{ id: "c1", name: "Read", arguments: { file_path: "a" } }],
      },
    ];
    t.render(msgs);
    const kids = [...messages.children];
    // the answer bubble comes FIRST, then the bubbles its calls produced: the same order the
    // live stream paints them in
    expect(kids.map((k) => k.className.split(" ")[1])).toEqual(["user", "assistant", "tool"]);
    const tool = kids[2] as HTMLElement;
    expect(tool.classList.contains("tool-call-pending")).toBe(false);
    expect(tool.dataset.toolCallId).toBe("c1");
    expect(toolOutputs.length).toBe(1);
    expect(toolOutputs[0][1]).toBe("content");
  });

  it("a call with NO id falls back to its name to find the result", () => {
    const { deps, toolOutputs } = setup();
    const t = createTranscriptRender(deps);
    t.render([
      { role: "tool", toolCallId: "Read", content: "found" },
      { role: "assistant", content: "", toolCalls: [{ name: "Read", arguments: { file_path: "a" } }] },
    ]);
    expect(toolOutputs[0][1]).toBe("found");
  });

  it("a tool with NO result in the transcript gets an EMPTY output, not a stale one", () => {
    const { deps, toolOutputs } = setup();
    const t = createTranscriptRender(deps);
    t.render([{ role: "assistant", content: "", toolCalls: [{ id: "c1", name: "Read", arguments: {} }] }]);
    expect(toolOutputs[0][1]).toBe("");
  });

  it("a result longer than the cap is cut to the cap before it is painted", () => {
    const { deps, toolOutputs } = setup();
    const t = createTranscriptRender(deps);
    const huge = "y".repeat(12005);
    t.render([
      { role: "tool", toolCallId: "c1", content: huge },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "Read", arguments: {} }] },
    ]);
    expect(toolOutputs[0][1].length).toBe(12000);
  });

  it("a Delegate call becomes a SUB-AGENT bubble whose report is markdown, and its stop state is read", () => {
    const { deps, subAdds, subStatuses, toolOutputs } = setup();
    const t = createTranscriptRender(deps);
    const delegate = (id: string, report: string): ChatMsg[] => [
      { role: "tool", toolCallId: id, content: report },
      { role: "assistant", content: "", toolCalls: [{ id, name: "Delegate", arguments: { task: "t" } }] },
    ];
    t.render(delegate("d1", "**done**"));
    expect(subAdds).toEqual([{ task: "t" }]);
    expect(toolOutputs.length).toBe(0); // the report is the sub-agent's, not a tool output
    const el = subStatuses[0][0];
    expect((el.querySelector(".tool-result") as HTMLElement).innerHTML).toContain("<strong>done</strong>");
    expect(subStatuses.map((s) => s[1])).toEqual(["done"]);

    t.render(delegate("d2", "legacy: interrupted"));
    expect(subStatuses[1][1]).toBe("aborted");
    t.render(delegate("d3", "sub-agent aborted by the user"));
    expect(subStatuses[2][1]).toBe("aborted");
    t.render(delegate("d4", "boom failed: nope"));
    expect(subStatuses[3][1]).toBe("failed");
  });

  it("history thinking is QUIET: no pulse, just the labelled block", () => {
    const { deps, messages } = setup();
    const t = createTranscriptRender(deps);
    t.render([{ role: "assistant", content: "", thinking: "thinking" }]);
    const block = messages.querySelector(".thinking-block") as HTMLElement;
    expect(block).not.toBeNull();
    // the very words the live block wears, and the pulse it does NOT wear
    const header = block.querySelector(".thinking-header") as HTMLElement;
    const probe = document.createElement("div");
    probe.innerHTML = THINKING_LABEL;
    expect(header.textContent).toBe(probe.textContent);
    expect(header.querySelector(".harny-spinner")).toBeNull();
    expect(block.querySelector(".thinking-body")?.textContent?.trim()).toBe("thinking");
  });

  it("a ⚙ preamble is not painted as an answer, an ❌ one wears error, a 🔁 one wears loop and NO branch key", () => {
    const { deps, messages, actions, rendered } = setup();
    const t = createTranscriptRender(deps);
    t.render([{ role: "assistant", content: "🔧 Read(a)" }]);
    expect(rendered).toEqual([]);
    expect(actions).toEqual([]);

    t.render([{ role: "assistant", content: "❌ rotto" }]);
    t.render([{ role: "assistant", content: "🔁 loop" }]);
    const painted = [...messages.children];
    expect(painted.length).toBe(2);
    expect(painted[0].classList.contains("error")).toBe(true);
    expect(painted[1].classList.contains("loop")).toBe(true);
    // only the ❌ answer takes a branch key: the loop notice is an annotation
    expect(actions.length).toBe(1);
    expect(actions[0][3]).toBe("branch");
  });

  it("the ask for a mode switch is re-painted from the message FLAG, with the reason it carries", () => {
    const { deps, banners } = setup();
    const t = createTranscriptRender(deps);
    t.render([{ role: "assistant", content: "prepared", previewPrepared: true }]);
    expect(banners).toEqual(["preview"]);
    t.render([{ role: "assistant", content: "needs Build", buildRequired: true }]);
    expect(banners).toEqual(["preview", "blocked"]);
  });

  it("the meta badge closes the TURN: after the answer and after its tool bubbles", () => {
    const { deps, messages } = setup();
    const t = createTranscriptRender(deps);
    t.render([
      {
        role: "assistant",
        content: "done",
        toolCalls: [{ id: "c1", name: "Read", arguments: {} }],
        meta: { tokens: 42 } as never,
      },
    ]);
    const last = messages.lastElementChild as HTMLElement;
    expect(last.className).toBe("meta-badge");
  });

  it("a harness prompt is not a bubble: it is the robot's line, and it keeps displayText over content", () => {
    const { deps, harness } = setup();
    const t = createTranscriptRender(deps);
    t.render([{ role: "user", content: "raw", harness: true, displayText: "shown" }]);
    expect(harness).toEqual(["shown"]);
    t.render([{ role: "user", content: "raw", harness: true }]);
    expect(harness).toEqual(["shown", "raw"]);
  });

  it("a mid-run steer prompt wears the accent bar; a plain user prompt is cuttable at its index", () => {
    const { deps, messages, actions } = setup();
    const t = createTranscriptRender(deps);
    t.render([
      { role: "user", content: "steer", steer: true },
      { role: "user", content: "plain" },
    ]);
    const [steer, plain] = [...messages.children] as HTMLElement[];
    expect(steer.classList.contains("steer-msg")).toBe(true);
    expect(plain.classList.contains("steer-msg")).toBe(false);
    expect(actions.map((a) => [a[1], a[2], a[3]])).toEqual([
      [0, "steer", "cut"],
      [1, "plain", "cut"],
    ]);
  });

  it("the synthetic prompt wears the history icon and loses its avatar", () => {
    const { deps, messages, actions } = setup();
    const t = createTranscriptRender(deps);
    t.render([
      { role: "user", content: "## Summary of past interactions", synthetic: true },
      { role: "assistant", content: "the summary", synthetic: true },
    ]);
    const label = messages.children[0] as HTMLElement;
    const summary = messages.children[1] as HTMLElement;
    expect(label.classList.contains("synthetic-summary")).toBe(true);
    expect(label.querySelector(".synthetic-icon")).not.toBeNull();
    expect(label.querySelector(".user-avatar")).toBeNull();
    expect(label.classList.contains("has-avatar")).toBe(false);
    expect(summary.classList.contains("synthetic-body")).toBe(true);
    expect(summary.classList.contains("synthetic-summary")).toBe(false);
    // the checkpoint prompt still takes its cut key (it IS a user prompt); its body is an answer
    expect(actions.map((a) => [a[1], a[3]])).toEqual([
      [0, "cut"],
      [1, "branch"],
    ]);
  });

  it("the window divider names how many messages fell out of it, singular and plural", () => {
    const { deps, messages } = setup();
    const t = createTranscriptRender(deps);
    const pair = (extra: ChatMsg[]): ChatMsg[] => [
      ...extra,
      { role: "user", content: "label", synthetic: true },
      { role: "assistant", content: "summary", synthetic: true },
    ];
    t.render(pair([{ role: "user", content: "one" }]));
    const divider = messages.querySelector(".ctx-divider") as HTMLElement;
    expect(divider).not.toBeNull();
    expect(divider.textContent).toBe("1 message above · kept in the session, out of the context window");

    document.body.innerHTML = "";
    const second = setup();
    createTranscriptRender(second.deps).render(
      pair([
        { role: "user", content: "a" },
        { role: "user", content: "b" },
      ]),
    );
    expect(second.messages.querySelector(".ctx-divider")?.textContent).toBe(
      "2 messages above · kept in the session, out of the context window",
    );
  });

  it("with the window open at the very first message there is NO divider at all", () => {
    const { deps, messages } = setup();
    const t = createTranscriptRender(deps);
    t.render([{ role: "assistant", content: "no checkpoint" }]);
    expect(messages.querySelector(".ctx-divider")).toBeNull();
  });

  it("the checkpoints already folded into the newest summary collapse into ONE line, above everything", () => {
    const { deps, messages } = setup();
    const t = createTranscriptRender(deps);
    t.render([
      { role: "user", content: "old1", synthetic: true },
      { role: "assistant", content: "olds1", synthetic: true },
      { role: "user", content: "old2", synthetic: true },
      { role: "assistant", content: "olds2", synthetic: true },
      { role: "user", content: "label", synthetic: true },
      { role: "assistant", content: "summary", synthetic: true },
    ]);
    const lines = messages.querySelectorAll(".old-summaries");
    expect(lines.length).toBe(1);
    expect(messages.children[0]).toBe(lines[0]);
    expect(lines[0].textContent).toBe("2 earlier summaries, folded into the one below");
  });

  it("a single folded checkpoint is written in the SINGULAR", () => {
    const { deps, messages } = setup();
    const t = createTranscriptRender(deps);
    t.render([
      { role: "user", content: "old", synthetic: true },
      { role: "assistant", content: "olds", synthetic: true },
      { role: "user", content: "label", synthetic: true },
      { role: "assistant", content: "summary", synthetic: true },
    ]);
    expect(messages.querySelector(".old-summaries")?.textContent).toBe("1 earlier summary, folded into the one below");
    // every message above the window is synthetic, so NONE of them fell out of it: the divider
    // still marks where the window opens, but it has no count to name.
    expect(messages.querySelector(".ctx-divider")?.textContent).toBe("out of the context window");
  });

  it("system and tool messages are NOT painted as bubbles, and the transcript keeps its order", () => {
    const { deps, messages, rendered } = setup();
    const t = createTranscriptRender(deps);
    t.render([
      { role: "system", content: "instructions" },
      { role: "user", content: "question" },
      { role: "tool", toolCallId: "x", content: "result" },
      { role: "assistant", content: "answer" },
    ]);
    expect(rendered.map((r) => [r[0], r[1]])).toEqual([
      ["user", "question"],
      ["assistant", "answer"],
    ]);
    expect(messages.children.length).toBe(2);
  });

  it("attachments and images ride along to the bubble, and displayText wins over content", () => {
    const { deps, rendered } = setup();
    const t = createTranscriptRender(deps);
    t.render([
      {
        role: "user",
        content: "raw",
        displayText: "shown",
        attachments: [{ name: "a.ts", size: 1 } as never, { name: "b.ts", size: 2 } as never],
        images: ["data:image/png;base64,AA"],
      },
    ]);
    expect(rendered[0]).toEqual(["user", "shown", 2, 1]);
  });
});

// The guards a rebuild keeps are the ones a reader would look for: a slot that carries one
// attribute, markup that does not nest inside itself, and an id that is only a RESULT's. Each test
// below names a case where the guard makes a difference the DOM can show.
describe("the guards of a rebuild", () => {
  it("the tool name slot carries ONE attribute: a label equal to the name adds nothing", () => {
    const { deps } = setup();
    const t = createTranscriptRender(deps);
    const div = t.toolCall("Read", {});
    const name = div.querySelector(".tool-name") as HTMLElement;
    expect(name.getAttributeNames()).toEqual(["class"]);
  });

  it("the header and the details stay TWO siblings: the markup never nests inside itself", () => {
    const { deps } = setup();
    const t = createTranscriptRender(deps);
    for (const args of [{}, { path: "/tmp/a.ts" }]) {
      const div = t.toolCall("Read", args);
      const header = div.querySelector(".tool-header") as HTMLElement;
      expect(div.querySelector(".tool-details")?.parentElement).toBe(div);
      // with a target the header holds exactly its two slots, and nothing spills out of them
      expect(header.textContent).toBe(args.path ? "Read/tmp/a.ts" : "Read");
      const name = div.querySelector(".tool-name") as HTMLElement;
      // the label holds its icon and nothing else: the target is a SIBLING, never a child
      expect(name.textContent).toBe("Read");
      expect(name.querySelector(".tool-path")).toBeNull();
    }
  });

  it("a non-tool message that carries a toolCallId cannot feed the output map", () => {
    const { deps, toolOutputs } = setup();
    const t = createTranscriptRender(deps);
    t.render([
      {
        role: "assistant",
        content: "decoy",
        toolCallId: "c1",
        toolCalls: [{ id: "c1", name: "Read", arguments: {} }],
      } as ChatMsg,
    ]);
    expect(toolOutputs[0][1]).toBe("");
  });

  it("a whitespace-only answer paints nothing at all", () => {
    const { deps, rendered } = setup();
    const t = createTranscriptRender(deps);
    t.render([{ role: "assistant", content: "   \n  " }]);
    expect(rendered).toEqual([]);
  });

  it("a plain answer wears neither error nor loop, and takes the branch key", () => {
    const { deps, messages, actions } = setup();
    const t = createTranscriptRender(deps);
    t.render([{ role: "assistant", content: "plain answer" }]);
    const bubble = messages.children[0] as HTMLElement;
    expect(bubble.classList.contains("error")).toBe(false);
    expect(bubble.classList.contains("loop")).toBe(false);
    expect(actions.map((a) => [a[1], a[3]])).toEqual([[0, "branch"]]);
  });

  it("a sub-agent bubble with NO output slot is left alone instead of throwing", () => {
    const { deps, toolOutputs, subStatuses } = setup();
    deps.subAgents.add = () => document.createElement("div");
    const t = createTranscriptRender(deps);
    t.render([{ role: "assistant", content: "", toolCalls: [{ id: "d1", name: "Delegate", arguments: {} }] }]);
    expect(toolOutputs).toEqual([]);
    // the stop state is still written: only the painting of the report is skipped
    expect(subStatuses.length).toBe(1);
  });

  it("a Delegate report over the cap is cut, and an absent report paints nothing", () => {
    const { deps, subStatuses } = setup();
    const t = createTranscriptRender(deps);
    t.render([
      { role: "tool", toolCallId: "d1", content: "z".repeat(12005) },
      { role: "assistant", content: "", toolCalls: [{ id: "d1", name: "Delegate", arguments: {} }] },
    ]);
    const capped = subStatuses[0][0].querySelector(".tool-result") as HTMLElement;
    // `renderMarkdown` closes the paragraph with a newline of its own: the report is cut at 12000
    // characters, whatever the renderer wraps it in
    expect(capped.textContent?.trim().length).toBe(12000);

    t.render([{ role: "assistant", content: "", toolCalls: [{ id: "d2", name: "Delegate", arguments: {} }] }]);
    const empty = subStatuses[1][0].querySelector(".tool-result") as HTMLElement;
    expect(empty.innerHTML.trim()).toBe("");
  });

  it("a call that is not a Delegate never gets a sub-agent status", () => {
    const { deps, subStatuses } = setup();
    const t = createTranscriptRender(deps);
    t.render([
      { role: "tool", toolCallId: "c1", content: "result" },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "Read", arguments: {} }] },
    ]);
    expect(subStatuses).toEqual([]);
  });

  it("a meta badge that says nothing appends nothing", () => {
    const { deps, messages } = setup();
    deps.bubbles.metaBadge = () => undefined;
    const t = createTranscriptRender(deps);
    t.render([{ role: "assistant", content: "answer", meta: { tokens: 0 } as never }]);
    expect(messages.querySelector(".meta-badge")).toBeNull();
    expect((messages.lastElementChild as HTMLElement).className).toContain("assistant");
  });

  it("a harness prompt with no text at all is an empty line, not a crash", () => {
    const { deps, harness } = setup();
    const t = createTranscriptRender(deps);
    t.render([{ role: "user", harness: true, content: "" }]);
    expect(harness).toEqual([""]);
  });

  it("a user message with no text renders an empty bubble, still cuttable", () => {
    const { deps, rendered, actions } = setup();
    const t = createTranscriptRender(deps);
    t.render([{ role: "user", content: "" }]);
    expect(rendered).toEqual([["user", "", undefined, undefined]]);
    expect(actions.map((a) => [a[2], a[3]])).toEqual([["", "cut"]]);
  });

  it("a bubble that came WITHOUT an avatar still takes the history mark", () => {
    const { deps, messages } = setup();
    deps.bubbles.addMessage = (role) => {
      const el = document.createElement("div");
      el.className = "msg " + role;
      messages.appendChild(el);
      return el;
    };
    const t = createTranscriptRender(deps);
    t.render([{ role: "user", content: "## Summary", synthetic: true }]);
    const mark = messages.children[0] as HTMLElement;
    expect(mark.classList.contains("synthetic-summary")).toBe(true);
    expect(mark.querySelector(".synthetic-icon")).not.toBeNull();
  });
});
