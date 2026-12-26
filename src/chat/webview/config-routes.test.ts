// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import { createConfigRoutes, type ConfigRoutesDeps } from "./config-routes";
import type { HostMessage } from "./host-router";

/** Everything the table says to a collaborator, in the ORDER it said it. */
interface Recorder {
  calls: string[];
  /** Did the clock take that sequence number? (false = the push is stale.) */
  setAcceptConfig(ok: boolean): void;
  /** Is a run live on the panel? */
  setRunActive(active: boolean): void;
  /** The mode the panel is offering (what a push without one re-renders against). */
  setMode(mode: string): void;
}

function setup(over: Partial<ConfigRoutesDeps> = {}): {
  rec: Recorder;
  handlers: Record<string, (m: HostMessage) => void>;
} {
  const calls: string[] = [];
  let acceptConfig = true;
  let runActive = false;
  let mode = "analyze";

  const base = {
    clock: {
      acceptConfig: (seq: number | undefined) => {
        calls.push("acceptConfig:" + seq);
        return acceptConfig;
      },
    },
    panels: {
      modelController: {
        render: (c: Record<string, unknown>) => calls.push("model:" + JSON.stringify(c)),
      },
      configPanel: {
        renderThinkingSelect: (c: Record<string, unknown>) => calls.push("thinking:" + JSON.stringify(c)),
        renderControl: (c: Record<string, unknown>) => calls.push("control:" + JSON.stringify(c)),
        applyToolScope: (raw: unknown) => calls.push("toolScope:" + JSON.stringify(raw)),
        handle: (m: HostMessage) => calls.push("handle:" + m.type),
      },
      compactionCard: {
        applyPolicy: (p: unknown) => calls.push("compaction:" + JSON.stringify(p)),
        renderPreview: (p: unknown) => calls.push("preview:" + JSON.stringify(p)),
      },
    },
    policy: {
      setTrusted: (t: boolean) => calls.push("trusted:" + t),
      applyMode: (m: string) => calls.push("applyMode:" + m),
      mode: () => mode,
      applyParallel: (on: boolean) => calls.push("parallel:" + on),
      applyRunPolicy: (p: unknown) => calls.push("runPolicy:" + JSON.stringify(p)),
    },
    controls: {
      renderContextWindow: (c: Record<string, unknown>) => calls.push("ctx:" + JSON.stringify(c)),
      renderOutputTokens: (c: Record<string, unknown>) => calls.push("out:" + JSON.stringify(c)),
      renderSamplerControl: (c: Record<string, unknown>) => calls.push("sampler:" + JSON.stringify(c)),
      renderPresence: (v: unknown) => calls.push("presence:" + JSON.stringify(v)),
      renderFrequency: (v: unknown) => calls.push("frequency:" + JSON.stringify(v)),
      renderMetrics: (c: Record<string, unknown>) => calls.push("metrics:" + JSON.stringify(c)),
    },
    run: {
      isActive: () => {
        calls.push("isActive");
        return runActive;
      },
    },
    providers: {
      open: (d: unknown) => calls.push("open:" + JSON.stringify(d)),
      tested: (m: HostMessage) => calls.push("tested:" + JSON.stringify(m)),
      saved: (ok: boolean) => calls.push("saved:" + ok),
      showIo: (text: string, ok: boolean) => calls.push(`io:${ok}:${text}`),
    },
  } as unknown as ConfigRoutesDeps;

  const merged = { ...base, ...over } as ConfigRoutesDeps;
  const { handlers } = createConfigRoutes(merged);
  return {
    rec: {
      calls,
      setAcceptConfig: (ok) => (acceptConfig = ok),
      setRunActive: (a) => (runActive = a),
      setMode: (m) => (mode = m),
    },
    handlers,
  };
}

