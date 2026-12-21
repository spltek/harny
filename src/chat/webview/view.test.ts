// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from "vitest";
import { vi } from "vitest";
import { posted, setupDom, loadView, hostMessage, setupFixture } from "../../../tests/helpers/view-harness.test-utils";
import { tipTextOf } from "./tips";

// ONE fixture for the whole panel: every test starts from the same clean DOM, empty outbox and
// fresh module (see setupFixture in the harness).
beforeEach(() => {
  setupFixture();
});

describe("view webview client — boot, control stack, mode and policy", () => {
  it("says 'ready' once the script has run, so the host knows its posts can land", async () => {
    // The host cannot infer this from `webview.html = …`: that only STARTS loading a document,
    // and anything posted before this line is DROPPED. Without this message the host has to
    // guess, and when it guesses wrong the page comes up with an empty transcript (see the
    // `resumeSession` regression in chat-view.test.ts).
    await loadView();
    const hellos = posted.filter((m: any) => m?.type === "ready");
    expect(hellos).toEqual([{ type: "ready" }]);
  });

  it("keeps failed providers visible in the model modal, and falls back to 'pick one' when the saved model is gone", async () => {
    await loadView();
    const btn = document.getElementById("model-btn") as HTMLButtonElement;
    const label = document.getElementById("model-btn-label") as HTMLElement;

    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "old-model",
        hasKey: true,
        hostModelErrors: [{ provider: "llamacpp", error: "HTTP 500" }],
        models: [],
        providerModels: [{ provider: "openai", model: "gpt-4o" }],
        contextWindow: 128000,
      },
    });
    // The saved model is gone: the button shows the placeholder.
    expect(label.textContent).toBe("Select a model");
    expect(btn.classList.contains("placeholder")).toBe(true);

    // Open the modal: the failed provider appears with its error.
    btn.click();
    const list = document.getElementById("model-list") as HTMLElement;
    expect(list.textContent).toContain("llamacpp");
    expect(list.textContent).toContain("HTTP 500");

    // Models available and reachable: the button shows the real model.
    hostMessage({
      type: "config",
      config: {
        provider: "openai-compatible",
        model: "qwen.gguf",
        hasKey: true,
        models: [],
        providerModels: [{ provider: "llamacpp", model: "qwen.gguf" }],
        contextWindow: 128000,
      },
    });
    expect(label.textContent).toContain("qwen.gguf");
    expect(btn.classList.contains("placeholder")).toBe(false);
  });

  it("collapses and expands the control stack via the toggle (collapsed by default)", async () => {
    await loadView();
    const strip = document.getElementById("ctl-toggle") as HTMLDivElement;
    // Default: the control stack starts COLLAPSED.
    expect(document.body.classList.contains("controls-collapsed")).toBe(true);
    expect(strip.getAttribute("aria-expanded")).toBe("false");

    strip.click();
    expect(document.body.classList.contains("controls-collapsed")).toBe(false);
    expect(strip.getAttribute("aria-expanded")).toBe("true");

    strip.click();
    expect(document.body.classList.contains("controls-collapsed")).toBe(true);
    expect(strip.getAttribute("aria-expanded")).toBe("false");
  });

  it("defaults to Analyze and switches Analyze / Agent / Multi Agent via the dropdown", async () => {
    await loadView();
    const btn = document.getElementById("mode-btn") as HTMLButtonElement;
    const label = document.getElementById("mode-btn-label") as HTMLSpanElement;
    const menu = document.getElementById("mode-menu") as HTMLDivElement;
    const analyze = document.querySelector('.mode-item[data-mode="analyze"]') as HTMLButtonElement;
    const agent = document.querySelector('.mode-item[data-mode="agent"]') as HTMLButtonElement;
    // Default: Analyze shown, dropdown closed, no accent.
    expect(label.textContent).toBe("Analyze");
    expect(btn.classList.contains("is-agent")).toBe(false);
    expect(menu.classList.contains("hidden")).toBe(true);
    expect(analyze.getAttribute("aria-selected")).toBe("true");

    // Pick Agent (violet).
    btn.click();
    agent.click();
    expect(posted).toContainEqual({ type: "setMode", mode: "agent" });
    expect(label.textContent).toBe("Build");
    expect(btn.classList.contains("is-agent")).toBe(true);
    expect(agent.getAttribute("aria-selected")).toBe("true");
    expect(menu.classList.contains("hidden")).toBe(true);

    // Back to Analyze.
    btn.click();
    analyze.click();
    expect(posted).toContainEqual({ type: "setMode", mode: "analyze" });
    expect(label.textContent).toBe("Analyze");
    expect(btn.classList.contains("is-agent")).toBe(false);
  });

  it("closes the mode dropdown on outside click", async () => {
    await loadView();
    const btn = document.getElementById("mode-btn") as HTMLButtonElement;
    const menu = document.getElementById("mode-menu") as HTMLDivElement;
    btn.click();
    expect(menu.classList.contains("hidden")).toBe(false);
    document.body.click(); // click outside #mode-select
    expect(menu.classList.contains("hidden")).toBe(true);
    expect(btn.getAttribute("aria-expanded")).toBe("false");
  });

  it("follows the host's per-session mode pushed in the config", async () => {
    await loadView();
    const label = document.getElementById("mode-btn-label") as HTMLSpanElement;
    const btn = document.getElementById("mode-btn") as HTMLButtonElement;
    const agent = document.querySelector('.mode-item[data-mode="agent"]') as HTMLButtonElement;
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        models: [],
        providerModels: [],
        contextWindow: 128000,
      },
    });
    expect(label.textContent).toBe("Analyze");

    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        mode: "agent",
        models: [],
        providerModels: [],
        contextWindow: 128000,
      },
    });
    expect(label.textContent).toBe("Build");
    expect(btn.classList.contains("is-agent")).toBe(true);
    expect(agent.classList.contains("is-active")).toBe(true);
  });

  it("Restricted Mode (untrusted folder): Build is DISABLED and Analyze is shown, whatever the host sends", async () => {
    // The host already resolves the mode (ChatViewProvider.effectiveMode) and sends the effective
    // one; this is the second half of the same promise — the panel must not OFFER a choice the
    // host will refuse, and must not paint "Build" over a read-only run if a stale "agent" ever
    // arrives (a push from another window, a reload mid-grant).
    await loadView();
    const label = document.getElementById("mode-btn-label") as HTMLSpanElement;
    const btn = document.getElementById("mode-btn") as HTMLButtonElement;
    const agent = document.querySelector('.mode-item[data-mode="agent"]') as HTMLButtonElement;
    const analyze = document.querySelector('.mode-item[data-mode="analyze"]') as HTMLButtonElement;

    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        mode: "agent", // what the user asked for before the folder was opened untrusted
        workspaceTrusted: false,
        models: [],
        providerModels: [],
        contextWindow: 128000,
      },
    });

    expect(label.textContent).toBe("Analyze");
    expect(btn.classList.contains("is-agent")).toBe(false);
    expect(analyze.classList.contains("is-active")).toBe(true);
    // The choice says it is unavailable, with the reason in the place the choice is made…
    expect(agent.disabled).toBe(true);
    expect(tipTextOf(agent)).toContain("Restricted Mode");
    expect(tipTextOf(agent)).toContain("Trust the folder");
    // …and a click can neither switch nor post (a disabled button fires nothing).
    agent.click();
    expect(posted.some((m: any) => m.type === "setMode")).toBe(false);
    // The pill carries the same reason for whoever never opens the menu.
    expect(tipTextOf(btn)).toContain("Restricted Mode");
  });

  it("…and a TRUSTED folder re-enables Build on the same surface (no reload needed)", async () => {
    await loadView();
    const label = document.getElementById("mode-btn-label") as HTMLSpanElement;
    const agent = document.querySelector('.mode-item[data-mode="agent"]') as HTMLButtonElement;
    const config = {
      provider: "openai",
      model: "gpt-4o",
      hasKey: true,
      models: [],
      providerModels: [],
      contextWindow: 128000,
    };
    hostMessage({ type: "config", config: { ...config, workspaceTrusted: false } });
    expect(agent.disabled).toBe(true);
    // Trust granted (extension.ts rebuilds the panel; the config arrives with the verdict).
    hostMessage({ type: "config", config: { ...config, workspaceTrusted: true, mode: "agent" } });
    expect(agent.disabled).toBe(false);
    expect(agent.hasAttribute("title")).toBe(false);
    expect(label.textContent).toBe("Build");
    // The menu is LIVE again: both halves post, so nothing was left inert by the gate.
    (document.querySelector('.mode-item[data-mode="analyze"]') as HTMLButtonElement).click();
    expect(posted).toContainEqual({ type: "setMode", mode: "analyze" });
    agent.click();
    expect(posted).toContainEqual({ type: "setMode", mode: "agent" });
  });

  it("Parallel: off by default, turns blue on click and posts setParallel", async () => {
    await loadView();
    const btn = document.getElementById("parallel-btn") as HTMLButtonElement;
    expect(btn.classList.contains("is-on")).toBe(false);
    expect(btn.getAttribute("aria-pressed")).toBe("false");

    btn.click();
    expect(posted).toContainEqual({ type: "setParallel", parallel: true });
    expect(btn.classList.contains("is-on")).toBe(true);
    expect(btn.getAttribute("aria-pressed")).toBe("true");

    btn.click();
    expect(posted).toContainEqual({ type: "setParallel", parallel: false });
    expect(btn.classList.contains("is-on")).toBe(false);
    expect(btn.getAttribute("aria-pressed")).toBe("false");
  });

  it("Parallel follows the host config and is LOCKED while working (never a silent lock)", async () => {
    await loadView();
    const btn = document.getElementById("parallel-btn") as HTMLButtonElement;
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        parallel: true,
        models: [],
        providerModels: [],
        contextWindow: 128000,
      },
    });
    expect(btn.classList.contains("is-on")).toBe(true);

    // A run is in flight: the toggle is disabled — a run keeps the policy it was born with
    // (see Agent.runMode) — and the tooltip says which one, plus what Stop does instead.
    hostMessage({ type: "status", active: true });
    const before = posted.length;
    expect(btn.disabled).toBe(true);
    expect(tipTextOf(btn)).toContain("locked to this run");
    expect(tipTextOf(btn)).toContain("Parallel ON");
    btn.dispatchEvent(new MouseEvent("click", { bubbles: true })); // the guard refuses it
    expect(posted.slice(before).some((m) => (m as { type?: string }).type === "setParallel")).toBe(false);
    expect(btn.classList.contains("is-on")).toBe(true);

    // The run ends: usable again, and no stale tooltip left behind.
    hostMessage({ type: "status", active: false });
    expect(btn.disabled).toBe(false);
    expect(tipTextOf(btn)).not.toContain("locked to this run");
    btn.click();
    expect(posted.slice(before)).toContainEqual({ type: "setParallel", parallel: false });
  });

  it("leaves the mode usable while working with Parallel OFF — and the tooltip says where the click lands", async () => {
    // With no sub-agent in flight there is nothing a switch could break: the run re-reads the mode
    // at every turn boundary (see Agent.turnMode), so the click is ACCEPTED and lands on the next
    // turn. The pill still explains itself — a user who just clicked deserves to know the running
    // turn is not the one that changes — and it names the one way to stop now (Stop).
    await loadView();
    const btn = document.getElementById("mode-btn") as HTMLButtonElement;
    const menu = document.getElementById("mode-menu") as HTMLDivElement;
    const postedAt = posted.length;

    // A dropdown left OPEN when the run starts is closed: it was opened to choose, and the run
    // began under the user's hand.
    btn.click();
    expect(menu.classList.contains("hidden")).toBe(false);
    hostMessage({ type: "status", active: true });
    expect(menu.classList.contains("hidden")).toBe(true);

    expect(btn.disabled).toBe(false);
    expect(tipTextOf(btn)).toContain("lands on the NEXT turn");
    expect(tipTextOf(btn)).toContain("Analyze");
    expect(tipTextOf(btn)).toContain("Stop");

    // The click goes through, and the pill says BOTH halves from now on: what was asked and what
    // the turn in flight is still reading.
    btn.click();
    expect(menu.classList.contains("hidden")).toBe(false);
    (menu.querySelector('.mode-item[data-mode="agent"]') as HTMLButtonElement).click();
    expect(posted.slice(postedAt)).toContainEqual({ type: "setMode", mode: "agent" });
    expect(btn.textContent).toContain("Build");
    expect(btn.classList.contains("is-pending")).toBe(true);
    expect(tipTextOf(btn)).toContain("Build");
    expect(tipTextOf(btn)).toContain("still Analyze");

    hostMessage({ type: "status", active: false });
    expect(btn.classList.contains("is-pending")).toBe(false); // nothing pending off the clock
    expect(tipTextOf(btn)).not.toContain("NEXT turn");
  });

  it("locks the mode button while a run ORCHESTRATES — with a tooltip, not a silent lock", async () => {
    // The reported bug was a lock with NO feedback: the click died in silence and the panel went on
    // showing what the user had picked. The lock belongs to a run with sub-agents (a switch would
    // not reach it), and it explains itself, naming the policy in force and the way out (Stop).
    await loadView();
    const btn = document.getElementById("mode-btn") as HTMLButtonElement;
    const menu = document.getElementById("mode-menu") as HTMLDivElement;
    const postedAt = posted.length;
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        parallel: true,
        models: [],
        providerModels: [],
        contextWindow: 128000,
      },
    });

    // A dropdown left OPEN when the run starts is closed by the lock: the label on screen must
    // never be the one that was already sent.
    btn.click();
    expect(menu.classList.contains("hidden")).toBe(false);
    hostMessage({ type: "status", active: true });
    expect(menu.classList.contains("hidden")).toBe(true);

    expect(btn.disabled).toBe(true);
    expect(tipTextOf(btn)).toContain("locked to this run");
    expect(tipTextOf(btn)).toContain("Analyze");
    btn.dispatchEvent(new MouseEvent("click", { bubbles: true })); // the guard refuses it
    expect(menu.classList.contains("hidden")).toBe(true); // and the dropdown never opens
    // Nor can an item be clicked through a surface that only LOOKS free (a keys-only path).
    (menu.querySelector('.mode-item[data-mode="agent"]') as HTMLButtonElement).click();
    expect(posted.slice(postedAt).some((m) => (m as { type?: string }).type === "setMode")).toBe(false);

    hostMessage({ type: "status", active: false });
    expect(btn.disabled).toBe(false);
    // The lock's sentence is GONE (not merely hidden): the card falls back to the plain summary.
    expect(tipTextOf(btn)).not.toContain("locked to this run");
    btn.click();
    expect(menu.classList.contains("hidden")).toBe(false);
    (menu.querySelector('.mode-item[data-mode="agent"]') as HTMLButtonElement).click();
    expect(posted.slice(postedAt)).toContainEqual({ type: "setMode", mode: "agent" });
  });

  it("a policy changed UNDER the panel while it works is marked as PENDING", async () => {
    // The host can push a config (another window, a restored session) even though the pills are not
    // clickable for this run. The choice is real and pending: the run keeps what it was born with,
    // and the pill says both — `runPolicy` is the host telling us what the run IS (see
    // Agent.runMode), so the pending mark cannot be built from a guess.
    await loadView();
    const btn = document.getElementById("mode-btn") as HTMLButtonElement;
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        parallel: true,
        models: [],
        providerModels: [],
        contextWindow: 128000,
      },
    });
    hostMessage({ type: "status", active: true });
    hostMessage({ type: "runPolicy", mode: "analyze", parallel: true }); // the run in flight, verbatim
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        mode: "agent",
        runMode: "analyze",
        parallel: true,
        models: [],
        providerModels: [],
        contextWindow: 128000,
      },
    });

    expect(btn.classList.contains("is-pending")).toBe(true);
    expect(btn.textContent).toContain("Build");
    expect(tipTextOf(btn)).toContain("still Analyze");
    expect(btn.disabled).toBe(true); // the lock covers a pending choice too
  });

  it("a Parallel flipped UNDER the panel while it works is marked as PENDING too", async () => {
    // Same story as the mode above, one pill over: the run was born with Parallel ON, a config
    // push arrives with it OFF. The run keeps ON (disabling the pill is what makes the change
    // impossible to see otherwise), so the card must name BOTH halves — what was asked and what
    // is actually running — instead of the plain toggle sentence.
    setupDom({
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        mode: "agent",
        parallel: true,
        models: [],
        providerModels: [],
        contextWindow: 128000,
      },
    });
    await loadView();
    const pill = document.getElementById("parallel-btn") as HTMLButtonElement;
    hostMessage({ type: "status", active: true }); // this run started with Parallel ON
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        mode: "agent",
        parallel: false,
        models: [],
        providerModels: [],
        contextWindow: 128000,
      },
    });

    expect(pill.classList.contains("is-pending")).toBe(true);
    expect(pill.classList.contains("is-on")).toBe(false); // the pill shows the NEW choice
    expect(pill.disabled).toBe(true);
    const card = tipTextOf(pill);
    expect(card).toContain("OFF"); // what the host now says
    expect(card).toContain("ON"); // what the running turn is still doing
  });

  it("reflects the host's mode + Parallel on load and does NOT reset them", async () => {
    // The view is recreated on hide/show: it must show the HOST state, never
    // force it back to defaults (that desynced the toggle from the agent).
    setupDom({
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        mode: "agent",
        parallel: true,
        models: [],
        providerModels: [],
        contextWindow: 128000,
      },
    });
    await loadView();
    expect(posted).not.toContainEqual({ type: "setMode", mode: "analyze" });
    expect(posted).not.toContainEqual({ type: "setParallel", parallel: false });
    expect(document.getElementById("mode-btn-label")?.textContent).toBe("Build");
    expect(document.getElementById("parallel-btn")?.classList.contains("is-on")).toBe(true);
  });

  it("renders the thinking level radios per provider capability", async () => {
    await loadView();
    const off = document.getElementById("thinking-off") as HTMLInputElement;
    // No thinkingMode declared → disabled, falls back to Off.
    expect(off.disabled).toBe(true);
    expect(off.checked).toBe(true);

    hostMessage({
      type: "config",
      config: {
        provider: "openai-compatible",
        model: "qwen.gguf",
        hasKey: true,
        thinkingMode: "bool",
        thinkingLevel: "high",
        models: [],
        providerModels: [],
        contextWindow: 128000,
      },
    });
    expect(off.disabled).toBe(false);
    expect((document.getElementById("thinking-high") as HTMLInputElement).checked).toBe(true);

    posted.length = 0;
    const low = document.getElementById("thinking-low") as HTMLInputElement;
    low.checked = true;
    low.dispatchEvent(new Event("change"));
    expect(posted).toContainEqual({ type: "setThinkingLevel", level: "low" });

    // The rungs ABOVE High travel verbatim as well, and a pushed level lands on its own radio.
    const xhigh = document.getElementById("thinking-xhigh") as HTMLInputElement;
    xhigh.checked = true;
    xhigh.dispatchEvent(new Event("change"));
    expect(posted).toContainEqual({ type: "setThinkingLevel", level: "xhigh" });

    const max = document.getElementById("thinking-max") as HTMLInputElement;
    max.checked = true;
    max.dispatchEvent(new Event("change"));
    expect(posted).toContainEqual({ type: "setThinkingLevel", level: "max" });

    hostMessage({
      type: "config",
      config: {
        provider: "openai-compatible",
        model: "qwen.gguf",
        hasKey: true,
        thinkingMode: "bool",
        thinkingLevel: "max",
        models: [],
        providerModels: [],
        contextWindow: 128000,
      },
    });
    expect(max.checked).toBe(true);
    expect((document.getElementById("thinking-high") as HTMLInputElement).checked).toBe(false);

    // effort-style providers also enable the radios
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-5",
        hasKey: true,
        thinkingMode: "effort",
        thinkingLevel: "medium",
        models: [],
        providerModels: [],
        contextWindow: 128000,
      },
    });
    expect(off.disabled).toBe(false);
    expect((document.getElementById("thinking-medium") as HTMLInputElement).checked).toBe(true);

    // DeepSeek/Anthropic toggle (OpenCode Go) also enables them
    hostMessage({
      type: "config",
      config: {
        provider: "openai-compatible",
        model: "deepseek-v4.1-flash",
        hasKey: true,
        thinkingMode: "type",
        thinkingLevel: "high",
        models: [],
        providerModels: [],
        contextWindow: 128000,
      },
    });
    expect(off.disabled).toBe(false);
    expect((document.getElementById("thinking-high") as HTMLInputElement).checked).toBe(true);
  });
});

