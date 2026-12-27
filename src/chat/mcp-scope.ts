import {
  declaresReadOnlyInAnalyze,
  mcpPrefix,
  reconcileToolScope,
  sanitizeToolNamePart,
  type ToolScope,
} from "../core/tools/tool-scope";
import type { McpServerStatus } from "../core/mcp/types";
import type { McpServerConfig } from "../core/config/types";
import type { SessionSummary } from "../core/sessions/types";
import type { SessionManager } from "../core/sessions/session-manager";
import type { SessionRegistry } from "./session-registry";

/** The configured MCP servers, keyed by name: the shape every reader below starts from. */
export type McpServers = Record<string, McpServerConfig>;

/** The lists a server may seed a NEW session's scope with, and the key each lives under. */
type SeedKey = "excludeTools" | "analyzeTools";

/**
 * The scope a NEW session starts from: what the config FILE says, expressed as the tool names the
 * registry will register.
 *
 * The file is the seed of a new session, not a law over every conversation: from here on the
 * scope is the session's (see ToolScope), so a user who edits these lists by hand gets them
 * honoured by the sessions created after that, and by nothing else.
 */
export function seededScope(servers: McpServers): ToolScope {
  return { mcp: [], off: seededNames(servers, "excludeTools"), analyze: seededNames(servers, "analyzeTools") };
}

/** One seed list of every configured server, as `mcp__server__tool` names. */
function seededNames(servers: McpServers, key: SeedKey): string[] {
  const names: string[] = [];
  for (const [server, cfg] of Object.entries(servers)) {
    for (const tool of cfg[key] ?? []) {
      const name = typeof tool === "string" ? tool.trim() : "";
      // Through `mcpPrefix`, so a server named `files-extra` seeds the name the registry
      // registers (`mcp__files_extra__…`) instead of one nothing will ever match.
      if (name) names.push(mcpPrefix(server) + sanitizeToolNamePart(name));
    }
  }
  return names;
}

/** A scope row that names a server the config no longer has. */
export interface StaleScope {
  id: string;
  toolScope: ToolScope;
}

/**
 * The sessions whose stored scope still decides something about a server that is GONE from the
 * config (see reconcileToolScope for what gets dropped, and why a dead BUILT-IN name is kept).
 *
 * No row when nothing changes: a config edit would otherwise rewrite every session.
 */
export function staleScopes(summaries: SessionSummary[], servers: string[]): StaleScope[] {
  const stale: StaleScope[] = [];
  for (const summary of summaries) {
    const next = reconcileToolScope(summary.toolScope, { servers });
    if (next) stale.push({ id: summary.id, toolScope: next });
  }
  return stale;
}

/** What the panel and the MCP editor read: the configured servers + their live statuses. */
export interface McpView {
  servers: McpServers;
  statuses: McpServerStatus[];
}

/**
 * The MCP section of the payload, with every tool flagged by what THIS session decided.
 *
 * Two kinds of flag, answering different questions. `off` and `analyzeFlag` are the SESSION's own
 * (what the two switches edit); `readOnly` is what Analyze will actually do, which also includes
 * the server's INSTALL-level declaration. The panel draws the difference: a tool that runs in
 * Analyze because the server says so must not look like a per-tool rule did it.
 *
 * The naming rule (sanitized `mcp__server__tool`) stays HERE, on the side that owns it. The panel
 * used to rebuild those prefixes to compare them, which is how a server named `files-extra` ended
 * up unswitchable: two spellings of the same truth, one of them wrong.
 */
export function mcpView(servers: McpServers, statuses: McpServerStatus[], scope: ToolScope | undefined): McpView {
  if (!scope) return { servers, statuses };
  return { servers, statuses: statuses.map((status) => scopedStatus(status, scope)) };
}

/** One server's status, with each advertised tool flagged by this session's decision. */
function scopedStatus(status: McpServerStatus, scope: ToolScope): McpServerStatus {
  if (!status.tools) return status;
  return { ...status, tools: status.tools.map((tool) => scopedTool(status.name, tool, scope)) };
}

/** One tool of one server, flagged: hidden by `off`, declared read-only, or effectively read-only. */
function scopedTool(
  server: string,
  tool: NonNullable<McpServerStatus["tools"]>[number],
  scope: ToolScope,
): NonNullable<McpServerStatus["tools"]>[number] {
  const name = mcpPrefix(server) + sanitizeToolNamePart(tool.name);
  const declared = declaresReadOnlyInAnalyze(name, scope);
  return {
    ...tool,
    ...(scope.off.includes(name) ? { off: true } : {}),
    ...(declared ? { analyzeFlag: true } : {}),
    ...(declared || tool.readOnly ? { readOnly: true } : {}),
  };
}

/** The two stores a scope sweep writes to. */
export interface ScopeWriters {
  sessions: Pick<SessionManager, "list" | "saveSettings">;
  registry: Pick<SessionRegistry, "get">;
}

/**
 * Drop the MCP servers that are gone from every session's stored scope, and answer how many rows
 * changed.
 *
 * Run whenever the config FILE changes (see `refreshConfig`): a server may have been removed, or
 * added, and the sessions that named it must stop carrying a decision about something that no
 * longer exists. The READ path already filters them (the host's `toolScopeFor`), so behaviour is
 * correct without this sweep; what it adds is not leaving a decision about a deleted server in the
 * row for ever. No write when nothing changes — a config edit would otherwise rewrite every session.
 *
 * An OPEN session is also corrected in memory: its runtime carries its own copy of the scope, and
 * a stale one there would outlive the file it came from. (The stored row is still the truth on the
 * next open.)
 *
 * A BUILT-IN tool this build no longer ships is the one case that stays in the row: the read path
 * filters `off` against the live registry, so nothing behaves differently — and sweeping it here
 * would mean handing this layer the registry, which it deliberately does not have (it knows the
 * config, not the tools). A dead name in one JSON column is cheaper than that dependency.
 */
export function reconcileScopes(writers: ScopeWriters, servers: string[]): number {
  const stale = staleScopes(writers.sessions.list(), servers);
  for (const { id, toolScope } of stale) {
    writers.sessions.saveSettings(id, { toolScope });
    const rt = writers.registry.get(id);
    if (rt) rt.toolScope = toolScope; // an OPEN session must not keep the stale value in memory
  }
  return stale.length;
}
