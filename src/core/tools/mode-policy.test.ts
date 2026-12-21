import { describe, expect, it } from "vitest";
import {
  DEFAULT_CHAT_MODE,
  FILE_PREVIEW_NOTE,
  analyzeRefusalMessage,
  isAnalyzeMode,
  toolDefinitionsForMode,
  toolsForMode,
} from "./mode-policy";
import type { AnalyzePolicy, Tool } from "./tool";

function stubTool(
  name: string,
  opts: {
    analyzePolicy?: AnalyzePolicy;
    analyzeNote?: string;
    analyzeRefusal?: string;
    analyzeHidden?: boolean;
  } = {},
): Tool {
  return {
    name,
    definition: {
      name,
      description: `desc of ${name}`,
      parameters: { type: "object", properties: {} },
    },
    ...(opts.analyzePolicy ? { analyzePolicy: opts.analyzePolicy } : {}),
    ...(opts.analyzeNote ? { analyzeNote: opts.analyzeNote } : {}),
    ...(opts.analyzeRefusal ? { analyzeRefusal: opts.analyzeRefusal } : {}),
    ...(opts.analyzeHidden ? { analyzeHidden: opts.analyzeHidden } : {}),
    execute: async () => ({ content: "ok", isError: false }),
  };
}

/** A note the TEST owns: this module must carry no tool-specific text of its own. */
const A_NOTE = "\n\nA NOTE THE TOOL DECLARES ITSELF";

describe("mode policy", () => {
  it("the note of a tool is the one IT declares, not a name kept in a list here", () => {
    // The tagging used to be keyed on tool NAMES held in this module; now each tool carries its
    // own note, so a tool that forgets to declare one is visible in its own file. (The REAL
    // declarations are pinned in create-default-tools.test.ts.)
    const all = [
      stubTool("Anything", { analyzePolicy: "read-only" }),
      stubTool("Annotated", { analyzePolicy: "read-only", analyzeNote: A_NOTE }),
      stubTool("Writer", { analyzePolicy: "preview", analyzeNote: FILE_PREVIEW_NOTE }),
    ];
    const defs = toolDefinitionsForMode(all, "analyze");
    expect(defs.map((d) => d.name)).toEqual(["Anything", "Annotated", "Writer"]);
    expect(defs.find((d) => d.name === "Annotated")!.description).toContain("A NOTE THE TOOL DECLARES ITSELF");
    expect(defs.find((d) => d.name === "Writer")!.description).toContain("PREVIEW MODE");
    expect(defs.find((d) => d.name === "Anything")!.description).not.toContain("PREVIEW MODE");
    // Agent mode appends no notes at all.
    for (const d of toolDefinitionsForMode(all, "agent")) {
      expect(d.description).not.toContain("A NOTE THE TOOL DECLARES");
      expect(d.description).not.toContain("PREVIEW MODE");
    }
  });

  it("a REFUSED tool gets an actionable message — its own, when it brings one", () => {
    const generic = analyzeRefusalMessage(stubTool("Something"));
    expect(generic).toContain("Something");
    expect(generic).toContain("Analyze never modifies");
    expect(generic).toContain("Switch to Build");
    // A tool that knows how to unblock itself (an MCP server) says it instead.
    const own = analyzeRefusalMessage(stubTool("mcp__x__y", { analyzeRefusal: "mark the server trusted" }));
    expect(own).toBe("mark the server trusted");
  });

  it("the preview note ends by naming the step the USER takes, never a claim of success", () => {
    // The last sentence is what the model reads right before writing its reply, so it is a
    // contract and not prose: a change is a PROPOSAL until the user switches, and the note says it.
    expect(FILE_PREVIEW_NOTE).toContain("does NOT write");
    expect(FILE_PREVIEW_NOTE).toContain("the user must switch to Build mode — never claim the change was applied.");
  });

  it("Analyze leaves a tool OUT when it opts out — and Build keeps it", () => {
    // The contract that replaced the per-call filter: a capability whose safety depends on its
    // arguments (a command line) is not OFFERED, instead of being validated invocation by
    // invocation. Hiding is enough only because the tool also REFUSES (see shell-tool.test.ts):
    // a stale transcript or a hallucinated name must not reach it either.
    const all = ["Read", "Write", "Shell"].map((n) =>
      n === "Shell"
        ? stubTool(n, { analyzePolicy: "refuse", analyzeHidden: true, analyzeRefusal: "no shell here" })
        : stubTool(n, { analyzePolicy: n === "Write" ? "preview" : "read-only" }),
    );
    expect(toolsForMode(all, "analyze").map((t) => t.name)).toEqual(["Read", "Write"]);
    expect(toolsForMode(all, "agent").map((t) => t.name)).toEqual(["Read", "Write", "Shell"]);
    // The definitions sent to the model follow the same list: a hidden tool is never advertised.
    expect(toolDefinitionsForMode(all, "analyze").map((d) => d.name)).toEqual(["Read", "Write"]);
    // The mode's own hide and the explicit exclude compose, in either direction.
    expect(toolsForMode(all, "analyze", { exclude: ["Write"] }).map((t) => t.name)).toEqual(["Read"]);
    expect(toolsForMode(all, "agent", { exclude: ["Write"] }).map((t) => t.name)).toEqual(["Read", "Shell"]);
    // `analyzeHidden: false` is not a hide: the flag is opt-in, and absent means "offered".
    expect(toolsForMode([stubTool("Read", { analyzeHidden: false })], "analyze").map((t) => t.name)).toEqual(["Read"]);
  });

  it("toolDefinitionsForMode tags the writers as PREVIEW in analyze (advertised, not hidden)", () => {
    const all = [
      stubTool("Read", { analyzePolicy: "read-only" }),
      stubTool("Write", { analyzePolicy: "preview", analyzeNote: FILE_PREVIEW_NOTE }),
      stubTool("Edit", { analyzePolicy: "preview", analyzeNote: FILE_PREVIEW_NOTE }),
    ];
    const defs = toolDefinitionsForMode(all, "analyze");
    // Every tool is advertised (writers run as validated previews, not hidden).
    expect(defs.map((d) => d.name)).toEqual(["Read", "Write", "Edit"]);
    expect(defs.find((d) => d.name === "Write")!.description).toContain("PREVIEW MODE");
    expect(defs.find((d) => d.name === "Edit")!.description).toContain("PREVIEW MODE");
    expect(defs.find((d) => d.name === "Read")!.description).not.toContain("PREVIEW MODE");
    // Agent mode appends no preview note.
    for (const d of toolDefinitionsForMode(all, "agent")) {
      expect(d.description).not.toContain("PREVIEW MODE");
    }
  });

  it("isAnalyzeMode: only analyze is read-only; agent is full access", () => {
    expect(isAnalyzeMode(undefined)).toBe(true);
    expect(isAnalyzeMode("analyze")).toBe(true);
    expect(isAnalyzeMode("agent")).toBe(false);
    expect(DEFAULT_CHAT_MODE).toBe("analyze");
  });
});

