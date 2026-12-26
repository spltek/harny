/**
 * What the HOST says about the session's CONFIGURATION: the `config` push (the sequence guard, the
 * model, the thinking level, the two pills and their run policy, the request envelope, the compaction
 * policy, the footer metrics), the skill list, the five MCP answers, the tool scope on its own, and
 * the gear editor's four replies (opened, tested, saved, exported/imported).
 *
 * Declared facade: it owns NOTHING. Every line below is a call into the module that already owns
 * the reacting state — the model selector (`model-controller.ts`), the config card
 * (`config-panel.ts`), the two pills (`policy.ts`), the request-envelope widgets
 * (`model-controls.ts`), the compaction card (`compaction-policy.ts`) and the provider editor
 * (`providers-controller.ts`) — and the table says which of them a message type belongs to.
 *
 * The `configSeq` guard is the clock's (`session-clock.ts`): an older async response can resolve
 * after a newer one, and it would otherwise revert the mode and controls it carries.
 */
import { isChatMode, type Policy } from "./policy";
import { compactionPolicyFromConfig } from "./compaction-state";
import type { SessionClock } from "./session-clock";
import type { ModelController } from "./model-controller";
import type { ConfigPanel } from "./config-panel";
import type { CompactionPolicy } from "./compaction-policy";
import type { ModelControls } from "./model-controls";
import type { ProvidersController } from "./providers-controller";
import type { HostHandler } from "./host-router";
import type { ConfigState } from "./state";

export interface ConfigRoutesDeps {
  /** The stale-push guard: the clock owns the last sequence it accepted. */
  clock: Pick<SessionClock, "acceptConfig">;
  /** The three surfaces a `config` push repaints: the selector button, the thinking radios, the
   * control stack (guardrails, skills, session scope, MCP list). */
  panels: {
    modelController: Pick<ModelController, "render">;
    configPanel: Pick<ConfigPanel, "renderThinkingSelect" | "renderControl" | "applyToolScope" | "handle">;
    compactionCard: Pick<CompactionPolicy, "applyPolicy" | "renderPreview">;
  };
  /** The two behaviour pills and what the run in flight is enforcing. */
  policy: Pick<Policy, "setTrusted" | "applyMode" | "mode" | "applyParallel" | "applyRunPolicy">;
  /** The request-envelope widgets: the caps, the sampler and the footer metrics. */
  controls: Pick<
    ModelControls,
    | "renderContextWindow"
    | "renderOutputTokens"
    | "renderSamplerControl"
    | "renderPresence"
    | "renderFrequency"
    | "renderMetrics"
  >;
  /** Is a run live? The one reading the run policy on a push is reported against. */
  run: { isActive(): boolean };
  /** The gear's editor: opened with its payload, and its three answers. */
  providers: Pick<ProvidersController, "open" | "tested" | "saved" | "showIo">;
}

export function createConfigRoutes(deps: ConfigRoutesDeps): { handlers: Record<string, HostHandler> } {
  const { clock, panels, policy, controls, run, providers } = deps;
  const { modelController, configPanel, compactionCard } = panels;

  const handlers: Record<string, HostHandler> = {
    // The HOST is the truth (it persisted the value). The scope normally rides on every `config`
    // push (see applyToolScope); this route exists for a host that sends it on its own.
    toolScope(msg) {
      configPanel.applyToolScope(msg.scope);
    },
    // The skills list and the four MCP answers: the panel that draws them reads them (see
    // config-panel.ts) — the router only knows they belong together.
    skills: (msg) => configPanel.handle(msg),
    mcpServers: (msg) => configPanel.handle(msg),
    mcpSaved: (msg) => configPanel.handle(msg),
    mcpToolSelectionSaved: (msg) => configPanel.handle(msg),
    mcpTested: (msg) => configPanel.handle(msg),
    config(msg) {
      // Ignore a STALE config push: an older async response can resolve after a
      // newer one and would otherwise revert the mode/controls it carries.
      if (typeof msg.configSeq === "number") {
        if (!clock.acceptConfig(msg.configSeq)) return;
      }
      modelController.render(msg.config || {});
      configPanel.renderThinkingSelect(msg.config || {});
      // Trust BEFORE the mode: applyMode decides what the menu may offer.
      if (msg.config && typeof msg.config.workspaceTrusted === "boolean") {
        policy.setTrusted(msg.config.workspaceTrusted);
      }
      if (msg.config && isChatMode(msg.config.mode)) {
        policy.applyMode(msg.config.mode);
      } else {
        // A push without a mode (a partial config, another window's) still has to re-render the
        // TRUST GATE: otherwise "Build" would stay clickable until the next full push, and the
        // one message that says the folder is untrusted would be the one that changes nothing.
        policy.applyMode(policy.mode());
      }
      if (msg.config && typeof msg.config.parallel === "boolean") {
        policy.applyParallel(msg.config.parallel);
      }
      // The pill keeps telling the truth while the run works: the host says which policies the RUN
      // is using, and the config push is its answer to a click (accepted → the choice it carries;
      // refused → the `denied`). Without this the panel would paint a mode over a run that
      // is still enforcing the old one.
      policy.applyRunPolicy({
        streaming: run.isActive(),
        runMode: msg.config?.runMode,
        runParallel: msg.config?.runParallel,
      });
      controls.renderContextWindow(msg.config || {});
      controls.renderOutputTokens(msg.config || {});
      controls.renderSamplerControl(msg.config || {});
      configPanel.renderControl((msg.config || {}) as ConfigState);
      controls.renderPresence(msg.config && msg.config.presencePenalty);
      controls.renderFrequency(msg.config && msg.config.frequencyPenalty);
      compactionCard.applyPolicy(compactionPolicyFromConfig(msg.config));
      controls.renderMetrics(msg.config || {});
    },
    // The host's OWN plan for the values currently in the compaction form (same functions the
    // compaction runs): the strip is a fact, not an estimate made up here.
    compactionPreview(msg) {
      compactionCard.renderPreview(msg);
    },
    providersEditor(msg) {
      providers.open(msg.data || {});
    },
    providersTested(msg) {
      providers.tested(msg);
    },
    providersSaved(msg) {
      providers.saved(!!msg.ok);
    },
    providersExported(msg) {
      providers.showIo(
        msg.ok ? "Exported to " + (msg.path || "file") : "Export failed" + (msg.error ? ": " + msg.error : ""),
        !!msg.ok,
      );
    },
    providersImported(msg) {
      providers.showIo(
        msg.ok ? "Imported from " + (msg.path || "file") : "Import failed" + (msg.error ? ": " + msg.error : ""),
        !!msg.ok,
      );
    },
  };

  return { handlers };
}
