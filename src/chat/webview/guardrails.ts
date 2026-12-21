import type { ConfigState } from "./state";
import { createNumberField, type NumberField } from "./num-field";
import { rafThrottle } from "./raf-throttle";
import type { Vars } from "../../i18n";

/**
 * The GUARDRAILS card: the per-session parallel cap and the Loop Guard sensitivity.
 *
 * Both are persisted ON THE SESSION (not the config file): they tune how THIS conversation runs.
 * Undefined loopGuard = the "medium" preset. The card owns its widgets, its state and its
 * messages; the panel owns the card's place in the lock table (what a working run freezes) and
 * the responsive measurement of the row it is.
 */

const DEFAULT_PARALLEL = 4;

type LoopGuardLevel = "off" | "low" | "medium" | "high";

/**
 * Legacy name persisted by older sessions: read-only migration, same behaviour as "medium". The
 * host migrates it too (normalizeLoopGuardSensitivity); this keeps a webview that receives a
 * stale push on the right radio.
 */
function normalizeLgLevel(value: unknown): LoopGuardLevel {
  if (value === "off" || value === "low" || value === "high") return value;
  return "medium";
}

/**
 * The biggest cap. It is one BELOW the track's top on purpose: 100 is not a cap, it is where the
 * track says "no cap" — and a cap that means the same as the sentinel next door is a cap nobody
 * can describe. The host still validates 0..100 and 4 is the default.
 */
const PARALLEL_MAX = 99;

/**
 * The TRACK's last stop — ONE PAST the domain, and not a cap at all: it means "no cap".
 *
 * The scale used to run 0..100 with 0 = no cap, which put the most PERMISSIVE value at the most
 * restrictive end: the leftmost stop is where a slider says "the least", and it said "the most".
 * A slider reads less → more, so "no cap" belongs after the biggest cap there is, not before the
 * smallest. Hence a sentinel POSITION, translated to 0 in exactly one place.
 */
const PARALLEL_NO_LIMIT = PARALLEL_MAX + 1;

/**
 * A CAP, 1..99. Zero never comes out of here: it is the WIRE's word for "no cap", not a number
 * on the track — and a typed `0` is a number like any other, so it lands on the first stop.
 */
function clampParallelCap(v: number): number {
  if (!Number.isFinite(v)) return DEFAULT_PARALLEL;
  return Math.min(PARALLEL_MAX, Math.max(1, Math.trunc(v)));
}

/** Position on the track → cap. The sentinel is the only way a slider can produce a 0. */
function capFromTrack(pos: number): number {
  return pos >= PARALLEL_NO_LIMIT ? 0 : clampParallelCap(pos);
}

// The Loop Guard FIELDS (below the sensitivity row): the preset values exposed as editable
// numbers. The host sends the ranges + preset values, so this panel never duplicates them.
// Editing a field tunes the LIVE guard only: the values are deliberately NOT saved (neither on
// the session nor in the config file), so experimenting with the thresholds is throw-away.
// Picking a sensitivity level resets the fields to that preset (the new baseline).
type LgRange = { key: string; min: number; max: number; step: number; integer: boolean };

export interface GuardrailsDeps {
  /** The panel's single way out (a `vscode.postMessage`). */
  post(message: unknown): void;
  /** The shared hover card, keyed by catalog entry (see src/i18n/). */
  setTip(el: HTMLElement, key: string, args?: Vars): void;
  /** The catalog label for a key, or "" when the catalog has no word for it. */
  label(key: string): string;
  /** The session on screen: the Loop Guard fields belong to it. */
  activeId(): string | undefined;
  /** The working-run lock, which wins over everything else. */
  locked(): boolean;
}

export interface Guardrails {
  /** The elements the panel's lock table freezes while the session works. */
  readonly parRange: HTMLInputElement;
  readonly parValue: HTMLInputElement;
  readonly lgRadios: readonly HTMLInputElement[];
  /** The elements the responsive column measurement reads. */
  readonly lgCollapse: HTMLButtonElement;
  readonly lgFields: HTMLDivElement;
  readonly lgToggle: HTMLDivElement;
  /** A config push: the cap, the level, the transcript flag, then the presets and the ranges. */
  render(config: ConfigState): void;
  /** The lock was taken or released: re-apply the OFF/locked state of the fields. */
  syncEnabled(locked: boolean): void;
}