describe("a session's scope composes with the mode's own exclusion", () => {
  const tool = (name: string): Tool =>
    ({
      name,
      definition: { name, description: name, parameters: { type: "object", properties: {} } },
      run: async () => ({ content: "" }),
    }) as unknown as Tool;

  const all = [tool("Read"), tool("Shell"), tool("Delegate"), tool("mcp__files__read"), tool("mcp__git__log")];

  it("shows exactly what the session allows, and nothing else", () => {
    const names = toolsForMode(all, "agent", { scope: { mcp: ["files"], off: ["Shell"], analyze: [] } }).map(
      (t) => t.name,
    );
    expect(names).toEqual(["Read", "Delegate", "mcp__files__read"]);
  });

  it("an EMPTY scope keeps every built-in and hides every MCP tool", () => {
    const names = toolsForMode(all, "agent", { scope: { mcp: [], off: [], analyze: [] } }).map((t) => t.name);
    expect(names).toEqual(["Read", "Shell", "Delegate"]);
  });

  it("applies the scope BEFORE the mode's own exclude (the two rules do not fight)", () => {
    // Sub-agents exclude Delegate; a session may also have Shell off. Both must hold.
    const names = toolsForMode(all, "agent", {
      exclude: ["Delegate"],
      scope: { mcp: ["git"], off: ["Shell"], analyze: [] },
    }).map((t) => t.name);
    expect(names).toEqual(["Read", "mcp__git__log"]);
  });

  it("no scope at all changes nothing (backwards compatible)", () => {
    expect(toolsForMode(all, "agent").map((t) => t.name)).toEqual(all.map((t) => t.name));
  });
});
