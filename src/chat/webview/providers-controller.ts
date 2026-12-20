export interface ProviderEditorEntry {
  baseUrl?: string;
  apiKey?: string;
  thinking?: string;
  thinkingLevel?: string;
  sessionHeader?: string;
  headers?: Record<string, string>;
  maxTokens?: number;
  extra?: Record<string, unknown>;
}

export interface ProvidersEditorPayload {
  activeProvider?: string;
  providers: Record<string, ProviderEditorEntry>;
}

export interface ProvidersController {
  /** The global lock registry still owns when this door is disabled. */
  readonly button: HTMLButtonElement;
  open(data: ProvidersEditorPayload): void;
  close(): void;
  isOpen(): boolean;
  tested(msg: { ok?: boolean; models?: unknown; error?: unknown }): void;
  saved(ok: boolean): void;
  showIo(text: string, ok: boolean): void;
}

export interface ProvidersControllerDeps {
  post(message: unknown): void;
  isBusy(): boolean;
}

/** Owns the provider draft, form gestures, connection feedback and save watchdog. */
export function createProvidersController(deps: ProvidersControllerDeps): ProvidersController {
  const providersModal = document.getElementById("providers-modal") as HTMLDivElement;
  const providerSelect = document.getElementById("provider-select") as HTMLSelectElement;
  const peName = document.getElementById("pe-name") as HTMLInputElement;
  const peBaseUrl = document.getElementById("pe-baseurl") as HTMLInputElement;
  const peApiKey = document.getElementById("pe-apikey") as HTMLInputElement;
  const peApiKeyReveal = document.getElementById("pe-apikey-reveal") as HTMLButtonElement;

  /** Mask/unmask the API key field. `on` = show the plain key. */
  function setApiKeyVisible(on: boolean): void {
    peApiKey.type = on ? "text" : "password";
  }
  // The eye reveals the key ONLY while held down (mouse, touch or pen), then
  // re-masks. `preventDefault` keeps the caret in the field and avoids selecting
  // the button's text.
  peApiKeyReveal.addEventListener("mousedown", (e) => {
    e.preventDefault();
    setApiKeyVisible(true);
  });
  peApiKeyReveal.addEventListener("mouseup", () => setApiKeyVisible(false));
  peApiKeyReveal.addEventListener("mouseleave", () => setApiKeyVisible(false));
  peApiKeyReveal.addEventListener(
    "touchstart",
    (e) => {
      e.preventDefault();
      setApiKeyVisible(true);
    },
    { passive: false },
  );
  peApiKeyReveal.addEventListener("touchend", () => setApiKeyVisible(false));
  window.addEventListener("blur", () => setApiKeyVisible(false));
  const peThinking = document.getElementById("pe-thinking") as HTMLSelectElement;
  const peSessionHeader = document.getElementById("pe-session-header") as HTMLInputElement;
  const providerTestBtn = document.getElementById("provider-test") as HTMLButtonElement;
  const providerDeleteBtn = document.getElementById("provider-delete") as HTMLButtonElement;
  const providerAddBtn = document.getElementById("provider-add") as HTMLButtonElement;
  const providerTestResult = document.getElementById("provider-test-result") as HTMLDivElement;
  const providersSaveBtn = document.getElementById("providers-save") as HTMLButtonElement;
  const providersCancelBtn = document.getElementById("providers-cancel") as HTMLButtonElement;
  const providersExportBtn = document.getElementById("providers-export") as HTMLButtonElement;
  const providersImportBtn = document.getElementById("providers-import") as HTMLButtonElement;
  // Import/export feedback: a full-width row UNDER the buttons (was a span in the
  // button strip, where a long path squeezed Cancel/Save).
  const providersIoResult = document.getElementById("providers-io-result") as HTMLDivElement;
  const gearBtn = document.getElementById("gear-btn") as HTMLButtonElement;

  let providerEditorData: {
    providers: Record<
      string,
      {
        baseUrl?: string;
        apiKey?: string;
        thinking?: string;
        thinkingLevel?: string;
        sessionHeader?: string;
        headers?: Record<string, string>;
        maxTokens?: number;
        extra?: Record<string, unknown>;
      }
    >;
  } = {
    providers: {},
  };
  let providerEditorSelected = "";
  /** The provider the config file names as ACTIVE (see `open`), and whether this
   * draft had to change it — a rename or a delete of that entry. Undefined active = not sent. */
  let providerEditorActive: string | undefined;
  let providerActiveDirty = false;
  let providerDeleteArmed = false;
  let providerDeleteTimer: number | undefined;

  /** Normalize a user-typed base URL: protocol + trailing /v1 defaults. */
  function normalizeBaseUrl(raw: string): string {
    let u = raw.trim();
    if (!u) return u;
    if (!/^https?:\/\//i.test(u)) u = "http://" + u;
    if (!/\/v1\/?$/i.test(u)) u = u.replace(/\/?$/, "/v1");
    return u;
  }

  function refreshProviderList(): void {
    providerSelect.innerHTML = "";
    const names = Object.keys(providerEditorData.providers).sort((a, b) => a.localeCompare(b));
    if (names.length === 0) {
      const ph = document.createElement("option");
      ph.value = "";
      ph.textContent = "— No providers yet —";
      ph.disabled = true;
      providerSelect.appendChild(ph);
    }
    for (const name of names) {
      const opt = document.createElement("option");
      opt.value = name;
      opt.textContent = name;
      if (name === providerEditorSelected) opt.selected = true;
      providerSelect.appendChild(opt);
    }
  }

  function loadProviderIntoForm(name: string): void {
    const entry = providerEditorData.providers[name];
    providerEditorSelected = name;
    peName.value = name;
    peBaseUrl.value = entry?.baseUrl ?? "";
    peApiKey.value = entry?.apiKey ?? "";
    setApiKeyVisible(false); // always reopen masked
    peThinking.value = entry?.thinking ?? "unspecified";
    peSessionHeader.value = entry?.sessionHeader ?? "";
    providerTestResult.classList.add("hidden");
    providerTestBtn.disabled = false;
    providerDeleteBtn.disabled = false;
    providersSaveBtn.disabled = false;
    refreshProviderList();
  }

  function open(data: ProvidersEditorPayload): void {
    providerEditorData = { providers: JSON.parse(JSON.stringify(data.providers ?? {})) };
    // Which provider the config file NAMES as active — kept aside, not in the draft: the editor
    // does not own that choice (picking a model does). It is only sent back when a RENAME or a
    // DELETE breaks it, because the host writes `provider` from `activeProvider` and a name that
    // no longer exists in the map is a reference to nothing: the next request then silently dials
    // whichever provider is FIRST in the file (`ECONNREFUSED 127.0.0.1:8090` was exactly that
    // after renaming the OpenRouter provider).
    providerEditorActive = data.activeProvider;
    providerActiveDirty = false;
    const names = Object.keys(providerEditorData.providers);
    providerEditorSelected = names.length > 0 ? names[0] : "";
    refreshProviderList();
    if (providerEditorSelected) {
      loadProviderIntoForm(providerEditorSelected);
    } else {
      peName.value = "";
      peBaseUrl.value = "";
      peApiKey.value = "";
      peThinking.value = "effort";
      peSessionHeader.value = "";
      providerTestBtn.disabled = true;
      providerDeleteBtn.disabled = true;
      providersSaveBtn.disabled = true;
      // Fresh install hint: the form is unusable until + New creates one.
      peName.placeholder = "Add one with + New";
    }
    providerDeleteArmed = false;
    providerDeleteBtn.textContent = "Delete";
    providersModal.classList.remove("hidden");
  }

  function close(): void {
    providerEditorData = { providers: {} };
    providerEditorActive = undefined;
    providerActiveDirty = false;
    providerEditorSelected = "";
    providersModal.classList.add("hidden");
  }

  gearBtn.addEventListener("click", () => {
    if (deps.isBusy()) return; // disabled mid-run; see openMcpEditor for why the guard repeats
    providersIoResult.textContent = "";
    providersIoResult.className = "providers-io";
    deps.post({ type: "getProvidersEditor" });
  });

  // Export / import the providers config as a portable JSON file.
  function showIo(text: string, ok: boolean): void {
    providersIoResult.textContent = text;
    providersIoResult.className = "providers-io " + (ok ? "ok" : "err");
  }
  providersExportBtn.addEventListener("click", () => deps.post({ type: "exportProviders" }));
  providersImportBtn.addEventListener("click", () => deps.post({ type: "importProviders" }));

  providerSelect.addEventListener("change", () => {
    const name = providerSelect.value;
    if (!name || !providerEditorData.providers[name]) return;
    // Commit what is on screen FIRST: moving the selection must never throw away an edit that was
    // typed but not saved (it stays a draft — Cancel still discards the whole thing).
    commitProviderForm();
    loadProviderIntoForm(name);
  });

  providerAddBtn.addEventListener("click", () => {
    // Same rule as a selection change: the form in front of you is kept before a new entry opens.
    commitProviderForm();
    const base = "new-provider";
    let name = base;
    let i = 1;
    while (providerEditorData.providers[name]) name = `${base}-${++i}`;
    providerEditorData.providers[name] = {};
    loadProviderIntoForm(name);
    peName.focus();
    peName.select();
  });

  providerTestBtn.addEventListener("click", () => {
    const name = peName.value.trim();
    if (!name) return;
    const baseUrl = normalizeBaseUrl(peBaseUrl.value);
    if (!baseUrl) {
      providerTestResult.textContent = "Enter a base URL first (e.g. http://localhost:8090/v1)";
      providerTestResult.className = "err";
      return;
    }
    providerTestResult.textContent = "Testing…";
    providerTestResult.className = "";
    providerTestResult.classList.remove("hidden");
    deps.post({ type: "testProvider", data: { baseUrl, apiKey: peApiKey.value.trim() || undefined } });
  });

  providerDeleteBtn.addEventListener("click", () => {
    if (!providerDeleteArmed) {
      providerDeleteArmed = true;
      providerDeleteBtn.textContent = "Really delete?";
      providerDeleteBtn.classList.add("danger");
      window.clearTimeout(providerDeleteTimer);
      providerDeleteTimer = window.setTimeout(() => {
        providerDeleteArmed = false;
        providerDeleteBtn.textContent = "Delete";
      }, 3000);
      return;
    }
    providerDeleteArmed = false;
    providerDeleteBtn.textContent = "Delete";
    // The form may have RENAMED this provider: commit it so Delete hits the entry you see, not the
    // name it had before the edit.
    const name = commitProviderForm() || providerEditorSelected;
    if (!name || !providerEditorData.providers[name]) return;
    delete providerEditorData.providers[name];
    const names = Object.keys(providerEditorData.providers);
    // Deleting the ACTIVE provider breaks the name the config file points at, exactly as a rename
    // does: hand the host a surviving name (or "" when none is left, which makes it drop the key)
    // instead of leaving a reference to nothing.
    if (providerEditorActive === name) {
      providerEditorActive = names[0] ?? "";
      providerActiveDirty = true;
    }
    if (names.length === 0) {
      providerEditorSelected = "";
      refreshProviderList();
      peName.value = "";
      peBaseUrl.value = "";
      peApiKey.value = "";
      peThinking.value = "effort";
      peSessionHeader.value = "";
      providerTestBtn.disabled = true;
      providerDeleteBtn.disabled = true;
    } else {
      loadProviderIntoForm(names[0]);
    }
  });

  /**
   * Commit the FORM into the local DRAFT: no disk write, no message. Called before the selection
   * moves (another provider, + New, Delete) so a switch never throws away what was just typed — the
   * draft is what Save sends, and Cancel still discards the whole draft. Returns the name the entry
   * has after the commit, because the form can RENAME it.
   */
  function commitProviderForm(): string {
    const oldName = providerEditorSelected;
    if (!oldName) return "";
    const entry = providerEditorData.providers[oldName];
    if (!entry) return oldName;
    const given = peName.value.trim() || oldName;
    if (given !== oldName) {
      delete providerEditorData.providers[oldName];
      // A rename must take the ACTIVE name with it: the host writes `provider` from
      // `activeProvider`, so leaving the old name here is how the next request ended up dialing
      // the FIRST provider in the file instead of the one just renamed.
      if (providerEditorActive === oldName) {
        providerEditorActive = given;
        providerActiveDirty = true;
      }
    }
    providerEditorData.providers[given] = {
      // Keys the form does not manage are CARRIED OVER untouched so a commit is
      // LOSSLESS: `extra` (models, unknown fields), headers, maxTokens and the
      // provider's default thinkingLevel.
      ...(entry.extra ? { extra: entry.extra } : {}),
      ...(entry.headers ? { headers: entry.headers } : {}),
      ...(typeof entry.maxTokens === "number" ? { maxTokens: entry.maxTokens } : {}),
      ...(entry.thinkingLevel ? { thinkingLevel: entry.thinkingLevel } : {}),
      baseUrl: normalizeBaseUrl(peBaseUrl.value) || undefined,
      apiKey: peApiKey.value.trim() || undefined,
      thinking: peThinking.value === "unspecified" ? undefined : peThinking.value,
      ...(peSessionHeader.value.trim() ? { sessionHeader: peSessionHeader.value.trim() } : {}),
    };
    providerEditorSelected = given;
    return given;
  }

  /** Save is the ONLY thing that writes: it commits the form, then sends the whole draft.
   * The button must not depend on the host answering (a lost reply used to leave it dead), so a
   * watchdog brings it back by itself. */
  let providersSaveWatchdog = 0;
  providersSaveBtn.addEventListener("click", () => {
    const name = commitProviderForm();
    if (!name) return;
    refreshProviderList(); // the form can rename the provider
    // The draft may carry an active name only because a rename/delete broke it — that is the ONE
    // case the editor speaks about the active provider (picking a model owns the choice otherwise).
    deps.post({
      type: "saveProviders",
      data: providerActiveDirty
        ? { ...providerEditorData, activeProvider: providerEditorActive }
        : { ...providerEditorData },
    });
    providersSaveBtn.disabled = true;
    window.clearTimeout(providersSaveWatchdog);
    providersSaveWatchdog = window.setTimeout(() => {
      providersSaveBtn.disabled = false;
    }, 8000);
  });

  providersCancelBtn.addEventListener("click", close);
  providersModal.querySelector(".providers-backdrop")?.addEventListener("click", close);

  function tested(msg: { ok?: boolean; models?: unknown; error?: unknown }): void {
    providerTestResult.classList.remove("hidden");
    if (msg.ok) {
      const models = Array.isArray(msg.models) ? (msg.models as string[]) : [];
      providerTestResult.textContent =
        models.length > 0
          ? `✅ Connection OK — ${models.length} model${models.length === 1 ? "" : "s"} found: ${models.slice(0, 6).join(", ")}${models.length > 6 ? "…" : ""}`
          : "✅ Connection OK — the host returned no models (is the model loaded?)";
      providerTestResult.className = "ok";
    } else {
      providerTestResult.textContent =
        "❌ Connection failed: " + (typeof msg.error === "string" ? msg.error : "GET /v1/models failed");
      providerTestResult.className = "err";
    }
  }

  function saved(ok: boolean): void {
    window.clearTimeout(providersSaveWatchdog);
    providersSaveBtn.disabled = false;
    if (ok) {
      close();
    } else {
      providerTestResult.classList.remove("hidden");
      providerTestResult.textContent = "❌ Could not write the config file.";
      providerTestResult.className = "err";
    }
  }

  return {
    button: gearBtn,
    open,
    close,
    isOpen: () => !providersModal.classList.contains("hidden"),
    tested,
    saved,
    showIo,
  };
}
