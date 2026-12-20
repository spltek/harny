import type { ConfigState } from "./state";
import { buildModelGroups, filterModelGroups, formatContext, modelLimitsLabel } from "./model-state";
import { setTip } from "./tips";

export interface ModelController {
  render(config: ConfigState): void;
  close(): void;
  isOpen(): boolean;
}

export interface ModelControllerDeps {
  button: HTMLButtonElement;
  post(message: unknown): void;
  focusPrompt(): void;
}

/** Owns the model selector's modal, filtering, keyboard navigation and host messages. */
export function createModelController(deps: ModelControllerDeps): ModelController {
  const buttonLabel = document.getElementById("model-btn-label") as HTMLSpanElement;
  const warn = document.getElementById("model-warn") as HTMLSpanElement;
  const modal = document.getElementById("model-modal") as HTMLDivElement;
  const list = document.getElementById("model-list") as HTMLDivElement;
  const modelsDevWarn = document.getElementById("mm-modelsdev-warn") as HTMLDivElement;
  const search = document.getElementById("model-search") as HTMLInputElement;
  let config: ConfigState | null = null;
  let filter = "";

  /** Update the selector button: gateway, model and the limits that provider serves. */
  function updateButton(c: ConfigState): void {
    const providerModels = c.providerModels && c.providerModels.length > 0 ? c.providerModels : null;
    const known = providerModels
      ? providerModels.some((p) => p.model === c.model)
      : new Set(c.models || []).has(c.model);
    const usable = !!c.model && known;
    const current =
      providerModels?.find((p) => p.model === c.model && (p.provider === c.activeProvider || !c.activeProvider)) ??
      providerModels?.find((p) => p.model === c.model);
    buttonLabel.textContent = "";
    if (usable) {
      if (current?.provider) {
        const provider = document.createElement("span");
        provider.className = "mb-provider";
        provider.textContent = current.provider;
        buttonLabel.appendChild(provider);
      }
      const name = document.createElement("span");
      name.className = "mb-name";
      name.textContent = (current?.provider ? " · " : "") + c.model + modelLimitsLabel(current);
      buttonLabel.appendChild(name);
    } else {
      buttonLabel.textContent = "Select a model";
    }
    deps.button.classList.toggle("placeholder", !usable);
    const served = current?.provider ? `${current.provider} · ${c.model}` : c.model;
    setTip(deps.button, usable ? "model.current" : "model.select", { model: served });
    warn.classList.toggle("hidden", !c.modelsDevError);
  }

  function renderList(): void {
    list.innerHTML = "";
    if (!config) return;
    modelsDevWarn.classList.toggle("hidden", !config.modelsDevError);
    let shown = 0;
    for (const { group, models, showError } of filterModelGroups(buildModelGroups(config), filter)) {
      shown++;
      const head = document.createElement("div");
      head.className = "mm-provider";
      head.textContent = group.provider || "Models";
      if (models.length > 0) {
        const count = document.createElement("span");
        count.className = "mm-count";
        count.textContent = String(models.length);
        head.appendChild(count);
      }
      list.appendChild(head);
      for (const model of models) {
        const isCurrent =
          model.model === config.model && (group.provider === config.activeProvider || !config.activeProvider);
        const row = document.createElement("button");
        row.type = "button";
        row.className = "mm-model" + (isCurrent ? " is-current" : "");
        const name = document.createElement("span");
        name.className = "mm-model-name";
        name.textContent = model.model;
        row.appendChild(name);
        const ctxValue = document.createElement("span");
        ctxValue.className = "mm-ctx mm-ctx-value";
        ctxValue.textContent = model.contextLength ? formatContext(model.contextLength) : "-";
        row.appendChild(ctxValue);
        const outLabel = document.createElement("span");
        outLabel.className = "mm-ctx mm-out-label";
        outLabel.textContent = "out";
        row.appendChild(outLabel);
        const outValue = document.createElement("span");
        outValue.className = "mm-ctx mm-out-value";
        outValue.textContent = model.maxOutputTokens ? formatContext(model.maxOutputTokens) : "-";
        row.appendChild(outValue);
        const check = document.createElement("span");
        check.className = "mm-check";
        check.textContent = isCurrent ? "✓" : "";
        row.appendChild(check);
        row.addEventListener("click", () => select(model.model, group.provider || undefined));
        list.appendChild(row);
      }
      if (showError) {
        const error = document.createElement("div");
        error.className = "mm-error";
        error.textContent = "⚠️ " + group.error + " — host unreachable";
        list.appendChild(error);
      }
    }
    if (shown === 0) {
      const empty = document.createElement("div");
      empty.className = "mm-empty";
      empty.textContent = filter ? "No model matches the search." : "No models available.";
      list.appendChild(empty);
    }
  }

  function select(model: string, provider?: string): void {
    const message: Record<string, unknown> = { type: "setModel", model };
    if (provider) message.provider = provider;
    deps.post(message);
    close();
    deps.focusPrompt();
  }

  function open(): void {
    if (deps.button.disabled) return;
    filter = "";
    search.value = "";
    renderList();
    modal.classList.remove("hidden");
    search.focus();
    deps.post({ type: "getConfig" });
  }

  function close(): void {
    modal.classList.add("hidden");
    filter = "";
    search.value = "";
  }

  deps.button.addEventListener("click", open);
  document.getElementById("model-close")?.addEventListener("click", close);
  modal.querySelector(".mm-backdrop")?.addEventListener("click", close);
  search.addEventListener("input", () => {
    filter = search.value;
    renderList();
  });
  search.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      list.querySelector<HTMLButtonElement>(".mm-model")?.focus();
    }
  });
  list.addEventListener("keydown", (event) => {
    const row = (event.target as HTMLElement)?.closest<HTMLButtonElement>(".mm-model");
    if (!row) return;
    const rows = [...list.querySelectorAll<HTMLButtonElement>(".mm-model")];
    const index = rows.indexOf(row);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      rows[Math.min(rows.length - 1, index + 1)]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (index <= 0) search.focus();
      else rows[index - 1]?.focus();
    } else if (event.key === "Escape") {
      event.preventDefault();
      close();
      deps.focusPrompt();
    }
  });

  return {
    render(c: ConfigState): void {
      config = c;
      updateButton(c);
      if (!modal.classList.contains("hidden")) renderList();
    },
    close,
    isOpen: () => !modal.classList.contains("hidden"),
  };
}
