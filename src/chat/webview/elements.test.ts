// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from "vitest";
import { collectElements, readInit } from "./elements";

/**
 * THE ID TABLE, asserted field by field against ids written out HERE and not read back from the
 * module: a test that iterated the module's own table would follow a renamed id straight into the
 * fixture and never notice. Every entry below is a pair the panel must not lose.
 */
const BY_ID: [keyof ReturnType<typeof collectElements>, string][] = [
  ["sessionsEl", "sessions"],
  ["sessionSearchInput", "session-search"],
  ["sessionSearchRow", "session-search-row"],
  ["sessionHead", "session-head"],
  ["sessionsGearBtn", "sessions-gear-btn"],
  ["newSessionBtn", "new-session"],
  ["tabsEl", "tabs"],
  ["switchVeil", "switch-veil"],
  ["messagesEl", "messages"],
  ["workingBar", "working-bar"],
  ["inputEl", "user-input"],
  ["slashMenu", "slash-menu"],
  ["ctlToggle", "ctl-toggle"],
  ["collapseAllBtn", "collapse-all"],
  ["focusModeBtn", "focus-mode"],
  ["autoscrollBtn", "autoscroll"],
  ["modeSelectEl", "mode-select"],
  ["modeBtn", "mode-btn"],
  ["modeBtnLabel", "mode-btn-label"],
  ["modeBtnIconAnalyze", "mode-btn-icon-analyze"],
  ["modeBtnIconAgent", "mode-btn-icon-agent"],
  ["modeBtnLock", "mode-btn-lock"],
  ["modeMenu", "mode-menu"],
  ["parallelBtn", "parallel-btn"],
  ["sendBtn", "send-btn"],
  ["insertHint", "insert-hint"],
  ["insertHintWord", "insert-hint-word"],
  ["abortBtn", "abort-btn"],
  ["attachBtn", "attach-btn"],
  ["modelBtn", "model-btn"],
  ["compactBtn", "compact-btn"],
  ["compactThresholdLabel", "compact-threshold-label"],
  ["compactSettingsBtn", "compact-settings-btn"],
  ["helpToggle", "help-toggle"],
  ["pendingArea", "pending-area"],
  ["pendingSection", "pending-section"],
  ["pendingHead", "pending-head"],
  ["pendingHeadText", "pending-head-text"],
  ["findBar", "find-bar"],
  ["findInput", "find-input"],
  ["findCount", "find-count"],
  ["findPrev", "find-prev"],
  ["findNext", "find-next"],
  ["findClose", "find-close"],
  ["ctxMenu", "ctx-menu"],
];

/** A page holding every id the panel drives, plus the two structures the scoped queries need. */
function fixture(): void {
  document.body.innerHTML = "";
  for (const [, id] of BY_ID) {
    if (id === "mode-btn-icon-analyze" || id === "mode-btn-icon-agent") continue; // svg, built below
    const el = document.createElement("div");
    el.id = id;
    document.body.appendChild(el);
  }
  for (const id of ["mode-btn-icon-analyze", "mode-btn-icon-agent"]) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.id = id;
    document.body.appendChild(svg);
  }
  for (let i = 0; i < 3; i++) {
    const item = document.createElement("button");
    item.className = "mode-item";
    document.getElementById("mode-menu")!.appendChild(item);
  }
  const label = document.createElement("span");
  label.className = "mode-pill-label";
  document.getElementById("insert-hint-word")!.appendChild(label);
}

describe("collectElements", () => {
  beforeEach(fixture);

  it("finds every node by the id the page gives it", () => {
    const bag = collectElements(document);
    for (const [field, id] of BY_ID) {
      // The fixture must really hold the element, or a wrong lookup would compare null to null.
      expect(document.getElementById(id), id).not.toBeNull();
      expect(bag[field], `${field} → #${id}`).toBe(document.getElementById(id));
    }
  });

  it("hands back the svg icons as the svg nodes themselves", () => {
    const bag = collectElements(document);
    expect(bag.modeBtnIconAnalyze.tagName).toBe("svg");
    expect(bag.modeBtnIconAgent.tagName).toBe("svg");
    expect(bag.modeBtnIconAnalyze).not.toBe(bag.modeBtnIconAgent);
  });

  it("takes the mode items from inside the menu only", () => {
    const stray = document.createElement("button");
    stray.className = "mode-item";
    document.body.appendChild(stray);
    const bag = collectElements(document);
    expect(bag.modeItems).toHaveLength(3);
    expect(bag.modeItems).toEqual(Array.from(document.querySelectorAll("#mode-menu .mode-item")));
    expect(bag.modeItems).not.toContain(stray);
  });

  it("takes the insert hint's label from inside the word, not the page", () => {
    const decoy = document.createElement("span");
    decoy.className = "mode-pill-label";
    document.body.insertBefore(decoy, document.body.firstChild);
    const bag = collectElements(document);
    expect(bag.insertHintLabel).toBe(document.getElementById("insert-hint-word")!.querySelector(".mode-pill-label"));
    expect(bag.insertHintLabel).not.toBe(decoy);
  });

  it("leaves the veil nullable: a page without it still collects the rest", () => {
    document.getElementById("switch-veil")!.remove();
    const bag = collectElements(document);
    expect(bag.switchVeil).toBeNull();
    expect(bag.messagesEl).toBe(document.getElementById("messages"));
  });
});

describe("readInit", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  function script(text: string): void {
    const el = document.createElement("script");
    el.id = "harny-view-init";
    el.type = "application/json";
    el.textContent = text;
    document.body.appendChild(el);
  }

  it("parses the state the host inlined", () => {
    script(JSON.stringify({ activeId: "a", openIds: ["a"], sessions: [], messages: [] }));
    expect(readInit(document).activeId).toBe("a");
    expect(readInit(document).openIds).toEqual(["a"]);
  });

  it("does not swallow malformed json: a broken page must fail loudly", () => {
    script("{oops");
    expect(() => readInit(document)).toThrow();
  });

  it("does not invent a state for an empty script either: the host always inlines one", () => {
    script("");
    expect(() => readInit(document)).toThrow();
  });

  it("keeps a state that names no active session as it came", () => {
    script(JSON.stringify({ sessions: [], openIds: [], messages: [] }));
    expect(readInit(document).activeId).toBeUndefined();
  });
});
