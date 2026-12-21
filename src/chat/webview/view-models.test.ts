// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from "vitest";
import { vi } from "vitest";
import { posted, loadView, hostMessage, setupFixture } from "../../../tests/helpers/view-harness.test-utils";
import { tipTextOf } from "./tips";

// ONE fixture for the whole panel: every test starts from the same clean DOM, empty outbox and
// fresh module (see setupFixture in the harness).
beforeEach(() => {
  setupFixture();
});

describe("view webview client — the model modal and the providers editor", () => {
  it("renders the model modal grouped by provider and posts setModel on click", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai-compatible",
        activeProvider: "opencode-go",
        model: "deepseek-v4-flash",
        hasKey: true,
        models: ["deepseek-v4-flash"],
        providerModels: [
          { provider: "opencode-go", model: "deepseek-v4-flash" },
          { provider: "opencode-go", model: "deepseek-v4-pro" },
          { provider: "llamacpp", model: "LLM/gemma.gguf" },
        ],
      },
    });
    // The selector BUTTON names the GATEWAY first, then the model it serves.
    const label = document.getElementById("model-btn-label") as HTMLElement;
    expect(label.querySelector(".mb-provider")?.textContent).toBe("opencode-go");
    expect(label.textContent).toBe("opencode-go · deepseek-v4-flash · - · out -");
    expect(tipTextOf(document.getElementById("model-btn") as HTMLButtonElement)).toContain(
      "opencode-go · deepseek-v4-flash",
    );

    (document.getElementById("model-btn") as HTMLButtonElement).click();
    const list = document.getElementById("model-list") as HTMLElement;
    const names = [...list.querySelectorAll(".mm-model")].map((m) => m.querySelector(".mm-model-name")?.textContent);
    expect(names).toEqual(["LLM/gemma.gguf", "deepseek-v4-flash", "deepseek-v4-pro"]);
    expect(list.querySelector(".mm-model.is-current")?.textContent).toContain("deepseek-v4-flash");

    const local = [...list.querySelectorAll<HTMLButtonElement>(".mm-model")].find((m) =>
      m.textContent?.includes("LLM/gemma.gguf"),
    )!;
    local.click();
    expect(posted).toContainEqual({ type: "setModel", model: "LLM/gemma.gguf", provider: "llamacpp" });
    expect((document.getElementById("model-modal") as HTMLElement).classList.contains("hidden")).toBe(true);
  });

  it("the button names the provider that WILL serve, not the one the last session used", async () => {
    // `activeProvider` is authoritative when the model exists there, but a model saved on another
    // gateway must name THAT gateway: the button is a promise about who answers the next message.
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai-compatible",
        activeProvider: "openrouter",
        model: "LLM/gemma.gguf",
        hasKey: true,
        providerModels: [
          { provider: "openrouter", model: "qwen/qwen3.8" },
          { provider: "llamacpp", model: "LLM/gemma.gguf", contextLength: 32768 },
        ],
      },
    });
    const label = document.getElementById("model-btn-label") as HTMLElement;
    expect(label.querySelector(".mb-provider")?.textContent).toBe("llamacpp");
    expect(label.textContent).toBe("llamacpp · LLM/gemma.gguf · 33k · out -");
  });

  it("a flat model list has no provider to name, so the label starts with the model", async () => {
    // The pre-`providerModels` hosts send one bare list: no provider, and above all no dangling
    // separator in front of the model name.
    await loadView();
    hostMessage({
      type: "config",
      config: { provider: "openai-compatible", model: "gpt-4o", hasKey: true, models: ["gpt-4o", "gpt-4o-mini"] },
    });
    const label = document.getElementById("model-btn-label") as HTMLElement;
    expect(label.querySelector(".mb-provider")).toBeNull();
    expect(label.textContent).toBe("gpt-4o · - · out -");
  });

  it("filters the model modal keeping the provider tree (only matches remain)", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai-compatible",
        activeProvider: "openrouter",
        model: "qwen/qwen3.8",
        hasKey: true,
        models: [],
        providerModels: [
          { provider: "openrouter", model: "deepseek/deepseek-v4" },
          { provider: "openrouter", model: "qwen/qwen3.8" },
          { provider: "llamacpp", model: "Qwen3.6-35B" },
          { provider: "openai", model: "gpt-4o" },
        ],
      },
    });
    (document.getElementById("model-btn") as HTMLButtonElement).click();
    const list = document.getElementById("model-list") as HTMLElement;
    expect(list.querySelectorAll(".mm-provider").length).toBe(3);

    const filter = document.getElementById("model-search") as HTMLInputElement;
    filter.value = "qwen";
    filter.dispatchEvent(new Event("input"));

    // Tree preserved: only providers WITH a match remain, and only the matching models.
    const headers = [...list.querySelectorAll(".mm-provider")].map((h) => h.firstChild?.textContent);
    expect(headers).toEqual(["llamacpp", "openrouter"]);
    const names = [...list.querySelectorAll(".mm-model")].map((m) => m.querySelector(".mm-model-name")?.textContent);
    expect(names).toEqual(["Qwen3.6-35B", "qwen/qwen3.8"]);

    // No match -> empty hint.
    filter.value = "zzz";
    filter.dispatchEvent(new Event("input"));
    expect(list.textContent).toContain("No model matches");
  });

  it("filtering by the PROVIDER name keeps ALL its models", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai-compatible",
        activeProvider: "openai",
        model: "gpt-4o",
        hasKey: true,
        models: [],
        providerModels: [
          { provider: "openai", model: "gpt-4o" },
          { provider: "openai", model: "gpt-4o-mini" },
          { provider: "openrouter", model: "qwen/qwen3.8" },
        ],
      },
    });
    (document.getElementById("model-btn") as HTMLButtonElement).click();
    const list = document.getElementById("model-list") as HTMLElement;
    const filter = document.getElementById("model-search") as HTMLInputElement;
    filter.value = "openai";
    filter.dispatchEvent(new Event("input"));

    const headers = [...list.querySelectorAll(".mm-provider")].map((h) => h.firstChild?.textContent);
    expect(headers).toEqual(["openai"]);
    const names = [...list.querySelectorAll(".mm-model")].map((m) => m.querySelector(".mm-model-name")?.textContent);
    expect(names).toEqual(["gpt-4o", "gpt-4o-mini"]);
  });

  it("navigates the model modal with the keyboard (ArrowDown/Up, Esc)", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        activeProvider: "openai",
        model: "m1",
        hasKey: true,
        models: [],
        providerModels: [
          { provider: "openai", model: "m1" },
          { provider: "openai", model: "m2" },
        ],
      },
    });
    (document.getElementById("model-btn") as HTMLButtonElement).click();
    const modal = document.getElementById("model-modal") as HTMLElement;
    const filter = document.getElementById("model-search") as HTMLInputElement;
    const list = document.getElementById("model-list") as HTMLElement;
    const rows = [...list.querySelectorAll<HTMLButtonElement>(".mm-model")];

    // ArrowDown from the filter focuses the first row.
    filter.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    expect(document.activeElement).toBe(rows[0]);
    // ArrowDown / ArrowUp move between rows; ArrowUp from the first returns to the filter.
    rows[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    expect(document.activeElement).toBe(rows[1]);
    rows[1].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    expect(document.activeElement).toBe(rows[0]);
    rows[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    expect(document.activeElement).toBe(filter);
    // Esc from a row closes the modal.
    filter.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    rows[0].dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(modal.classList.contains("hidden")).toBe(true);
  });

  it("shows the host-reported context window next to each model", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai-compatible",
        activeProvider: "openrouter",
        model: "openrouter/x",
        hasKey: true,
        models: [],
        providerModels: [
          { provider: "openrouter", model: "openrouter/x", contextLength: 128000, maxOutputTokens: 16384 },
          { provider: "openrouter", model: "openrouter/big", contextLength: 1000000, maxOutputTokens: 32000 },
          { provider: "openrouter", model: "openrouter/plain" },
        ],
      },
    });
    (document.getElementById("model-btn") as HTMLButtonElement).click();
    const list = document.getElementById("model-list") as HTMLElement;
    const row = (name: string) =>
      [...list.querySelectorAll<HTMLButtonElement>(".mm-model")].find(
        (m) => m.querySelector(".mm-model-name")?.textContent === name,
      )!;
    expect(row("openrouter/x").querySelector(".mm-ctx-value")?.textContent).toBe("128k");
    expect(row("openrouter/big").querySelector(".mm-ctx-value")?.textContent).toBe("1M");
    expect(row("openrouter/plain").querySelector(".mm-ctx-value")?.textContent).toBe("-");
    // Output tokens next to the context: NO labels, just the two right-aligned
    // values in their own shared columns.
    expect(row("openrouter/x").querySelector(".mm-out-label")?.textContent).toBe("out");
    expect(row("openrouter/x").querySelector(".mm-out-value")?.textContent).toBe("16k");
    expect(row("openrouter/big").querySelector(".mm-out-value")?.textContent).toBe("32k");
    expect(row("openrouter/plain").querySelector(".mm-out-value")?.textContent).toBe("-");
    // Only the "out" label is back; there is NO "ctx" label.
    expect(row("openrouter/x").querySelector(".mm-ctx-label")).toBeNull();
    // The check cell is ALWAYS present (empty when not current) so the value
    // columns line up across rows.
    expect(row("openrouter/plain").querySelector(".mm-check")).toBeTruthy();
  });

  it("orders provider groups alphabetically and merges failed providers into their sorted position", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai-compatible",
        activeProvider: "openrouter",
        model: "deepseek/deepseek-chat-v3",
        hasKey: true,
        models: [],
        providerModels: [
          // Deliberately NOT in alphabetical order in the payload.
          { provider: "openrouter", model: "deepseek/deepseek-chat-v3" },
          { provider: "llamacpp", model: "LLM/gemma.gguf" },
          { provider: "opencode-go", model: "deepseek-v4-flash" },
        ],
        // llamacpp failed its fetch: it must still sit BEFORE opencode-go /
        // openrouter (l < o) instead of being appended at the end.
        hostModelErrors: [{ provider: "llamacpp", error: "HTTP 500" }],
      },
    });
    (document.getElementById("model-btn") as HTMLButtonElement).click();
    const list = document.getElementById("model-list") as HTMLElement;
    const labels = [...list.querySelectorAll(".mm-provider")].map((h) => h.firstChild?.textContent);
    expect(labels).toEqual(["llamacpp", "opencode-go", "openrouter"]);
  });

  it("marks a failed provider red with the error message inside its group", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai-compatible",
        activeProvider: "llamacpp",
        model: "",
        hasKey: true,
        models: [],
        providerModels: [{ provider: "opencode-go", model: "deepseek-v4-flash" }],
        hostModelErrors: [{ provider: "llamacpp", error: "GET /v1/models → HTTP 500" }],
      },
    });
    (document.getElementById("model-btn") as HTMLButtonElement).click();
    const list = document.getElementById("model-list") as HTMLElement;
    const headers = [...list.querySelectorAll(".mm-provider")].map((h) => h.firstChild?.textContent);
    expect(headers).toContain("llamacpp");
    const err = list.querySelector(".mm-error") as HTMLElement;
    expect(err).toBeTruthy();
    expect(err.textContent).toContain("HTTP 500");
    expect(err.textContent).toContain("host unreachable");
  });

  it("refreshes the provider list when the model modal is opened", async () => {
    await loadView();
    posted.length = 0;
    (document.getElementById("model-btn") as HTMLButtonElement).click();
    expect(posted).toContainEqual({ type: "getConfig" });
  });

  it("masks the API key and reveals it ONLY while the eye is held", async () => {
    await loadView();
    const key = document.getElementById("pe-apikey") as HTMLInputElement;
    const eye = document.getElementById("pe-apikey-reveal") as HTMLButtonElement;
    expect(key.type).toBe("password");

    eye.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(key.type).toBe("text");
    eye.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    expect(key.type).toBe("password");

    // Leaving the button while held also re-masks.
    eye.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    eye.dispatchEvent(new MouseEvent("mouseleave", { bubbles: true }));
    expect(key.type).toBe("password");
  });

  it("reveals the API key on TOUCH and re-masks on release / window blur", async () => {
    await loadView();
    const key = document.getElementById("pe-apikey") as HTMLInputElement;
    const eye = document.getElementById("pe-apikey-reveal") as HTMLButtonElement;

    eye.dispatchEvent(new Event("touchstart", { cancelable: true, bubbles: true }));
    expect(key.type).toBe("text");
    eye.dispatchEvent(new Event("touchend", { bubbles: true }));
    expect(key.type).toBe("password");

    // Losing the window focus while held re-masks too.
    eye.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(key.type).toBe("text");
    window.dispatchEvent(new Event("blur"));
    expect(key.type).toBe("password");
  });

  it("re-masks the API key when another provider is selected", async () => {
    await loadView();
    hostMessage({
      type: "providersEditor",
      data: { activeProvider: "a", providers: { a: { apiKey: "sk-a" }, b: { apiKey: "sk-b" } } },
    });
    const key = document.getElementById("pe-apikey") as HTMLInputElement;
    const eye = document.getElementById("pe-apikey-reveal") as HTMLButtonElement;
    eye.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(key.type).toBe("text");

    const sel = document.getElementById("provider-select") as HTMLSelectElement;
    sel.value = "b";
    sel.dispatchEvent(new Event("change"));
    expect(key.type).toBe("password");
  });

  it("gear button opens the providers editor and save posts normalized providers", async () => {
    await loadView();
    const gear = document.getElementById("gear-btn") as HTMLButtonElement;
    gear.click();
    expect(posted).toContainEqual({ type: "getProvidersEditor" });

    hostMessage({
      type: "providersEditor",
      data: {
        activeProvider: "llamacpp",
        providers: {
          llamacpp: { baseUrl: "http://localhost:8090/v1", apiKey: "local", thinking: "bool" },
          openrouter: { baseUrl: "https://openrouter.ai/api/v1", apiKey: "sk-or", thinking: "effort" },
        },
      },
    });
    const providersModal = document.getElementById("providers-modal") as HTMLDivElement;
    expect(providersModal.classList.contains("hidden")).toBe(false);
    const select = document.getElementById("provider-select") as HTMLSelectElement;
    expect(select.options.length).toBe(2);
    expect(select.options[0].textContent).toContain("llamacpp");

    // Edit the first provider (llamacpp): shorten baseUrl, expect normalization.
    const baseUrlInput = document.getElementById("pe-baseurl") as HTMLInputElement;
    baseUrlInput.value = "localhost:8090";
    const nameInput = document.getElementById("pe-name") as HTMLInputElement;
    nameInput.value = "llamacpp";
    const save = document.getElementById("providers-save") as HTMLButtonElement;
    save.click();
    const saveMsg = posted.find((m) => (m as { type?: string }).type === "saveProviders") as Record<string, unknown>;
    expect(saveMsg).toBeTruthy();
    // Every provider is active: the editor must NOT send an activeProvider.
    expect((saveMsg.data as { activeProvider?: string }).activeProvider).toBeUndefined();
    const data = (saveMsg.data as { providers: Record<string, { baseUrl?: string }> }).providers;
    expect(data.llamacpp!.baseUrl).toBe("http://localhost:8090/v1");
    expect(data.openrouter!.baseUrl).toBe("https://openrouter.ai/api/v1");
  });

  it("switching provider KEEPS the edit as a draft instead of throwing it away", async () => {
    // The form is a draft: moving the selection used to load the other entry straight over the
    // edit, with no warning and nothing to undo. Now the edit is committed into the DRAFT first,
    // so it is still there when you come back — and NOTHING is written until Save.
    await loadView();
    hostMessage({
      type: "providersEditor",
      data: { providers: { a: { baseUrl: "http://a/v1" }, b: { baseUrl: "http://b/v1" } } },
    });
    const baseUrl = document.getElementById("pe-baseurl") as HTMLInputElement;
    const sel = document.getElementById("provider-select") as HTMLSelectElement;
    posted.length = 0;

    baseUrl.value = "typed.example:9000"; // edit "a"
    sel.value = "b"; // …then look at "b"
    sel.dispatchEvent(new Event("change"));
    expect(baseUrl.value).toBe("http://b/v1");

    sel.value = "a"; // …and come back
    sel.dispatchEvent(new Event("change"));
    expect(baseUrl.value).toBe("http://typed.example:9000/v1");
    expect(posted.filter((m) => (m as { type?: string }).type === "saveProviders")).toEqual([]);

    (document.getElementById("providers-save") as HTMLButtonElement).click();
    const sent = posted.find((m) => (m as { type?: string }).type === "saveProviders") as {
      data: { providers: Record<string, { baseUrl?: string }> };
    };
    expect(sent.data.providers.a!.baseUrl).toBe("http://typed.example:9000/v1");
  });

  it("a pending RENAME survives a selection change and lands in the draft", async () => {
    // Renaming is part of the draft too: switching to another provider used to leave the renamed
    // entry behind (the name in the form was simply dropped).
    await loadView();
    hostMessage({
      type: "providersEditor",
      data: { providers: { a: { baseUrl: "http://a/v1" }, b: { baseUrl: "http://b/v1" } } },
    });
    const name = document.getElementById("pe-name") as HTMLInputElement;
    const sel = document.getElementById("provider-select") as HTMLSelectElement;
    name.value = "renamed";
    sel.value = "b";
    sel.dispatchEvent(new Event("change"));
    // The list is rebuilt with the new name and the entry kept its value.
    expect(Array.from(sel.options).map((o) => o.value)).toEqual(["b", "renamed"]);
    sel.value = "renamed";
    sel.dispatchEvent(new Event("change"));
    expect((document.getElementById("pe-baseurl") as HTMLInputElement).value).toBe("http://a/v1");
    // Nothing reached the host yet.
    expect(posted.filter((m) => (m as { type?: string }).type === "saveProviders")).toEqual([]);
  });

  it("the providers Save button comes back by itself if the host never answers", async () => {
    await loadView();
    hostMessage({ type: "providersEditor", data: { providers: { a: { baseUrl: "http://a/v1" } } } });
    const save = document.getElementById("providers-save") as HTMLButtonElement;
    vi.useFakeTimers();
    try {
      save.click();
      expect(save.disabled).toBe(true);
      vi.advanceTimersByTime(8000);
      expect(save.disabled).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("test connection posts testProvider and renders the result", async () => {
    await loadView();
    hostMessage({
      type: "providersEditor",
      data: { activeProvider: "llamacpp", providers: { llamacpp: { baseUrl: "http://localhost:8090/v1" } } },
    });
    posted.length = 0;
    const test = document.getElementById("provider-test") as HTMLButtonElement;
    test.click();
    expect(posted).toContainEqual({
      type: "testProvider",
      data: { baseUrl: "http://localhost:8090/v1", apiKey: undefined },
    });

    hostMessage({ type: "providersTested", ok: true, models: ["LLM/qwen.gguf"] });
    const result = document.getElementById("provider-test-result") as HTMLDivElement;
    expect(result.classList.contains("hidden")).toBe(false);
    expect(result.textContent).toContain("Connection OK");
    expect(result.textContent).toContain("LLM/qwen.gguf");

    hostMessage({ type: "providersTested", ok: false, error: "HTTP 500" });
    expect(result.textContent).toContain("HTTP 500");
    expect(result.className).toContain("err");
  });

  it("Parallel card: the cap slider renders and posts setMaxParallelSubAgents", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: { provider: "openai", model: "gpt-4o", hasKey: true, contextWindow: 128000, maxParallelSubAgents: 6 },
    });
    const range = document.getElementById("par-range") as HTMLInputElement;
    const label = document.getElementById("par-value") as HTMLInputElement;
    expect(range.value).toBe("6");
    expect(range.min).toBe("1"); // the most restrictive cap is the FIRST stop, not "no limit"
    expect(range.max).toBe("100"); // the last stop is the sentinel for "no cap", not a cap of 100
    expect(range.getAttribute("aria-valuetext")).toBe("6 sub-agents");
    expect(label.value).toBe("6");
    expect(range.disabled).toBe(false);

    posted.length = 0;
    range.value = "7";
    range.dispatchEvent(new Event("input"));
    expect(label.value).toBe("7"); // live mirror
    range.dispatchEvent(new Event("change"));
    const msg = posted.at(-1) as { type: string; value: number };
    expect(msg.type).toBe("setMaxParallelSubAgents");
    expect(msg.value).toBe(7);
  });

  it("Parallel card: the LAST stop means NO cap, and shows it as a blank box", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: { provider: "openai", model: "gpt-4o", hasKey: true, contextWindow: 128000, maxParallelSubAgents: 4 },
    });
    const range = document.getElementById("par-range") as HTMLInputElement;
    const label = document.getElementById("par-value") as HTMLInputElement;
    posted.length = 0;
    // The sentinel is a POSITION, not a cap: dragging one stop past 100 says "no limit" instead of
    // sitting at the restrictive end of the track, next to a cap of 1.
    range.value = "100";
    range.dispatchEvent(new Event("input"));
    expect(label.value).toBe("");
    expect(label.placeholder).toBe("∞");
    expect(range.value).toBe("100"); // the thumb stays on the sentinel
    expect(range.getAttribute("aria-valuetext")).toBe("No limit"); // never "101 sub-agents"
    range.dispatchEvent(new Event("change"));
    const msg = posted.find((m) => (m as { type?: string }).type === "setMaxParallelSubAgents") as { value: number };
    expect(msg.value).toBe(0);
  });

  it("Parallel card: a config with NO cap set shows 4, the cap the agent will really use", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: { provider: "openai", model: "gpt-4o", hasKey: true, contextWindow: 128000 },
    });
    const range = document.getElementById("par-range") as HTMLInputElement;
    const box = document.getElementById("par-value") as HTMLInputElement;
    // Absent is not "no limit": the scheduler falls back to 4, so a blank box here used to
    // promise the opposite of what would happen.
    expect(box.value).toBe("4");
    expect(range.value).toBe("4");
  });

  it("Parallel card: an EXPLICIT 0 still reads Off — absent and unlimited are different", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: { provider: "openai", model: "gpt-4o", hasKey: true, contextWindow: 128000, maxParallelSubAgents: 0 },
    });
    const box = document.getElementById("par-value") as HTMLInputElement;
    const range = document.getElementById("par-range") as HTMLInputElement;
    expect(box.value).toBe("");
    expect(box.placeholder).toBe("∞");
    expect(range.value).toBe("100"); // the state has ONE visible home on the track: the sentinel
    expect(range.getAttribute("aria-valuetext")).toBe("No limit");
  });
});