/** Refuse a `ConfigState` field that is not a number: the host sends an object, this reads it. */
function lgRangesOf(raw: unknown): LgRange[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  return raw as LgRange[];
}

export function createGuardrails(deps: GuardrailsDeps): Guardrails {
  const parRange = document.getElementById("par-range") as HTMLInputElement;
  const parValue = document.getElementById("par-value") as HTMLInputElement;
  const lgRadios = Array.from(document.querySelectorAll<HTMLInputElement>('input[name="lg-level"]'));
  const lgResponse = document.getElementById("lg-response") as HTMLInputElement;
  const lgCollapse = document.getElementById("lg-collapse") as HTMLButtonElement;
  const lgParamsField = document.getElementById("lg-params-field") as HTMLDivElement;
  const lgToggle = document.getElementById("lg-toggle") as HTMLDivElement;
  const lgFields = document.getElementById("lg-fields") as HTMLDivElement;

  let lgRanges: LgRange[] = [];
  let lgPresets: Record<string, Record<string, number | boolean>> = {};
  /** The SAVED per-session field values (overlaid on the preset). */
  let lgParams: Record<string, number> = {};
  let lgFieldsBuilt = false;
  /** The typed half of each Loop Guard field, by parameter key (built once, with the fields). */
  const lgFieldMap = new Map<string, NumberField>();
  let lgLastLevel: string | null = null;
  let lgLastSession: string | undefined;

  /**
   * With the guard OFF the parameters do nothing, so they are dimmed and inert (NOT hidden:
   * hiding them would change the card's height on every level switch, and the column-count
   * measurement reads this very row). `locked` is the working-run lock, which wins over
   * everything else.
   */
  function applyLgEnabledState(level: LoopGuardLevel, locked: boolean): void {
    const inert = locked || level === "off";
    lgResponse.disabled = inert;
    for (const el of document.querySelectorAll<HTMLInputElement>("#lg-fields input")) el.disabled = inert;
    lgFields.classList.toggle("is-off", level === "off");
  }

  /**
   * Put a cap ON SCREEN: the box, the thumb, and what a screen reader hears. No post, because
   * rendering host state and answering the user are two different acts.
   */
  function renderParallel(cap: number): void {
    const v = cap === 0 ? 0 : clampParallelCap(cap);
    parField.render(v); // 0 renders as the blank box (`empty: 0`), which is where "no cap" lives
    parRange.value = String(v === 0 ? PARALLEL_NO_LIMIT : v);
    // The sentinel is a POSITION, not a cap: read as written it would announce "101 sub-agents".
    parRange.setAttribute("aria-valuetext", v === 0 ? "No limit" : v + (v === 1 ? " sub-agent" : " sub-agents"));
  }

  /**
   * One clamp, one post, one render: a typed 250 comes back as 99 instead of leaving the number
   * disagreeing with the track that would have stopped at 99, and `0` (no cap) parks the thumb on
   * the sentinel — the only position that can show it.
   */
  function setParallel(cap: number): void {
    const v = cap === 0 ? 0 : clampParallelCap(cap);
    renderParallel(v);
    deps.post({ type: "setMaxParallelSubAgents", value: v });
  }

  function sendParallel(): void {
    setParallel(capFromTrack(Number(parRange.value)));
  }

  // THE OFF STATE LIVES IN THE PLACEHOLDER: 0 is not "zero agents", it is the ABSENCE of a cap,
  // so the box goes blank and the word the label used to print moves into the placeholder.
  // `empty: 0` is what makes blank MEAN off — without it, an emptied box would be a mistake to
  // be undone. The bounds are the DOMAIN, not the track: 1..99, because a typed number is a cap.
  const parField = createNumberField({
    input: parValue,
    range: parRange,
    bounds: { min: 1, max: PARALLEL_MAX, step: 1, integer: true },
    empty: 0,
    commit: (v) => setParallel(v ?? 0),
  });

  function sendLoopGuard(): void {
    const level = (lgRadios.find((r) => r.checked)?.value ?? "medium") as LoopGuardLevel;
    deps.post({ type: "setLoopGuard", value: level });
  }

  function sendLoopGuardResponse(): void {
    deps.post({ type: "setLoopGuardResponse", value: lgResponse.checked });
  }

  /** Build the editable fields once, from the host-provided ranges. */
  function buildLgFields(): void {
    if (lgRanges.length === 0) return;
    lgFields.innerHTML = "";
    for (const r of lgRanges) {
      // The label NAMES the parameter and the tip EXPLAINS it: one catalog key per field, so a
      // translation can never leave the two describing different things.
      const key = `lg.p.${r.key}`;
      const nameText = deps.label(key) || r.key;
      const cell = document.createElement("label");
      cell.className = "lg-field";
      const name = document.createElement("span");
      name.className = "lg-name";
      name.textContent = nameText;
      // The range is part of the explanation and comes from the host, so it is interpolated.
      deps.setTip(name, key, { min: r.min, max: r.max });
      const value = document.createElement("input");
      value.type = "text";
      value.inputMode = r.integer ? "numeric" : "decimal";
      value.className = "num-input lg-value";
      value.id = `lgv-${r.key}`;
      value.setAttribute("aria-label", nameText);
      // The value explains itself with the SAME card: it is the number the explanation is about.
      deps.setTip(value, key, { min: r.min, max: r.max });
      const range = document.createElement("input");
      range.type = "range";
      range.className = "lg-range";
      range.id = `lgr-${r.key}`;
      range.min = String(r.min);
      range.max = String(r.max);
      range.step = String(r.step);
      range.setAttribute("aria-label", nameText);
      // Each field carries its own domain (the host sends min/max/step per parameter), so the
      // box masks and steps exactly like the track beside it — no table of constants to sync.
      lgFieldMap.set(
        r.key,
        createNumberField({
          input: value,
          range,
          bounds: { min: r.min, max: r.max, step: r.step, integer: r.integer === true },
          commit: (v) => {
            if (v === null) return;
            setLgField(r.key, v);
            sendLoopGuardOverrides();
          },
        }),
      );
      // Live drag: mirror the value into its box and push (rAF-throttled).
      range.addEventListener("input", () => {
        lgFieldMap.get(r.key)?.render(Number(range.value));
        sendLoopGuardOverridesThrottled();
      });
      range.addEventListener("change", sendLoopGuardOverrides);
      cell.append(name, value, range);
      lgFields.appendChild(cell);
    }
    lgFieldsBuilt = true;
  }

  /**
   * Set one field (slider position + its box) WITHOUT sending: a host push is not a decision. The
   * clamp is the host's own grain, so what the box shows is what the slider would have stopped at.
   */
  function setLgField(key: string, v: number): void {
    const r = lgRanges.find((x) => x.key === key);
    const clamped = r ? clampLgValue(r, v) : v;
    const range = lgRangeInput(key);
    if (range) range.value = String(clamped);
    lgFieldMap.get(key)?.render(clamped);
  }

  /**
   * Repopulate every field from the preset of the given level, overlaid with the SAVED
   * per-session values. `useParams = false` ignores the saved values (used when the level
   * changes: the preset becomes the new baseline).
   */
  function fillLgFields(level: string, useParams = true): void {
    const preset = lgPresets[level] ?? {};
    const saved = useParams ? lgParams : {};
    for (const r of lgRanges) {
      const v = typeof saved[r.key] === "number" ? saved[r.key] : preset[r.key];
      if (typeof v === "number") setLgField(r.key, v);
    }
  }

  function lgRangeInput(key: string): HTMLInputElement | null {
    return document.getElementById(`lgr-${key}`) as HTMLInputElement | null;
  }

  function currentLgLevel(): string {
    return lgRadios.find((r) => r.checked)?.value ?? "medium";
  }

  function clampLgValue(r: LgRange, v: number): number {
    const c = Math.min(r.max, Math.max(r.min, v));
    return r.integer ? Math.round(c) : Math.round(c * 100) / 100;
  }

  // A slider drag fires `input` continuously: coalesce the posts to one per frame.
  let lgRafPending = false;
  function sendLoopGuardOverridesThrottled(): void {
    if (lgRafPending) return;
    lgRafPending = true;
    requestAnimationFrame(() => {
      lgRafPending = false;
      sendLoopGuardOverrides();
    });
  }

  /** Send the FULL override map, read from the sliders (the host clamps it too). */
  function sendLoopGuardOverrides(): void {
    const overrides: Record<string, number> = {};
    for (const r of lgRanges) {
      const range = lgRangeInput(r.key);
      if (!range) continue;
      const v = Number(range.value);
      if (!Number.isFinite(v)) continue;
      const c = clampLgValue(r, v);
      overrides[r.key] = c;
      setLgField(r.key, c);
    }
    deps.post({ type: "setLoopGuardOverrides", overrides });
  }

  /**
   * Level change: the preset becomes the new baseline, so the fields reset (the host clears +
   * saves its overrides on the same change).
   */
  function onLoopGuardLevelChange(): void {
    sendLoopGuard();
    fillLgFields(currentLgLevel(), false);
    applyLgEnabledState(normalizeLgLevel(currentLgLevel()), deps.locked());
  }

  // The Loop Guard parameters section starts COLLAPSED, so the card — and its grid-row neighbour
  // (Parallel) — stays at its minimum height. The chevron in the bottom-right corner toggles it.
  function setLgParamsCollapsed(collapsed: boolean): void {
    lgParamsField.classList.toggle("hidden", collapsed);
    lgCollapse.setAttribute("aria-expanded", String(!collapsed));
    // The explanation follows the STATE (what the click will do), by key: one entry per state.
    deps.setTip(lgCollapse, collapsed ? "lg.collapse.expanded" : "lg.collapse.collapsed");
  }
  setLgParamsCollapsed(true);
  lgCollapse.addEventListener("click", () => {
    setLgParamsCollapsed(!lgParamsField.classList.contains("hidden"));
  });

  /** Coalesced to one post per frame: a drag fires `input` far faster than the host reads. */
  const sendParallelThrottled = rafThrottle(sendParallel);

  parRange.addEventListener("input", () => {
    // The track IS the decision (unlike the box, where typing is a draft): render, then send —
    // coalesced to one post per frame.
    renderParallel(capFromTrack(Number(parRange.value)));
    sendParallelThrottled();
  });
  parRange.addEventListener("change", sendParallel);
  for (const r of lgRadios) r.addEventListener("change", onLoopGuardLevelChange);
  lgResponse.addEventListener("change", sendLoopGuardResponse);

  function render(config: ConfigState): void {
    const cap = config.maxParallelSubAgents;
    // NO OVERRIDE IS NOT "OFF": the agent runs at the config default and then at
    // DEFAULT_MAX_PARALLEL_SUB_AGENTS (4), so that is what the box shows. Only an EXPLICIT 0
    // means no cap, and only that renders blank, with the thumb parked on the track's sentinel.
    renderParallel(typeof cap === "number" ? cap : DEFAULT_PARALLEL);
    const level: LoopGuardLevel = normalizeLgLevel(config.loopGuard);
    for (const r of lgRadios) r.checked = r.value === level;
    lgResponse.checked = config.loopGuardResponse === true;
    // Loop Guard fields: ranges + preset values come from the host (one source).
    if (config.loopGuardPresets) lgPresets = config.loopGuardPresets;
    lgParams = config.loopGuardParams ?? {};
    // Reset the fields when the LEVEL or the SESSION changes; a plain config push must never
    // clobber the user's live edits. Brand-new fields (built on a later push than the first
    // render) are populated too.
    const session = deps.activeId();
    let needFill = lgLastLevel !== level || lgLastSession !== session;
    const ranges = lgRangesOf(config.loopGuardRanges);
    if (ranges) {
      if (JSON.stringify(ranges) !== JSON.stringify(lgRanges)) lgRanges = ranges;
      if (!lgFieldsBuilt) {
        buildLgFields();
        needFill = true;
      }
    }
    if (needFill) {
      lgLastLevel = level;
      lgLastSession = session;
      fillLgFields(level);
    }
    // AFTER the fields exist: the OFF/lock state disables `#lg-fields input`, so it has to run
    // once they have been built (and again on every push, since a lock can be released).
    applyLgEnabledState(level, deps.locked());
  }

  return {
    parRange,
    parValue,
    lgRadios,
    lgCollapse,
    lgFields,
    lgToggle,
    render,
    syncEnabled: (locked) => applyLgEnabledState(normalizeLgLevel(currentLgLevel()), locked),
  };
}
