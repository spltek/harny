// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from "vitest";
import { posted, setupDom, loadView, hostMessage, setupFixture } from "../../../tests/helpers/view-harness.test-utils";
import { tipTextOf } from "./tips";

// ONE fixture for the whole panel: every test starts from the same clean DOM, empty outbox and
// fresh module (see setupFixture in the harness).
beforeEach(() => {
  setupFixture();
});

describe("view webview client — guardrails, skills, the MCP cards and the slider fills", () => {
  it("Guardrails card: Loop Guard level radios post setLoopGuard and reflect the config", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: { provider: "openai", model: "gpt-4o", hasKey: true, contextWindow: 128000, loopGuard: "high" },
    });
    const high = document.getElementById("lg-high") as HTMLInputElement;
    const medium = document.getElementById("lg-medium") as HTMLInputElement;
    const low = document.getElementById("lg-low") as HTMLInputElement;
    const off = document.getElementById("lg-off") as HTMLInputElement;
    expect(high.checked).toBe(true);
    expect(medium.checked).toBe(false);

    posted.length = 0;
    low.checked = true;
    low.dispatchEvent(new Event("change"));
    const msg = posted.at(-1) as { type: string; value: string };
    expect(msg.type).toBe("setLoopGuard");
    expect(msg.value).toBe("low");

    // Off is a real level and posts as such.
    posted.length = 0;
    off.checked = true;
    off.dispatchEvent(new Event("change"));
    expect((posted.at(-1) as { type: string; value: string }).value).toBe("off");

    // The "Include response" flag posts its own message.
    posted.length = 0;
    const response = document.getElementById("lg-response") as HTMLInputElement;
    expect(response.checked).toBe(false); // off by default
    response.checked = true;
    response.dispatchEvent(new Event("change"));
    const respMsg = posted.at(-1) as { type: string; value: boolean };
    expect(respMsg.type).toBe("setLoopGuardResponse");
    expect(respMsg.value).toBe(true);

    // An undefined config (no override) selects the MEDIUM preset (the default).
    hostMessage({
      type: "config",
      config: { provider: "openai", model: "gpt-4o", hasKey: true, contextWindow: 128000 },
    });
    expect(medium.checked).toBe(true);
    expect(response.checked).toBe(false);

    // A session persisted under the old name ("normal") lands on Medium, not on Off.
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        contextWindow: 128000,
        loopGuard: "normal" as never,
      },
    });
    expect(medium.checked).toBe(true);
  });

  it("Loop Guard fields: built from the ranges, filled from the preset, post live overrides", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        contextWindow: 128000,
        loopGuard: "high",
        loopGuardRanges: [
          { key: "maxNudges", min: 1, max: 10, step: 1, integer: true },
          { key: "reasoningThreshold", min: 0.05, max: 1, step: 0.05, integer: false },
        ],
        loopGuardPresets: {
          high: { maxNudges: 3, reasoningThreshold: 0.45 },
          medium: { maxNudges: 2, reasoningThreshold: 0.5 },
          low: { maxNudges: 2, reasoningThreshold: 0.65 },
        },
      },
    });
    const nudges = document.getElementById("lgr-maxNudges") as HTMLInputElement;
    const nudgesVal = document.getElementById("lgv-maxNudges") as HTMLInputElement;
    const theta = document.getElementById("lgr-reasoningThreshold") as HTMLInputElement;
    expect(nudges).toBeTruthy();
    expect(nudges.type).toBe("range");
    expect(nudges.min).toBe("1");
    expect(nudges.max).toBe("10");
    // Filled from the ACTIVE level's preset (high).
    expect(nudges.value).toBe("3");
    expect(nudgesVal.value).toBe("3");
    expect(theta.value).toBe("0.45");
    // The value is a NUMBER BOX: the same decision as dragging, typed.
    expect(nudgesVal.type).toBe("text");

    // Dragging a slider mirrors the value live and posts on release.
    posted.length = 0;
    nudges.value = "7";
    nudges.dispatchEvent(new Event("input"));
    expect(nudgesVal.value).toBe("7");
    nudges.dispatchEvent(new Event("change"));
    const msg = posted.at(-1) as { type: string; overrides: Record<string, number> };
    expect(msg.type).toBe("setLoopGuardOverrides");
    expect(msg.overrides.maxNudges).toBe(7);
    expect(msg.overrides.reasoningThreshold).toBe(0.45);

    // Switching the level resets the sliders + labels to that preset's values.
    const low = document.getElementById("lg-low") as HTMLInputElement;
    low.checked = true;
    low.dispatchEvent(new Event("change"));
    expect(nudges.value).toBe("2");
    expect(nudgesVal.value).toBe("2");
    expect(theta.value).toBe("0.65");
  });

  it("Loop Guard fields show the SAVED per-session values over the preset", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        contextWindow: 128000,
        loopGuard: "medium",
        loopGuardRanges: [
          { key: "maxNudges", min: 1, max: 10, step: 1, integer: true },
          { key: "reasoningThreshold", min: 0.05, max: 1, step: 0.05, integer: false },
        ],
        loopGuardPresets: { medium: { maxNudges: 2, reasoningThreshold: 0.5 } },
        loopGuardParams: { maxNudges: 7 },
      },
    });
    // The saved value wins; a key with no saved value falls back to the preset.
    expect((document.getElementById("lgr-maxNudges") as HTMLInputElement).value).toBe("7");
    expect((document.getElementById("lgv-maxNudges") as HTMLInputElement).value).toBe("7");
    expect((document.getElementById("lgr-reasoningThreshold") as HTMLInputElement).value).toBe("0.5");
  });

  it("Loop Guard parameter names explain themselves in the shared hover card", async () => {
    await loadView();
    // Interactive help is OFF until asked for: this test is about the card, so it asks first.
    (document.getElementById("help-toggle") as HTMLButtonElement).click();
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        contextWindow: 128000,
        loopGuard: "medium",
        loopGuardRanges: [{ key: "maxNudges", min: 1, max: 10, step: 1, integer: true }],
        loopGuardPresets: { medium: { maxNudges: 2 } },
      },
    });
    const tip = document.getElementById("tip") as HTMLElement;
    const name = document.querySelector(".lg-name") as HTMLElement;
    expect(tip.classList.contains("hidden")).toBe(true);

    // The NAME is the short catalog label; the explanation is a KEY on the element, not prose in
    // the markup — the words live in src/i18n/en.help.json, so a translation never touches DOM.
    expect(name.textContent).toBe("Nudges");
    expect(name.getAttribute("data-tip")).toBe("lg.p.maxNudges");

    // Keyboard: no delay — reaching a control IS the question (the pointer has to rest instead).
    name.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    expect(tip.classList.contains("hidden")).toBe(false);
    expect(tip.textContent).toContain("How many corrective nudges a loop type gets");
    // The RANGE is an argument, resolved at hover time from the ranges the host sends.
    expect(tip.textContent).toContain("Range 1–10");
    // Borrowed while the card speaks, handed back when it goes: a screen reader reads the card
    // once, and the control does not stay permanently described by it.
    expect(name.getAttribute("aria-describedby")).toBe("tip");

    name.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    expect(tip.classList.contains("hidden")).toBe(true);
    expect(name.hasAttribute("aria-describedby")).toBe(false);
  });

  it("picks the control columns from the MEASURED sensitivity row", async () => {
    await loadView();
    /** The resize handlers are COALESCED to one pass per frame (a gesture fires
     * dozens of events), so the layout lands on the next frame. */
    const frame = (): Promise<void> => new Promise((r) => requestAnimationFrame(() => r()));
    const cards = document.getElementById("ctl-cards") as HTMLElement;
    const toggle = document.getElementById("lg-toggle") as HTMLElement;
    const fields = document.getElementById("lg-fields") as HTMLElement;
    // Simulate a 500px stack whose radios' intrinsic row is 190px wide:
    // row = 190 + chevron(0 in jsdom) + 8 = 198 -> need = 222;
    // 2 columns need 222*2 + 8 = 452 <= 500.
    Object.defineProperty(cards, "clientWidth", { value: 500, configurable: true });
    Object.defineProperty(toggle, "scrollWidth", { value: 190, configurable: true });
    window.dispatchEvent(new Event("resize"));
    await frame();
    expect(cards.style.gridTemplateColumns).toBe("repeat(2, minmax(0, 1fr))");
    expect(fields.style.gridTemplateColumns).toBe("repeat(2, minmax(0, 1fr))");

    // A wide stack fits FOUR cards; a narrow one falls back to a single column.
    Object.defineProperty(cards, "clientWidth", { value: 1200, configurable: true });
    window.dispatchEvent(new Event("resize"));
    await frame();
    expect(cards.style.gridTemplateColumns).toBe("repeat(4, minmax(0, 1fr))");
    Object.defineProperty(cards, "clientWidth", { value: 300, configurable: true });
    window.dispatchEvent(new Event("resize"));
    await frame();
    expect(cards.style.gridTemplateColumns).toBe("repeat(1, minmax(0, 1fr))");
    expect(fields.style.gridTemplateColumns).toBe("minmax(0, 1fr)");
  });

  it("Loop Guard parameters start COLLAPSED and the corner chevron toggles them", async () => {
    await loadView();
    const field = document.getElementById("lg-params-field") as HTMLElement;
    const btn = document.getElementById("lg-collapse") as HTMLButtonElement;
    // Collapsed by default (the card keeps its minimum height).
    expect(field.classList.contains("hidden")).toBe(true);
    expect(btn.getAttribute("aria-expanded")).toBe("false");

    btn.click();
    expect(field.classList.contains("hidden")).toBe(false);
    expect(btn.getAttribute("aria-expanded")).toBe("true");

    btn.click();
    expect(field.classList.contains("hidden")).toBe(true);
    expect(btn.getAttribute("aria-expanded")).toBe("false");
  });

  it("Guardrails card reflects the initial session config on load (no config push)", async () => {
    setupDom({
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        models: [],
        providerModels: [],
        contextWindow: 128000,
        maxParallelSubAgents: 7,
        loopGuard: "low",
        loopGuardResponse: true,
      },
    });
    await loadView();
    expect((document.getElementById("par-range") as HTMLInputElement).value).toBe("7");
    expect((document.getElementById("par-value") as HTMLInputElement).value).toBe("7");
    expect((document.getElementById("lg-low") as HTMLInputElement).checked).toBe(true);
    expect((document.getElementById("lg-response") as HTMLInputElement).checked).toBe(true);
  });

  it("Guardrails card locks its controls while the session is working", async () => {
    await loadView();
    hostMessage({ type: "status", active: true });
    expect((document.getElementById("par-range") as HTMLInputElement).disabled).toBe(true);
    expect((document.getElementById("lg-high") as HTMLInputElement).disabled).toBe(true);
    expect((document.getElementById("lg-off") as HTMLInputElement).disabled).toBe(true);
    expect((document.getElementById("lg-response") as HTMLInputElement).disabled).toBe(true);
    hostMessage({ type: "status", active: false });
    expect((document.getElementById("lg-high") as HTMLInputElement).disabled).toBe(false);
    expect((document.getElementById("lg-response") as HTMLInputElement).disabled).toBe(false);
  });

  it("Loop Guard OFF dims and disables its parameters and the answer checkbox", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        contextWindow: 128000,
        loopGuard: "off",
        loopGuardRanges: [{ key: "maxNudges", min: 1, max: 10, step: 1, integer: true }],
        loopGuardPresets: { off: { maxNudges: 2 }, medium: { maxNudges: 2 } },
      },
    });
    const off = document.getElementById("lg-off") as HTMLInputElement;
    const medium = document.getElementById("lg-medium") as HTMLInputElement;
    const response = document.getElementById("lg-response") as HTMLInputElement;
    const nudges = document.getElementById("lgr-maxNudges") as HTMLInputElement;
    const fields = document.getElementById("lg-fields") as HTMLElement;
    expect(off.checked).toBe(true);
    // Inert, but still THERE (hiding them would change the card's height).
    expect(nudges).toBeTruthy();
    expect(nudges.disabled).toBe(true);
    expect(response.disabled).toBe(true);
    expect(fields.classList.contains("is-off")).toBe(true);
    // …and a new level wakes them up again (the run lock is not on).
    medium.checked = true;
    medium.dispatchEvent(new Event("change"));
    expect(nudges.disabled).toBe(false);
    expect(response.disabled).toBe(false);
    expect(fields.classList.contains("is-off")).toBe(false);

    // OFF + a run: the lock wins, and when the run ENDS the parameters must stay inert
    // (the release of the lock must not re-enable a guard that is switched off).
    off.checked = true;
    off.dispatchEvent(new Event("change"));
    hostMessage({ type: "status", active: true });
    expect(nudges.disabled).toBe(true);
    expect(response.disabled).toBe(true);
    hostMessage({ type: "status", active: false });
    expect(nudges.disabled).toBe(true);
    expect(response.disabled).toBe(true);
    expect(off.checked).toBe(true);
  });

  it("Skills card lists installed skills; a chip click fills the prompt with /skill <name>", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        contextWindow: 128000,
        skills: [
          { name: "pdf", description: "PDFs" },
          { name: "code-review", description: "Review a diff" },
        ],
      },
    });
    const card = document.getElementById("skills-card") as HTMLElement;
    const list = document.getElementById("skills-list") as HTMLElement;
    expect(card.classList.contains("hidden")).toBe(false);
    const chips = list.querySelectorAll<HTMLElement>(".skill-item");
    expect(chips.length).toBe(2);
    expect(chips[0].textContent).toContain("pdf");

    chips[0].click();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    expect(input.value).toBe("/skill pdf ");
    expect(document.activeElement).toBe(input);
  });

  it("Skills card is hidden when no skills are installed", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: { provider: "openai", model: "gpt-4o", hasKey: true, contextWindow: 128000, skills: [] },
    });
    expect((document.getElementById("skills-card") as HTMLElement).classList.contains("hidden")).toBe(true);
  });

  it("a transcript refresh carrying skills re-renders the Skills card", async () => {
    await loadView();
    hostMessage({ type: "refresh", messages: [], skills: [{ name: "pdf", description: "PDFs" }] });
    const card = document.getElementById("skills-card") as HTMLElement;
    expect(card.classList.contains("hidden")).toBe(false);
    expect(document.querySelectorAll("#skills-list .skill-item").length).toBe(1);
  });

  it("a `skills` message re-renders the Skills card", async () => {
    await loadView();
    hostMessage({ type: "skills", skills: [{ name: "pdf", description: "PDFs" }] });
    expect((document.getElementById("skills-card") as HTMLElement).classList.contains("hidden")).toBe(false);
    expect(document.querySelectorAll("#skills-list .skill-item").length).toBe(1);
  });

  it("expanding the control stack requests a fresh skills list", async () => {
    await loadView();
    posted.length = 0;
    (document.getElementById("ctl-toggle") as HTMLElement).click(); // default collapsed → expands
    expect(posted.some((m) => (m as { type?: string }).type === "getSkills")).toBe(true);
  });

  it("regaining focus re-reads the skills list (install/remove shows up)", async () => {
    await loadView();
    posted.length = 0;
    window.dispatchEvent(new Event("focus"));
    expect(posted.some((m) => (m as { type?: string }).type === "getSkills")).toBe(true);
  });

  it("the MCP editor is hidden until Configure… is clicked", async () => {
    await loadView();
    expect((document.getElementById("mcp-modal") as HTMLElement).classList.contains("hidden")).toBe(true);
    (document.getElementById("mcp-configure") as HTMLButtonElement).click();
    hostMessage({ type: "mcpServers", data: { servers: {}, statuses: [] }, open: true });
    expect((document.getElementById("mcp-modal") as HTMLElement).classList.contains("hidden")).toBe(false);
    (document.getElementById("mcp-cancel") as HTMLButtonElement).click();
    expect((document.getElementById("mcp-modal") as HTMLElement).classList.contains("hidden")).toBe(true);
  });

  it("switching MCP server keeps the edit as a draft too", async () => {
    await loadView();
    hostMessage({
      type: "mcpServers",
      data: { servers: { one: { command: "node" }, two: { command: "npx" } }, statuses: [] },
      open: true,
    });
    const command = document.getElementById("mcp-command") as HTMLInputElement;
    const sel = document.getElementById("mcp-select") as HTMLSelectElement;
    posted.length = 0;

    command.value = "typed-binary";
    sel.value = "two";
    sel.dispatchEvent(new Event("change"));
    expect(command.value).toBe("npx");

    sel.value = "one";
    sel.dispatchEvent(new Event("change"));
    expect(command.value).toBe("typed-binary");
    expect(posted.filter((m) => (m as { type?: string }).type === "saveMcpServers")).toEqual([]);

    (document.getElementById("mcp-save") as HTMLButtonElement).click();
    const sent = posted.find((m) => (m as { type?: string }).type === "saveMcpServers") as {
      servers: Record<string, { command?: string }>;
    };
    expect(sent.servers.one!.command).toBe("typed-binary");
  });

  it("MCP + New keeps the edit you were typing", async () => {
    await loadView();
    hostMessage({
      type: "mcpServers",
      data: { servers: { one: { command: "node" } }, statuses: [] },
      open: true,
    });
    const command = document.getElementById("mcp-command") as HTMLInputElement;
    const name = document.getElementById("mcp-name") as HTMLInputElement;
    const sel = document.getElementById("mcp-select") as HTMLSelectElement;

    command.value = "typed-binary";
    (document.getElementById("mcp-add") as HTMLButtonElement).click();
    // A fresh entry is open…
    expect(name.value).toMatch(/^server/);
    // …and the one you were editing kept what you typed.
    sel.value = "one";
    sel.dispatchEvent(new Event("change"));
    expect(command.value).toBe("typed-binary");
    expect(posted.filter((m) => (m as { type?: string }).type === "saveMcpServers")).toEqual([]);
  });

  it("MCP card lists configured servers with their status", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        contextWindow: 128000,
        mcp: { servers: { test: { command: "node" } }, statuses: [{ name: "test", ok: true, toolCount: 2 }] },
      },
    });
    const card = document.getElementById("mcp-card") as HTMLElement;
    expect(card.classList.contains("hidden")).toBe(false);
    expect(document.getElementById("mcp-list")!.textContent).toContain("test");
    expect(document.getElementById("mcp-list")!.textContent).toContain("2 tools");
  });

  it("the MCP card: clicking the server name toggles it (posts toggleMcpServer)", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        contextWindow: 128000,
        mcp: {
          servers: { test: { command: "node" } },
          statuses: [{ name: "test", ok: true, enabled: true, toolCount: 2 }],
        },
      },
    });
    const nameEl = document.querySelector(".mcp-name") as HTMLElement;
    expect(nameEl.textContent).toContain("test");
    posted.length = 0;
    nameEl.click();
    const msg = posted.find((m) => (m as { type?: string }).type === "toggleMcpServer") as any;
    expect(msg.name).toBe("test");
    expect(msg.enabled).toBe(false);
  });

  it("the MCP name toggle is inert while the session is working", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        contextWindow: 128000,
        mcp: {
          servers: { test: { command: "node" } },
          statuses: [{ name: "test", ok: true, enabled: true, toolCount: 1 }],
        },
      },
    });
    hostMessage({ type: "status", active: true });
    const nameEl = document.querySelector(".mcp-name") as HTMLElement;
    posted.length = 0;
    nameEl.click();
    expect(posted.some((m) => (m as { type?: string }).type === "toggleMcpServer")).toBe(false);
  });

  it("a disabled MCP server shows an 'off' state (no tools button)", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        contextWindow: 128000,
        mcp: {
          servers: { off: { command: "node", enabled: false } },
          statuses: [{ name: "off", ok: true, enabled: false, toolCount: 0 }],
        },
      },
    });
    expect(document.querySelector(".mcp-tools-btn")).toBeNull();
    expect(document.querySelector(".mcp-status.off")).toBeTruthy();
    expect(document.getElementById("mcp-list")!.textContent).toContain("off");
  });

  it("the MCP modal shows the enabled flag, aligned with the config", async () => {
    await loadView();
    hostMessage({
      type: "mcpServers",
      data: { servers: { off: { command: "node", enabled: false } }, statuses: [] },
      open: true,
    });
    expect((document.getElementById("mcp-enabled") as HTMLInputElement).checked).toBe(false);
    posted.length = 0;
    (document.getElementById("mcp-save") as HTMLButtonElement).click();
    const saved = posted.find((m) => (m as { type?: string }).type === "saveMcpServers") as any;
    expect(saved.servers.off.enabled).toBe(false);
  });

  it("Configure… requests the MCP servers and opens the editor", async () => {
    await loadView();
    posted.length = 0;
    (document.getElementById("mcp-configure") as HTMLButtonElement).click();
    expect(posted.some((m) => (m as { type?: string }).type === "getMcpServers")).toBe(true);

    hostMessage({
      type: "mcpServers",
      data: { servers: { test: { command: "node", args: ["s.js"] } }, statuses: [] },
      open: true,
    });
    expect((document.getElementById("mcp-modal") as HTMLElement).classList.contains("hidden")).toBe(false);
    expect((document.getElementById("mcp-name") as HTMLInputElement).value).toBe("test");
    expect((document.getElementById("mcp-command") as HTMLInputElement).value).toBe("node");
    expect((document.getElementById("mcp-args") as HTMLTextAreaElement).value).toBe("s.js");
  });

  it("saving the MCP editor posts saveMcpServers and closes on success", async () => {
    await loadView();
    hostMessage({ type: "mcpServers", data: { servers: { test: { command: "node" } }, statuses: [] }, open: true });
    posted.length = 0;
    (document.getElementById("mcp-save") as HTMLButtonElement).click();
    const msg = posted.find((m) => (m as { type?: string }).type === "saveMcpServers") as any;
    expect(msg.servers.test.command).toBe("node");
    hostMessage({ type: "mcpSaved", ok: true });
    expect((document.getElementById("mcp-modal") as HTMLElement).classList.contains("hidden")).toBe(true);
  });

  it("mcpTested shows the connection result", async () => {
    await loadView();
    hostMessage({ type: "mcpServers", data: { servers: { test: { command: "node" } }, statuses: [] } });
    hostMessage({ type: "mcpTested", ok: true, toolCount: 3, tools: ["a", "b", "c"] });
    const res = document.getElementById("mcp-test-result") as HTMLElement;
    expect(res.textContent).toContain("3 tool");
    expect(res.className).toContain("ok");
  });

  it("mcpTested shows a failure with the error", async () => {
    await loadView();
    hostMessage({ type: "mcpServers", data: { servers: { test: { command: "node" } }, statuses: [] } });
    hostMessage({ type: "mcpTested", ok: false, error: "boom" });
    const res = document.getElementById("mcp-test-result") as HTMLElement;
    expect(res.textContent).toContain("boom");
    expect(res.className).toContain("err");
  });

  it("the MCP card is hidden when no servers are configured", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        contextWindow: 128000,
        mcp: { servers: {}, statuses: [] },
      },
    });
    expect((document.getElementById("mcp-card") as HTMLElement).classList.contains("hidden")).toBe(true);
  });

  it("clicking (N tools) opens a popover with the tool names + descriptions", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        contextWindow: 128000,
        mcp: {
          servers: { test: { command: "node" } },
          statuses: [
            {
              name: "test",
              ok: true,
              toolCount: 2,
              tools: [{ name: "echo", description: "Echo text" }, { name: "ping" }],
            },
          ],
        },
      },
    });
    const btn = document.querySelector(".mcp-tools-btn") as HTMLButtonElement;
    expect(btn.textContent).toBe("(2 tools)");
    btn.click();
    const pop = document.getElementById("mcp-tools-popover") as HTMLElement;
    expect(pop.classList.contains("hidden")).toBe(false);
    expect(pop.textContent).toContain("echo");
    expect(pop.textContent).toContain("Echo text");
    expect(pop.textContent).toContain("ping");

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(pop.classList.contains("hidden")).toBe(true);
  });

  /** The panel's Save button (the footer has All / None / Cancel / Save). */
  const mcpPanelSave = () =>
    [...document.querySelectorAll<HTMLButtonElement>("#mcp-tools-popover button")].find(
      (b) => b.textContent === "Save",
    )!;

  /** Config push with one MCP server advertising `tools`. */
  /**
   * Push one server's tools. `excluded` is a TEST affordance that now becomes what it really is:
   * the SESSION's scope (`off` in `mcp__server__tool` form) — the panel reads the off list from
   * there, because that is where the decision lives.
   */
  function pushMcpTools(
    tools: { name: string; description?: string; excluded?: boolean; readOnly?: boolean; analyzeFlag?: boolean }[],
    toolCount?: number,
  ): void {
    const off = tools.filter((t) => t.excluded).map((t) => `mcp__test__${t.name}`);
    // The panel reads the HOST's flag (it owns the name spelling); `excluded` stays the test's word
    // for "this session has it off", and becomes both the flag and the scope entry.
    const flagged = tools.map((t) => ({ ...t, ...(t.excluded ? { off: true } : {}) }));
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        contextWindow: 128000,
        // The scope rides on the config, like the host sends it.
        toolScope: { mcp: ["test"], off },
        mcp: {
          servers: { test: { command: "node" } },
          statuses: [
            {
              name: "test",
              ok: true,
              enabled: true,
              toolCount: toolCount ?? tools.length - off.length,
              tools: flagged,
            },
          ],
        },
      },
    });
  }

  it("a refused MCP save says WHY and leaves the editor open with its draft", async () => {
    // The removal was blocked because a running session uses that server: closing the editor would
    // look like success and hide the reason.
    await loadView();
    hostMessage({ type: "mcpServers", data: { servers: { used: { command: "node" } }, statuses: [] }, open: true });
    const editor = document.getElementById("mcp-modal") as HTMLElement;
    expect(editor.classList.contains("hidden")).toBe(false);

    hostMessage({ type: "mcpSaved", ok: false, reason: 'Stop the run first — a session is using "used" right now' });
    expect(editor.classList.contains("hidden")).toBe(false);
    const status = document.getElementById("mcp-test-result") as HTMLElement;
    expect(status.textContent).toContain("Stop the run first");
    expect(status.className).toContain("err");

    // A successful save still closes it.
    hostMessage({ type: "mcpSaved", ok: true });
    expect(editor.classList.contains("hidden")).toBe(true);
  });

  it("the card counts what THIS session can use, not what the registry holds", async () => {
    // Every tool is registered now (a server is installed once, used per session), so `toolCount`
    // alone said "(2 tools)" while the model could only see one.
    await loadView();
    pushMcpTools([
      { name: "echo", description: "Echo text" },
      { name: "ping", excluded: true },
    ]);
    expect((document.querySelector(".mcp-tools-btn") as HTMLButtonElement).textContent).toBe("(1/2 tools)");

    // All on again (the host re-sends the tools with no flag): the quiet form comes back.
    pushMcpTools([{ name: "echo", description: "Echo text" }, { name: "ping" }]);
    expect((document.querySelector(".mcp-tools-btn") as HTMLButtonElement).textContent).toBe("(2 tools)");
  });

  it("the tools panel edits what the model sees, and Save posts the selection", async () => {
    await loadView();
    pushMcpTools([
      { name: "echo", description: "Echo text" },
      { name: "ping", excluded: true },
    ]);
    // The card says something is hidden BEFORE the panel is open.
    const btn = document.querySelector(".mcp-tools-btn") as HTMLButtonElement;
    expect(btn.textContent).toBe("(1/2 tools)");
    btn.click();

    const rows = [...document.querySelectorAll<HTMLElement>("#mcp-tools-popover .mcp-pop-row")];
    // The EXPOSURE switch is the row's own child; the Analyze one lives inside its labelled cluster.
    const switches = rows.map((r) => r.querySelector(":scope > .harny-switch") as HTMLButtonElement);
    // ON = exposed; the excluded one starts OFF and dimmed. The state is `aria-checked`: these are
    // switches, the same pill the server rows wear, not checkboxes.
    expect(switches.map((s) => s.getAttribute("aria-checked"))).toEqual(["true", "false"]);
    expect(rows[1].classList.contains("off")).toBe(true);
    expect(document.querySelector(".mcp-pop-count")!.textContent).toBe("1 of 2 enabled");
    expect(mcpPanelSave().disabled).toBe(true); // nothing edited yet
    // A short list does not get a search box: the filter only appears past 8 tools.
    expect(document.querySelector(".mcp-pop-filter")).toBeNull();

    switches[0].click(); // hide echo
    switches[1].click(); // expose ping
    expect(document.querySelector(".mcp-pop-count")!.textContent).toBe("1 of 2 enabled");
    expect(rows[0].classList.contains("off")).toBe(true);
    expect(mcpPanelSave().disabled).toBe(false);

    posted.length = 0;
    mcpPanelSave().click();
    // ONE message: the session's scope holds BOTH answers (`off` and `analyze`), so they are written
    // together — and the config file is not touched at all (the file only seeds a new session).
    expect(posted).toHaveLength(1);
    expect(posted[0]).toEqual({ type: "setMcpToolSelection", server: "test", enabled: ["ping"], analyze: [] });

    // The host's answer closes the panel (it has already re-pushed the fresh state).
    hostMessage({ type: "mcpToolSelectionSaved", server: "test", ok: true });
    expect((document.getElementById("mcp-tools-popover") as HTMLElement).classList.contains("hidden")).toBe(true);
  });

  it("All / None flip the whole list, and All on a clean server disables Save again", async () => {
    await loadView();
    pushMcpTools([{ name: "echo" }, { name: "ping" }]); // nothing excluded: the default
    (document.querySelector(".mcp-tools-btn") as HTMLButtonElement).click();
    const pseudo = (label: string) =>
      [...document.querySelectorAll<HTMLButtonElement>("#mcp-tools-popover button")].find(
        (b) => b.textContent === label,
      )!;

    pseudo("None").click();
    expect(document.querySelector(".mcp-pop-count")!.textContent).toBe("0 of 2 enabled");
    expect(mcpPanelSave().disabled).toBe(false);

    pseudo("All").click();
    expect(document.querySelector(".mcp-pop-count")!.textContent).toBe("2 of 2 enabled");
    // Back to what is saved: nothing to write.
    expect(mcpPanelSave().disabled).toBe(true);

    pseudo("Cancel").click();
    expect((document.getElementById("mcp-tools-popover") as HTMLElement).classList.contains("hidden")).toBe(true);
  });

  it("the per-tool control IS the server's switch — same class, same role, same meaning", async () => {
    // The report: the popover asked "is this tool on in this conversation?" with a checkbox while the
    // card above asked the SAME question with a pill. Two visual languages for one question, three
    // rows apart. They now share `harny-switch` outright, so they cannot drift back — and BOTH pills of
    // a row are that same switch, one per question.
    await loadView();
    pushMcpTools([{ name: "echo" }, { name: "ping", excluded: true }]);
    const serverSwitch = document.querySelector("#mcp-list .harny-switch") as HTMLButtonElement;
    expect(serverSwitch).toBeTruthy();

    (document.querySelector(".mcp-tools-btn") as HTMLButtonElement).click();
    const all = [...document.querySelectorAll<HTMLButtonElement>("#mcp-tools-popover .harny-switch")];
    expect(all).toHaveLength(4); // two rows × (exposure + Analyze)
    for (const sw of all) {
      // The CLASS is the contract (it brings the pill, the knob, the accent, the disabled state):
      // asserting it per element is what makes "identical to the server toggle" a testable claim.
      expect(sw.className).toBe(serverSwitch.className);
      expect(sw.getAttribute("role")).toBe(serverSwitch.getAttribute("role"));
      expect(sw.hasAttribute("aria-checked")).toBe(true);
    }
    // …and no checkbox is left anywhere in the form.
    expect(document.querySelectorAll("#mcp-tools-popover input[type=checkbox]")).toHaveLength(0);
  });

  it("a refused save keeps the panel open with the draft intact", async () => {
    await loadView();
    pushMcpTools([{ name: "echo" }, { name: "ping" }]);
    (document.querySelector(".mcp-tools-btn") as HTMLButtonElement).click();
    (document.querySelector("#mcp-tools-popover .mcp-pop-row .harny-switch") as HTMLButtonElement).click();
    mcpPanelSave().click();
    hostMessage({ type: "mcpToolSelectionSaved", server: "test", ok: false });
    const pop = document.getElementById("mcp-tools-popover") as HTMLElement;
    expect(pop.classList.contains("hidden")).toBe(false);
    expect(document.querySelector(".mcp-pop-status")!.textContent).toContain("Save failed");
    // The choice is still there: losing the draft on a write error would be cruel.
    const sw = document.querySelector("#mcp-tools-popover .mcp-pop-row .harny-switch") as HTMLButtonElement;
    expect(sw.getAttribute("aria-checked")).toBe("false");
  });

  it("Save is refused while a run is working (a reconnect would swap the live tool list)", async () => {
    await loadView();
    pushMcpTools([{ name: "echo" }, { name: "ping" }]);
    (document.querySelector(".mcp-tools-btn") as HTMLButtonElement).click();
    (document.querySelector("#mcp-tools-popover .mcp-pop-row .harny-switch") as HTMLButtonElement).click();
    hostMessage({ type: "status", active: true });
    posted.length = 0;
    mcpPanelSave().click();
    expect(posted.some((m) => (m as { type?: string }).type === "setMcpToolSelection")).toBe(false);
    expect(document.querySelector(".mcp-pop-status")!.textContent).toContain("Stop the run first");
  });

  it("a long tool list gets a filter, and typing narrows the rows", async () => {
    await loadView();
    const many = Array.from({ length: 10 }, (_, i) => ({
      name: `tool_${i}`,
      description: i === 3 ? "special needle" : "plain",
    }));
    pushMcpTools(many);
    (document.querySelector(".mcp-tools-btn") as HTMLButtonElement).click();
    const filter = document.querySelector("#mcp-tools-popover .mcp-pop-filter") as HTMLInputElement;
    expect(filter).toBeTruthy();
    expect(document.querySelectorAll("#mcp-tools-popover .mcp-pop-row")).toHaveLength(10);

    const shownNames = () =>
      [...document.querySelectorAll("#mcp-tools-popover .mcp-pop-name")].map((n) => n.textContent);
    filter.value = "tool_1";
    filter.dispatchEvent(new Event("input"));
    expect(shownNames()).toEqual(["tool_1"]);

    // The description is searched too, not just the name.
    filter.value = "needle";
    filter.dispatchEvent(new Event("input"));
    expect(shownNames()).toEqual(["tool_3"]);

    filter.value = "zzz";
    filter.dispatchEvent(new Event("input"));
    expect(document.querySelector(".mcp-pop-empty")!.textContent).toContain("No tool matches");

    // The draft lives OUTSIDE the DOM, so a toggle survives the rows being rebuilt.
    filter.value = "";
    filter.dispatchEvent(new Event("input"));
    (document.querySelector("#mcp-tools-popover .mcp-pop-row .harny-switch") as HTMLButtonElement).click();
    filter.value = "tool_4";
    filter.dispatchEvent(new Event("input"));
    expect(document.querySelector(".mcp-pop-count")!.textContent).toBe("9 of 10 enabled");
    expect(mcpPanelSave().disabled).toBe(false);
  });

  it("a server with no tools shows the empty state instead of a broken list", async () => {
    await loadView();
    pushMcpTools([], 0);
    const btn = document.querySelector(".mcp-tools-btn") as HTMLButtonElement;
    expect(btn.textContent).toBe("(0 tools)");
    btn.click();
    expect(document.querySelector("#mcp-tools-popover .mcp-pop-empty")!.textContent).toBe("(no tools)");
    expect(document.querySelector(".mcp-pop-count")!.textContent).toBe("0 of 0 enabled");
    expect(mcpPanelSave().disabled).toBe(true);
  });

  it("a save from the MCP editor keeps the keys the form does not edit", async () => {
    await loadView();
    hostMessage({
      type: "mcpServers",
      data: {
        servers: {
          stdio: {
            command: "node",
            args: ["s.js"],
            analyze: "read-only",
            excludeTools: ["drop"],
            analyzeTools: ["read_query"],
          },
          remote: { url: "https://x/mcp", headers: { A: "1" } },
        },
        statuses: [],
      },
      open: true,
    });
    posted.length = 0;
    (document.getElementById("mcp-save") as HTMLButtonElement).click();
    const first = posted.find((m) => (m as { type?: string }).type === "saveMcpServers") as any;
    // Neither list has a control in THIS form: they must survive it untouched (a save from here
    // used to rebuild the server and drop the keys it did not know about).
    expect(first.servers.stdio).toEqual({
      command: "node",
      args: ["s.js"],
      analyze: "read-only",
      excludeTools: ["drop"],
      analyzeTools: ["read_query"],
      enabled: true,
    });

    // The HTTP server has no command: saving must not turn it into a broken stdio one,
    // and its URL/headers now have controls — they come back from their own fields.
    const sel = document.getElementById("mcp-select") as HTMLSelectElement;
    sel.value = "remote";
    sel.dispatchEvent(new Event("change"));
    posted.length = 0;
    (document.getElementById("mcp-save") as HTMLButtonElement).click();
    const second = posted.find((m) => (m as { type?: string }).type === "saveMcpServers") as any;
    expect(second.servers.remote).toEqual({ url: "https://x/mcp", headers: { A: "1" }, enabled: true });
    expect(second.servers.remote.command).toBeUndefined();
    expect(second.servers.remote.args).toBeUndefined();
  });

  it("an HTTP server is created from the URL field, and the stdio keys are dropped", async () => {
    await loadView();
    hostMessage({
      type: "mcpServers",
      data: { servers: { local: { command: "node", args: ["s.js"] } }, statuses: [] },
      open: true,
    });
    const url = document.getElementById("mcp-url") as HTMLInputElement;
    const command = document.getElementById("mcp-command") as HTMLInputElement;
    // A stdio server loads with its URL box empty…
    expect(url.value).toBe("");
    expect(command.value).toBe("node");

    // …and typing a URL turns it into an HTTP one: the leftover command MUST go, or the
    // normalizer (which prefers `command`) would keep reading it as stdio.
    url.value = "https://mcp.deepwiki.com/mcp";
    posted.length = 0;
    (document.getElementById("mcp-save") as HTMLButtonElement).click();
    const saved = posted.find((m) => (m as { type?: string }).type === "saveMcpServers") as any;
    expect(saved.servers.local).toEqual({ url: "https://mcp.deepwiki.com/mcp", enabled: true });
  });

  it("headers are edited as KEY=VALUE (or KEY: VALUE) and an emptied box clears them", async () => {
    await loadView();
    hostMessage({
      type: "mcpServers",
      data: { servers: { remote: { url: "https://x/mcp", headers: { A: "1" } } }, statuses: [] },
      open: true,
    });
    const headers = document.getElementById("mcp-headers") as HTMLTextAreaElement;
    expect(headers.value).toBe("A=1"); // what was saved is what you edit

    headers.value = "Authorization: Bearer abc\nX-Trace=on";
    posted.length = 0;
    (document.getElementById("mcp-save") as HTMLButtonElement).click();
    const saved = posted.find((m) => (m as { type?: string }).type === "saveMcpServers") as any;
    expect(saved.servers.remote.headers).toEqual({ Authorization: "Bearer abc", "X-Trace": "on" });

    // Empty box = no headers at all (not an empty object in the file).
    headers.value = "";
    posted.length = 0;
    (document.getElementById("mcp-save") as HTMLButtonElement).click();
    const cleared = posted.find((m) => (m as { type?: string }).type === "saveMcpServers") as any;
    expect(cleared.servers.remote.headers).toBeUndefined();
  });

  it("a new server with NEITHER a URL nor a command is kept as it was (no transport to write)", async () => {
    await loadView();
    hostMessage({
      type: "mcpServers",
      data: { servers: { only: { url: "https://x/mcp" } }, statuses: [] },
      open: true,
    });
    // Clear the URL without typing a command: writing `{}` would delete the server.
    (document.getElementById("mcp-url") as HTMLInputElement).value = "";
    posted.length = 0;
    (document.getElementById("mcp-save") as HTMLButtonElement).click();
    const saved = posted.find((m) => (m as { type?: string }).type === "saveMcpServers") as any;
    expect(saved.servers.only).toEqual({ url: "https://x/mcp", enabled: true });
  });

  it("the MCP editor's Save is refused while a run is working (it reconnects the servers)", async () => {
    await loadView();
    hostMessage({ type: "mcpServers", data: { servers: { one: { command: "node" } }, statuses: [] }, open: true });
    hostMessage({ type: "status", active: true });
    posted.length = 0;
    (document.getElementById("mcp-save") as HTMLButtonElement).click();
    // No save went out, and the reason is on screen (the Test line is the modal's status).
    expect(posted.some((m) => (m as { type?: string }).type === "saveMcpServers")).toBe(false);
    expect((document.getElementById("mcp-test-result") as HTMLElement).textContent).toContain(
      "Stop the run before saving",
    );
  });

  it("Test works for an HTTP server: a URL needs no command", async () => {
    // The bug this pins down: Test required a `command`, so every remote server — the form
    // filled in correctly, command legitimately empty — was told "Enter a command first".
    await loadView();
    hostMessage({ type: "mcpServers", data: { servers: {}, statuses: [] }, open: true });
    (document.getElementById("mcp-name") as HTMLInputElement).value = "complex";
    (document.getElementById("mcp-url") as HTMLInputElement).value =
      "https://mcpplaygroundonline.com/mcp-complex-server";
    posted.length = 0;
    (document.getElementById("mcp-test") as HTMLButtonElement).click();
    const msg = posted.find((m) => (m as { type?: string }).type === "testMcpServer") as any;
    expect(msg).toBeTruthy();
    expect(msg.server.url).toBe("https://mcpplaygroundonline.com/mcp-complex-server");
    expect(msg.server.command).toBeUndefined();
    expect((document.getElementById("mcp-test-result") as HTMLElement).textContent).toBe("Testing…");
  });

  it("Test refuses a server with NEITHER a command nor a URL", async () => {
    await loadView();
    hostMessage({ type: "mcpServers", data: { servers: {}, statuses: [] }, open: true });
    posted.length = 0;
    (document.getElementById("mcp-test") as HTMLButtonElement).click();
    expect(posted.some((m) => (m as { type?: string }).type === "testMcpServer")).toBe(false);
    const text = (document.getElementById("mcp-test-result") as HTMLElement).textContent ?? "";
    expect(text).toContain("command");
    expect(text).toContain("URL");
  });

  it("each MCP row has a SWITCH for THIS SESSION, and clicking it edits that session's scope", async () => {
    // Two different facts: `enabled: false` in the config is the MACHINE's (not installed here),
    // the switch is the CONVERSATION's. It must not write the config, and it must not depend on it
    // for the ON state — that is what the scope adds.
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        contextWindow: 128000,
        mcp: {
          servers: { a: { command: "node" }, b: { command: "node", enabled: false } },
          statuses: [
            { name: "a", ok: true, enabled: true, toolCount: 2 },
            { name: "b", ok: true, enabled: false, toolCount: 0 },
          ],
        },
      },
    });
    // The host says: this session uses `a` and not `b`.
    hostMessage({ type: "toolScope", scope: { mcp: ["a"], off: [] } });
    const sw = [...document.querySelectorAll<HTMLButtonElement>("#mcp-list .harny-switch")];
    expect(sw.map((s) => s.getAttribute("role"))).toEqual(["switch", "switch"]);
    // The knob position IS the state (the CSS reads aria-checked), so the switch cannot lie.
    expect(sw.map((s) => s.getAttribute("aria-checked"))).toEqual(["true", "false"]);
    // A server the CONFIG disables cannot be switched on here: it is not installed.
    expect(sw.map((s) => s.disabled)).toEqual([false, true]);
    // …and the name carries no state of its own any more: the leading ● is gone.
    expect(document.querySelector("#mcp-list .mcp-name")!.textContent).toBe("a");

    posted.length = 0;
    sw[0].click();
    expect(posted).toContainEqual({ type: "setToolScope", scope: { mcp: [], off: [], analyze: [] } });
    // Nothing global is written by the switch.
    expect(posted.some((m) => (m as { type?: string }).type === "toggleMcpServer")).toBe(false);
  });

  it("the MCP switches dim while a run is working and come back when it stops", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        contextWindow: 128000,
        mcp: {
          servers: { a: { command: "node" } },
          statuses: [{ name: "a", ok: true, enabled: true, toolCount: 1 }],
        },
      },
    });
    const sw = () => document.querySelector("#mcp-list .harny-switch") as HTMLButtonElement;
    expect(sw().disabled).toBe(false);

    hostMessage({ type: "status", active: true });
    expect(sw().disabled).toBe(true);
    expect(tipTextOf(sw())).toContain("Stop the run first");
    posted.length = 0;
    sw().click();
    expect(posted.some((m) => (m as { type?: string }).type === "toggleMcpServer")).toBe(false);

    hostMessage({ type: "status", active: false });
    expect(sw().disabled).toBe(false);
    expect(tipTextOf(sw())).toContain("Use a in this session");
  });

  it("the MCP card keeps its rows when nothing changed (they used to be rebuilt under the cursor)", async () => {
    await loadView();
    const push = (statuses: unknown[]) =>
      hostMessage({
        type: "config",
        config: {
          provider: "openai",
          model: "gpt-4o",
          hasKey: true,
          contextWindow: 128000,
          mcp: { servers: { a: { command: "node" } }, statuses },
        },
      });
    push([{ name: "a", ok: true, enabled: true, toolCount: 2 }]);
    const row = document.querySelector("#mcp-list .mcp-status") as HTMLElement;
    // A config push arrives often (metrics, tokens): the same mcp section must not replace
    // the nodes, or a click lands on a row that was removed a millisecond earlier.
    push([{ name: "a", ok: true, enabled: true, toolCount: 2 }]);
    expect(document.querySelector("#mcp-list .mcp-status")).toBe(row);

    // A real change (the server failed) still redraws.
    push([{ name: "a", ok: false, enabled: true, toolCount: 0, error: "boom" }]);
    expect(document.querySelector("#mcp-list .mcp-status")).not.toBe(row);
  });

  it("a long MCP error stays ONE element with the full text in the tooltip", async () => {
    // The row is one line (CSS): a whole npm log used to wrap to three lines and change the
    // card's height, moving the control stack while the user was clicking.
    await loadView();
    const long = "npm error " + "x".repeat(400);
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        contextWindow: 128000,
        mcp: {
          servers: { a: { command: "node" } },
          statuses: [{ name: "a", ok: false, enabled: true, toolCount: 0, error: long }],
        },
      },
    });
    const details = document.querySelectorAll("#mcp-list .mcp-detail");
    expect(details).toHaveLength(1);
    expect(details[0].textContent).toBe(long);
    expect((details[0] as HTMLElement).title).toBe(long);
  });

  it("a slider paints the accent fill under its knob (--fill follows the value)", async () => {
    await loadView();
    const par = document.getElementById("par-range") as HTMLInputElement;
    // The initial state comes from a config push, which sets .value PROGRAMMATICALLY: no input
    // event fires, so the render pass has to paint it (the fill would otherwise sit at 0%).
    expect(par.style.getPropertyValue("--fill")).not.toBe("");

    // The track runs 1..100 with the top stop meaning "no cap", so a cap of 40 is 39/99 of the
    // way and a cap of 99 is NOT the end: the fill follows the thumb, not the cap's arithmetic.
    const fill = (): number => parseFloat(par.style.getPropertyValue("--fill"));
    par.value = "40";
    par.dispatchEvent(new Event("input", { bubbles: true }));
    expect(fill()).toBeCloseTo(39.39, 1);

    par.value = "99";
    par.dispatchEvent(new Event("input", { bubbles: true }));
    expect(fill()).toBeCloseTo(98.99, 1);

    par.value = "100"; // the sentinel: the only position that reaches the end
    par.dispatchEvent(new Event("input", { bubbles: true }));
    expect(fill()).toBe(100);
  });

  it("a PARTIAL config push repaints the fill too (this is what changing the model sends)", async () => {
    // The bug on screen: after a model change the context slider's knob sat at 100% while the
    // orange fill stopped at 67%. That push writes `.value` from its own handler, never through
    // renderViewState — so the reconciliation must also hang off the message itself.
    await loadView();
    const range = document.getElementById("ctx-range") as HTMLInputElement;

    hostMessage({ type: "config", config: { contextWindow: 1000000, maxContextWindow: 1000000 } });

    const min = Number(range.min || 0);
    const pct = ((Number(range.value) - min) / (Number(range.max || 100) - min)) * 100;
    expect(range.value).toBe("1000000");
    expect(range.style.getPropertyValue("--fill")).toBe(`${pct}%`);
  });

  it("dragging a slider still drives the panel (value → label), whatever the CSS does", async () => {
    // The mechanics, end to end: `input` on the range must reach the app's own handler. This is
    // the guard against a styling change quietly killing the control.
    await loadView();
    const range = document.getElementById("ctx-range") as HTMLInputElement;
    const label = document.getElementById("ctx-value") as HTMLInputElement;
    range.value = "32000";
    range.dispatchEvent(new Event("input", { bubbles: true }));
    expect(label.value).toContain("32");
    expect(range.style.getPropertyValue("--fill")).not.toBe("");
  });

  it("a slider with a non-zero min paints its fill from the min, not from zero", async () => {
    await loadView();
    // #out-range starts well above 0: a naive (value / max) would pin it to the top instead of
    // showing the real position — the classic range-fill bug.
    const out = document.getElementById("out-range") as HTMLInputElement;
    expect(Number(out.min)).toBeGreaterThan(0);
    out.value = out.min;
    out.dispatchEvent(new Event("input", { bubbles: true }));
    expect(out.style.getPropertyValue("--fill")).toBe("0%");
    out.value = out.max;
    out.dispatchEvent(new Event("input", { bubbles: true }));
    expect(out.style.getPropertyValue("--fill")).toBe("100%");
  });

  it("a modal opener repaints the fill of the sliders whose values it just wrote", async () => {
    // The compaction opener writes .value from the DRAFT (no input event fires, and no config
    // push follows), so without its own paint the track would keep the previous fill. Stale
    // state is simulated by removing the variable, which is exactly what "never painted" means.
    await loadView();
    const thr = document.getElementById("compact-threshold-input") as HTMLInputElement;
    thr.style.removeProperty("--fill");
    (document.getElementById("compact-settings-btn") as HTMLButtonElement).click();
    const min = Number(thr.min || 0);
    const pct = ((Number(thr.value) - min) / (Number(thr.max || 100) - min)) * 100;
    expect(thr.style.getPropertyValue("--fill")).toBe(`${pct}%`);
  });

  it("the two compaction knobs are INDEPENDENT: moving the trigger leaves the landing one alone", async () => {
    // The bug: the landing slider's max was derived from the trigger, so shrinking it made the
    // browser clamp the WIDGET while the draft kept the old value — the label and the knob
    // disagreed, and every later write put the knob back where the stale draft pointed.
    await loadView();
    (document.getElementById("compact-settings-btn") as HTMLButtonElement).click();
    const trigger = document.getElementById("compact-threshold-input") as HTMLInputElement;
    const landing = document.getElementById("compact-target-input") as HTMLInputElement;
    expect(landing.max).toBe("100");

    // Take MANUAL control first: in AUTO the landing point follows the trigger by definition.
    landing.value = "30";
    landing.dispatchEvent(new Event("input", { bubbles: true }));
    expect((document.getElementById("compact-target-value") as HTMLInputElement).value).toBe("30");

    trigger.value = "20";
    trigger.dispatchEvent(new Event("input", { bubbles: true }));

    expect(landing.value).toBe("30"); // untouched by the other knob
    expect(landing.max).toBe("100"); // …and its range never shrinks under the finger
  });

  it("a landing point at or above the trigger is said in the label and clamped when saved", async () => {
    await loadView();
    (document.getElementById("compact-settings-btn") as HTMLButtonElement).click();
    const trigger = document.getElementById("compact-threshold-input") as HTMLInputElement;
    const landing = document.getElementById("compact-target-input") as HTMLInputElement;
    const box = document.getElementById("compact-target-value") as HTMLInputElement;
    const note = document.getElementById("compact-note") as HTMLElement;

    trigger.value = "40";
    trigger.dispatchEvent(new Event("input", { bubbles: true }));
    landing.value = "90";
    landing.dispatchEvent(new Event("input", { bubbles: true }));

    // The consequence is visible BEFORE saving, in the note — the box keeps the number you chose…
    expect(box.value).toBe("90");
    expect(note.textContent).toContain("it is saved as 39%");
    posted.length = 0;
    (document.getElementById("compact-settings-save") as HTMLButtonElement).click();
    // …and that is exactly what is stored.
    expect(posted).toContainEqual({ type: "setCompactionTarget", value: 39 });
  });

  it("the note under the knobs follows the EFFECTS, at both limits", async () => {
    // The sliders are free, so the consequences are told here — before Save, not after.
    await loadView();
    (document.getElementById("compact-settings-btn") as HTMLButtonElement).click();
    const trigger = document.getElementById("compact-threshold-input") as HTMLInputElement;
    const landing = document.getElementById("compact-target-input") as HTMLInputElement;
    const note = document.getElementById("compact-note") as HTMLElement;

    // Everything compatible: nothing to say.
    trigger.value = "60";
    trigger.dispatchEvent(new Event("input", { bubbles: true }));
    landing.value = "20";
    landing.dispatchEvent(new Event("input", { bubbles: true }));
    expect(note.textContent).toBe("");

    // Above the trigger: says it frees nothing and what will be stored.
    landing.value = "90";
    landing.dispatchEvent(new Event("input", { bubbles: true }));
    expect(note.textContent).toContain("would free nothing");
    expect(note.textContent).toContain("saved as 59%");

    // Below the floor the host reported (8%): the other limit.
    hostMessage({
      type: "compactionPreview",
      thresholdPercent: 60,
      targetPercent: 20,
      minTargetPercent: 8,
      aboveThreshold: true,
    });
    landing.value = "4";
    landing.dispatchEvent(new Event("input", { bubbles: true }));
    expect(note.textContent).toContain("nothing left to free");
    expect(note.textContent).toContain("saved as 0%");

    // …and it clears again as soon as the pair makes sense.
    landing.value = "20";
    landing.dispatchEvent(new Event("input", { bubbles: true }));
    expect(note.textContent).toBe("");
  });

  it("what Save stores is what the next open shows: the EFFECTIVE landing point, not the draft", async () => {
    // The whole rule, one round trip: pick a landing point above the trigger, save, reopen.
    await loadView();
    const open = () => (document.getElementById("compact-settings-btn") as HTMLButtonElement).click();
    open();
    const trigger = document.getElementById("compact-threshold-input") as HTMLInputElement;
    const landing = document.getElementById("compact-target-input") as HTMLInputElement;
    const box = document.getElementById("compact-target-value") as HTMLInputElement;

    trigger.value = "40";
    trigger.dispatchEvent(new Event("input", { bubbles: true }));
    landing.value = "90";
    landing.dispatchEvent(new Event("input", { bubbles: true }));
    (document.getElementById("compact-settings-save") as HTMLButtonElement).click();

    expect(posted).toContainEqual({ type: "setCompactionTarget", value: 39 });
    open();
    expect(landing.value).toBe("39"); // the stored (effective) value, not the 90 you dragged
    expect(box.value).toBe("39"); // and the box says the same thing the slider does
    expect(document.getElementById("compact-note")?.textContent).toBe(""); // no consequence to announce
    expect(document.getElementById("compact-note")?.textContent).toBe(""); // nothing to warn about now
  });

  it("Cancel throws the draft away: nothing of the pair survives", async () => {
    // The promise the modal makes ("nothing here applies until you press Save") must hold for the
    // landing knob too now that the two are independent.
    await loadView();
    const open = () => (document.getElementById("compact-settings-btn") as HTMLButtonElement).click();
    open();
    const trigger = document.getElementById("compact-threshold-input") as HTMLInputElement;
    const landing = document.getElementById("compact-target-input") as HTMLInputElement;
    trigger.value = "50";
    trigger.dispatchEvent(new Event("input", { bubbles: true }));
    landing.value = "25";
    landing.dispatchEvent(new Event("input", { bubbles: true }));
    (document.getElementById("compact-settings-cancel") as HTMLButtonElement).click();

    open();
    expect(trigger.value).toBe("80"); // the stored trigger
    expect(landing.value).toBe("10"); // …and AUTO, an eighth of it
  });

  it("Save stores the DRAFT, never the widget: a stray .value cannot override your choice", async () => {
    // Reading the widget was how an AUTO value got stored as an explicit choice once the old code
    // had rewritten the slider behind the draft. A programmatic write must count for nothing.
    await loadView();
    (document.getElementById("compact-settings-btn") as HTMLButtonElement).click();
    const landing = document.getElementById("compact-target-input") as HTMLInputElement;
    landing.value = "30";
    landing.dispatchEvent(new Event("input", { bubbles: true }));
    landing.value = "5"; // no event: not a decision, just a stray write
    posted.length = 0;
    (document.getElementById("compact-settings-save") as HTMLButtonElement).click();
    expect(posted).toContainEqual({ type: "setCompactionTarget", value: 30 });
  });

  it("the tools panel has a SECOND switch per tool: declared read-only in Analyze", async () => {
    // Two questions, two switches — the SAME pill for both, the second one labelled "Analyze": what
    // the model sees, and what may run in ANALYZE (an include list: default-deny).
    await loadView();
    pushMcpTools([{ name: "read_query", readOnly: true, analyzeFlag: true }, { name: "drop_table" }]);
    (document.querySelector(".mcp-tools-btn") as HTMLButtonElement).click();
    const runs = [...document.querySelectorAll<HTMLButtonElement>("#mcp-tools-popover .mcp-pop-analyze .harny-switch")];
    expect(runs).toHaveLength(2);
    // The first is declared by THIS session (on), the second is refused in Analyze (off).
    expect(runs.map((s) => s.getAttribute("aria-checked"))).toEqual(["true", "false"]);
    expect(runs.map((s) => s.disabled)).toEqual([false, false]);

    posted.length = 0;
    runs[1].click(); // declare drop_table read-only: legal, it is this session's word
    const saveBtn = document.querySelector(
      "#mcp-tools-popover .mcp-pop-actions button:last-child",
    ) as HTMLButtonElement;
    saveBtn.click();
    expect(posted).toEqual([
      {
        type: "setMcpToolSelection",
        server: "test",
        enabled: ["read_query", "drop_table"],
        analyze: ["read_query", "drop_table"],
      },
    ]);
  });

  it("a tool allowed by the SERVER declaration shows an INHERITED Analyze switch (not a rule of ours)", async () => {
    await loadView();
    // The server is declared read-only, so every tool of it runs: `readOnly` is true and there is
    // NO per-session entry (`analyzeFlag` absent). The switch must say so, not fake a rule of ours.
    pushMcpTools([{ name: "read_query", readOnly: true }]);
    (document.querySelector(".mcp-tools-btn") as HTMLButtonElement).click();
    const run = document.querySelector("#mcp-tools-popover .mcp-pop-analyze .harny-switch") as HTMLButtonElement;
    expect(run.getAttribute("aria-checked")).toBe("true");
    // Inherited, so it is locked and says where it comes from.
    expect(run.disabled).toBe(true);
    expect(tipTextOf(run)).toContain("declares every tool of it read-only");
  });

  it("a tool hidden from the model has an INERT Analyze switch: nothing to allow", async () => {
    // A hidden tool is not offered to the model at all, so its Analyze flag cannot do anything.
    // Showing a live switch there would promise a policy that does not exist.
    await loadView();
    pushMcpTools([{ name: "read_query", readOnly: true, analyzeFlag: true }]);
    (document.querySelector(".mcp-tools-btn") as HTMLButtonElement).click();
    const sw = document.querySelector("#mcp-tools-popover .mcp-pop-row > .harny-switch") as HTMLButtonElement;
    const run = document.querySelector("#mcp-tools-popover .mcp-pop-analyze .harny-switch") as HTMLButtonElement;
    expect(run.disabled).toBe(false);
    expect(run.getAttribute("aria-checked")).toBe("true");

    sw.click(); // hide it from the model
    expect(run.disabled).toBe(true);
    expect(run.getAttribute("aria-checked")).toBe("false"); // nothing runs: not read-only
    expect(tipTextOf(run)).toContain("switch the tool on first");

    sw.click(); // show it again: the switch comes back with the SAVED declaration
    expect(run.disabled).toBe(false);
    expect(run.getAttribute("aria-checked")).toBe("true");
  });
});

