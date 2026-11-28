import type { HttpClient } from "../llm/http-client";
import type { SkillRegistry } from "../skills/skill-registry";
import type { CommandRunner } from "./command-runner";
import { DelegateTool } from "./delegate-tool";
import { DeleteTool } from "./delete-tool";
import { EditTool } from "./edit-tool";
import type { DiagnosticsProvider } from "./diagnostics-provider";
import type { FileSystem } from "./file-system";
import { GlobTool } from "./glob-tool";
import { GrepTool } from "./grep-tool";
import { ReadLintsTool } from "./read-lints-tool";
import { ReadTool } from "./read-tool";
import { ShellTool } from "./shell-tool";
import { SkillTool } from "./skill-tool";
import { StrReplaceTool } from "./str-replace-tool";
import type { Tool } from "./tool";
import { WebFetchTool } from "./web-fetch-tool";
import { WebSearchTool } from "./web-search-tool";
import { WriteTool } from "./write-tool";

export interface DefaultToolsDeps {
  fs: FileSystem;
  runner: CommandRunner;
  http: HttpClient;
  diagnostics: DiagnosticsProvider;
  cwd: () => string;
  /** Agent Skills registry (discovery + activation via the Skill tool). */
  skills: SkillRegistry;
  /** Override for where a tool materialises a NON-TEXT body it fetched. Defaults to `<tmpdir>/harny`
   * — the OS's scratch space, because a fetched body is a CACHE of something the URL still produces:
   * Harny does not own it and does not keep a folder for it. Absent (`undefined` as the value, not
   * the argument) → such a body is declared and dropped. */
  downloadsRoot?: () => string | undefined;
}

/** Builds the standard set of tools with injected dependencies. */
export function createDefaultTools(deps: DefaultToolsDeps): Tool[] {
  return [
    new DelegateTool(),
    new ReadTool(deps.fs, deps.cwd),
    new WriteTool(deps.fs, deps.cwd),
    new StrReplaceTool(deps.fs, deps.cwd),
    new EditTool(deps.fs, deps.cwd),
    new DeleteTool(deps.fs, deps.cwd),
    new ShellTool(deps.runner, deps.cwd),
    new GrepTool(deps.fs, deps.cwd),
    new GlobTool(deps.fs, deps.cwd),
    new SkillTool(deps.skills),
    new WebSearchTool(deps.http),
    new WebFetchTool(deps.http, deps.downloadsRoot),
    new ReadLintsTool(deps.diagnostics, deps.cwd),
  ];
}
