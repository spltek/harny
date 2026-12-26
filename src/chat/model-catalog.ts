import type { ModelInfo } from "../core/llm/model-list";
import type { ModelLimits } from "./model-limit-store";

/** One row of the panel's dropdown: a model a HOST actually serves, with the limits it
 *  reported (or that models.dev already knew for it). */
export interface CatalogModel {
  provider: string;
  model: string;
  contextLength?: number;
  maxOutputTokens?: number;
}

export interface ModelCatalogDeps {
  /** The per-provider live `/models` fetch (it caches and times out on its own). */
  hostModels: { models(name: string): Promise<ModelInfo[]> };
  /** The one cache of what a model can do: the limits a host did not report are read here. */
  limits: {
    known(provider: string, model: string): ModelLimits;
    remember(provider: string | undefined, model: string, limits: ModelLimits): boolean;
  };
  /** Ask models.dev, in the BACKGROUND, for the limits still missing (it pushes a config). */
  modelLimits: { enrich(providerModels: CatalogModel[]): void };
  /** The models.dev catalog, only for its reachability flag (the UI warning). */
  modelsDev?: { isReachable?(): boolean };
}

export interface ModelCatalogResult {
  /** The dropdown rows, in provider order then the order the host listed them. */
  providerModels: CatalogModel[];
  /** A provider whose fetch failed: the panel shows it RED instead of a stale list. */
  hostModelErrors: { provider: string; error: string }[];
  /** The RAW lists per provider: the caller checks the session's model against them. */
  fetched: Map<string, ModelInfo[]>;
  /** True when models.dev is unreachable AND some model is still missing a limit. */
  modelsDevError: boolean;
}

/**
 * The LIVE model list the panel's dropdown shows.
 *
 * A declared list in the config file is NOT a source: a provider that no longer serves a
 * model must not stay selectable. So every provider named by the config (declared OR
 * host-only) is fetched, and what comes back — enriched with the limits models.dev knows —
 * is the list. A provider whose fetch fails is reported with its error, and contributes
 * nothing: the panel shows it red.
 */
export class ModelCatalog {
  constructor(private readonly deps: ModelCatalogDeps) {}

  /**
   * @param names the providers to fetch (the caller reads them off the config)
   * @param opts.fetchHosts `false` = draw the page from the CACHED config alone, without the
   * only network wait in the build: the first paint does this and lets the lists arrive with
   * the `ready` handshake (see the caller).
   */
  async list(names: readonly string[], opts: { fetchHosts?: boolean } = {}): Promise<ModelCatalogResult> {
    const fetched = new Map<string, ModelInfo[]>();
    const hostModelErrors: { provider: string; error: string }[] = [];
    // No `names.length > 0` guard: with no provider, `allSettled([])` resolves at once and
    // nothing is called — the branch would be unreachable for a test to distinguish.
    if (opts.fetchHosts !== false) {
      const results = await Promise.allSettled(names.map((name) => this.deps.hostModels.models(name)));
      names.forEach((name, i) => {
        const r = results[i];
        if (r.status === "fulfilled") fetched.set(name, r.value);
        else {
          hostModelErrors.push({
            provider: name,
            // A rejection is usually an Error (the host's own message); a bare value still
            // has to read as something the panel can print.
            error: r.reason instanceof Error ? r.reason.message : String(r.reason),
          });
        }
      });
    }

    // Dropdown lists come from the fetched hosts ONLY (no stale declared model lists mixed
    // in). A host that reports nothing for a limit gets the cached one just below.
    const providerModels: CatalogModel[] = [];
    for (const [name, models] of fetched) {
      for (const m of models) {
        providerModels.push({
          provider: name,
          model: m.id,
          ...(m.contextLength ? { contextLength: m.contextLength } : {}),
          ...(m.maxOutputTokens ? { maxOutputTokens: m.maxOutputTokens } : {}),
        });
      }
    }
    // Fill in what the host did NOT report from what is already known (models.dev answered
    // earlier for another session, or the user typed it), so the LIST matches what selecting
    // the model adopts. The still-missing ones are asked for in the background.
    for (const m of providerModels) {
      const known = this.deps.limits.known(m.provider, m.model);
      if (!m.contextLength && known.context) m.contextLength = known.context;
      if (!m.maxOutputTokens && known.output) m.maxOutputTokens = known.output;
      // Cache the RESOLVED limits, so the config build derives the current model's slider
      // MAXIMA from the same maps. The host lists are re-fetched on every build, so this also
      // survives a reload.
      this.deps.limits.remember(m.provider, m.model, { context: m.contextLength, output: m.maxOutputTokens });
    }
    this.deps.modelLimits.enrich(providerModels);

    // Warn ONLY when the catalog is unreachable AND a limit is actually missing: otherwise
    // the warning would be pure noise (nothing to fall back to, nothing missing).
    const modelsDevError =
      this.deps.modelsDev?.isReachable?.() === false &&
      providerModels.some((m) => !m.contextLength || !m.maxOutputTokens);

    return { providerModels, hostModelErrors, fetched, modelsDevError };
  }
}