describe("view webview client — what a running session locks", () => {
  it("disables the thinking radios while working (and on config pushes) but keeps sessions/tabs usable", async () => {
    await loadView();
    const off = document.getElementById("thinking-off") as HTMLInputElement;
    hostMessage({
      type: "config",
      config: {
        provider: "openai-compatible",
        model: "x",
        hasKey: true,
        thinkingMode: "bool",
        thinkingLevel: "high",
        models: [],
        providerModels: [],
        contextWindow: 128000,
      },
    });
    expect(off.disabled).toBe(false);

    hostMessage({ type: "status", active: true });
    expect(off.disabled).toBe(true);
    // sessions list / tabs / new-session stay usable during work
    expect((document.getElementById("new-session") as HTMLButtonElement).disabled).toBe(false);
    expect(document.querySelectorAll(".tab").length).toBeGreaterThan(0);
    // a config push mid-stream must NOT re-enable them
    hostMessage({
      type: "config",
      config: {
        provider: "openai-compatible",
        model: "x",
        hasKey: true,
        thinkingMode: "bool",
        thinkingLevel: "medium",
        models: [],
        providerModels: [],
        contextWindow: 128000,
      },
    });
    expect(off.disabled).toBe(true);

    hostMessage({ type: "status", active: false });
    expect(off.disabled).toBe(false);
  });

  it("locks all interaction controls while the LLM works and unlocks after", async () => {
    await loadView();
    hostMessage({ type: "status", active: true });
    // The prompt + send + attach STAY usable while working: Enter queues,
    // Ctrl/Cmd+Enter steers, attachments ride along with a pending message.
    expect((document.getElementById("send-btn") as HTMLButtonElement).disabled).toBe(false);
    expect((document.getElementById("attach-btn") as HTMLButtonElement).disabled).toBe(false);
    expect((document.getElementById("abort-btn") as HTMLButtonElement).disabled).toBe(false);
    expect((document.getElementById("compact-btn") as HTMLButtonElement).disabled).toBe(true);
    expect((document.getElementById("compact-settings-btn") as HTMLButtonElement).disabled).toBe(true);
    expect((document.getElementById("model-btn") as HTMLButtonElement).disabled).toBe(true);
    expect((document.getElementById("ctx-range") as HTMLInputElement).disabled).toBe(true);
    expect((document.getElementById("out-range") as HTMLInputElement).disabled).toBe(true);
    expect((document.getElementById("samp-range") as HTMLInputElement).disabled).toBe(true);
    expect((document.getElementById("samp-auto") as HTMLButtonElement).disabled).toBe(true);
    expect((document.getElementById("sampler-temp") as HTMLInputElement).disabled).toBe(true);
    expect((document.getElementById("sampler-topp") as HTMLInputElement).disabled).toBe(true);
    expect((document.getElementById("presence-range") as HTMLInputElement).disabled).toBe(true);
    expect((document.getElementById("presence-auto") as HTMLButtonElement).disabled).toBe(true);
    expect((document.getElementById("freq-range") as HTMLInputElement).disabled).toBe(true);
    expect((document.getElementById("freq-auto") as HTMLButtonElement).disabled).toBe(true);
    expect((document.getElementById("user-input") as HTMLTextAreaElement).disabled).toBe(false);
    hostMessage({ type: "status", active: false });
    expect((document.getElementById("compact-btn") as HTMLButtonElement).disabled).toBe(false);
    expect((document.getElementById("compact-settings-btn") as HTMLButtonElement).disabled).toBe(false);
    expect((document.getElementById("model-btn") as HTMLButtonElement).disabled).toBe(false);
    expect((document.getElementById("ctx-range") as HTMLInputElement).disabled).toBe(false);
    expect((document.getElementById("out-range") as HTMLInputElement).disabled).toBe(false);
    expect((document.getElementById("samp-range") as HTMLInputElement).disabled).toBe(false);
    expect((document.getElementById("samp-auto") as HTMLButtonElement).disabled).toBe(false);
    expect((document.getElementById("sampler-topp") as HTMLInputElement).disabled).toBe(false);
    expect((document.getElementById("user-input") as HTMLTextAreaElement).disabled).toBe(false);
  });

  it("unlocks when the TURN ends, even if the host's status post never lands", async () => {
    await loadView();
    const model = () => document.getElementById("model-btn") as HTMLButtonElement;
    const row = (id: string) => document.querySelector(`.srow[data-id="${id}"] .del`) as HTMLButtonElement;
    // A run is in flight: the panel is told so by the status that carries the working set.
    hostMessage({ type: "status", active: true, workingIds: ["a"] });
    expect(model().disabled).toBe(true);
    expect(row("a").disabled).toBe(true);
    // The turn ENDS with the terminal message alone — `done` normally arrives BEFORE the host's
    // `status`, which is the post that carries the released set. Between the two the panel used to
    // stay locked with the Working bar already gone: it knew the stream had stopped, but the set it
    // reads for every control still listed this session, so nothing was clickable until some other
    // message happened to arrive. What this message PROVES is that the active session is not working
    // — so it releases exactly that one, and keeps the rest as the host last said.
    hostMessage({ type: "done" });
    expect(model().disabled).toBe(false);
    expect((document.getElementById("ctx-range") as HTMLInputElement).disabled).toBe(false);
    expect((document.getElementById("compact-btn") as HTMLButtonElement).disabled).toBe(false);
    // The row and its buttons follow the same release (a finished session can be renamed/deleted).
    expect(row("a").disabled).toBe(false);
  });

  it("a background session keeps its lock when the ACTIVE one stops", async () => {
    await loadView();
    const row = (id: string) => document.querySelector(`.srow[data-id="${id}"] .del`) as HTMLButtonElement;
    hostMessage({ type: "status", active: true, workingIds: ["a", "b"] });
    expect(row("a").disabled).toBe(true);
    expect(row("b").disabled).toBe(true);
    // Ending the visible session releases it and ONLY it: `b` is still running in the background,
    // and a coarse "unlock everything" would let the user close a session mid-run.
    hostMessage({ type: "interrupted" });
    expect(row("a").disabled).toBe(false);
    expect(row("b").disabled).toBe(true);
  });
});

