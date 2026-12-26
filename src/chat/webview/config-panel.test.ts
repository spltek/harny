// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createConfigPanel, type ConfigPanel, type ConfigPanelDeps } from "./config-panel";
import { createGuardrails } from "./guardrails";
import { setTip, KEY_ATTR } from "./tips";
import { switchIsOn } from "./switch";
import { setupFixture } from "../../../tests/helpers/view-harness.test-utils";
import type { ConfigState } from "./state";

/**
 * THE CONFIG PANEL on its own.
 *
 * The panel tests walk the whole webview (config in → click → message out); these pin what THIS
 * module owns: the session's tool scope as the ONE thing the MCP switches read, the redraw on a
 * scope-only change (no config push), the thinking radios and the three-state ladder behind them
 * (what the provider declares × whether a run is working), the message answers the editor and the
 * popover wait for, and the measured column count of the control stack.
 */

interface Harness {
  panel: ConfigPanel;
  posted: unknown[];
  focus: ReturnType<typeof vi.fn<() => void>>;
  skills: { setSkills: ReturnType<typeof vi.fn> };
  run: { active: boolean };
  busy: { value: boolean };
}

const el = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const rows = (): HTMLElement[] => [...el("mcp-list").querySelectorAll<HTMLElement>(".mcp-status")];
const switches = (): HTMLButtonElement[] => [...el("mcp-list").querySelectorAll<HTMLButtonElement>(".harny-switch")];
const thinkingRadios = (): HTMLInputElement[] => [
  ...document.querySelectorAll<HTMLInputElement>('input[name="thinking-level"]'),
];
const thinkingRadio = (value: string): HTMLInputElement => thinkingRadios().find((r) => r.value === value)!;

/** The panel with the real guardrails card (the column math MEASURES its row) and a recording post. */
function setup(options: { frames?: "sync" } = {}): Harness {
  const h: Harness = {
    panel: undefined as unknown as ConfigPanel,
    posted: [],
    focus: vi.fn<() => void>(),
    skills: { setSkills: vi.fn(() => []) },
    run: { active: false },
    busy: { value: false },
  };
  if (options.frames === "sync") {
    // rafThrottle coalesces a resize burst to one pass; a synchronous rAF makes that pass observable.
    (globalThis as Record<string, unknown>).requestAnimationFrame = (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    };
    (globalThis as Record<string, unknown>).cancelAnimationFrame = () => {};
  }
  const guardrails = createGuardrails({
    post: () => {},
    setTip,
    label: (key) => key,
    activeId: () => "a",
    locked: () => h.run.active,
  });
  const deps: ConfigPanelDeps = {
    post: (message) => h.posted.push(message),
    runActive: () => h.run.active,
    sessionBusy: () => h.busy.value,
    guardrails,
    slash: h.skills as unknown as ConfigPanelDeps["slash"],
    prompt: { input: el<HTMLTextAreaElement>("user-input"), focus: h.focus },
  };
  h.panel = createConfigPanel(deps);
  return h;
}

const config = (over: Partial<ConfigState> = {}): ConfigState =>
  ({
    provider: "openai",
    model: "gpt-4o",
    hasKey: true,
    models: [],
    providerModels: [],
    contextWindow: 128000,
    ...over,
  }) as ConfigState;

const MCP = {
  servers: { files: {}, search: {} },
  statuses: [
    { name: "files", ok: true, toolCount: 2, tools: [{ name: "read" }, { name: "write" }] },
    { name: "search", ok: false, error: "boom" },
  ],
};

beforeEach(() => {
  setupFixture();
});

