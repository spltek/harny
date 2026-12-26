import { MAX_CONTEXT_WINDOW } from "../core/config/context-window";

export interface ModelCeilings {
  ctx: number;
  out: number;
}

/** A model's limits, either side possibly still unknown. */
export interface ModelLimits {
  context?: number;
  output?: number;
}

/** What the USER declared for a model whose host reported nothing: both sides, by definition. */
export interface UserLimits {
  context: number;
  output: number;
}

/**
 * The one cache of what a MODEL can do, shared by everything that needs the number: the panel's
 * sliders (`ceilingsFor`), the config it sends (the model list's labels), the session that adopts
 * a limit on selection, and the registry of what has already been asked.
 *
 * Three answers live here, and they are NOT the same thing:
 *
 * - `context`/`output` — what a HOST or models.dev REPORTED. These cap the sliders, so they are
 *   only ever written from a source that knows the model.
 * - `userTyped` — what the USER answered when nothing knew. The session adopts it and the question
 *   is not asked again for that `provider|model`, but it deliberately stays OUT of the maps above:
 *   an underestimate the user just typed must remain correctable from the Window card without
 *   switching model first.
 * - `attempted` — `provider|model` keys models.dev has already been asked about, so a config push
 *   (which happens on every setting write) does not re-hit the catalog forever.
 */
export class ModelLimitStore {
  readonly context = new Map<string, number>();
  readonly output = new Map<string, number>();
  private readonly attempted = new Set<string>();
  private readonly userTyped = new Map<string, UserLimits>();

  /** The slider MAXIMA for a model: what is known, else the global ceiling. */
  ceilingsFor(providerName: string | undefined, model: string | undefined): ModelCeilings {
    const known = providerName && model ? this.known(providerName, model) : {};
    const ctx = known.context ?? MAX_CONTEXT_WINDOW;
    return { ctx, out: known.output ?? ctx };
  }

  /** What is ALREADY known about a model (a host report, or a models.dev lookup). */
  known(providerName: string, model: string): ModelLimits {
    const key = `${providerName}|${model}`;
    const context = this.context.get(key);
    const output = this.output.get(key);
    return { ...(context ? { context } : {}), ...(output ? { output } : {}) };
  }

  /**
   * Remember what a host or models.dev REPORTED for a model. A side it did not report leaves the
   * other alone (a host that knows the window but not the reply cap is the common case), and a
   * caller with no provider has nothing to key by: nothing is stored. Tells the caller whether
   * anything was, which is what "something resolved, push a config" is made of.
   */
  remember(providerName: string | undefined, model: string, limits: ModelLimits): boolean {
    if (!providerName) return false;
    const key = `${providerName}|${model}`;
    let stored = false;
    if (limits.context) {
      this.context.set(key, limits.context);
      stored = true;
    }
    if (limits.output) {
      this.output.set(key, limits.output);
      stored = true;
    }
    return stored;
  }

  /** What the USER typed for this model, if they were ever asked. */
  userFor(providerName: string, model: string): UserLimits | undefined {
    return this.userTyped.get(`${providerName}|${model}`);
  }

  rememberUser(providerName: string | undefined, model: string, limits: UserLimits): void {
    if (!providerName) return;
    this.userTyped.set(`${providerName}|${model}`, limits);
  }

  /** Has models.dev already been asked about this model in this session? */
  asked(providerName: string, model: string): boolean {
    return this.attempted.has(`${providerName}|${model}`);
  }

  markAsked(providerName: string, model: string): void {
    this.attempted.add(`${providerName}|${model}`);
  }
}