describe("view webview client — the editors: a new provider, a rename, an export, a delete", () => {
  it("MCP editor: + New adds a server that is then saved", async () => {
    await loadView();
    hostMessage({ type: "mcpServers", data: { servers: {}, statuses: [] }, open: true });
    (document.getElementById("mcp-add") as HTMLButtonElement).click();
    expect((document.getElementById("mcp-name") as HTMLInputElement).value).toBe("server");
    (document.getElementById("mcp-name") as HTMLInputElement).value = "mine";
    posted.length = 0;
    (document.getElementById("mcp-save") as HTMLButtonElement).click();
    const saved = posted.find((m) => (m as { type?: string }).type === "saveMcpServers") as any;
    expect(saved.servers.mine.command).toBe("npx");
  });

  it("adds a new provider with + New and keeps a complete URL untouched", async () => {
    await loadView();
    hostMessage({
      type: "providersEditor",
      data: { providers: { openrouter: { baseUrl: "https://openrouter.ai/api/v1" } } },
    });
    const add = document.getElementById("provider-add") as HTMLButtonElement;
    add.click();
    const select = document.getElementById("provider-select") as HTMLSelectElement;
    expect(select.options.length).toBe(2);
    const nameInput = document.getElementById("pe-name") as HTMLInputElement;
    expect(nameInput.value).toBe("new-provider");

    // Complete URL: normalization leaves it as-is.
    const baseUrlInput = document.getElementById("pe-baseurl") as HTMLInputElement;
    baseUrlInput.value = "https://openrouter.ai/api/v1";
    posted.length = 0;
    const save = document.getElementById("providers-save") as HTMLButtonElement;
    save.click();
    const saveMsg = posted.find((m) => (m as { type?: string }).type === "saveProviders") as Record<string, unknown>;
    const data = (saveMsg.data as { providers: Record<string, { baseUrl?: string }> }).providers;
    expect(data["new-provider"]!.baseUrl).toBe("https://openrouter.ai/api/v1");
  });

  it("renames a provider on save and maps thinking unspecified to undefined", async () => {
    await loadView();
    hostMessage({
      type: "providersEditor",
      data: { providers: { llamacpp: { baseUrl: "http://localhost:8090/v1", thinking: "bool" } } },
    });
    const nameInput = document.getElementById("pe-name") as HTMLInputElement;
    nameInput.value = "llamacpp-2";
    const thinking = document.getElementById("pe-thinking") as HTMLSelectElement;
    thinking.value = "unspecified";
    posted.length = 0;
    const save = document.getElementById("providers-save") as HTMLButtonElement;
    save.click();
    const saveMsg = posted.find((m) => (m as { type?: string }).type === "saveProviders") as Record<string, unknown>;
    const data = (saveMsg.data as { providers: Record<string, { thinking?: string }> }).providers;
    expect(data["llamacpp-2"]).toBeTruthy();
    expect(data.llamacpp).toBeUndefined();
    expect(data["llamacpp-2"]!.thinking).toBeUndefined(); // "unspecified" → omitted
  });

  it("posts exportProviders / importProviders from the editor and shows the result", async () => {
    await loadView();
    posted.length = 0;
    (document.getElementById("providers-export") as HTMLButtonElement).click();
    expect(posted).toContainEqual({ type: "exportProviders" });
    (document.getElementById("providers-import") as HTMLButtonElement).click();
    expect(posted).toContainEqual({ type: "importProviders" });

    hostMessage({ type: "providersExported", ok: true, path: "/tmp/p.json" });
    expect(document.getElementById("providers-io-result")?.textContent).toContain("Exported");
    hostMessage({ type: "providersImported", ok: false, error: "bad file" });
    expect(document.getElementById("providers-io-result")?.textContent).toContain("Import failed");
  });

  it("carries unmanaged provider keys through save and rename (lossless)", async () => {
    await loadView();
    hostMessage({
      type: "providersEditor",
      data: {
        providers: {
          custom: {
            baseUrl: "http://x/v1",
            thinking: "bool",
            thinkingLevel: "high",
            extra: { models: [{ id: "m1" }], customAnything: 7 },
          },
        },
      },
    });
    (document.getElementById("pe-name") as HTMLInputElement).value = "renamed";
    posted.length = 0;
    (document.getElementById("providers-save") as HTMLButtonElement).click();
    const saveMsg = posted.find((m) => (m as { type?: string }).type === "saveProviders") as Record<string, unknown>;
    const data = (
      saveMsg.data as {
        providers: Record<string, { extra?: unknown; thinkingLevel?: string }>;
      }
    ).providers;
    expect(data.custom).toBeUndefined();
    expect(data.renamed).toBeTruthy();
    expect(data.renamed.extra).toEqual({ models: [{ id: "m1" }], customAnything: 7 });
    expect(data.renamed.thinkingLevel).toBe("high");
  });

  it("renaming the ACTIVE provider sends the NEW name, so the file cannot keep the old one", async () => {
    // Reported from real use: the dropdown realigned, then the first turn dialed the FIRST
    // provider in the file (`ECONNREFUSED 127.0.0.1:8090`) because the config kept naming the
    // provider by a key that no longer existed.
    await loadView();
    hostMessage({
      type: "providersEditor",
      data: {
        activeProvider: "or",
        providers: { local: { baseUrl: "http://127.0.0.1:8090/v1" }, or: { baseUrl: "https://openrouter.ai/api/v1" } },
      },
    });
    const select = document.getElementById("provider-select") as HTMLSelectElement;
    select.value = "or";
    select.dispatchEvent(new Event("change"));
    (document.getElementById("pe-name") as HTMLInputElement).value = "OPENROUTER";
    posted.length = 0;
    (document.getElementById("providers-save") as HTMLButtonElement).click();

    const sent = posted.find((m) => (m as { type?: string }).type === "saveProviders") as {
      data: { activeProvider?: string; providers: Record<string, unknown> };
    };
    expect(Object.keys(sent.data.providers)).toEqual(["local", "OPENROUTER"]);
    expect(sent.data.activeProvider).toBe("OPENROUTER");
  });

  it("renaming a provider that is NOT active says nothing about the active one", async () => {
    // The editor does not own that choice — it only repairs it when a rename breaks it.
    await loadView();
    hostMessage({
      type: "providersEditor",
      data: {
        activeProvider: "local",
        providers: { local: { baseUrl: "http://127.0.0.1:8090/v1" }, or: { baseUrl: "https://openrouter.ai/api/v1" } },
      },
    });
    const select = document.getElementById("provider-select") as HTMLSelectElement;
    select.value = "or";
    select.dispatchEvent(new Event("change"));
    (document.getElementById("pe-name") as HTMLInputElement).value = "openrouter";
    posted.length = 0;
    (document.getElementById("providers-save") as HTMLButtonElement).click();

    const sent = posted.find((m) => (m as { type?: string }).type === "saveProviders") as {
      data: { activeProvider?: string };
    };
    expect(sent.data.activeProvider).toBeUndefined();
  });

  it("deleting the ACTIVE provider hands over a surviving name", async () => {
    await loadView();
    hostMessage({
      type: "providersEditor",
      data: { activeProvider: "a", providers: { a: { baseUrl: "http://a/v1" }, b: { baseUrl: "http://b/v1" } } },
    });
    const del = document.getElementById("provider-delete") as HTMLButtonElement;
    del.click();
    del.click();
    posted.length = 0;
    (document.getElementById("providers-save") as HTMLButtonElement).click();

    const sent = posted.find((m) => (m as { type?: string }).type === "saveProviders") as {
      data: { activeProvider?: string; providers: Record<string, unknown> };
    };
    expect(Object.keys(sent.data.providers)).toEqual(["b"]);
    expect(sent.data.activeProvider).toBe("b");
  });

  it("deletes a provider after the two-step confirmation", async () => {
    await loadView();
    hostMessage({
      type: "providersEditor",
      data: { providers: { a: { baseUrl: "http://a/v1" }, b: { baseUrl: "http://b/v1" } } },
    });
    const select = document.getElementById("provider-select") as HTMLSelectElement;
    const del = document.getElementById("provider-delete") as HTMLButtonElement;
    // First click arms the delete; second click actually removes it.
    del.click();
    expect(del.textContent).toBe("Really delete?");
    del.click();
    expect(select.options.length).toBe(1);
    const nameInput = document.getElementById("pe-name") as HTMLInputElement;
    expect(nameInput.value).toBe("b"); // selection moved to the remaining one

    posted.length = 0;
    const save = document.getElementById("providers-save") as HTMLButtonElement;
    save.click();
    const saveMsg = posted.find((m) => (m as { type?: string }).type === "saveProviders") as Record<string, unknown>;
    const data = (saveMsg.data as { providers: Record<string, unknown> }).providers;
    expect(data.a).toBeUndefined();
    expect(data.b).toBeTruthy();
  });

  it("keeps the modal open and reports an error when saving fails", async () => {
    await loadView();
    hostMessage({
      type: "providersEditor",
      data: { providers: { a: { baseUrl: "http://a/v1" } } },
    });
    const providersModal = document.getElementById("providers-modal") as HTMLDivElement;
    const save = document.getElementById("providers-save") as HTMLButtonElement;
    save.click();
    hostMessage({ type: "providersSaved", ok: false });
    expect(providersModal.classList.contains("hidden")).toBe(false);
    const result = document.getElementById("provider-test-result") as HTMLDivElement;
    expect(result.textContent).toContain("Could not write the config file");
    expect(result.className).toContain("err");
  });

  it("closes the providers editor on Cancel and on Escape", async () => {
    await loadView();
    hostMessage({
      type: "providersEditor",
      data: { providers: { a: { baseUrl: "http://a/v1" } } },
    });
    const providersModal = document.getElementById("providers-modal") as HTMLDivElement;
    const cancel = document.getElementById("providers-cancel") as HTMLButtonElement;
    cancel.click();
    expect(providersModal.classList.contains("hidden")).toBe(true);

    hostMessage({
      type: "providersEditor",
      data: { providers: { a: { baseUrl: "http://a/v1" } } },
    });
    expect(providersModal.classList.contains("hidden")).toBe(false);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(providersModal.classList.contains("hidden")).toBe(true);
  });

  it("fresh install (no providers): shows placeholder, disables actions, + New enables saving", async () => {
    await loadView();
    // Host has NO config file yet: empty provider map.
    hostMessage({ type: "providersEditor", data: { providers: {} } });
    const providersModal = document.getElementById("providers-modal") as HTMLDivElement;
    expect(providersModal.classList.contains("hidden")).toBe(false);
    const select = document.getElementById("provider-select") as HTMLSelectElement;
    expect(select.options.length).toBe(1);
    expect(select.options[0].textContent).toContain("No providers yet");

    const save = document.getElementById("providers-save") as HTMLButtonElement;
    const test = document.getElementById("provider-test") as HTMLButtonElement;
    const del = document.getElementById("provider-delete") as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(test.disabled).toBe(true);
    expect(del.disabled).toBe(true);

    // + New creates the first provider and enables editing/saving.
    const add = document.getElementById("provider-add") as HTMLButtonElement;
    add.click();
    expect(select.options.length).toBe(1);
    expect(select.options[0].value).toBe("new-provider");
    const nameInput = document.getElementById("pe-name") as HTMLInputElement;
    nameInput.value = "llamacpp";
    const baseUrlInput = document.getElementById("pe-baseurl") as HTMLInputElement;
    baseUrlInput.value = "http://localhost:8090/v1";
    expect(save.disabled).toBe(false);
    posted.length = 0;
    save.click();
    const saveMsg = posted.find((m) => (m as { type?: string }).type === "saveProviders") as Record<string, unknown>;
    const data = (saveMsg.data as { providers: Record<string, { baseUrl?: string }> }).providers;
    expect(data.llamacpp!.baseUrl).toBe("http://localhost:8090/v1");
  });

  it("shows a placeholder and selects nothing when the active session has no model", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai-compatible",
        model: "", // new session: no model chosen yet
        hasKey: true,
        models: [],
        providerModels: [
          { provider: "opencode-go", model: "deepseek-v4-flash" },
          { provider: "openrouter", model: "deepseek/deepseek-chat-v3" },
        ],
      },
    });
    const label = document.getElementById("model-btn-label") as HTMLElement;
    const btn = document.getElementById("model-btn") as HTMLButtonElement;
    expect(label.textContent).toBe("Select a model");
    expect(btn.classList.contains("placeholder")).toBe(true);
  });
});

