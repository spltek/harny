import type { ConfigState } from "./state";

export interface ModelEntry {
  model: string;
  contextLength?: number;
  maxOutputTokens?: number;
}

export interface ModelGroup {
  provider: string;
  models: ModelEntry[];
  error?: string;
}

export interface VisibleModelGroup {
  group: ModelGroup;
  models: ModelEntry[];
  showError: boolean;
}

/** Compact token count for a model's context window (e.g. 128k, 1M). */
export function formatContext(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return String(n);
}

/** " · 128k · out 16k" — a limit the host/catalog did not report shows as "-". */
export function modelLimitsLabel(m?: { contextLength?: number; maxOutputTokens?: number }): string {
  const ctx = m?.contextLength ? formatContext(m.contextLength) : "-";
  const out = m?.maxOutputTokens ? formatContext(m.maxOutputTokens) : "-";
  return ` · ${ctx} · out ${out}`;
}

/** Build the provider tree, including providers whose model fetch failed. */
export function buildModelGroups(c: ConfigState): ModelGroup[] {
  const providerModels = c.providerModels && c.providerModels.length > 0 ? c.providerModels : null;
  if (providerModels) {
    const map = new Map<string, ModelEntry[]>();
    for (const pm of providerModels) {
      if (!map.has(pm.provider)) map.set(pm.provider, []);
      map
        .get(pm.provider)!
        .push({ model: pm.model, contextLength: pm.contextLength, maxOutputTokens: pm.maxOutputTokens });
    }
    const groups: ModelGroup[] = [...map.entries()].map(([provider, models]) => ({
      provider,
      models: [...models].sort((a, b) => a.model.localeCompare(b.model)),
    }));
    for (const err of c.hostModelErrors ?? []) {
      const message = err.error || "GET /v1/models failed";
      const g = groups.find((x) => x.provider === err.provider);
      if (g) g.error = message;
      else groups.push({ provider: err.provider, models: [], error: message });
    }
    return groups.sort((a, b) => a.provider.localeCompare(b.provider));
  }
  const models = (c.models && c.models.length > 0 ? [...c.models] : c.model ? [c.model] : []).sort();
  return models.length > 0 ? [{ provider: "", models: models.map((m) => ({ model: m })) }] : [];
}

/** Pure projection of the modal filter; provider matches keep the whole group visible. */
export function filterModelGroups(groups: ModelGroup[], rawFilter: string): VisibleModelGroup[] {
  const filter = rawFilter.trim().toLowerCase();
  const visible: VisibleModelGroup[] = [];
  for (const group of groups) {
    const providerMatch = !!filter && group.provider.toLowerCase().includes(filter);
    const models =
      filter && !providerMatch ? group.models.filter((m) => m.model.toLowerCase().includes(filter)) : group.models;
    const showError = !!group.error && (!filter || providerMatch);
    if (models.length === 0 && !showError) continue;
    visible.push({ group, models, showError });
  }
  return visible;
}
