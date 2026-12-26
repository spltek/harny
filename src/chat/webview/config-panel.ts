/**
 * THE CONFIG PANEL — everything a `config` push paints below the transcript, lifted out of
 * `view.ts` whole.
 *
 * It owns the three pieces of state no other module could hold: the session's own TOOL SCOPE
 * (which servers and which tools this session may use), the last MCP payload (so a scope-only
 * change can redraw the same list without a config push — the rows used to flicker on every push),
 * and whether the provider declares a thinking control at all (a model that cannot think keeps its
 * radios dead even with no run in flight).
 *
 * What it does NOT own is what it paints with: the guardrails card, the slash menu and the MCP
 * card / popover / editor each live in their own module; this one is the fan-out that reads a
 * config push and hands every card its half, in the order the cards depend on (the scope BEFORE
 * the MCP list, because the switches are read from it).
 */
import type { ConfigState } from "./state";
import { createMcpCard } from "./mcp-card";
import { createMcpToolsPopover } from "./mcp-tools-popover";
import { createMcpEditor } from "./mcp-editor";
import type { Guardrails } from "./guardrails";
import type { SlashMenu, SlashSkill } from "./slash-menu";
import { rafThrottle } from "./raf-throttle";
import { setTip } from "./tips";
// The SAME boundary the core uses to decide what the model receives: importing it (it is pure and
// dependency-free) is what keeps the card's switches and the request from ever disagreeing about
// which servers this session may use.
import { EMPTY_TOOL_SCOPE, normalizeToolScope, type ToolScope } from "../../core/tools/tool-scope";
// The ONE ladder of thinking levels the core validates: importing it (pure, dependency-free) is
// what keeps a radio this panel offers from being a level the host would silently drop.
import { isThinkingLevel } from "../../core/config/types";

export interface ConfigPanelDeps {
  /** The host is the only one who persists anything: every control here ASKS, it does not do. */
  post: (message: unknown) => void;
  /** Is a run live? The rows, the cards and the radios all say the same thing while it is. */
  runActive: () => boolean;
  /** Is the ACTIVE session busy? What the MCP editor refuses to save over (a save reconnects). */
  sessionBusy: () => boolean;
  /** The guardrails card: it renders itself from the push, and the column count MEASURES its row. */
  guardrails: Guardrails;
  /** The slash menu: the skill chips and the `/<name>` completions are the same list. */
  slash: Pick<SlashMenu, "setSkills">;
  /** The prompt: a skill chip fills it and a save lands the focus back there. */
  prompt: { input: HTMLTextAreaElement; focus(): void };
}

export interface ConfigPanel {
  /** A `config` push: guardrails, skills, the session scope, then the MCP list (that order). */
  renderControl(config: ConfigState): void;
  /** One chip per installed skill. */
  renderSkills(skills: SlashSkill[]): void;
  /** Adopt the scope the host reports (from a `config` push or a scope-only message). */
  applyToolScope(raw: unknown): void;
  /** The thinking level: what the provider declares, and what the host last accepted. */
  renderThinkingSelect(config: ConfigState): void;
  /** Does the provider declare a thinking control? The lock table keeps the radios dead if not. */
  thinkingCapable(): boolean;
  /** The run's chrome asks: while a run works no server switch may be flipped. */
  refreshMcpSwitches(busy: boolean): void;
  /** The MCP editor as ONE Esc target: the top-most overlay closes before the run stops. */
  mcpOverlay: { visible(): boolean; close(): void };
  /** The thinking-level radios, for the lock table's envelope rules. */
  thinkingRadios: HTMLInputElement[];
  /** The gear that opens the editor: the lock table disables it while a session works. */
  mcpConfigureBtn: HTMLButtonElement;
  /** The MCP messages — what the editor, the popover and the Test line answer to. */
  handle(msg: Record<string, unknown>): void;
}

