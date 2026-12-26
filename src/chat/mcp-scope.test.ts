import { describe, expect, it } from "vitest";
import type { McpServerStatus } from "../core/mcp/types";
import type { SessionSummary } from "../core/sessions/types";
import { mcpView, seededScope, staleScopes, type McpServers } from "./mcp-scope";

const status = (over: Partial<McpServerStatus> = {}): McpServerStatus => ({
  name: "files",
  ok: true,
  enabled: true,
  toolCount: 2,
  ...over,
});

const tool = (name: string, over: Record<string, unknown> = {}) => ({ name, description: `${name} desc`, ...over });

describe("seededScope", () => {
  it("seeds both lists as the sanitized names the registry registers", () => {
    const scope = seededScope({
      "files-extra": { command: "x", excludeTools: ["read_file"], analyzeTools: ["list_dir"] },
    });
    expect(scope).toEqual({
      mcp: [],
      off: ["mcp__files_extra__read_file"],
      analyze: ["mcp__files_extra__list_dir"],
    });
  });

  it("trims the names it seeds and skips the blank ones", () => {
    const scope = seededScope({
      files: { command: "x", excludeTools: ["  read_file  ", "", "   "], analyzeTools: ["\t"] },
    });
    expect(scope.off).toEqual(["mcp__files__read_file"]);
    expect(scope.analyze).toEqual([]);
  });

  it("skips entries that are not strings, and servers that declare no list at all", () => {
    const scope = seededScope({
      bad: { command: "x", excludeTools: [42 as never], analyzeTools: [null as never] },
      bare: { command: "y" },
    });
    expect(scope).toEqual({ mcp: [], off: [], analyze: [] });
  });

  it("seeds nothing for a config with no servers", () => {
    expect(seededScope({})).toEqual({ mcp: [], off: [], analyze: [] });
  });

  it("collects the lists of every server, in config order", () => {
    const scope = seededScope({
      a: { command: "x", excludeTools: ["one"], analyzeTools: ["two"] },
      b: { command: "y", excludeTools: ["three"], analyzeTools: ["four"] },
    });
    expect(scope.off).toEqual(["mcp__a__one", "mcp__b__three"]);
    expect(scope.analyze).toEqual(["mcp__a__two", "mcp__b__four"]);
  });
});

const summary = (id: string, toolScope?: SessionSummary["toolScope"]): SessionSummary =>
  ({ id, name: id, toolScope }) as SessionSummary;

const scopeOf = (over: Partial<{ mcp: string[]; off: string[]; analyze: string[] }> = {}) => ({
  mcp: ["files"],
  off: [],
  analyze: [],
  ...over,
});

describe("staleScopes", () => {
  it("drops the servers the config no longer has, and says which rows changed", () => {
    const rows = staleScopes([summary("s1", scopeOf({ mcp: ["files", "gone"] }))], ["files"]);
    expect(rows).toEqual([{ id: "s1", toolScope: { mcp: ["files"], off: [], analyze: [] } }]);
  });

  it("ignores rows that are already clean, have no scope, or have nothing left", () => {
    const rows = staleScopes(
      [summary("clean", scopeOf()), summary("fresh"), summary("empty", { mcp: [], off: [], analyze: [] })],
      ["files"],
    );
    expect(rows).toEqual([]);
  });

  it("drops an analyze declaration about a server that is gone", () => {
    const rows = staleScopes([summary("s1", scopeOf({ analyze: ["mcp__gone__read"] }))], ["files"]);
    expect(rows[0].toolScope).toEqual({ mcp: ["files"], off: [], analyze: [] });
  });

  it("keeps the built-in names it cannot judge: this layer does not have the registry", () => {
    const rows = staleScopes([summary("s1", scopeOf({ mcp: [], off: ["read_file"], analyze: [] }))], ["files"]);
    expect(rows).toEqual([]);
  });

  it("checks every row, not just the first", () => {
    const rows = staleScopes([summary("clean", scopeOf()), summary("dirty", scopeOf({ mcp: ["gone"] }))], ["files"]);
    expect(rows.map((r) => r.id)).toEqual(["dirty"]);
  });
});

describe("mcpView", () => {
  const servers: McpServers = { files: { command: "x" } };

  it("hands the statuses over untouched when the session has no scope yet", () => {
    const statuses = [status({ tools: [tool("read_file")] })];
    const view = mcpView(servers, statuses, undefined);
    expect(view.servers).toBe(servers);
    expect(view.statuses).toBe(statuses);
  });

  it("leaves the servers alone and flags the tools when there is a scope", () => {
    const view = mcpView(servers, [status({ tools: [tool("read_file")] })], scopeOf());
    expect(view.servers).toBe(servers);
    expect(view.statuses[0].tools?.[0]).toEqual(tool("read_file"));
  });

  it("flags a tool the session switched off, and only that one", () => {
    const view = mcpView(
      servers,
      [status({ tools: [tool("read_file"), tool("write_file")] })],
      scopeOf({ off: ["mcp__files__read_file"] }),
    );
    const [read, write] = view.statuses[0].tools!;
    expect(read).toMatchObject({ name: "read_file", off: true });
    expect(write).not.toHaveProperty("off");
  });

  it("marks a tool the session DECLARED read-only, and that alone is enough in Analyze", () => {
    const view = mcpView(
      servers,
      [status({ tools: [tool("read_file")] })],
      scopeOf({ analyze: ["mcp__files__read_file"] }),
    );
    expect(view.statuses[0].tools?.[0]).toMatchObject({ analyzeFlag: true, readOnly: true });
  });

  it("marks a tool the server declares read-only, without pretending a per-tool rule did it", () => {
    const view = mcpView(servers, [status({ tools: [tool("read_file", { readOnly: true })] })], scopeOf());
    const only = view.statuses[0].tools![0];
    expect(only).toMatchObject({ readOnly: true });
    expect(only).not.toHaveProperty("analyzeFlag");
  });

  it("leaves a tool that neither list mentions unflagged", () => {
    const view = mcpView(servers, [status({ tools: [tool("write_file")] })], scopeOf());
    const only = view.statuses[0].tools![0];
    expect(only).not.toHaveProperty("readOnly");
    expect(only).not.toHaveProperty("analyzeFlag");
    expect(only).not.toHaveProperty("off");
  });

  it("matches the sanitized name, so a dashed server is switchable", () => {
    const view = mcpView(
      { "files-extra": { command: "x" } },
      [status({ name: "files-extra", tools: [tool("read-file")] })],
      scopeOf({ off: ["mcp__files_extra__read_file"] }),
    );
    expect(view.statuses[0].tools?.[0]).toMatchObject({ off: true });
  });

  it("passes a server that advertises no tools through, flags and all", () => {
    const down = status({ name: "later", ok: false, toolCount: 0 });
    const view = mcpView(servers, [down], scopeOf());
    expect(view.statuses[0]).toBe(down);
  });

  it("keeps every other field of the tool it flags", () => {
    const view = mcpView(
      servers,
      [status({ tools: [tool("read_file", { excluded: true })] })],
      scopeOf({ off: ["mcp__files__read_file"] }),
    );
    expect(view.statuses[0].tools?.[0]).toEqual({
      name: "read_file",
      description: "read_file desc",
      excluded: true,
      off: true,
    });
  });
});