describe("the config push", () => {
  it("routes every key the host can send", () => {
    const { handlers } = setup();
    expect(Object.keys(handlers).sort()).toEqual([
      "compactionPreview",
      "config",
      "mcpSaved",
      "mcpServers",
      "mcpTested",
      "mcpToolSelectionSaved",
      "providersEditor",
      "providersExported",
      "providersImported",
      "providersSaved",
      "providersTested",
      "skills",
      "toolScope",
    ]);
  });

  it("repaints every surface a config carries, in order", () => {
    const { rec, handlers } = setup();
    handlers.config({ config: { model: "gpt-5", mode: "agent" } });
    expect(rec.calls).toEqual([
      "model:" + JSON.stringify({ model: "gpt-5", mode: "agent" }),
      "thinking:" + JSON.stringify({ model: "gpt-5", mode: "agent" }),
      "applyMode:agent",
      "isActive",
      "runPolicy:" + JSON.stringify({ streaming: false, runMode: undefined, runParallel: undefined }),
      "ctx:" + JSON.stringify({ model: "gpt-5", mode: "agent" }),
      "out:" + JSON.stringify({ model: "gpt-5", mode: "agent" }),
      "sampler:" + JSON.stringify({ model: "gpt-5", mode: "agent" }),
      "control:" + JSON.stringify({ model: "gpt-5", mode: "agent" }),
      "presence:undefined",
      "frequency:undefined",
      "compaction:" + JSON.stringify({ threshold: 80, targetAuto: true, target: 10, keepTranscript: false }),
      "metrics:" + JSON.stringify({ model: "gpt-5", mode: "agent" }),
    ]);
  });

  it("hands an EMPTY object to every surface when the push carries no config", () => {
    const { rec, handlers } = setup();
    handlers.config({});
    expect(rec.calls).toEqual([
      "model:{}",
      "thinking:{}",
      "applyMode:analyze",
      "isActive",
      "runPolicy:" + JSON.stringify({ streaming: false, runMode: undefined, runParallel: undefined }),
      "ctx:{}",
      "out:{}",
      "sampler:{}",
      "control:{}",
      "presence:undefined",
      "frequency:undefined",
      "compaction:" + JSON.stringify({ threshold: 80, targetAuto: true, target: 10, keepTranscript: false }),
      "metrics:{}",
    ]);
  });

  it("drops a STALE push: the clock refuses the sequence and nothing is repainted", () => {
    const { rec, handlers } = setup();
    rec.setAcceptConfig(false);
    handlers.config({ configSeq: 3, config: { model: "gpt-5" } });
    expect(rec.calls).toEqual(["acceptConfig:3"]);
  });

  it("repaints when the clock takes the sequence, and asks it for any stamped push", () => {
    const { rec, handlers } = setup();
    handlers.config({ configSeq: 4, config: { model: "gpt-5" } });
    expect(rec.calls[0]).toBe("acceptConfig:4");
    expect(rec.calls).toContain("model:" + JSON.stringify({ model: "gpt-5" }));

    const unpinned = setup();
    unpinned.handlers.config({ configSeq: "4", config: { model: "gpt-5" } });
    expect(unpinned.rec.calls.some((c) => c.startsWith("acceptConfig"))).toBe(false);
  });

  it("keeps the trust flag it was told and writes neither when it is absent", () => {
    const { rec, handlers } = setup();
    handlers.config({ config: { workspaceTrusted: true } });
    expect(rec.calls).toContain("trusted:true");
    // Trust lands BEFORE the mode re-render, which is what reads it (the Build offer).
    expect(rec.calls.indexOf("trusted:true")).toBeLessThan(rec.calls.indexOf("applyMode:analyze"));

    const denied = setup();
    denied.handlers.config({ config: { workspaceTrusted: false } });
    expect(denied.rec.calls).toContain("trusted:false");

    // A string is not a boolean: an older host may send junk, and it must not unlock Build.
    const junk = setup();
    junk.handlers.config({ config: { workspaceTrusted: "yes" } });
    expect(junk.rec.calls.some((c) => c.startsWith("trusted"))).toBe(false);
  });

  it("applies a chat mode, and re-renders the mode on screen for anything else", () => {
    const agent = setup();
    agent.handlers.config({ config: { mode: "agent" } });
    expect(agent.rec.calls).toContain("applyMode:agent");

    // "build" is not one of the two chat modes: it goes down the trust-gate path.
    const build = setup();
    build.rec.setMode("analyze");
    build.handlers.config({ config: { mode: "build" } });
    expect(build.rec.calls).toContain("applyMode:analyze");
    expect(build.rec.calls).not.toContain("applyMode:build");
  });

  it("keeps the parallel choice it was told and ignores one that is not a boolean", () => {
    const on = setup();
    on.handlers.config({ config: { parallel: true } });
    expect(on.rec.calls).toContain("parallel:true");

    const off = setup();
    off.handlers.config({ config: { parallel: false } });
    expect(off.rec.calls).toContain("parallel:false");

    const junk = setup();
    junk.handlers.config({ config: { parallel: 1 } });
    expect(junk.rec.calls.some((c) => c.startsWith("parallel"))).toBe(false);
  });

  it("reports the run policy from the push AND from what the panel knows about the live run", () => {
    const idle = setup();
    idle.handlers.config({ config: { runMode: "agent", runParallel: true } });
    expect(idle.rec.calls).toContain(
      "runPolicy:" + JSON.stringify({ streaming: false, runMode: "agent", runParallel: true }),
    );

    const live = setup();
    live.rec.setRunActive(true);
    live.handlers.config({ config: { runMode: "analyze", runParallel: false } });
    expect(live.rec.calls).toContain(
      "runPolicy:" + JSON.stringify({ streaming: true, runMode: "analyze", runParallel: false }),
    );
  });

  it("sends the two penalties on their own: a 0 is a value, not a missing one", () => {
    const zero = setup();
    zero.handlers.config({ config: { presencePenalty: 0, frequencyPenalty: 0 } });
    expect(zero.rec.calls).toContain("presence:0");
    expect(zero.rec.calls).toContain("frequency:0");

    const set = setup();
    set.handlers.config({ config: { presencePenalty: 0.5, frequencyPenalty: 0.25 } });
    expect(set.rec.calls).toContain("presence:0.5");
    expect(set.rec.calls).toContain("frequency:0.25");
  });

  it("hands the compaction preview straight to the card", () => {
    const { rec, handlers } = setup();
    handlers.compactionPreview({ threshold: 70, target: 15, before: 100, after: 40 });
    expect(rec.calls).toEqual(["preview:" + JSON.stringify({ threshold: 70, target: 15, before: 100, after: 40 })]);
  });

  it("projects the compaction policy out of the same config", () => {
    const { rec, handlers } = setup();
    handlers.config({
      config: { compactionThresholdPercent: 60, compactionTargetPercent: 20, keepTranscript: true },
    });
    expect(rec.calls).toContain(
      "compaction:" + JSON.stringify({ threshold: 60, targetAuto: true, target: 20, keepTranscript: true }),
    );
  });
});