describe("slider maxima follow the model's detected limits", () => {
  it("sets the slider MAX (and value) to the detected limits (so you can only decrease)", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "m",
        hasKey: true,
        models: [],
        providerModels: [],
        contextWindow: 128000,
        maxContextWindow: 128000,
        outputTokens: 16384,
        maxOutputTokens: 16384,
      },
    });
    const ctx = document.getElementById("ctx-range") as HTMLInputElement;
    const out = document.getElementById("out-range") as HTMLInputElement;
    expect(ctx.max).toBe("128000");
    expect(ctx.value).toBe("128000");
    expect(out.max).toBe("16384");
    expect(out.value).toBe("16384");
  });

  it("falls back to the GLOBAL maxima when the model is unknown", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "m",
        hasKey: true,
        models: [],
        providerModels: [],
        contextWindow: 128000,
        maxContextWindow: 2000000,
        outputTokens: 16384,
        maxOutputTokens: 262144,
      },
    });
    expect((document.getElementById("ctx-range") as HTMLInputElement).max).toBe("2000000");
    expect((document.getElementById("out-range") as HTMLInputElement).max).toBe("262144");
  });
});
describe("slider step makes the exact model maximum reachable", () => {
  const cfg = (o: Record<string, unknown>) => ({
    type: "config",
    config: { provider: "openai", model: "m", hasKey: true, models: [], providerModels: [], ...o },
  });

  it("drops the step to 1 when the nominal step does NOT divide the range (out 7963, ctx 131072)", async () => {
    await loadView();
    hostMessage(cfg({ contextWindow: 131072, maxContextWindow: 131072, outputTokens: 7963, maxOutputTokens: 7963 }));
    const ctx = document.getElementById("ctx-range") as HTMLInputElement;
    const out = document.getElementById("out-range") as HTMLInputElement;
    expect(ctx.max).toBe("131072");
    expect(ctx.step).toBe("1"); // 131072 - 1000 = 130072, not a multiple of 1000
    expect(ctx.value).toBe("131072");
    expect(out.max).toBe("7963");
    expect(out.step).toBe("1"); // 7963 - 8 = 7955, not a multiple of 8
    expect(out.value).toBe("7963");
  });

  it("keeps the nominal step when it divides the range", async () => {
    await loadView();
    hostMessage(cfg({ contextWindow: 128000, maxContextWindow: 128000, outputTokens: 16384, maxOutputTokens: 16384 }));
    expect((document.getElementById("ctx-range") as HTMLInputElement).step).toBe("1000");
    expect((document.getElementById("out-range") as HTMLInputElement).step).toBe("8");
  });
});
describe("control range labels + sampler scale", () => {
  const cfg = (o: Record<string, unknown>) => ({
    type: "config",
    config: { provider: "openai", model: "m", hasKey: true, models: [], providerModels: [], ...o },
  });

  it("adapts the sampler scale to the selected control and shows its (min → max)", async () => {
    await loadView();
    hostMessage(
      cfg({
        sampler: "temperature",
        temperature: 0.7,
        contextWindow: 128000,
        maxContextWindow: 128000,
        outputTokens: 16384,
        maxOutputTokens: 16384,
      }),
    );
    const samp = document.getElementById("samp-range") as HTMLInputElement;
    expect(samp.max).toBe("2");
    expect(samp.value).toBe("0.7");
    expect((document.getElementById("samp-range-label") as HTMLElement).textContent).toBe("(0.0 → 2.0)");

    // Switching to Top-P re-adapts the scale to the WHOLE track (0.0–1.0).
    hostMessage(
      cfg({
        sampler: "topP",
        topP: 0.9,
        contextWindow: 128000,
        maxContextWindow: 128000,
        outputTokens: 16384,
        maxOutputTokens: 16384,
      }),
    );
    expect(samp.max).toBe("1");
    expect(samp.value).toBe("0.9");
    expect((document.getElementById("samp-range-label") as HTMLElement).textContent).toBe("(0.0 → 1.0)");
  });

  it("shows (min → max) for the context and output controls (model max included)", async () => {
    await loadView();
    hostMessage(cfg({ contextWindow: 131072, maxContextWindow: 131072, outputTokens: 7963, maxOutputTokens: 7963 }));
    expect((document.getElementById("ctx-range-label") as HTMLElement).textContent).toBe("(1k → 131k)");
    expect((document.getElementById("out-range-label") as HTMLElement).textContent).toBe("(8 → 8k)");
  });
});
describe("model selector button shows the limits", () => {
  const cfg = (pm: Record<string, unknown>) => ({
    type: "config",
    config: { provider: "openai", activeProvider: "p", model: "m1", hasKey: true, models: [], providerModels: [pm] },
  });

  it("shows the detected context + output next to the model", async () => {
    await loadView();
    hostMessage(cfg({ provider: "p", model: "m1", contextLength: 128000, maxOutputTokens: 16384 }));
    expect((document.getElementById("model-btn-label") as HTMLElement).textContent).toBe("p · m1 · 128k · out 16k");
  });

  it("shows '-' for an unrecognized model (unknown limits)", async () => {
    await loadView();
    hostMessage(cfg({ provider: "p", model: "m1" }));
    expect((document.getElementById("model-btn-label") as HTMLElement).textContent).toBe("p · m1 · - · out -");
  });
});
describe("models.dev unreachable warning", () => {
  const cfg = (extra: Record<string, unknown>) => ({
    type: "config",
    config: {
      provider: "openai",
      model: "m",
      hasKey: true,
      models: [],
      providerModels: [{ provider: "p", model: "m" }],
      ...extra,
    },
  });

  it("shows the ⚠ badge and the modal warning row when modelsDevError is set", async () => {
    await loadView();
    hostMessage(cfg({ modelsDevError: true }));
    expect((document.getElementById("model-warn") as HTMLElement).classList.contains("hidden")).toBe(false);
    (document.getElementById("model-btn") as HTMLButtonElement).click();
    expect((document.getElementById("mm-modelsdev-warn") as HTMLElement).classList.contains("hidden")).toBe(false);
  });

  it("hides BOTH when the fallback is fine (no noise)", async () => {
    await loadView();
    hostMessage(cfg({}));
    expect((document.getElementById("model-warn") as HTMLElement).classList.contains("hidden")).toBe(true);
    (document.getElementById("model-btn") as HTMLButtonElement).click();
    expect((document.getElementById("mm-modelsdev-warn") as HTMLElement).classList.contains("hidden")).toBe(true);
  });
});