describe("harness-injected prompts", () => {
  it("renders ONLY the non-typed (harness) messages as light-blue 'Nudge' bubbles", async () => {
    await loadView();
    hostMessage({
      type: "refresh",
      messages: [
        { role: "user", harness: true, content: "**Parallel is ON** but you did NOT delegate.", timestamp: 1 },
        { role: "user", content: "a normal message I typed", timestamp: 2 },
      ],
    });
    const harnessEl = document.querySelector(".msg.user.harness") as HTMLElement;
    expect(harnessEl).toBeTruthy();
    expect(harnessEl.querySelector(".harness-robot")).toBeNull();
    expect(harnessEl.querySelector(".harness-label")?.textContent).toBe("Nudge");
    // Markdown is rendered (not plain text) and there is NO ✂ cut key.
    expect(harnessEl.querySelector(".harness-md strong")?.textContent).toContain("Parallel is ON");
    expect(harnessEl.querySelector(".harness-md")?.textContent).toContain("did NOT delegate");
    expect(harnessEl.querySelector(".truncate-at")).toBeNull();
    // No pill AT ALL, copy key included: a nudge is the harness talking, not the reader — there
    // is nothing there of yours to take. (The pill now means "actions on this bubble", and a
    // nudge has none: not even the harmless half.)
    expect(harnessEl.querySelector(".msg-actions")).toBeNull();
    // The typed message keeps the NORMAL orange bubble (no harness marker).
    const typed = document.querySelector(".msg.user:not(.harness)") as HTMLElement;
    expect(typed).toBeTruthy();
    expect(typed.querySelector(".harness-label")).toBeNull();
    expect(document.querySelectorAll(".msg.user.harness").length).toBe(1);
  });

  it("renders a harness nudge LIVE from the harnessNudge message", async () => {
    await loadView();
    hostMessage({ type: "harnessNudge", content: "**Stop** repeating and act." });
    const el = document.querySelector(".msg.user.harness") as HTMLElement;
    expect(el).toBeTruthy();
    expect(el.querySelector(".harness-label")?.textContent).toBe("Nudge");
    expect(el.querySelector(".harness-md strong")?.textContent).toContain("Stop");
  });
});
describe("the context-window checkpoint in the transcript", () => {
  // Everything before the pair is out of the window; everything after it is in.
  const PAST = [
    { role: "user", content: "first question", timestamp: 1 },
    { role: "assistant", content: "first answer", timestamp: 2 },
  ];
  const CHECKPOINT = [
    { role: "user", content: "Summary of past interactions", timestamp: 3, synthetic: true },
    { role: "assistant", content: "## Goal\ncarried", timestamp: 4, synthetic: true },
  ];

  it("marks where the window starts, saying how much sits above it", async () => {
    await loadView();
    hostMessage({
      type: "refresh",
      messages: [...PAST, ...CHECKPOINT, { role: "user", content: "after", timestamp: 5 }],
    });

    const divider = document.querySelector(".ctx-divider") as HTMLElement;
    expect(divider).toBeTruthy();
    expect(divider.textContent).toContain("2 messages above");
    // It sits immediately ABOVE the checkpoint: the line the window opens under.
    expect(divider.nextElementSibling?.classList.contains("synthetic-summary")).toBe(true);
  });

  it("renders the checkpoint pair as ONE object: a label and its summary body", async () => {
    await loadView();
    hostMessage({
      type: "refresh",
      messages: [...PAST, ...CHECKPOINT, { role: "user", content: "after", timestamp: 5 }],
    });

    const label = document.querySelector(".msg.user.synthetic-summary") as HTMLElement;
    expect(label).toBeTruthy();
    expect(label.querySelector(".synthetic-icon")).toBeTruthy();
    // The summary is the BODY of that card, not an answer the model just gave.
    const body = document.querySelector(".msg.assistant.synthetic-body") as HTMLElement;
    expect(body).toBeTruthy();
    expect(body.textContent).toContain("carried");
    // Exactly one card, and the body is the message right after the label.
    expect(document.querySelectorAll(".msg.assistant.synthetic-body").length).toBe(1);
    expect(label.nextElementSibling).toBe(body);
    // The message after the checkpoint is a NORMAL bubble again.
    expect(document.querySelectorAll(".msg.assistant.synthetic-body").length).toBe(1);
  });

  it("renders none of it while no compaction has happened", async () => {
    await loadView();
    hostMessage({
      type: "refresh",
      messages: [
        ...PAST,
        { role: "user", content: "after", timestamp: 5 },
        { role: "assistant", content: "ok", timestamp: 6 },
      ],
    });

    expect(document.querySelector(".ctx-divider")).toBeNull();
    expect(document.querySelector(".msg.assistant.synthetic-body")).toBeNull();
    expect(document.querySelector(".msg.user.synthetic-summary")).toBeNull();
  });

  it("counts only what is ABOVE the checkpoint (and never the checkpoint itself)", async () => {
    await loadView();
    // A second compaction folded the first pair in: the transcript now holds the
    // whole past, ONE pair, and the active tail.
    hostMessage({
      type: "refresh",
      messages: [
        { role: "user", content: "antichissima", timestamp: 1 },
        { role: "assistant", content: "old answer", timestamp: 2 },
        { role: "user", content: "Old summary", timestamp: 3, synthetic: true },
        { role: "assistant", content: "old state", timestamp: 4, synthetic: true },
        { role: "user", content: "in mezzo", timestamp: 5 },
        { role: "assistant", content: "replica", timestamp: 6 },
        { role: "user", content: "Summary of past interactions", timestamp: 7, synthetic: true },
        { role: "assistant", content: "## Goal\nnew", timestamp: 8, synthetic: true },
        { role: "user", content: "last", timestamp: 9 },
      ],
    });

    const dividers = document.querySelectorAll(".ctx-divider");
    expect(dividers.length).toBe(1); // ONE marker: only the newest checkpoint bounds the window
    // 4 non-synthetic messages sit above the newest pair (the old pair is not counted).
    expect(dividers[0].textContent).toContain("4 messages above");
    expect(document.querySelectorAll(".msg.assistant.synthetic-body").length).toBe(1);
    // The OLD pair is folded into ONE dim row instead of being rendered as a card again:
    // its content already lives in the newest summary, and the pile of half-cards was
    // exactly what a session that shrank several times built up.
    expect(document.querySelectorAll(".msg.user.synthetic-summary").length).toBe(1);
    expect(document.querySelector(".old-summaries")?.textContent).toContain("1 earlier summary");
  });

  it("leaves a pointer to the card where the reader is — and none when nothing compacted", async () => {
    await loadView();
    hostMessage({
      type: "refresh",
      messages: [...PAST, ...CHECKPOINT, { role: "user", content: "after", timestamp: 5 }],
    });

    // The card opens the window, which puts it several screens ABOVE the bottom: the
    // compaction would otherwise have no visible effect where the reader is looking.
    hostMessage({ type: "compactDone", ok: true });
    const hint = document.querySelector(".compacted-hint button") as HTMLElement;
    expect(hint).toBeTruthy();
    expect(hint.textContent).toContain("the summary is above");

    // A compaction that moved nothing must not leave that claim behind.
    document.querySelector(".compacted-hint")?.remove();
    hostMessage({ type: "compactDone", ok: false });
    expect(document.querySelector(".compacted-hint")).toBeNull();
  });

  it("ignores compaction and interruption news from a session that is NOT on screen", async () => {
    await loadView();
    hostMessage({ type: "refresh", messages: PAST });
    const before = document.getElementById("messages")!.innerHTML;

    // Two sessions run at once and the host summarizes each on its own, so news about `b`
    // arrives while the tab on screen is `a`. The host now names the session on every
    // session-scoped post; without reading that name these would draw a "Compacting…"
    // bubble, a card pointer and a red "interrupted" row into SOMEBODY ELSE'S transcript
    // — and clear its working state, making a live turn look dead.
    hostMessage({ type: "compactStart", sessionId: "b" });
    hostMessage({ type: "compactDone", ok: true, sessionId: "b" });
    hostMessage({ type: "interrupted", sessionId: "b" });

    expect(document.getElementById("messages")!.innerHTML).toBe(before);
    expect(document.querySelector(".compacted-hint")).toBeNull();
    expect(document.body.textContent).not.toContain("Processing interrupted");

    // …and the SAME news for the session on screen is still honoured (the guard drops by
    // identity, it does not mute the channel).
    hostMessage({ type: "compactDone", ok: true, sessionId: "a" });
    expect(document.querySelector(".compacted-hint")).toBeTruthy();
  });
});
describe("version in the main screen", () => {
  it("shows the version in the empty hero", async () => {
    setupDom({ openIds: [], activeId: undefined, messages: [], version: "0.1.0" });
    await loadView();
    expect(document.querySelector(".empty-hero .empty-version")?.textContent).toBe("v0.1.0");
  });

  it("omits the version line when unknown", async () => {
    setupDom({ openIds: [], activeId: undefined, messages: [] });
    await loadView();
    expect(document.querySelector(".empty-hero .empty-version")).toBeNull();
  });
});
describe("in-panel alert modal", () => {
  it("shows the alert and OK responds true", async () => {
    await loadView();
    hostMessage({
      type: "modal",
      modalId: 7,
      kind: "alert",
      alertKind: "info",
      title: "Name already in use",
      message: "A session named X already exists.",
    });
    const modal = document.getElementById("alert-modal") as HTMLDivElement;
    expect(modal.classList.contains("hidden")).toBe(false);
    expect(document.getElementById("alert-title")?.textContent).toBe("Name already in use");
    expect(document.getElementById("alert-message")?.textContent).toContain("already exists");
    (document.getElementById("alert-ok") as HTMLButtonElement).click();
    expect(posted).toContainEqual({ type: "modalResponse", id: 7, value: true });
    expect(modal.classList.contains("hidden")).toBe(true);
  });

  it("confirm shows Cancel; cancel and Escape respond false", async () => {
    await loadView();
    hostMessage({
      type: "modal",
      modalId: 3,
      kind: "alert",
      alertKind: "confirm",
      title: "Delete session",
      message: "Delete session X?",
      confirmText: "Delete",
    });
    expect((document.getElementById("alert-ok") as HTMLButtonElement).textContent).toBe("Delete");
    (document.getElementById("alert-cancel") as HTMLButtonElement).click();
    expect(posted).toContainEqual({ type: "modalResponse", id: 3, value: false });

    hostMessage({
      type: "modal",
      modalId: 4,
      kind: "alert",
      alertKind: "confirm",
      title: "T",
      message: "M",
      confirmText: "OK",
    });
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(posted).toContainEqual({ type: "modalResponse", id: 4, value: false });
  });

  it("single-button alerts hide the Cancel key", async () => {
    await loadView();
    hostMessage({ type: "modal", modalId: 1, kind: "alert", alertKind: "error", title: "E", message: "M" });
    expect((document.getElementById("alert-cancel") as HTMLButtonElement).style.display).toBe("none");
  });

  it("extra answers come from the HOST and respond with their own value", async () => {
    await loadView();
    // The trash asks three things at once: the modal has to relay WHICH one was
    // clicked, not just "confirmed".
    hostMessage({
      type: "modal",
      modalId: 11,
      kind: "alert",
      alertKind: "confirm",
      title: "Delete or empty session",
      message: "What do you want to do?",
      confirmText: "Delete",
      extraActions: [
        { value: "rewind", text: "Rewind", title: "no summary yet", disabled: true },
        { value: "empty", text: "Empty", title: "drop the transcript" },
      ],
    });
    const extras = document.querySelectorAll<HTMLButtonElement>("#alert-modal .alert-extra");
    expect(extras).toHaveLength(2);
    expect(extras[0].textContent).toBe("Rewind");
    // Disabled, not hidden: a choice that cannot apply still names itself.
    expect(extras[0].disabled).toBe(true);
    expect(extras[0].title).toBe("no summary yet");
    extras[0].click(); // a disabled button answers nothing
    expect(posted.some((m: any) => m.type === "modalResponse")).toBe(false);
    extras[1].click();
    expect(posted).toContainEqual({ type: "modalResponse", id: 11, value: "empty" });
    expect((document.getElementById("alert-modal") as HTMLDivElement).classList.contains("hidden")).toBe(true);
  });

  it("a later alert does not inherit the previous question's extra answers", async () => {
    await loadView();
    hostMessage({
      type: "modal",
      modalId: 12,
      kind: "alert",
      alertKind: "confirm",
      title: "T",
      message: "M",
      extraActions: [{ value: "empty", text: "Empty" }],
    });
    expect(document.querySelectorAll("#alert-modal .alert-extra")).toHaveLength(1);
    (document.getElementById("alert-cancel") as HTMLButtonElement).click();
    hostMessage({ type: "modal", modalId: 13, kind: "alert", alertKind: "confirm", title: "T2", message: "M2" });
    expect(document.querySelectorAll("#alert-modal .alert-extra")).toHaveLength(0);
    // …and the plain confirm still answers true/false.
    (document.getElementById("alert-ok") as HTMLButtonElement).click();
    expect(posted).toContainEqual({ type: "modalResponse", id: 13, value: true });
  });
});

