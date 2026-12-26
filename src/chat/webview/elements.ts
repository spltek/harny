/**
 * THE PANEL'S ELEMENTS: every node `view.ts` reaches for, looked up ONCE and named.
 *
 * The page is a static document (`view-html.ts`) and the panel's modules all take their elements
 * as arguments, so somebody has to do the looking up: that somebody is this file alone. Keeping
 * the whole id → node table here means a renamed element is one edit, a new panel module gets its
 * nodes handed to it, and the wiring script below is nothing but wiring.
 *
 * The bag is deliberately a plain object with the SAME field names the wiring uses: destructuring
 * it in `view.ts` leaves every call-site unchanged.
 *
 * Two details are load-bearing and easy to undo by accident:
 *  - `modeItems` and `insertHintLabel` are SCOPED queries. A `.mode-item` elsewhere on the page is
 *    a different control; and the insert hint's pill holds a hidden sizer beside its label, so the
 *    label has to be picked out of the word element, never queried page-wide.
 *  - the two mode icons are SVG nodes, so they are looked up as elements rather than as an HTML
 *    tag the document never had.
 */
import type { InitState } from "./state";

/** The page's nodes the panel talks to, each one named for the role it plays there. */
export interface PanelElements {
  sessionsEl: HTMLDivElement;
  sessionSearchInput: HTMLInputElement;
  sessionSearchRow: HTMLDivElement;
  sessionHead: HTMLDivElement;
  sessionsGearBtn: HTMLButtonElement;
  newSessionBtn: HTMLButtonElement;
  tabsEl: HTMLDivElement;
  /** Overlay shown while a session is being loaded/activated (see showVeil in page-gestures.ts). */
  switchVeil: HTMLElement | null;
  messagesEl: HTMLDivElement;
  /** The pulsing working indicator: a REAL footer glued below the transcript (NOT a bubble in the
   *  flow), shown/hidden instead of being appended/removed. */
  workingBar: HTMLDivElement;
  inputEl: HTMLTextAreaElement;
  slashMenu: HTMLDivElement;
  ctlToggle: HTMLDivElement;
  collapseAllBtn: HTMLButtonElement;
  focusModeBtn: HTMLButtonElement;
  autoscrollBtn: HTMLButtonElement;
  modeSelectEl: HTMLDivElement;
  modeBtn: HTMLButtonElement;
  modeBtnLabel: HTMLSpanElement;
  modeBtnIconAnalyze: SVGSVGElement;
  modeBtnIconAgent: SVGSVGElement;
  /** The tail's other face: a padlock instead of the chevron while the run holds the mode. */
  modeBtnLock: HTMLSpanElement;
  modeMenu: HTMLDivElement;
  modeItems: HTMLButtonElement[];
  parallelBtn: HTMLButtonElement;
  sendBtn: HTMLButtonElement;
  insertHint: HTMLSpanElement;
  insertHintWord: HTMLSpanElement;
  /** The visible label INSIDE the pill: the pill also holds a hidden sizer (the wider of the two
   *  labels) so the box keeps its width — writing to the pill itself would wipe that sizer. */
  insertHintLabel: HTMLSpanElement;
  abortBtn: HTMLButtonElement;
  attachBtn: HTMLButtonElement;
  modelBtn: HTMLButtonElement;
  compactBtn: HTMLButtonElement;
  compactThresholdLabel: HTMLSpanElement;
  compactSettingsBtn: HTMLButtonElement;
  helpToggle: HTMLButtonElement;
  pendingArea: HTMLElement;
  pendingSection: HTMLElement;
  pendingHead: HTMLElement;
  pendingHeadText: HTMLElement;
  findBar: HTMLDivElement;
  findInput: HTMLInputElement;
  findCount: HTMLSpanElement;
  findPrev: HTMLButtonElement;
  findNext: HTMLButtonElement;
  findClose: HTMLButtonElement;
  ctxMenu: HTMLDivElement;
}

/**
 * Look one node up by id (or by a selector inside a scope), named for the type the page gives it.
 * The casts live HERE and not at every call: casting at the call-site would put the id inside an
 * `as` expression, and the mutation runner skips `as` expressions whole (a `TSAsExpression` counts
 * as a type node) — every id in the table below would then go unmutated. Through a helper the ids
 * stay bare string arguments, which is exactly where a renamed element has to be caught.
 */
function byId<T extends HTMLElement>(doc: Document, id: string): T {
  return doc.getElementById(id) as T;
}

function bySelector<T extends Element>(scope: ParentNode, selector: string): T {
  return scope.querySelector(selector) as T;
}

