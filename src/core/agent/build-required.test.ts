/**
 * The "switch to Build" CTA, at the LEVEL THAT DECIDES IT.
 *
 * The banner, the modal and the mode switch all live in the panel, and each has its own test. What
 * no test covered is the wiring in between: the run has to NOTICE that Analyze could not do the
 * work, raise it on the one turn the reader will act on, and raise it exactly once. Every way that
 * breaks is silent — the transcript simply ends without a next step, which reads like a finished
 * answer rather than a wall.
 *
 * The two signals are deliberately different and must not overlap:
 *   - a PREVIEW was prepared  → `preview_ready`,  "switch to Build to apply them";
 *   - the MODE refused the work → `build_required`, "this step needs Build".
 * Raising both would ask the same question twice with two different answers.
 */
import { describe, it, expect } from "vitest";
import { Agent } from "./agent";
import { DefaultSystemPromptBuilder } from "./system-prompt";
import { InMemoryEventBus } from "../events/in-memory-event-bus";
import { InMemoryChatHistory } from "../history/in-memory-chat-history";
import { StaticConfigProvider } from "../../../tests/helpers/static-config-provider.test-utils";
import { ToolRegistry } from "../tools/tool-registry";
import { textChunks, toolCallChunks } from "../../../tests/helpers/stream-chunks.test-utils";
import type { HarnyConfig } from "../config/types";
import type { LLMProviderFactory, StreamChunk } from "../llm/types";
import type { AnalyzePolicy, Tool } from "../tools/tool";
import type { ChatMode } from "../tools/mode-policy";
import type { AgentEvent } from "./types";

const CONFIG: HarnyConfig = {
  provider: "openai",
  apiKey: "sk-test",
  baseUrl: "https://api.openai.com",
  model: "gpt-4o",
  maxTokens: 4096,
  temperature: 0.1,
  autoOpen: false,
};

/** One provider whose every turn is a FIXED script: the last script repeats, so a run that asks
 * for one turn more than the test expected cannot hang — it answers the same thing again. */
function scripted(...turns: StreamChunk[][]): LLMProviderFactory {
  let call = 0;
  return {
    create: () => ({
      protocol: "chat" as const,
      async *stream() {
        const chunks = turns[Math.min(call, turns.length - 1)];
        call++;
        for (const chunk of chunks) yield chunk;
      },
    }),
  };
}

function makeTool(name: string, analyzePolicy: AnalyzePolicy, result = "ok"): Tool & { calls: number } {
  const tool = {
    name,
    definition: { name, description: name, parameters: { type: "object", properties: {} } },
    analyzePolicy,
    calls: 0,
    async execute() {
      tool.calls++;
      return { content: result, isError: false };
    },
  };
  return tool as unknown as Tool & { calls: number };
}

async function run(turns: StreamChunk[][], tools: Tool[], mode: ChatMode) {
  const history = new InMemoryChatHistory();
  const events = new InMemoryEventBus<AgentEvent>();
  const log: AgentEvent[] = [];
  events.subscribe((event) => log.push(event));
  const registry = new ToolRegistry(tools);
  const agent = new Agent({
    config: new StaticConfigProvider(CONFIG),
    llmFactory: scripted(...turns),
    tools: registry,
    history,
    events,
    systemPrompt: new DefaultSystemPromptBuilder(
      () => registry.definitions(),
      () => "/workspace",
    ),
  });
  agent.setMode(mode);
  await agent.send("do the thing");
  const messages = history.all();
  const last = messages[messages.length - 1] as (typeof messages)[number] & { buildRequired?: boolean };
  return { log, last, types: log.map((event) => event.type) };
}

