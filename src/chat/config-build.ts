import type { HarnyConfig } from "../core/config/types";
import { requiresApiKey } from "../core/config/requires-api-key";
import type { ConfigPayload } from "./config-payload";
import { modelVerdicts } from "./config-payload";
import type { LimitFacts } from "./config-limits";
import { limitsPayload } from "./config-limits";
import type { ModelCatalogResult } from "./model-catalog";
import type { McpView } from "./mcp-scope";
import type { SessionRuntime } from "./session-registry";
import type { SessionFlagFacts } from "./session-flags";
import { sessionFlagsPayload } from "./session-flags";
import type { WorkspaceFactsInputs } from "./workspace-facts";
import { workspaceFacts } from "./workspace-facts";

/**
 * The whole `config` payload the panel is fed, ASSEMBLED: the sections each live in their own
 * module (`config-limits`, `session-flags`, `workspace-facts`), and this is the one place that
 * knows how a payload is the sum of them.
 *
 * It is here (and not inline in the provider) because the assembly carries decisions of its own:
 * which providers are ASKED for their live model lists, that Restricted Mode and Interactive help
 * travel with the config instead of a message that could race the switch view, and that the
 * window's root is reported AS IT IS. Every section keeps its own rules; this only asks them.
 */

/** Everything the payload is built FROM. Eight, and each one is a section or a service. */
export interface ConfigBuildDeps {
  /** The ACTIVE session's effective config: the panel shows what the next send will use. */
  effective: () => HarnyConfig;
  /** The live model lists, per provider, with the limits known for each row. */
  catalog: { list(names: readonly string[], opts?: { fetchHosts?: boolean }): Promise<ModelCatalogResult> };
  /** The active session's runtime, when there is one. */
  active: () => SessionRuntime | undefined;
  /** The token-slider facts (ceilings, budget window, output reserve). */
  limits: LimitFacts;
  /** The workspace reporters, Interactive help and the config folder. */
  workspace: WorkspaceFactsInputs;
  /** The session's own switches (trust, parallel cap, landing fill). */
  flags: SessionFlagFacts;
  /** The installed Agent Skills catalog. */
  skills: () => { name: string; description: string }[];
  /** The MCP servers + their live status. */
  mcp: () => McpView;
}

/**
 * @param opts.fetchHosts `false` draws the page WITHOUT asking the providers for their live
 * model lists. That fetch is the only network wait in the payload, and it is the slow part of a
 * cold start: after a window reload every host cache is empty and the build waits for the SLOWEST
 * provider (up to the 5 s abort). The first paint passes `false` and lets the lists arrive with
 * the `ready` handshake instead — see `ViewState.veil`. Everything else (settings, skills, MCP
 * status, limits catalog) is local and stays exactly as it is.
 */
export async function configPayload(
  deps: ConfigBuildDeps,
  opts: { fetchHosts?: boolean } = {},
): Promise<ConfigPayload> {
  // The ACTIVE session's effective config: the panel shows what the next send
  // will use, not the host defaults everything else falls back to.
  const cfg = deps.effective();
  // EVERY provider gets a fetch (declared models or host-only alike): the
  // dropdown shows only the LIVE lists from each host. A provider whose
  // fetch fails shows up red with the error instead of its stale config list.
  const declared = cfg.providerModels ?? [];
  const hostProviders = cfg.hostModelProviders ?? [];
  const allNames = [...new Set([...hostProviders, ...declared.map((p) => p.provider)])];
  // The live list: fetched, filled from the cache, and handed to models.dev for the rest.
  const { providerModels, hostModelErrors, fetched, modelsDevError } = await deps.catalog.list(allNames, opts);

  const rt = deps.active();
  // The verdicts the header reads (missing model, nothing to pick from) are the module's.
  const {
    model: sessionModel,
    provider: sessionProvider,
    modelMissing,
    noModels,
  } = modelVerdicts({
    cfg,
    rt,
    providerModels,
    fetched,
  });

  // The model's DETECTED limits become the SLIDER MAXIMA, the window and the output budget the
  // panel shows: one section of the payload, built where the sliders' rules live.
  const limits = limitsPayload({
    rt,
    provider: sessionProvider,
    model: sessionModel,
    maxTokens: cfg.maxTokens,
    facts: deps.limits,
  });

  // The window's root AS IT IS: the home hero must be able to NAME a folder that no
  // longer exists (that is the whole difference between "no folder" and "your folder is
  // gone"), and `currentFolder()` deliberately hides it from the LIST.
  const workspaceSection = workspaceFacts(deps.workspace);
  return {
    provider: cfg.provider,
    activeProvider: sessionProvider,
    model: sessionModel,
    hasKey: !requiresApiKey(cfg),
    // Restricted Mode travels with the config the panel already receives (no extra message to
    // race the switch view): the view needs it to disable Build, and to know that Analyze was
    // not the user's click. So does Interactive help (see `workspace-facts`).
    ...workspaceSection,
    models: cfg.availableModels ?? [],
    providerModels,
    modelMissing,
    ...(modelsDevError ? { modelsDevError: true } : {}),
    hostModelErrors,
    noModels,
    thinkingMode: cfg.thinkingMode,
    thinkingLevel: cfg.thinkingLevel,
    // The session's own switches, the run in flight, compaction and sampling: one section, built
    // where the rules live (see `session-flags`).
    ...sessionFlagsPayload({ rt, facts: deps.flags }),
    skills: deps.skills(),
    mcp: deps.mcp(),
    contextWindow: limits.contextWindow,
    // Same window + reserve the auto-compaction threshold uses, so the bar and
    // the trigger are one number by construction.
    contextUsable: limits.contextUsable,
    // The slider SCALE is the model's real max (no global cap): an identified
    // model can go up to its own limit, an unknown one uses the fallback.
    maxContextWindow: limits.maxContextWindow,
    // The displayed value may be SMALLER than the slider MIN (a provider's
    // declared maxTokens like 123 must be honoured) but never above the
    // model's real max (`outMax`).
    outputTokens: limits.outputTokens,
    // Same rule for the output scale: the model's real max, else the fallback.
    maxOutputTokens: limits.maxOutputTokens,
  };
}