/** Every node the panel drives, by id (and the two scoped ones by their own lookup). */
export function collectElements(doc: Document): PanelElements {
  const modeMenu = byId<HTMLDivElement>(doc, "mode-menu");
  const insertHintWord = byId<HTMLSpanElement>(doc, "insert-hint-word");
  return {
    sessionsEl: byId<HTMLDivElement>(doc, "sessions"),
    sessionSearchInput: byId<HTMLInputElement>(doc, "session-search"),
    sessionSearchRow: byId<HTMLDivElement>(doc, "session-search-row"),
    sessionHead: byId<HTMLDivElement>(doc, "session-head"),
    sessionsGearBtn: byId<HTMLButtonElement>(doc, "sessions-gear-btn"),
    newSessionBtn: byId<HTMLButtonElement>(doc, "new-session"),
    tabsEl: byId<HTMLDivElement>(doc, "tabs"),
    switchVeil: doc.getElementById("switch-veil"),
    messagesEl: byId<HTMLDivElement>(doc, "messages"),
    workingBar: byId<HTMLDivElement>(doc, "working-bar"),
    inputEl: byId<HTMLTextAreaElement>(doc, "user-input"),
    slashMenu: byId<HTMLDivElement>(doc, "slash-menu"),
    ctlToggle: byId<HTMLDivElement>(doc, "ctl-toggle"),
    collapseAllBtn: byId<HTMLButtonElement>(doc, "collapse-all"),
    focusModeBtn: byId<HTMLButtonElement>(doc, "focus-mode"),
    autoscrollBtn: byId<HTMLButtonElement>(doc, "autoscroll"),
    modeSelectEl: byId<HTMLDivElement>(doc, "mode-select"),
    modeBtn: byId<HTMLButtonElement>(doc, "mode-btn"),
    modeBtnLabel: byId<HTMLSpanElement>(doc, "mode-btn-label"),
    modeBtnIconAnalyze: bySelector<SVGSVGElement>(doc, "#mode-btn-icon-analyze"),
    modeBtnIconAgent: bySelector<SVGSVGElement>(doc, "#mode-btn-icon-agent"),
    modeBtnLock: byId<HTMLSpanElement>(doc, "mode-btn-lock"),
    modeMenu,
    modeItems: Array.from(modeMenu.querySelectorAll<HTMLButtonElement>(".mode-item")),
    parallelBtn: byId<HTMLButtonElement>(doc, "parallel-btn"),
    sendBtn: byId<HTMLButtonElement>(doc, "send-btn"),
    insertHint: byId<HTMLSpanElement>(doc, "insert-hint"),
    insertHintWord,
    insertHintLabel: bySelector<HTMLSpanElement>(insertHintWord, ".mode-pill-label"),
    abortBtn: byId<HTMLButtonElement>(doc, "abort-btn"),
    attachBtn: byId<HTMLButtonElement>(doc, "attach-btn"),
    modelBtn: byId<HTMLButtonElement>(doc, "model-btn"),
    compactBtn: byId<HTMLButtonElement>(doc, "compact-btn"),
    compactThresholdLabel: byId<HTMLSpanElement>(doc, "compact-threshold-label"),
    compactSettingsBtn: byId<HTMLButtonElement>(doc, "compact-settings-btn"),
    helpToggle: byId<HTMLButtonElement>(doc, "help-toggle"),
    pendingArea: byId<HTMLElement>(doc, "pending-area"),
    pendingSection: byId<HTMLElement>(doc, "pending-section"),
    pendingHead: byId<HTMLElement>(doc, "pending-head"),
    pendingHeadText: byId<HTMLElement>(doc, "pending-head-text"),
    findBar: byId<HTMLDivElement>(doc, "find-bar"),
    findInput: byId<HTMLInputElement>(doc, "find-input"),
    findCount: byId<HTMLSpanElement>(doc, "find-count"),
    findPrev: byId<HTMLButtonElement>(doc, "find-prev"),
    findNext: byId<HTMLButtonElement>(doc, "find-next"),
    findClose: byId<HTMLButtonElement>(doc, "find-close"),
    ctxMenu: byId<HTMLDivElement>(doc, "ctx-menu"),
  };
}

/**
 * The state the host inlined into the page, read once at load. There is NO "empty state" fallback:
 * the page is generated with its init script already filled (`view-html.ts`), so a missing or
 * unparseable one is a broken page and must fail loudly rather than boot on silent defaults.
 */
export function readInit(doc: Document): InitState {
  const script = byId<HTMLScriptElement>(doc, "harny-view-init");
  return JSON.parse(script.textContent) as InitState;
}
