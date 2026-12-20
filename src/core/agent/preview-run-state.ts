import type { AgentEvent, PreparedChange } from "./types";
import { BUILD_SWITCH_HINT } from "./system-prompt";
import { isAnalyzeMode, type ChatMode } from "../tools/mode-policy";

/** Marker of the host-added "nothing applied" footer (used by the panel's CTA). */
const PREVIEW_FOOTER_MARKER = "Nothing has been applied";

/**
 * Preview and mode-refusal evidence accumulated by one run.
 *
 * The stored maps deliberately survive a mid-run mode switch: a file prepared in Analyze remains
 * unapplied even when a later turn runs in Build. Only the wording and availability of the call to
 * action depend on the mode. The two event latches are reset with the rest of the run state.
 */
export class PreviewRunState {
  /** Changes prepared directly by this agent; first writer wins. */
  private readonly preparedChanges = new Map<string, string>();
  /** Changes prepared by delegated agents, merged without replacing a direct preparation. */
  private readonly subAgentChanges = new Map<string, string>();
  /** Tool names refused by Analyze rather than by their arguments. */
  private readonly modeBlocked = new Set<string>();
  private ctaRaised: { preview: boolean; blocked: boolean } = { preview: false, blocked: false };

  reset(): void {
    this.preparedChanges.clear();
    this.modeBlocked.clear();
    this.subAgentChanges.clear();
    this.ctaRaised = { preview: false, blocked: false };
  }

  prepared(path: string, tool: string): void {
    if (!this.preparedChanges.has(path)) this.preparedChanges.set(path, tool);
  }

  blocked(tool: string): void {
    this.modeBlocked.add(tool);
  }

  delegated(change: PreparedChange): void {
    if (!this.subAgentChanges.has(change.path)) this.subAgentChanges.set(change.path, change.tool);
  }

  /** A real write removes both the direct and delegated evidence for that path. */
  applied(path: string): void {
    this.preparedChanges.delete(path);
    this.subAgentChanges.delete(path);
  }

  unapplied(): Map<string, string> {
    const merged = new Map<string, string>(this.preparedChanges);
    for (const [path, name] of this.subAgentChanges) if (!merged.has(path)) merged.set(path, name);
    return merged;
  }

  showsSwitchToBuild(mode: ChatMode, mayDelegate: boolean): boolean {
    return mayDelegate && isAnalyzeMode(mode) && this.unapplied().size > 0;
  }

  showsBuildRequired(mode: ChatMode, mayDelegate: boolean): boolean {
    if (!mayDelegate || !isAnalyzeMode(mode)) return false;
    // A prepared change is the stronger signal and owns the single next-step prompt.
    if (this.unapplied().size > 0) return false;
    return this.modeBlocked.size > 0;
  }

  /** A ready dry run ends only when no already-accepted mode switch is waiting at the boundary. */
  shouldStop(selectedMode: ChatMode, turnMode: ChatMode, mayDelegate: boolean): boolean {
    if (selectedMode !== turnMode) return false;
    return this.showsSwitchToBuild(turnMode, mayDelegate);
  }

  /** Raise each applicable event at most once; the preview prompt wins over a refusal prompt. */
  raiseCta(
    mode: ChatMode,
    mayDelegate: boolean,
    emit: (event: Extract<AgentEvent, { type: "preview_ready" | "build_required" }>) => void,
  ): void {
    if (!this.ctaRaised.preview && this.showsSwitchToBuild(mode, mayDelegate)) {
      this.ctaRaised.preview = true;
      emit({ type: "preview_ready" });
    }
    if (!this.ctaRaised.blocked && this.showsBuildRequired(mode, mayDelegate)) {
      this.ctaRaised.blocked = true;
      emit({ type: "build_required" });
    }
  }

  /** Guarantee that a final answer reports every preview still absent from disk. */
  withPreviewFooter(content: string, mode: ChatMode, mayDelegate: boolean): string {
    // A sub-agent report is consumed by its orchestrator, not read as the user's final answer.
    if (!mayDelegate) return content;
    const analyze = isAnalyzeMode(mode);
    const hasSwitchLine = /switch to\s*\**build\**/i.test(content);
    const stripSwitch = (text: string): string =>
      text
        .split("\n")
        .filter((line) => !/switch to\s*\**build\**/i.test(line))
        .join("\n")
        .replace(/\n+(?:-{3,}\s*)$/, "")
        .trimEnd();
    const pending = this.unapplied();
    if (pending.size === 0) return hasSwitchLine ? stripSwitch(content) : content;
    if (analyze && hasSwitchLine) return content;
    const body = analyze || !hasSwitchLine ? content : stripSwitch(content);
    const list = [...pending].map(([path, name]) => `- ${name} \`${path}\``).join("\n");
    const detail = analyze
      ? `these changes were prepared as **previews** and are NOT on disk:\n${list}`
      : "these files were prepared as **previews** by an earlier Analyze turn and are still NOT on " +
        `disk:\n${list}\nRe-issue the write to apply them — this run is in Build.`;
    return `${body}\n\n---\n⚠️ ${PREVIEW_FOOTER_MARKER}: ${detail}${analyze ? `\n${BUILD_SWITCH_HINT}` : ""}`;
  }
}
