import type { HttpClient } from "../llm/http-client";
import type { StoredRow } from "../history/transcript-search";
import type { SkillRegistry } from "../skills/skill-registry";
import type { CommandRunner } from "./command-runner";
import { DelegateTool } from "./delegate-tool";
import { DeleteTool } from "./delete-tool";
import { EditTool } from "./edit-tool";
import type { DiagnosticsProvider } from "./diagnostics-provider";
import type { FileSystem } from "./file-system";
import { GitTool } from "./git-tool";
import { GlobTool } from "./glob-tool";
import { GrepTool } from "./grep-tool";
import { ReadLintsTool } from "./read-lints-tool";
import { ReadTool } from "./read-tool";
import { ShellTool } from "./shell-tool";
import { SkillTool } from "./skill-tool";
import { StrReplaceTool } from "./str-replace-tool";
import { TranscriptSearchTool } from "./transcript-search-tool";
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
  /** Override for where a NON-TEXT body is materialised (a fetched page, a command's stdout).
   * Defaults to the OS's scratch directory — `<tmpdir>/harny-<uid>`, see `scratch.ts` — because such
   * bytes exist NOWHERE else and are a cache of something reproducible: Harny does not own them and
   * keeps no folder for them in its own home. `undefined` as the value → they are declared and
   * dropped. */
  scratch?: () => string | undefined;
  /** A PAGE of a session's stored PAST (`SessionStore.pastMessages`), BY SESSION ID: one registry
   * serves every session and every sub-agent, so the reader is asked at execution time — and a
   * session with nothing above its context window never gets the tool declared at all. */
  transcript?: (sessionId: string, beforeSeq: number, limit: number) => readonly StoredRow[];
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
    new ShellTool(deps.runner, deps.cwd, deps.scratch),
    new GrepTool(deps.fs, deps.cwd),
    new GlobTool(deps.fs, deps.cwd),
    // Read-only, and the reason Shell stays out of Analyze: `git` reached through a fixed argv
    // template is inspectable, while `git <anything>` through a shell is a guess.
    new GitTool(deps.runner, deps.cwd),
    new SkillTool(deps.skills),
    new WebSearchTool(deps.http),
    new WebFetchTool(deps.http, deps.scratch),
    new ReadLintsTool(deps.diagnostics, deps.cwd),
    new TranscriptSearchTool(deps.transcript),
  ];
}