describe("the skills, the MCP answers and the scope", () => {
  it("hands the four MCP answers and the skills list to the config panel", () => {
    const { rec, handlers } = setup();
    for (const type of ["skills", "mcpServers", "mcpSaved", "mcpToolSelectionSaved", "mcpTested"]) {
      handlers[type]({ type });
    }
    expect(rec.calls).toEqual([
      "handle:skills",
      "handle:mcpServers",
      "handle:mcpSaved",
      "handle:mcpToolSelectionSaved",
      "handle:mcpTested",
    ]);
  });

  it("adopts the tool scope the host sends on its own", () => {
    const { rec, handlers } = setup();
    handlers.toolScope({ scope: "workspace" });
    expect(rec.calls).toEqual(['toolScope:"workspace"']);
  });
});

describe("the provider editor's replies", () => {
  it("opens the editor with the payload it was sent, and with an empty one when none", () => {
    const { rec, handlers } = setup();
    handlers.providersEditor({ data: { providers: [] } });
    expect(rec.calls).toEqual(["open:" + JSON.stringify({ providers: [] })]);

    const empty = setup();
    empty.handlers.providersEditor({});
    expect(empty.rec.calls).toEqual(["open:{}"]);
  });

  it("passes the test answer through untouched", () => {
    const { rec, handlers } = setup();
    handlers.providersTested({ ok: true, models: ["a"] });
    expect(rec.calls).toEqual(["tested:" + JSON.stringify({ ok: true, models: ["a"] })]);
  });

  it("saves on a truthy answer only, and says so as a boolean", () => {
    const ok = setup();
    ok.handlers.providersSaved({ ok: "1" });
    expect(ok.rec.calls).toEqual(["saved:true"]);

    const failed = setup();
    failed.handlers.providersSaved({});
    expect(failed.rec.calls).toEqual(["saved:false"]);
  });

  it("names the export: the path, the bare file word, or why it failed", () => {
    const done = setup();
    done.handlers.providersExported({ ok: true, path: "/tmp/out.json" });
    expect(done.rec.calls).toEqual(["io:true:Exported to /tmp/out.json"]);

    const noPath = setup();
    noPath.handlers.providersExported({ ok: true });
    expect(noPath.rec.calls).toEqual(["io:true:Exported to file"]);

    const why = setup();
    why.handlers.providersExported({ ok: false, error: "EACCES" });
    expect(why.rec.calls).toEqual(["io:false:Export failed: EACCES"]);

    const bare = setup();
    bare.handlers.providersExported({});
    expect(bare.rec.calls).toEqual(["io:false:Export failed"]);
  });

  it("names the import the same way", () => {
    const done = setup();
    done.handlers.providersImported({ ok: true, path: "/tmp/in.json" });
    expect(done.rec.calls).toEqual(["io:true:Imported from /tmp/in.json"]);

    const noPath = setup();
    noPath.handlers.providersImported({ ok: true });
    expect(noPath.rec.calls).toEqual(["io:true:Imported from file"]);

    const why = setup();
    why.handlers.providersImported({ ok: false, error: "ENOENT" });
    expect(why.rec.calls).toEqual(["io:false:Import failed: ENOENT"]);

    const bare = setup();
    bare.handlers.providersImported({ ok: false });
    expect(bare.rec.calls).toEqual(["io:false:Import failed"]);
  });
});
