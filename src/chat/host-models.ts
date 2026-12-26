import type { ModelInfo } from "../core/llm/model-list";

/**
 * How long a host's model list is reused before the endpoint is asked again.
 *
 * Short on purpose: the dropdown re-fetches on open (the view asks for the config on
 * mousedown/focus), so a host that comes up later (llama.cpp started after the panel) must show
 * up on the next open. The fetch itself is bounded by the endpoint timeout anyway.
 */
export const HOST_MODEL_CACHE_TTL_MS = 5_000;

/**
 * How long a FAILED model fetch is remembered.
 *
 * `buildConfig()` re-fetches every provider on every push, and every setting write pushes — so
 * without this, one unreachable host made every toggle in the MCP card (and every mode / Parallel /
 * slider change) wait for its connect timeout, again and again. Long enough to kill the stampede,
 * short enough that starting a local host is noticed without a reload.
 */
export const HOST_MODEL_FAILURE_TTL_MS = 15_000;

export interface HostModelsDeps {
  /** The provider's configured endpoint; undefined when no such provider is configured. */
  endpoint(name: string): { baseUrl?: string; apiKey?: string } | undefined;
  /** The model list of ONE endpoint (the model-list service's own operation). */
  fetch(endpoint: { baseUrl: string; apiKey?: string }): Promise<ModelInfo[]>;
  now(): number;
  log(message: string): void;
}

/** What one endpoint answered: its models, or why it could not answer. */
type HostAnswer = { at: number; apiKey?: string } & ({ models: ModelInfo[] } | { error: string });

/**
 * The model LIST of a host, as the panel needs it: one call per config build, and a config build
 * happens on every setting write.
 *
 * Two things make this worth its own object. First, the cache is keyed by ENDPOINT — the provider's
 * URL, checked against its key on every read: editing either makes it a different host, and the old
 * list must not answer for it. Second, a FAILURE is remembered too, and for longer than a success:
 * that is the difference between a switch that answers and a switch that waits for a dead host's
 * connect timeout before the card repaints. The error is re-thrown either way, so the caller still
 * reports the host.
 */
export class HostModels {
  private readonly cache = new Map<string, HostAnswer>();

  constructor(private readonly deps: HostModelsDeps) {}

  async models(name: string): Promise<ModelInfo[]> {
    const entry = this.deps.endpoint(name);
    if (!entry?.baseUrl) throw new Error("no baseUrl configured");
    const key = `${name}|${entry.baseUrl}`;
    const cached = this.cache.get(key);
    if (cached && cached.apiKey === entry.apiKey) {
      const ttl = "error" in cached ? HOST_MODEL_FAILURE_TTL_MS : HOST_MODEL_CACHE_TTL_MS;
      if (this.deps.now() - cached.at < ttl) {
        if ("error" in cached) throw new Error(cached.error);
        return cached.models;
      }
    }
    let models: ModelInfo[];
    try {
      models = await this.deps.fetch({ baseUrl: entry.baseUrl, apiKey: entry.apiKey });
    } catch (e) {
      // Remembered before rethrowing: the caller still reports the host in `hostModelErrors` (the
      // red row in the model picker is the truth), but the NEXT push will not pay for the same
      // timeout again.
      this.cache.set(key, {
        at: this.deps.now(),
        apiKey: entry.apiKey,
        error: e instanceof Error ? e.message : String(e),
      });
      throw e;
    }
    this.cache.set(key, { at: this.deps.now(), apiKey: entry.apiKey, models });
    // Diagnostics: how many models reported a context window (Output > Harny).
    const withCtx = models.filter((m) => m.contextLength);
    this.deps.log(
      `[models] ${name}: ${models.length} model(s), ${withCtx.length} with a context window` +
        (withCtx[0] ? ` (e.g. ${withCtx[0].id} = ${withCtx[0].contextLength})` : ""),
    );
    return models;
  }
}
