import type { Tool, ToolDefinition } from "./tool";
import { scopeTools, type ToolScope } from "./tool-scope";

/**
 * Chat mode:
 *   · "analyze" = READ-ONLY (inspects but never modifies files)
 *   · "agent"   = full tool access
 * Orchestration (sub-agents) is NOT a mode: it is the separate "Parallel"
 * toggle, which can be combined with either mode.
 */
export type ChatMode = "analyze" | "agent";
export const DEFAULT_CHAT_MODE: ChatMode = "analyze";

/** True for the read-only mode (Analyze). */
export function isAnalyzeMode(mode: ChatMode | undefined): boolean {
  return (mode ?? DEFAULT_CHAT_MODE) === "analyze";
}

/** Extra filtering for a tool set (e.g. hide the Delegate tool from
 * sub-agents so orchestration cannot nest: depth is capped at 1). */
interface ToolFilterOptions {
  exclude?: readonly string[];
  /** What the SESSION decided it may use (MCP servers on, built-ins off). Read live, so a change
   *  takes effect on the next turn without reconnecting anything. */
  scope?: ToolScope;
}

/** The tools visible in a given mode. Analyze exposes the same set MINUS the tools that opt out
 * of it (`Tool.analyzeHidden`): a capability whose safety depends on its arguments is not offered
 * there at all, while the file-mutating tools stay and run as previews (see the note appended to
 * their definitions), so the model can PREPARE changes without applying them. */
export function toolsForMode(tools: readonly Tool[], mode: ChatMode, opts?: ToolFilterOptions): Tool[] {
  const excluded = opts?.exclude && opts.exclude.length > 0 ? new Set(opts.exclude) : null;
  const visible = scopeTools(tools, opts?.scope);
  const scoped = excluded ? visible.filter((t) => !excluded.has(t.name)) : visible;
  return isAnalyzeMode(mode) ? scoped.filter((t) => !t.analyzeHidden) : scoped;
}

/** Tool definitions sent to the LLM for a given mode. In Analyze each tool adds its OWN
 * note (`Tool.analyzeNote`: the preview contract, …) so this module carries no tool-specific
 * text and no name list — a tool that forgets to declare one is visible in its own file rather
 * than missing from a list here. */
export function toolDefinitionsForMode(
  tools: readonly Tool[],
  mode: ChatMode,
  opts?: ToolFilterOptions,
): ToolDefinition[] {
  return toolsForMode(tools, mode, opts).map((t) => {
    if (!isAnalyzeMode(mode) || !t.analyzeNote) return t.definition;
    return { ...t.definition, description: t.definition.description + t.analyzeNote };
  });
}

/** What the model is told when a tool is REFUSED in Analyze (see AnalyzePolicy). The
 * tool may bring its own, actionable message (an MCP server names itself and says how to
 * trust it); this is the fallback, and it always says what to do instead. */
export function analyzeRefusalMessage(tool: Tool): string {
  return (
    tool.analyzeRefusal ??
    `${tool.name} is not available in Analyze: it may change resources, and Analyze never modifies any ` +
      `(no file, no database, no external system). Switch to Build to run it.`
  );
}

/** The note the file-mutating tools append in Analyze: a write there is a PROPOSAL.
 * Declared per tool via `Tool.analyzeNote`, so a new preview tool cannot silently miss it. */
export const FILE_PREVIEW_NOTE =
  "\n\nPREVIEW MODE (Analyze): this tool does NOT write. It PREPARES and validates the change " +
  "and returns the resulting diff as a PROPOSAL for the user to review. To actually apply it the " +
  "user must switch to Build mode — never claim the change was applied.";