export function createConfigPanel(deps: ConfigPanelDeps): ConfigPanel {
  const { post, runActive, guardrails } = deps;
  const { input, focus } = deps.prompt;

  const skillsCard = document.getElementById("skills-card") as HTMLDivElement;
  const skillsList = document.getElementById("skills-list") as HTMLDivElement;
  const mcpCard = document.getElementById("mcp-card") as HTMLDivElement;
  const mcpList = document.getElementById("mcp-list") as HTMLDivElement;
  const mcpToolsPopover = document.getElementById("mcp-tools-popover") as HTMLDivElement;
  const mcpConfigure = document.getElementById("mcp-configure") as HTMLButtonElement;
  const mcpModal = document.getElementById("mcp-modal") as HTMLDivElement;
  const mcpSelect = document.getElementById("mcp-select") as HTMLSelectElement;
  const mcpName = document.getElementById("mcp-name") as HTMLInputElement;
  const mcpUrl = document.getElementById("mcp-url") as HTMLInputElement;
  const mcpCommand = document.getElementById("mcp-command") as HTMLInputElement;
  const mcpArgs = document.getElementById("mcp-args") as HTMLTextAreaElement;
  const mcpEnv = document.getElementById("mcp-env") as HTMLTextAreaElement;
  const mcpHeaders = document.getElementById("mcp-headers") as HTMLTextAreaElement;
  const mcpEnabled = document.getElementById("mcp-enabled") as HTMLInputElement;
  const mcpTest = document.getElementById("mcp-test") as HTMLButtonElement;
  const mcpTestResult = document.getElementById("mcp-test-result") as HTMLSpanElement;
  const mcpAdd = document.getElementById("mcp-add") as HTMLButtonElement;
  const mcpDelete = document.getElementById("mcp-delete") as HTMLButtonElement;
  const mcpSave = document.getElementById("mcp-save") as HTMLButtonElement;
  const mcpCancel = document.getElementById("mcp-cancel") as HTMLButtonElement;
  const thinkingRadios = Array.from(document.querySelectorAll<HTMLInputElement>('input[name="thinking-level"]'));
  const ctlCardsEl = document.getElementById("ctl-cards") as HTMLDivElement;

  /** What the ACTIVE session may use, as the host last reported it. The card reads it (the switches
   *  are this session's), and `applyToolScope` is the only writer. */
  let sessionToolScope: ToolScope = EMPTY_TOOL_SCOPE;
  /** What `renderMcpCard` last drew. A config push arrives often (metrics, tokens, every session
   *  switch) and rebuilding the list each time made the rows flicker and re-create themselves while
   *  the user was clicking in the card. Same data → same DOM. */
  let lastMcpConfig: ConfigState["mcp"] | undefined;
  /** Does the provider declare a thinking control (bool/effort)? */
  let thinkingCapable = false;

  // ── Responsive column count for the control stack ──
  // The Loop Guard sensitivity row is `nowrap`, so it IS the minimum card width:
  // instead of guessing a breakpoint in rem (which drifts with the font), MEASURE
  // the row and pick 1 / 2 / 4 columns so the text never overflows its card.
  // CSS media queries stay as the fallback for the very first paint.
  function layoutControlColumns(): void {
    if (!ctlCardsEl || !guardrails.lgFields || !guardrails.lgToggle) return;
    const avail = ctlCardsEl.clientWidth;
    // MEASURE the INTRINSIC row: the radios' content width (scrollWidth keeps
    // reporting the real content width even when the toggle is clipped by
    // overflow:hidden) PLUS the chevron and the head gap. Measuring the head row
    // itself would report its USED — already shrunk — width, which collapses
    // everything to a single column.
    const row = guardrails.lgToggle.scrollWidth + (guardrails.lgCollapse ? guardrails.lgCollapse.offsetWidth : 0) + 8;
    // Not laid out yet: keep the CSS fallback. (The row itself cannot be zero — the +8 gap above
    // makes it at least 8 — so there is only one guard.)
    if (!avail) return;
    const GAP = 8;
    const CARD_PAD = 24; // 2x10px card padding + slack
    const need = row + CARD_PAD;
    let cols = 1;
    if (need * 4 + GAP * 3 <= avail) cols = 4;
    else if (need * 2 + GAP <= avail) cols = 2;
    ctlCardsEl.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
    // The parameter fields follow: 2 columns only when the card is half-width.
    guardrails.lgFields.style.gridTemplateColumns = cols === 2 ? "repeat(2, minmax(0, 1fr))" : "minmax(0, 1fr)";
  }
  // Coalesced to one layout pass per frame: `layoutControlColumns` reads clientWidth/scrollWidth on
  // the control cards (forced layout) on every resize event of the gesture.
  const layoutControlColumnsSoon = rafThrottle(layoutControlColumns);
  if (typeof ResizeObserver !== "undefined") new ResizeObserver(layoutControlColumnsSoon).observe(ctlCardsEl);
  window.addEventListener("resize", layoutControlColumnsSoon);

  function renderControl(config: ConfigState): void {
    // The card owns its own widgets, its state and its messages: hand it the push.
    guardrails.render(config);
    renderSkills(config.skills ?? []);
    // BEFORE the MCP list: the switches and the tool checkboxes are read from the scope, so it must
    // already be the one this config describes (adopting it also redraws, which is why the render
    // below is what the user actually sees).
    sessionToolScope = normalizeToolScope(config.toolScope) ?? EMPTY_TOOL_SCOPE;
    renderMcpCard(config.mcp);
  }

  /** One chip per installed skill; clicking fills the prompt with `/skill <name> `
   * so the host can activate it deterministically (bypassing the model's choice). */
  function renderSkills(skills: SlashSkill[]): void {
    deps.slash.setSkills(skills);
    skillsCard.classList.toggle("hidden", skills.length === 0);
    skillsList.innerHTML = "";
    for (const s of skills) {
      const item = document.createElement("span");
      item.className = "skill-item";
      item.textContent = "🧩 " + s.name;
      item.title = s.description || s.name;
      item.addEventListener("click", () => {
        input.value = `/skill ${s.name} `;
        input.style.height = "auto";
        input.dispatchEvent(new Event("input"));
        focus();
      });
      skillsList.appendChild(item);
    }
  }

  /** Adopt the scope the host reports (from a `config` push or a scope-only message). */
  function applyToolScope(raw: unknown): void {
    sessionToolScope = normalizeToolScope(raw) ?? EMPTY_TOOL_SCOPE;
    // The switches and the tool checkboxes are derived from it: redraw them from the last payload,
    // without waiting for another config push. With NO payload yet the card is drawn empty, which
    // is exactly the card's initial state — no branch worth writing.
    renderMcpCard(lastMcpConfig);
  }

  // The MCP card lives in `./mcp-card`: rows, the session switch, the `(N/M tools)` button and the
  // status line. This module keeps what the card cannot own — the tools popover (a draft), the
  // editor modal, and the messages.
  const mcpCardUi = createMcpCard({
    card: mcpCard,
    list: mcpList,
    post: (message) => post(message as never),
    openTools: (anchor, server, tools) => mcpTools.show(anchor, server, tools),
  });

  /** The card's ONE entry point: it remembers the payload, so a SCOPE-only change can redraw the
   *  same list without waiting for another config push (see applyToolScope). */
  function renderMcpCard(mcp: ConfigState["mcp"] | undefined): void {
    lastMcpConfig = mcp;
    mcpCardUi.render(mcp, sessionToolScope, runActive());
  }

  // The tools popover lives in `./mcp-tools-popover`: the draft, the filter, the counts, the two
  // switches per tool (the session's exposure and the session's Analyze declaration) and the Save
  // as INTENT.
  //
  // `busy` is passed as a GETTER: the popover outlives the moment it was built — a run can start
  // underneath it, and a captured boolean would go stale exactly when it matters.
  const mcpTools = createMcpToolsPopover({
    popover: mcpToolsPopover,
    post: (message) => post(message as never),
    busy: () => runActive(),
  });

  // A click anywhere outside the popover dismisses it. No `hidden` check: hiding a popover that is
  // already hidden is a no-op (its draft is already gone), so the branch could never be seen.
  document.addEventListener("click", (e) => {
    if (e.target instanceof Node && mcpToolsPopover.contains(e.target)) return;
    mcpTools.hide();
  });
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") mcpTools.hide();
  });

  // The MCP editor lives in `./mcp-editor`: the local draft of the server map, the form, the Test
  // line, and the save as the WHOLE map (with the keys the form does not edit preserved).
  //
  // `busy` is a GETTER: the modal can be open when a run starts, and saving reconnects every server.
  const mcpEditor = createMcpEditor({
    modal: mcpModal,
    backdrop: mcpModal.querySelector(".mcp-backdrop"),
    select: mcpSelect,
    name: mcpName,
    url: mcpUrl,
    command: mcpCommand,
    args: mcpArgs,
    env: mcpEnv,
    headers: mcpHeaders,
    enabled: mcpEnabled,
    add: mcpAdd,
    del: mcpDelete,
    save: mcpSave,
    cancel: mcpCancel,
    test: mcpTest,
    testResult: mcpTestResult,
    post: (message) => post(message as never),
    busy: () => deps.sessionBusy(),
  });

  // The gear that opens the editor. `open()` repeats the mid-run guard: the button is already
  // disabled by the lock table, and this is the same rule one level down.
  mcpConfigure.addEventListener("click", () => mcpEditor.open());

  // ── Thinking level (reasoning effort, generalized across providers) ──
  function renderThinkingSelect(c: ConfigState): void {
    const mode = c.thinkingMode;
    const enabled = mode === "bool" || mode === "effort" || mode === "type" || mode === "reasoning";
    thinkingCapable = enabled;
    const level = c.thinkingLevel && isThinkingLevel(c.thinkingLevel) ? c.thinkingLevel : "off";
    for (const r of thinkingRadios) {
      r.disabled = runActive() || !enabled;
      r.checked = r.value === level;
      // The card sits on the LABEL (the radio itself has no box to hover) and says WHY it is dead
      // when the provider declares no thinking control.
      if (r.parentElement) setTip(r.parentElement, enabled ? "thinking.level" : "thinking.unsupported");
    }
  }
  for (const r of thinkingRadios) {
    r.addEventListener("change", () => {
      if (!r.checked || r.disabled) return;
      const level = r.value;
      if (!isThinkingLevel(level)) return;
      post({ type: "setThinkingLevel", level });
    });
  }

  const mcpOverlay = {
    visible: (): boolean => !mcpModal.classList.contains("hidden"),
    close: (): void => mcpEditor.close(),
  };

  function handle(msg: Record<string, unknown>): void {
    switch (msg.type) {
      case "skills":
        renderSkills((msg.skills as SlashSkill[]) || []);
        break;
      case "mcpServers":
        mcpEditor.render((msg.data || {}) as ConfigState["mcp"], msg.open === true);
        break;
      case "mcpSaved":
        // A refused save says WHY (a running session is using the server being removed), and the
        // editor stays exactly as the user left it.
        if (msg.ok) mcpEditor.close();
        else if (typeof msg.reason === "string" && msg.reason) mcpEditor.error(msg.reason);
        break;
      case "mcpToolSelectionSaved":
        // The tools panel's Save: success closes it, failure keeps the draft and says why.
        mcpTools.saved(msg.ok === true);
        break;
      case "mcpTested":
        mcpTestResult.className = "mcp-io " + (msg.ok ? "ok" : "err");
        mcpTestResult.textContent = msg.ok
          ? `✅ Connected — ${msg.toolCount} tool(s)${Array.isArray(msg.tools) && msg.tools.length > 0 ? ": " + (msg.tools as string[]).slice(0, 6).join(", ") : ""}`
          : `❌ ${msg.error ?? "failed"}`;
        break;
    }
  }

  return {
    renderControl,
    renderSkills,
    applyToolScope,
    renderThinkingSelect,
    thinkingCapable: () => thinkingCapable,
    refreshMcpSwitches: (busy) => mcpCardUi.refreshSwitches(busy),
    mcpOverlay,
    thinkingRadios,
    mcpConfigureBtn: mcpConfigure,
    handle,
  };
}