describe("view webview client — the tab strip", () => {
  it("scrolls the tab strip sideways on a vertical wheel", async () => {
    await loadView();
    const tabs = document.getElementById("tabs") as HTMLElement;
    let left = 0;
    Object.defineProperty(tabs, "scrollLeft", {
      configurable: true,
      get: () => left,
      set: (v: number) => {
        left = v;
      },
    });
    tabs.dispatchEvent(new WheelEvent("wheel", { deltaY: 40, bubbles: true, cancelable: true }));
    expect(left).toBe(40);
  });

  it("scrolls the ACTIVE tab into view when the active tab changes", async () => {
    await loadView();
    const spy = vi.fn();
    const proto = HTMLElement.prototype as unknown as { scrollIntoView?: () => void };
    const original = proto.scrollIntoView;
    proto.scrollIntoView = spy;
    try {
      hostMessage({
        type: "switchView",
        activeId: "b",
        openIds: ["a", "b"],
        sessions: [
          { id: "a", name: "Refactor", createdAt: 1, updatedAt: 2, messageCount: 3 },
          { id: "b", name: "Debug", createdAt: 2, updatedAt: 1, messageCount: 1 },
        ],
        messages: [],
        config: {},
        workingIds: [],
      });
      expect(spy).toHaveBeenCalled();
    } finally {
      if (original) proto.scrollIntoView = original;
      else delete proto.scrollIntoView;
    }
  });
});

