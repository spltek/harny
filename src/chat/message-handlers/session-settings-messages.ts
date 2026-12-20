import { isThinkingLevel, type ProviderCatalog, type ThinkingLevel } from "../../core/config/types";
import type { ModelInfo } from "../../core/llm/model-list";
import type { McpManager } from "../../core/mcp";
import type { SessionManager } from "../../core/sessions/session-manager";
import {
  clampTargetPercent,
  toCompactionThresholdPercent,
  toTargetPercent,
  type CompactionSettings,
} from "../../core/sessions/compactor";
import { EMPTY_TOOL_SCOPE, mcpPrefix, normalizeToolScope, sanitizeToolNamePart } from "../../core/tools/tool-scope";
import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_OUTPUT_TOKENS,
  clampAdoptedContextWindow,
  clampAdoptedOutputTokens,
  toContextWindow,
  toOutputTokens,
} from "../../core/config/context-window";
import { noSessionNote, untrustedBuildNote } from "../workspace-trust";
import { clampLoopGuardOverrides, normalizeLoopGuardSensitivity } from "../../core/agent/loop-guard";
import type { SessionConfigService } from "../session-config-service";
import type { SessionRuntime } from "../session-registry";
import { toTemperature, toTopP } from "../temperature";
import type { PanelAlertOptions } from "./panel-actions";

export interface SessionSettingsMessageDeps {
  providers: ProviderCatalog;
  sessions: SessionManager;
  sessionConfig: SessionConfigService;
  mcp?: McpManager;
  activeRuntime(): SessionRuntime | undefined;
  post(message: unknown): void;
  pushConfig(): Promise<void>;
  fetchHostModels(provider: string): Promise<ModelInfo[]>;
  ensureModelLimits(
    rt: SessionRuntime,
    model: string,
    provider?: string,
    alert?: boolean,
    adoptedCtx?: number,
    adoptedOut?: number,
  ): Promise<void>;
  userLimitsFor(provider: string, model: string): { context: number; output: number } | undefined;
  rememberContext(provider: string, model: string, value: number): void;
  rememberOutput(provider: string, model: string, value: number): void;
  commitSetting(persist: () => void): void;
  workspaceTrusted(): boolean;
  setSessionMode(rt: SessionRuntime, mode: "analyze" | "agent"): void;
  applyLoopGuard(rt: SessionRuntime): void;
  isCompacting(sessionId: string): boolean;
  alert(options: PanelAlertOptions): Promise<unknown>;
  compactNow(rt: SessionRuntime): Promise<void>;
  targetFloorFor(rt: SessionRuntime): number;
  compactionSettings(rt: SessionRuntime): CompactionSettings;
  postCompactionPreview(msg: { thresholdPercent?: unknown; targetPercent?: unknown }): void;
  setInteractiveHelp(enabled: boolean): void;
}

export class SessionSettingsMessageHandler {
  private static readonly types = new Set([
    "setModel",
    "setThinkingLevel",
    "setMode",
    "setToolScope",
    "setMcpToolSelection",
    "setInteractiveHelp",
    "setParallel",
    "setMaxParallelSubAgents",
    "setLoopGuard",
    "setLoopGuardOverrides",
    "setLoopGuardResponse",
    "setKeepTranscript",
    "compact",
    "setContextWindow",
    "setOutputTokens",
    "setCompactionThreshold",
    "setCompactionTarget",
    "previewCompaction",
    "setSamplerMode",
    "setSamplerValue",
    "setPresencePenalty",
    "setFrequencyPenalty",
  ]);

  constructor(private readonly deps: SessionSettingsMessageDeps) {}

  handles(type: unknown): boolean {
    return typeof type === "string" && SessionSettingsMessageHandler.types.has(type);
  }

