import { MAX_CONTEXT_WINDOW } from "../core/config/context-window";

export interface ModelCeilings {
  ctx: number;
  out: number;
}

/** Shared cache of model limits discovered from hosts or models.dev. */
export class ModelLimitStore {
  readonly context = new Map<string, number>();
  readonly output = new Map<string, number>();

  ceilingsFor(providerName: string | undefined, model: string | undefined): ModelCeilings {
    const key = providerName && model ? `${providerName}|${model}` : "";
    const ctx = (key ? this.context.get(key) : undefined) ?? MAX_CONTEXT_WINDOW;
    return { ctx, out: (key ? this.output.get(key) : undefined) ?? ctx };
  }
}