describe("view webview client — what a run cannot re-read while it works", () => {
  it("locks what a run cannot re-read while the session works — Parallel, model, envelope — and says why", async () => {
    // Reported: a click on Parallel → OFF (and on the model, the envelope) during a run did nothing
    // at all, so the UI showed one thing and the run did another. Two ways out of that lie: let the
    // click land, or lock it AND say so. These are decided once per run, so the lock wins — and the
    // tooltip carries the reason, which is what the silent lock never did. The MODE is the one pill
    // that CAN land mid-run, and it stays free (see the next test and the lock table).
    await loadView();
    hostMessage({ type: "status", active: true });

    const modeBtn = document.getElementById("mode-btn") as HTMLButtonElement;
    const parallelBtn = document.getElementById("parallel-btn") as HTMLButtonElement;
    const modelBtn = document.getElementById("model-btn") as HTMLButtonElement;
    // The pill that cannot be honoured is locked exactly like the request parameters…
    expect(modeBtn.disabled).toBe(false); // …while the one that CAN is not
    expect(parallelBtn.disabled).toBe(true);
    expect(modelBtn.disabled).toBe(true);
    expect((document.getElementById("ctx-range") as HTMLInputElement).disabled).toBe(true);
    expect((document.getElementById("compact-btn") as HTMLButtonElement).disabled).toBe(true);
    // …but they are NOT locked in silence: each names the policy the run is using and the way
    // out, so the row can never disagree with the run behind the user's back.
    expect(tipTextOf(modeBtn)).toContain("lands on the NEXT turn");
    expect(tipTextOf(modeBtn)).toContain("Stop");
    expect(tipTextOf(parallelBtn)).toContain("locked to this run");
    expect(tipTextOf(parallelBtn)).toContain("Stop");

    // And no click reaches the host for what the run will not take.
    posted.length = 0;
    parallelBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    modeBtn.dispatchEvent(new MouseEvent("click", { bubbles: true })); // opens the dropdown only
    expect(posted.some((m) => /setParallel|setMode/.test((m as { type?: string }).type ?? ""))).toBe(false);
  });

  it("a session switch re-reads the run's policies (a marker for the OLD run would be a lie)", async () => {
    // The pending marker describes the run the panel is following. Switching to another
    // session that is working in Build must not carry the previous one's Analyze over: the
    // pill would say "lands on the NEXT turn — this one is still Analyze" about a run that
    // IS Build.
    await loadView();
    const btn = document.getElementById("mode-btn") as HTMLButtonElement;
    hostMessage({ type: "status", active: true }); // session A works, in Analyze
    // A pending choice arrives from the HOST (another window, a restored session): the run stays
    // Analyze, the choice is Build.
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        mode: "agent",
        models: [],
        providerModels: [],
        contextWindow: 128000,
      },
    });
    expect(btn.classList.contains("is-pending")).toBe(true);

    hostMessage({
      type: "switchView",
      sessions: [{ id: "b", name: "B", createdAt: 1, updatedAt: 2, messageCount: 1 }],
      openIds: ["b"],
      activeId: "b",
      messages: [{ role: "user", content: "go", timestamp: 1 }],
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        mode: "agent",
        runMode: "agent",
        models: [],
        providerModels: [],
        contextWindow: 128000,
      },
      workingIds: ["b"],
      streaming: true,
    });

    expect(btn.textContent).toContain("Build"); // the new session's mode
    expect(btn.classList.contains("is-pending")).toBe(false);
    // Still working — but now on THIS run's policy, so the marker is gone on both counts.
    expect(tipTextOf(btn)).toContain("lands on the NEXT turn");
    expect(tipTextOf(btn)).toContain("Build");
  });

  it("disables the tab × of a WORKING session (switching stays allowed)", async () => {
    await loadView();
    hostMessage({ type: "status", active: true, workingIds: ["b"] });
    const tabB = document.querySelector('.tab[data-id="b"]') as HTMLElement;
    const closeB = tabB.querySelector(".close") as HTMLElement;
    expect(closeB.classList.contains("disabled")).toBe(true);
    posted.length = 0;
    closeB.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(posted.some((m) => (m as { type?: string }).type === "closeTab")).toBe(false);
    // Switching the working tab is still allowed.
    tabB.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(posted).toContainEqual({ type: "switchTab", id: "b" });
    // A non-working tab can still be closed.
    const tabA = document.querySelector('.tab[data-id="a"]') as HTMLElement;
    (tabA.querySelector(".close") as HTMLElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(posted).toContainEqual({ type: "closeTab", id: "a" });
  });

  it("re-enables the tab × once the session stops working", async () => {
    await loadView();
    hostMessage({ type: "status", active: true, workingIds: ["b"] });
    const closeB = document.querySelector('.tab[data-id="b"] .close') as HTMLElement;
    expect(closeB.classList.contains("disabled")).toBe(true);
    hostMessage({ type: "status", active: false, workingIds: [] });
    expect(closeB.classList.contains("disabled")).toBe(false);
  });

  it("posts send / switchTab / newSession / rename / delete / closeTab", async () => {
    await loadView();
    (document.getElementById("new-session") as HTMLButtonElement).click();
    expect(posted).toContainEqual({ type: "newSession" });

    const tabs = document.querySelectorAll(".tab");
    (tabs[1] as HTMLDivElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(posted).toContainEqual({ type: "switchTab", id: "b" });
    (tabs[0].querySelector(".close") as HTMLSpanElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(posted).toContainEqual({ type: "closeTab", id: "a" });

    const rows = document.querySelectorAll(".srow");
    // A row for a session that is open but NOT on screen still switches to it…
    (rows[1].querySelector(".name") as HTMLSpanElement).click();
    expect(posted).toContainEqual({ type: "openSession", id: "b" });
    const btns = rows[0].querySelectorAll("button");
    (btns[0] as HTMLButtonElement).click();
    expect(posted).toContainEqual({ type: "branchSession", id: "a" });
    (btns[1] as HTMLButtonElement).click();
    expect(posted).toContainEqual({ type: "renameSession", id: "a" });
    (btns[2] as HTMLButtonElement).click();
    expect(posted).toContainEqual({ type: "deleteSession", id: "a" });

    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "do something";
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    expect(posted).toContainEqual({ type: "send", text: "do something" });
  });
});