  async handle(msg: any): Promise<void> {
    switch (msg.type) {
      case "setModel": {
        const rt = this.deps.activeRuntime();
        if (!rt || typeof msg.model !== "string" || !msg.model.trim()) break;
        const model = msg.model.trim();
        const provider = typeof msg.provider === "string" && msg.provider.trim() ? msg.provider.trim() : undefined;
        rt.model = model;
        rt.modelProvider = provider;
        // Reasoning provider: default to Medium only when the session has no
        // explicit level. NON-reasoning provider: drop a stale level so it is
        // never sent as an unsupported param.
        if (provider) {
          const entry = this.deps.providers.getProvider(provider);
          // The PROVIDER's declared thinking mode is authoritative here: the
          // composite config may still carry the PREVIOUS provider's override.
          const mode = entry?.thinkingMode;
          const reasoning = mode === "bool" || mode === "effort" || mode === "type" || mode === "reasoning";
          if (!reasoning) rt.thinkingLevel = undefined;
          else if (!rt.thinkingLevel) rt.thinkingLevel = "medium";
        }
        // If the host reports this model's limits, adopt them (the compaction
        // ceiling + the output cap follow the real model). When the host is
        // unreachable the limits stay UNKNOWN, so the DEFAULT fallback below
        // applies (never the previous model's values).
        let adoptedCtx: number | undefined;
        let adoptedOut: number | undefined;
        if (provider) {
          try {
            const infos = await this.deps.fetchHostModels(provider);
            const info = infos.find((m) => m.id === model);
            if (info?.contextLength && info.contextLength > 0)
              adoptedCtx = clampAdoptedContextWindow(info.contextLength);
            if (info?.maxOutputTokens && info.maxOutputTokens > 0)
              adoptedOut = clampAdoptedOutputTokens(info.maxOutputTokens);
          } catch {
            /* host unreachable: leave the limits unknown (default below) */
          }
        }
        // KNOWN model: adopt its real limits. UNKNOWN model: fall back to the
        // DEFAULTS (context 128k / output = the provider's maxTokens or 8 192)
        // — never keep the PREVIOUS model's values.
        const entryMaxTokens = provider ? this.deps.providers.getProvider(provider)?.maxTokens : undefined;
        // A model the USER already sized (answered in the "Model limits unknown"
        // form): that answer outranks the provider default — otherwise coming back
        // to a local model would re-ask and throw away what was typed. What the
        // HOST reports still wins: it is the model's own declaration.
        const answered = provider ? this.deps.userLimitsFor(provider, model) : undefined;
        rt.contextWindow = adoptedCtx ?? answered?.context ?? DEFAULT_CONTEXT_WINDOW;
        rt.outputTokens =
          adoptedOut ??
          answered?.output ??
          (typeof entryMaxTokens === "number"
            ? Math.min(
                this.deps.sessionConfig.ceilingsFor(provider, model).out,
                Math.max(1, Math.round(entryMaxTokens)),
              )
            : DEFAULT_OUTPUT_TOKENS);
        if (adoptedCtx && provider) this.deps.rememberContext(provider, model, adoptedCtx);
        if (adoptedOut && provider) this.deps.rememberOutput(provider, model, adoptedOut);
        this.deps.sessions.saveSettings(rt.sessionId, {
          model,
          ...(provider ? { modelProvider: provider } : {}),
          // Always sent so switching to a NON-reasoning provider CLEARS a stale
          // level instead of leaving it in the DB.
          thinkingLevel: rt.thinkingLevel,
          contextWindow: rt.contextWindow,
          outputTokens: rt.outputTokens,
        });
        // ALSO persist the choice as the config default (top-level `model`,
        // comment-preserving): the README's promise, and it is what new
        // consumers/other windows read. The session value above still wins at
        // runtime.
        this.deps.providers.saveModelSelection?.(model, provider);
        // Lightweight config push (no full HTML rebuild: the typed prompt,
        // scroll and streaming state are preserved).
        void this.deps.pushConfig();
        // The host did not report one/both limits (e.g. OpenCode Go): resolve
        // them from models.dev in the background and update the panel.
        if (!adoptedCtx || !adoptedOut)
          void this.deps.ensureModelLimits(rt, model, provider, true, adoptedCtx, adoptedOut);
        break;
      }

      case "setThinkingLevel": {
        const rt = this.deps.activeRuntime();
        if (!rt || !isThinkingLevel(msg.level)) break;
        rt.thinkingLevel = msg.level as ThinkingLevel;
        this.deps.commitSetting(() =>
          this.deps.sessions.saveSettings(rt.sessionId, { thinkingLevel: msg.level as ThinkingLevel }),
        );
        break;
      }

      case "setMode": {
        const rt = this.deps.activeRuntime();
        if (msg.mode !== "analyze" && msg.mode !== "agent") break;
        // From here on the panel has ALREADY painted the new mode (it is optimistic on purpose:
        // the click must feel immediate). So every path below has to ANSWER — accepting silently
        // leaves the paint standing over a decision nobody made, which is the worst of both. The
        // answer is either the config push (the mode it carries is the host's truth, and the
        // panel repaints from it) or a reason the reader can see.
        if (!rt) {
          // No active runtime (raced with a tab switch/close).
          this.deps.post({ type: "denied", action: "setMode", reason: noSessionNote() });
          void this.deps.pushConfig();
          break;
        }
        // Restricted Mode: a preference the host would refuse to honour must not be STORED —
        // the panel would go on painting "Build" over a read-only run, which is the one thing
        // worse than a refusal (a lie). The reason lands in the transcript, the surface being
        // looked at; trusting the folder is the only way in, and it needs nothing else from us.
        if (msg.mode === "agent" && !this.deps.workspaceTrusted()) {
          this.deps.post({ type: "denied", action: "setMode", reason: untrustedBuildNote() });
          break;
        }
        this.deps.setSessionMode(rt, msg.mode);
        break;
      }

      case "setToolScope": {
        // PER-SESSION tool scope: which MCP servers this conversation uses and which built-in tools
        // it turned off. Written on the session (not the global config: installing a server is a
        // machine fact, USING it is this conversation's decision) and read live by the agent, so
        // the next turn already sees it — no reconnect, no restart.
        const rt = this.deps.activeRuntime();
        if (!rt) break;
        // A MISSING or malformed payload must change NOTHING: `normalizeToolScope(undefined)` is
        // `undefined`, which means "nothing declared" — the ONE value that allows every server. So
        // accepting it here would turn a garbled message into "this session may use everything".
        if (!msg.scope || typeof msg.scope !== "object") {
          void this.deps.pushConfig(); // re-state the host's truth, so an optimistic UI cannot stick
          break;
        }
        const scope = normalizeToolScope(msg.scope) ?? EMPTY_TOOL_SCOPE;
        rt.toolScope = scope;
        this.deps.commitSetting(() => this.deps.sessions.saveSettings(rt.sessionId, { toolScope: scope }));
        void this.deps.pushConfig();
        break;
      }

      case "setMcpToolSelection": {
        // The tools panel's Save, as INTENT: which of one server's tools this session may use, and
        // which of them IT declares read-only for Analyze. Both are the SESSION's decision — the
        // same tool can be shown and read-only here, hidden there — so they travel together and land
        // in the same row, in ONE write. Nothing in the config file is touched: the file only seeds a
        // new session (see seededAnalyzeList / seededToolOffList).
        // The names are the host's business (sanitized prefix, merge with the other decisions): the
        // webview never learns how a tool is spelled on the wire.
        const server = typeof msg.server === "string" ? msg.server : "";
        const rt = this.deps.activeRuntime();
        if (!server || !rt) break;
        const all =
          (this.deps.mcp?.getStatuses() ?? []).find((s) => s.name === server)?.tools?.map((t) => t.name) ?? [];
        const strings = (value: unknown): string[] =>
          (Array.isArray(value) ? (value as unknown[]) : [])
            .filter((n): n is string => typeof n === "string")
            .map((n) => n.trim())
            .filter((n) => n !== "");
        const wanted = new Set(strings(msg.enabled));
        // An INCLUDE list, of the tools this session declares read-only. Names the server does not
        // offer are dropped: a declaration about a tool that is gone would come back to life if the
        // server ever renamed another one to it. Deduplicated: the wire is a UI, not a schema.
        const declared = [...new Set(strings(msg.analyze).filter((name) => all.includes(name)))];
        const prefix = mcpPrefix(server);
        const previous = rt.toolScope ?? EMPTY_TOOL_SCOPE;
        const off = [
          ...previous.off.filter((name) => !name.startsWith(prefix)),
          ...all.filter((name) => !wanted.has(name)).map((name) => prefix + sanitizeToolNamePart(name)),
        ];
        const analyze = [
          ...previous.analyze.filter((name) => !name.startsWith(prefix)),
          ...declared.map((name) => prefix + sanitizeToolNamePart(name)),
        ];
        const mcp = previous.mcp.filter((name) => name !== server);
        // WHETHER this session uses the server is the CARD's switch; which of its tools the model
        // sees is this panel's. So a server that was NOT in the scope stays out of it: it used to be
        // pushed as soon as one tool was picked, which turned a server the user had switched off
        // back ON just for editing its tools. The other direction keeps the old meaning of
        // "expose no tool of this server": a server the session WAS using, left with every tool
        // off, drops out of the scope.
        if (previous.mcp.includes(server) && all.some((name) => wanted.has(name))) mcp.push(server);
        rt.toolScope = { mcp, off, analyze };
        this.deps.commitSetting(() => this.deps.sessions.saveSettings(rt.sessionId, { toolScope: rt.toolScope }));
        // The panel's answer: success closes the popover, a failure keeps the draft. It names the
        // SESSION now (not the config), because that is what was written.
        this.deps.post({ type: "mcpToolSelectionSaved", server, ok: true });
        break;
      }

      case "setInteractiveHelp": {
        // Memory only, deliberately: no `saveSettings`, no `globalState`, no config write. The value
        // comes back to the NEXT page through `buildConfig` (the panel is destroyed when hidden).
        this.deps.setInteractiveHelp(msg.on === true);
        break;
      }

      case "setParallel": {
        if (typeof msg.parallel !== "boolean") break;
        const rt = this.deps.activeRuntime();
        if (!rt) break;
        // PER-SESSION Parallel switch (persisted): applies to this session's
        // agent now and is re-synced at send time.
        rt.parallel = msg.parallel === true ? true : undefined;
        rt.agent.setDelegation(rt.parallel === true);
        this.deps.commitSetting(() => this.deps.sessions.saveSettings(rt.sessionId, { parallel: rt.parallel }));
        break;
      }

      case "setMaxParallelSubAgents": {
        const rt = this.deps.activeRuntime();
        if (!rt) break;
        // Per-session cap: a number >= 0 (0 = explicitly no cap, which the panel shows as a
        // blank box reading "Off"); anything else clears the override so the config default
        // (then 4) applies.
        const value =
          typeof msg.value === "number" && Number.isFinite(msg.value) && msg.value >= 0
            ? Math.trunc(msg.value)
            : undefined;
        rt.maxParallelSubAgents = value;
        rt.agent.setMaxParallelSubAgents(value);
        this.deps.commitSetting(() => this.deps.sessions.saveSettings(rt.sessionId, { maxParallelSubAgents: value }));
        break;
      }

      case "setLoopGuard": {
        const rt = this.deps.activeRuntime();
        if (!rt) break;
        // Per-session Loop Guard sensitivity; undefined clears the override (= medium).
        const level = normalizeLoopGuardSensitivity(msg.value);
        rt.loopGuard = level;
        // Picking a level RESETS the saved field overrides: the preset becomes
        // the new baseline (the UI repopulates its fields from it).
        rt.loopGuardOverrides = undefined;
        this.deps.applyLoopGuard(rt);
        this.deps.commitSetting(() =>
          this.deps.sessions.saveSettings(rt.sessionId, { loopGuard: level, loopGuardParams: undefined }),
        );
        break;
      }

      case "setLoopGuardOverrides": {
        const rt = this.deps.activeRuntime();
        if (!rt) break;
        // Tuning from the Loop Guard fields: clamped to the editable ranges,
        // applied to the agent AND SAVED on the session (persisted per session).
        rt.loopGuardOverrides = clampLoopGuardOverrides(msg.overrides);
        this.deps.applyLoopGuard(rt);
        this.deps.commitSetting(() =>
          this.deps.sessions.saveSettings(rt.sessionId, { loopGuardParams: rt.loopGuardOverrides }),
        );
        break;
      }

      case "setLoopGuardResponse": {
        const rt = this.deps.activeRuntime();
        if (!rt) break;
        // Opt-in final-answer guard: a boolean persisted on the session.
        const value = msg.value === true;
        rt.loopGuardResponse = value;
        this.deps.applyLoopGuard(rt);
        this.deps.commitSetting(() => this.deps.sessions.saveSettings(rt.sessionId, { loopGuardResponse: value }));
        break;
      }

      case "setKeepTranscript": {
        const rt = this.deps.activeRuntime();
        if (!rt) break;
        // What a compaction leaves BEHIND for this session: `undefined` — never `false` — is the
        // stored shape of "prune", so turning it off leaves NULL in the column instead of a
        // second spelling of the default (the same explicit-clear the landing point uses).
        const value = msg.value === true ? true : undefined;
        rt.keepTranscript = value;
        this.deps.commitSetting(() => this.deps.sessions.saveSettings(rt.sessionId, { keepTranscript: value }));
        break;
      }

      case "compact": {
        const r = this.deps.activeRuntime();
        if (!r || this.deps.isCompacting(r.sessionId)) break;
        const ok = await this.deps.alert({
          kind: "confirm",
          title: "Compact context",
          message:
            "Run context compaction now?\n" +
            "The older messages leave the context window and a summary takes their place.\n" +
            (r.keepTranscript
              ? "This session keeps them in the transcript, readable and searchable — not sent to the model: the request starts at the summary."
              : "This session does NOT keep them: its stored transcript stops above the summary " +
                "(turn on “Keep the whole transcript” to preserve it)."),
          confirmText: "Compact",
        });
        if (!ok) break;
        await this.deps.compactNow(r);
        break;
      }

      case "setContextWindow": {
        const rt = this.deps.activeRuntime();
        if (!rt) break;
        // Clamped with the CEILING OF THE TRACK, not with the global fallback: the only value a
        // slider can send is one it can reach, and a 4.2M model's track reaches past 2M. Clamping
        // here with the fallback answered 2M to a 3M drag, so the top of the track was dead and the
        // setting snapped back the moment it was touched (same bug, one card down, for output).
        const value = toContextWindow(msg.value, this.deps.sessionConfig.ceilingsFor(rt.modelProvider, rt.model).ctx);
        rt.contextWindow = value;
        // Context window does not affect the per-model overrides: skip recompute.
        this.deps.commitSetting(() => this.deps.sessions.saveSettings(rt.sessionId, { contextWindow: value }));
        break;
      }
      case "setOutputTokens": {
        const rt = this.deps.activeRuntime();
        if (!rt) break;
        const value = toOutputTokens(msg.value, this.deps.sessionConfig.ceilingsFor(rt.modelProvider, rt.model).out);
        rt.outputTokens = value;
        // Re-apply the active overrides so the runtime config carries maxTokens.
        this.deps.commitSetting(() => this.deps.sessions.saveSettings(rt.sessionId, { outputTokens: value }));
        break;
      }
      case "setCompactionThreshold": {
        const rt = this.deps.activeRuntime();
        if (!rt) break;
        const value = toCompactionThresholdPercent(msg.value);
        rt.compactionThresholdPercent = value;
        // The landing point has a DERIVED upper bound (threshold−1): an explicit value at or
        // above the new trigger would free nothing, so it follows the trigger down.
        const target =
          rt.compactionTargetPercent !== undefined
            ? clampTargetPercent(rt.compactionTargetPercent, value, this.deps.targetFloorFor(rt))
            : undefined;
        if (target !== undefined) rt.compactionTargetPercent = target;
        // Threshold only affects auto-compaction, never the per-model overrides.
        this.deps.commitSetting(() =>
          this.deps.sessions.saveSettings(rt.sessionId, {
            compactionThresholdPercent: value,
            ...(target !== undefined ? { compactionTargetPercent: target } : {}),
          }),
        );
        break;
      }
      case "setCompactionTarget": {
        const rt = this.deps.activeRuntime();
        if (!rt) break;
        // MISSING (the Auto button) CLEARS the override, so the landing point follows the
        // trigger again. 0 is a REAL choice — "only the summary remains" — and so is any other
        // reachable value, clamped below the trigger and above the derived floor.
        const thresholdPercent = this.deps.compactionSettings(rt).thresholdPercent;
        const value =
          msg.value === undefined || msg.value === null
            ? undefined
            : toTargetPercent(msg.value, thresholdPercent, this.deps.targetFloorFor(rt));
        rt.compactionTargetPercent = value;
        this.deps.commitSetting(() =>
          this.deps.sessions.saveSettings(rt.sessionId, { compactionTargetPercent: value }),
        );
        break;
      }
      case "previewCompaction":
        this.deps.postCompactionPreview(msg);
        break;
      case "setSamplerMode": {
        const rt = this.deps.activeRuntime();
        if (!rt) break;
        const mode = msg.mode === "topP" ? "topP" : "temperature";
        rt.sampler = mode;
        // Switching sampler ALWAYS resets the shared value to Auto (never a
        // number interpreted on the wrong scale) — clear both stored values
        // and runtime fields, all in a single atomic write.
        const resetTemperature = rt.temperature !== undefined;
        const resetTopP = rt.topP !== undefined;
        if (resetTemperature) rt.temperature = undefined;
        if (resetTopP) rt.topP = undefined;
        this.deps.commitSetting(() =>
          this.deps.sessions.saveSettings(rt.sessionId, {
            sampler: mode,
            ...(resetTemperature ? { temperature: undefined } : {}),
            ...(resetTopP ? { topP: undefined } : {}),
          }),
        );
        break;
      }
      case "setSamplerValue": {
        const rt = this.deps.activeRuntime();
        if (!rt) break;
        // The shared stepper value lands on the ACTIVE sampler's field; the
        // clamp/scale follows the current radio selection.
        const active = rt.sampler === "topP" ? "topP" : "temperature";
        if (active === "topP") {
          const value = toTopP(msg.value);
          rt.topP = value;
          this.deps.commitSetting(() => this.deps.sessions.saveSettings(rt.sessionId, { topP: value }));
        } else {
          const value = toTemperature(msg.value);
          rt.temperature = value;
          this.deps.commitSetting(() => this.deps.sessions.saveSettings(rt.sessionId, { temperature: value }));
        }
        break;
      }
      case "setPresencePenalty": {
        const rt = this.deps.activeRuntime();
        if (!rt) break;
        const value = toTemperature(msg.value); // same 0–2, one-decimal clamp
        rt.presencePenalty = value;
        this.deps.commitSetting(() => this.deps.sessions.saveSettings(rt.sessionId, { presencePenalty: value }));
        break;
      }
      case "setFrequencyPenalty": {
        const rt = this.deps.activeRuntime();
        if (!rt) break;
        const value = toTemperature(msg.value); // same 0–2, one-decimal clamp
        rt.frequencyPenalty = value;
        this.deps.commitSetting(() => this.deps.sessions.saveSettings(rt.sessionId, { frequencyPenalty: value }));
        break;
      }
      default:
        return;
    }
  }
}