describe("the switch-to-Build CTA — when Analyze could not do the work", () => {
  it("raises `build_required` once the run is over, on the answer the reader reads", async () => {
    const tool = makeTool("Shell", "refuse");
    const { log, last, types } = await run(
      [toolCallChunks("c1", "Shell", { command: "rm -rf build" }), textChunks("I cannot run that here.")],
      [tool],
      "analyze",
    );

    expect(tool.calls).toBe(0); // refused BEFORE it ran, and that refusal is the evidence
    expect(types.filter((t) => t === "build_required")).toHaveLength(1);
    expect(last.buildRequired).toBe(true);
    // Nothing was prepared, so the preview CTA must stay quiet: two prompts, two answers.
    expect(types).not.toContain("preview_ready");
    // The refusal is a TOOL RESULT, not a host-side assumption: the model got it and could react.
    expect(log.some((e) => e.type === "done")).toBe(true);
  });

  it("says the same thing when the model never gets a second turn to explain itself", async () => {
    // One turn only: the refusal IS the last thing that happened. A run whose model goes quiet
    // still has to point at the switch — that is the case a reader is most likely to be stuck in.
    const { log, types } = await run(
      [toolCallChunks("c1", "Shell", { command: "npm run build" })],
      [makeTool("Shell", "refuse")],
      "analyze",
    );
    expect(types.filter((t) => t === "build_required")).toHaveLength(1);
    expect(log.some((e) => e.type === "turn_meta")).toBe(true);
  });

  it("keeps quiet in Build, where the tool simply ran", async () => {
    const tool = makeTool("Shell", "refuse");
    const { types, last } = await run(
      [toolCallChunks("c1", "Shell", { command: "npm test" }), textChunks("Done.")],
      [tool],
      "agent",
    );
    expect(tool.calls).toBe(1); // the same tool, the same call: only the MODE differs
    expect(types).not.toContain("build_required");
    expect(last.buildRequired).toBeUndefined();
  });

  it("keeps quiet when nothing was refused: no wall, no prompt", async () => {
    const { types } = await run(
      [toolCallChunks("c1", "Read", { path: "a.ts" }), textChunks("The file says hello.")],
      [makeTool("Read", "read-only", "hello")],
      "analyze",
    );
    expect(types).not.toContain("build_required");
    expect(types).not.toContain("preview_ready");
  });

  it("does not raise the wall prompt when the model was BLOCKED in an earlier turn but the run explains itself", async () => {
    // The refusal can land in turn 1 and the answer in turn 3. What the reader gets must still be
    // one prompt: the refusal is a fact about the RUN, not about the turn it happened in.
    const tool = makeTool("Shell", "refuse");
    const { types } = await run(
      [
        toolCallChunks("c1", "Shell", { command: "git push" }),
        toolCallChunks("c2", "Read", { path: "README.md" }),
        textChunks("I read what I could; the push needs Build."),
      ],
      [tool, makeTool("Read", "read-only", "# repo")],
      "analyze",
    );
    expect(types.filter((t) => t === "build_required")).toHaveLength(1);
  });

  it("lets a PREPARED PREVIEW own the CTA instead of asking twice", async () => {
    // Both facts are true here (a preview exists AND the Shell call was refused), and the preview
    // is the stronger one: it describes something to apply, so the prompt is about applying it.
    const preview = makeTool("Write", "preview", "+new line");
    const shell = makeTool("Shell", "refuse");
    const { types, last } = await run(
      [
        toolCallChunks("c1", "Write", { path: "src/a.ts", contents: "x" }),
        toolCallChunks("c2", "Shell", { command: "npm run build" }),
        textChunks("Prepared a change."),
      ],
      [preview, shell],
      "analyze",
    );
    expect(types).toContain("preview_ready");
    expect(types).not.toContain("build_required");
    expect(last.buildRequired).toBeUndefined();
  });

  it("raises the wall prompt for a REFUSED tool that explains itself", async () => {
    // Every refusal in Analyze is "this mode could not do the work", so it deserves the same CTA —
    // and the text the model sees is the TOOL's, not a generic sentence.
    const refused = {
      ...makeTool("Delete", "refuse"),
      analyzeRefusal: '"Delete" is refused in Analyze: it modifies the workspace.',
    } as Tool;
    const { types } = await run(
      [toolCallChunks("c1", "Delete", { path: "a.ts" }), textChunks("I cannot delete it here.")],
      [refused],
      "analyze",
    );
    expect(types.filter((t) => t === "build_required")).toHaveLength(1);
  });
});