it("updates the context-window slider + label from the host-pushed value", async () => {
  await loadView();
  const label = document.getElementById("ctx-value") as HTMLInputElement;
  expect(label.value).toBe("128000");
  hostMessage({
    type: "config",
    config: { provider: "openai", model: "m", hasKey: true, models: [], providerModels: [], contextWindow: 131072 },
  });
  // The BOX keeps the EXACT value; the slider sits on the nearest step.
  expect(label.value).toBe("131072");
});

it("presence/frequency sliders render, post on drag and reset to Auto", async () => {
  await loadView();
  hostMessage({
    type: "config",
    config: {
      provider: "openai",
      model: "gpt-4o",
      hasKey: true,
      models: [],
      providerModels: [],
      presencePenalty: 1.5,
      frequencyPenalty: 0.5,
    },
  });
  const p = document.getElementById("presence-range") as HTMLInputElement;
  const pv = document.getElementById("presence-value") as HTMLInputElement;
  const fv = document.getElementById("freq-value") as HTMLInputElement;
  expect(pv.value).toBe("1.5");
  expect(fv.value).toBe("0.5");
  p.value = "1.6";
  p.dispatchEvent(new Event("input"));
  expect(pv.value).toBe("1.6"); // live mirror
  p.dispatchEvent(new Event("change"));
  expect(posted).toContainEqual({ type: "setPresencePenalty", value: 1.6 });
  (document.getElementById("freq-auto") as HTMLButtonElement).click();
  expect(posted).toContainEqual({ type: "setFrequencyPenalty", value: null });
  // Auto = the box is BLANK (the placeholder says Auto) and the button carries the state.
  expect(fv.value).toBe("");
  expect((document.getElementById("freq-auto") as HTMLButtonElement).getAttribute("aria-pressed")).toBe("true");
  // Auto SNAPS the slider to the knob's default (0 for a penalty).
  expect((document.getElementById("freq-range") as HTMLInputElement).value).toBe("0");
});

describe("Esc closes the TOP-MOST overlay (LIFO)", () => {
  const stats = { pageCount: 100, freePages: 50, pageSize: 4096, bytesFree: 204800, bytesTotal: 409600, ratio: 0.5 };

  it("closes the Compact modal, NOT the All-sessions modal underneath it", async () => {
    await loadView();
    // Open All sessions, then the shared Compact modal ON TOP of it.
    hostMessage({ type: "sessionsManager", sessions: [], show: true });
    hostMessage({ type: "modal", modalId: 5, kind: "dbVacuum", threshold: 20, minFreeMB: 128, stats });
    const sessions = document.getElementById("sessions-modal") as HTMLElement;
    const vacuum = document.getElementById("db-vacuum-modal") as HTMLElement;
    expect(sessions.classList.contains("hidden")).toBe(false);
    expect(vacuum.classList.contains("hidden")).toBe(false);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    // The LAST opened (Compact) closes; the one underneath stays.
    expect(vacuum.classList.contains("hidden")).toBe(true);
    expect(sessions.classList.contains("hidden")).toBe(false);

    // A second Esc then closes All sessions.
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(sessions.classList.contains("hidden")).toBe(true);
  });
});