describe("the config panel", () => {
  it("a config push paints guardrails, skills, the scope and the MCP rows — scope BEFORE the rows", () => {
    const h = setup();
    h.panel.renderControl(
      config({
        loopGuard: "high",
        skills: [
          { name: "deploy", description: "Ship it" },
          { name: "triage", description: "" },
        ],
        toolScope: { mcp: ["files"], off: [] },
        mcp: MCP as never,
      }),
    );

    // The guardrails card renders itself from the same push.
    expect(el<HTMLInputElement>("lg-high").checked).toBe(true);
    expect(el("lg-fields").classList.contains("is-off")).toBe(false);

    // One chip per skill, the description as the tip and the bare name as the fallback.
    const chips = [...el("skills-list").querySelectorAll<HTMLElement>(".skill-item")];
    expect(chips.map((c) => c.textContent)).toEqual(["🧩 deploy", "🧩 triage"]);
    expect(chips.map((c) => c.title)).toEqual(["Ship it", "triage"]);
    expect(el("skills-card").classList.contains("hidden")).toBe(false);

    // The rows are painted from the SCOPE this push carried: `files` is in the session, `search` not
    // (and it is disconnected anyway) — which only holds if the scope was adopted first.
    const [files, search] = switches();
    expect(switchIsOn(files)).toBe(true);
    expect(switchIsOn(search)).toBe(false);
    expect(rows()[0].className).toBe("mcp-status ok");
    // `search` is not in the session's scope: the row reads off, and its error stays in the detail.
    expect(rows()[1].className).toBe("mcp-status off");
    expect(el("mcp-list").children[1].querySelector(".mcp-detail")!.textContent).toBe("boom");
  });

  it("the skills list is handed to the slash menu too, and an empty list hides the card", () => {
    const h = setup();
    h.panel.renderSkills([{ name: "deploy", description: "Ship it" }]);
    expect(h.skills.setSkills).toHaveBeenCalledWith([{ name: "deploy", description: "Ship it" }]);

    h.panel.renderSkills([]);
    expect(el("skills-card").classList.contains("hidden")).toBe(true);
    expect(el("skills-list").children.length).toBe(0);
    expect(el("skills-list").textContent).toBe("");
  });

  it("the `skills` message redraws the chips; a payload with no list is the empty one", () => {
    const h = setup();
    h.panel.handle({ type: "skills", skills: [{ name: "deploy", description: "Ship it" }] });
    expect(el("skills-list").textContent).toBe("🧩 deploy");
    expect(h.skills.setSkills).toHaveBeenCalledWith([{ name: "deploy", description: "Ship it" }]);

    // No list at all: the card goes away and the slash menu loses its entries — it is not left
    // holding whatever the previous push installed.
    h.skills.setSkills.mockClear();
    h.panel.handle({ type: "skills" });
    expect(h.skills.setSkills).toHaveBeenCalledWith([]);
    expect(el("skills-list").textContent).toBe("");
    expect(el("skills-card").classList.contains("hidden")).toBe(true);
  });

  it("a config push with no skills is the empty list, not a stale one", () => {
    const h = setup();
    h.panel.renderControl(config({ mcp: MCP as never }));
    expect(h.skills.setSkills).toHaveBeenCalledWith([]);
    expect(el("skills-list").textContent).toBe("");
  });

  it("a skill chip fills the prompt with `/skill <name> `, asks for a resize and returns the caret", () => {
    const h = setup();
    h.panel.renderSkills([{ name: "deploy", description: "Ship it" }]);
    const input = el<HTMLTextAreaElement>("user-input");
    let inputs = 0;
    input.addEventListener("input", () => (inputs += 1));
    // The chip's text is taller than one line: the box drops back to auto so it can grow to fit.
    input.style.height = "40px";

    el("skills-list").querySelector<HTMLElement>(".skill-item")!.click();

    expect(input.value).toBe("/skill deploy ");
    expect(input.style.height).toBe("auto");
    expect(inputs).toBe(1);
    expect(h.focus).toHaveBeenCalledTimes(1);
  });

  it("a config push without toolScope leaves the session with no server", () => {
    const h = setup();
    h.panel.renderControl(config({ mcp: MCP as never }));
    expect(switches().map(switchIsOn)).toEqual([false, false]);
  });

  it("a SCOPE-only change redraws the rows from the last payload, with no new config push", () => {
    const h = setup();
    h.panel.renderControl(config({ mcp: MCP as never }));
    expect(switchIsOn(switches()[0])).toBe(false);

    h.panel.applyToolScope({ mcp: ["files"], off: [] });
    expect(switchIsOn(switches()[0])).toBe(true);
    expect(rows()[0].className).toBe("mcp-status ok");

    h.panel.applyToolScope({ mcp: [], off: [] });
    expect(switchIsOn(switches()[0])).toBe(false);
    expect(rows()[0].className).toBe("mcp-status off");

    // A malformed scope is the empty one, not a crash.
    h.panel.applyToolScope("nonsense" as never);
    expect(switchIsOn(switches()[0])).toBe(false);
  });

  it("a scope message arriving BEFORE any payload paints nothing: there is no list to redraw", () => {
    const h = setup();
    h.panel.applyToolScope({ mcp: ["files"], off: [] });
    expect(el("mcp-list").children.length).toBe(0);
    expect(el("mcp-card").classList.contains("hidden")).toBe(true);
  });

  it("the thinking radios: what the provider declares, what the host accepted, and the run in flight", () => {
    const h = setup();
    h.panel.renderThinkingSelect(config({ thinkingMode: "effort", thinkingLevel: "high" }));
    expect(h.panel.thinkingCapable()).toBe(true);
    expect(thinkingRadio("high").checked).toBe(true);
    expect(thinkingRadios().every((r) => !r.disabled)).toBe(true);
    expect(thinkingRadio("high").parentElement!.getAttribute(KEY_ATTR)).toBe("thinking.level");

    // A provider that declares no thinking control: the radios are dead AND say why.
    h.panel.renderThinkingSelect(config({ thinkingMode: undefined }));
    expect(h.panel.thinkingCapable()).toBe(false);
    expect(thinkingRadios().every((r) => r.disabled)).toBe(true);
    expect(thinkingRadio("low").parentElement!.getAttribute(KEY_ATTR)).toBe("thinking.unsupported");

    // A run in flight freezes them even on a provider that can think.
    h.run.active = true;
    h.panel.renderThinkingSelect(config({ thinkingMode: "bool", thinkingLevel: "medium" }));
    expect(h.panel.thinkingCapable()).toBe(true);
    expect(thinkingRadio("medium").checked).toBe(true);
    expect(thinkingRadios().every((r) => r.disabled)).toBe(true);

    // A level the host did not accept falls back to OFF, never to a radio nobody checked.
    h.panel.renderThinkingSelect(config({ thinkingMode: "bool", thinkingLevel: "bogus" as never }));
    expect(thinkingRadio("off").checked).toBe(true);
  });

  it("the two dialects that declare a thinking control by TYPE count as capable too", () => {
    const h = setup();
    for (const mode of ["type", "reasoning", "effort", "bool"] as const) {
      h.panel.renderThinkingSelect(config({ thinkingMode: mode }));
      expect(h.panel.thinkingCapable()).toBe(true);
      expect(thinkingRadios().every((r) => !r.disabled)).toBe(true);
    }
  });

  it("a radio that lost its label is skipped instead of crashing the render", () => {
    const h = setup();
    thinkingRadio("low").remove();
    h.panel.renderThinkingSelect(config({ thinkingMode: "effort", thinkingLevel: "high" }));
    expect(h.panel.thinkingCapable()).toBe(true);
    expect(thinkingRadio("high").checked).toBe(true);
    expect(thinkingRadio("high").parentElement!.getAttribute(KEY_ATTR)).toBe("thinking.level");
  });

  it("a thinking radio flip asks the host for that level — and only a valid, live, checked one", () => {
    const h = setup();
    const rogue = document.createElement("input");
    rogue.type = "radio";
    rogue.name = "thinking-level";
    rogue.value = "turbo";
    el("metrics").appendChild(rogue);
    // The radios are wired at construction: a rogue appended after it is a stranger to the panel.
    const h2 = setup();
    h.panel.renderThinkingSelect(config({ thinkingMode: "effort", thinkingLevel: "off" }));
    h2.panel.renderThinkingSelect(config({ thinkingMode: "effort", thinkingLevel: "off" }));

    const medium = thinkingRadio("medium");
    medium.checked = true;
    medium.dispatchEvent(new Event("change"));
    expect(h.posted).toEqual([{ type: "setThinkingLevel", level: "medium" }]);

    // An UNCHECKED radio saying "change" is not a choice: the browser fires the event on the one
    // being unchecked while a group swaps.
    h.posted.length = 0;
    medium.checked = false;
    medium.dispatchEvent(new Event("change"));
    expect(h.posted).toEqual([]);

    // A disabled radio does not ask for anything.
    h.panel.renderThinkingSelect(config({ thinkingMode: undefined }));
    const low = thinkingRadio("low");
    low.checked = true;
    low.dispatchEvent(new Event("change"));
    expect(h.posted).toEqual([]);

    // A radio whose value the core would reject is not a level: nothing goes out.
    h2.posted.length = 0;
    h2.panel.renderThinkingSelect(config({ thinkingMode: "effort", thinkingLevel: "off" }));
    rogue.checked = true;
    rogue.dispatchEvent(new Event("change"));
    expect(h2.posted).toEqual([]);
  });

  it("refreshMcpSwitches freezes the rows a run starting underneath them", () => {
    const h = setup();
    h.panel.renderControl(config({ mcp: MCP as never }));
    expect(switches().every((s) => !s.disabled)).toBe(true);

    h.panel.refreshMcpSwitches(true);
    expect(switches().every((s) => s.disabled)).toBe(true);

    h.panel.refreshMcpSwitches(false);
    expect(switches().every((s) => !s.disabled)).toBe(true);
  });

  it("the gear opens the editor; mcpServers opens it as asked; the overlay answers for Esc", () => {
    const h = setup();
    expect(h.panel.mcpOverlay.visible()).toBe(false);

    h.panel.handle({ type: "mcpServers", data: { servers: { files: { command: "npx" } } }, open: true });
    expect(h.panel.mcpOverlay.visible()).toBe(true);
    expect(el("mcp-modal").classList.contains("hidden")).toBe(false);

    h.panel.mcpOverlay.close();
    expect(h.panel.mcpOverlay.visible()).toBe(false);

    // Without `open` the editor stays closed (a payload is not a request to edit it).
    h.panel.handle({ type: "mcpServers", data: { servers: {} } });
    expect(h.panel.mcpOverlay.visible()).toBe(false);

    // The gear ASKS the host for the map (the modal opens on the answer, never on the click), and
    // it wipes the Test line of the last time the form was used.
    el("mcp-test-result").textContent = "❌ stale";
    el("mcp-test-result").className = "mcp-io err";
    h.posted.length = 0;
    el("mcp-configure").click();
    expect(h.posted).toEqual([{ type: "getMcpServers" }]);
    expect(el("mcp-test-result").textContent).toBe("");
    expect(el("mcp-test-result").className).toBe("mcp-io");
    // The host answers, and THAT is what opens it.
    h.panel.handle({ type: "mcpServers", data: { servers: {} }, open: true });
    expect(h.panel.mcpOverlay.visible()).toBe(true);

    // …and the same gear mid-run asks for nothing at all.
    h.panel.mcpOverlay.close();
    h.busy.value = true;
    h.posted.length = 0;
    el("mcp-configure").click();
    expect(h.posted).toEqual([]);
    expect(h.panel.mcpOverlay.visible()).toBe(false);
  });

  it("mcpSaved: a save that landed closes the editor, a refusal keeps it open and prints the reason", () => {
    const h = setup();
    h.panel.handle({ type: "mcpServers", data: { servers: {} }, open: true });

    h.panel.handle({ type: "mcpSaved", ok: false, reason: "a session is using files" });
    expect(h.panel.mcpOverlay.visible()).toBe(true);
    expect(el("mcp-test-result").textContent).toBe("❌ a session is using files");

    // A refusal with no reason must not wipe the line the user is reading.
    el("mcp-test-result").textContent = "❌ previous";
    h.panel.handle({ type: "mcpSaved", ok: false });
    expect(el("mcp-test-result").textContent).toBe("❌ previous");
    expect(h.panel.mcpOverlay.visible()).toBe(true);

    // …and neither must one whose reason is not a sentence: it is not a sentence to print.
    h.panel.handle({ type: "mcpSaved", ok: false, reason: 42 });
    expect(el("mcp-test-result").textContent).toBe("❌ previous");
    expect(h.panel.mcpOverlay.visible()).toBe(true);

    h.panel.handle({ type: "mcpSaved", ok: true });
    expect(h.panel.mcpOverlay.visible()).toBe(false);
  });

  it("the tools popover: Save closes it on success, keeps it on failure, and the two ways out close it", () => {
    const h = setup();
    h.panel.renderControl(config({ toolScope: { mcp: ["files"], off: [] }, mcp: MCP as never }));
    const openTools = (): void => el("mcp-list").querySelector<HTMLElement>(".mcp-tools-btn")!.click();
    const popover = el("mcp-tools-popover");
    const isOpen = (): boolean => !popover.classList.contains("hidden");

    openTools();
    expect(isOpen()).toBe(true);

    h.panel.handle({ type: "mcpToolSelectionSaved", ok: false });
    expect(isOpen()).toBe(true);
    expect(popover.querySelector(".mcp-pop-status")!.textContent).toBe("Save failed — see Output > Harny");

    h.panel.handle({ type: "mcpToolSelectionSaved", ok: true });
    expect(isOpen()).toBe(false);

    // Esc closes it.
    openTools();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(isOpen()).toBe(false);

    // Any other key is not a way out.
    openTools();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
    expect(isOpen()).toBe(true);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(isOpen()).toBe(false);

    // A press inside the panel is not a dismissal; one outside is.
    openTools();
    popover.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(isOpen()).toBe(true);
    document.body.click();
    expect(isOpen()).toBe(false);

    // A click anywhere while it is already closed costs nothing.
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    document.body.click();
    expect(isOpen()).toBe(false);
  });

  it("mcpTested writes the Test line: the count, the first six tools, or the error", () => {
    const h = setup();
    const result = el("mcp-test-result");

    h.panel.handle({ type: "mcpTested", ok: true, toolCount: 9, tools: ["a", "b", "c", "d", "e", "f", "g"] });
    expect(result.textContent).toBe("✅ Connected — 9 tool(s): a, b, c, d, e, f");
    expect(result.className).toBe("mcp-io ok");

    h.panel.handle({ type: "mcpTested", ok: true, toolCount: 0, tools: [] });
    expect(result.textContent).toBe("✅ Connected — 0 tool(s)");

    h.panel.handle({ type: "mcpTested", ok: false, error: "connection refused" });
    expect(result.textContent).toBe("❌ connection refused");
    expect(result.className).toBe("mcp-io err");

    h.panel.handle({ type: "mcpTested", ok: false });
    expect(result.textContent).toBe("❌ failed");
  });

  it("an unknown message is not the panel's business and changes nothing", () => {
    const h = setup();
    h.panel.handle({ type: "somethingElse", ok: true });
    expect(el("mcp-test-result").textContent).toBe("");
    expect(h.posted).toEqual([]);
  });

  it("the control columns are MEASURED from the Loop Guard row, not guessed", () => {
    // row = lgToggle.scrollWidth (1000) + lgCollapse.offsetWidth (400) + 8 = 1408; need = 1432 with
    // the card padding. Thresholds: 4 cols at 1432*4+24 = 5752, 2 cols at 1432*2+8 = 2872.
    Object.defineProperty(el("lg-toggle"), "scrollWidth", { value: 1000, configurable: true });
    Object.defineProperty(el("lg-collapse"), "offsetWidth", { value: 400, configurable: true });
    const cards = el("ctl-cards");
    const fields = el("lg-fields");
    const h = setup({ frames: "sync" });

    const lay = (avail: number): void => {
      Object.defineProperty(cards, "clientWidth", { value: avail, configurable: true });
      window.dispatchEvent(new Event("resize"));
    };

    lay(5752); // exactly the four-column threshold
    expect(cards.style.gridTemplateColumns).toBe("repeat(4, minmax(0, 1fr))");
    expect(fields.style.gridTemplateColumns).toBe("minmax(0, 1fr)");

    lay(5751); // one pixel short of four: two
    expect(cards.style.gridTemplateColumns).toBe("repeat(2, minmax(0, 1fr))");
    expect(fields.style.gridTemplateColumns).toBe("repeat(2, minmax(0, 1fr))");

    lay(2872); // exactly the two-column threshold
    expect(cards.style.gridTemplateColumns).toBe("repeat(2, minmax(0, 1fr))");

    lay(2871);
    expect(cards.style.gridTemplateColumns).toBe("repeat(1, minmax(0, 1fr))");
    expect(fields.style.gridTemplateColumns).toBe("minmax(0, 1fr)");

    // The gap, the row's +8 and the card padding each move a threshold: these three widths sit in
    // the window that only the RIGHT constant keeps at two columns.
    lay(5740);
    expect(cards.style.gridTemplateColumns).toBe("repeat(2, minmax(0, 1fr))");
    lay(5736);
    expect(cards.style.gridTemplateColumns).toBe("repeat(2, minmax(0, 1fr))");
    lay(5700);
    expect(cards.style.gridTemplateColumns).toBe("repeat(2, minmax(0, 1fr))");

    // Not laid out yet (no width): the CSS fallback stays, nothing is written over it. The row can
    // never be zero — its +8 gap makes it at least that — so this is the ONLY early exit.
    cards.style.gridTemplateColumns = "repeat(3, minmax(0, 1fr))";
    lay(0);
    expect(cards.style.gridTemplateColumns).toBe("repeat(3, minmax(0, 1fr))");
    // (the panel itself is still usable)
    expect(h.panel.thinkingCapable()).toBe(false);
  });

  it("without the control cards — and without a ResizeObserver — the panel builds and stays silent", () => {
    const RO = (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
    const fields = el("lg-fields");
    fields.style.gridTemplateColumns = "repeat(2, minmax(0, 1fr))";
    // No cards to measure — their contents are parked on the body so the guardrails card still
    // finds its own inputs: the measurement returns before it reads anything.
    const cards = el("ctl-cards");
    while (cards.firstChild) document.body.appendChild(cards.firstChild);
    cards.remove();
    // jsdom has none and the suite's setup installs one: a browser always has it, and a machine
    // without it must not lose the resize listener.
    delete (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
    try {
      const h = setup({ frames: "sync" });
      window.dispatchEvent(new Event("resize"));
      expect(fields.style.gridTemplateColumns).toBe("repeat(2, minmax(0, 1fr))");
      expect(h.panel.thinkingCapable()).toBe(false);
    } finally {
      (globalThis as { ResizeObserver?: unknown }).ResizeObserver = RO;
    }
  });

  it("the ResizeObserver of the control stack drives the same measurement", () => {
    const observed: Element[] = [];
    let fire: (() => void) | undefined;
    (globalThis as Record<string, unknown>).requestAnimationFrame = (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    };
    (globalThis as Record<string, unknown>).ResizeObserver = class {
      constructor(cb: () => void) {
        fire = cb;
      }
      observe(target: Element): void {
        observed.push(target);
      }
      disconnect(): void {}
      unobserve(): void {}
    };
    Object.defineProperty(el("lg-toggle"), "scrollWidth", { value: 1000, configurable: true });
    Object.defineProperty(el("lg-collapse"), "offsetWidth", { value: 400, configurable: true });
    Object.defineProperty(el("ctl-cards"), "clientWidth", { value: 2872, configurable: true });

    setup();
    expect(observed).toEqual([el("ctl-cards")]);
    fire?.();
    expect(el("ctl-cards").style.gridTemplateColumns).toBe("repeat(2, minmax(0, 1fr))");
    delete (globalThis as Record<string, unknown>).ResizeObserver;
  });
});
