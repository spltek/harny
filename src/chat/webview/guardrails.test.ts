// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import { createGuardrails, type Guardrails } from "./guardrails";
import type { ConfigState } from "./state";

/**
 * The Guardrails card on its own.
 *
 * The panel's tests walk the whole webview (config in → click → message out); these pin what
 * THIS module owns: the parallel cap's blank-box/off rule and its sentinel, the sensitivity
 * level and the per-level fields the host sends ranges for, and the OFF/locked state of the
 * two rows a working run freezes.
 */

const html = `
  <div id="ctl-cards">
    <input id="par-range" type="range" min="1" max="100" step="1" />
    <input id="par-value" type="text" />
    <input id="lg-response" type="checkbox" />
    <button id="lg-collapse"></button>
    <div id="lg-params-field">
      <input type="radio" name="lg-level" value="off" />
      <input type="radio" name="lg-level" value="low" />
      <input type="radio" name="lg-level" value="medium" />
      <input type="radio" name="lg-level" value="high" />
      <div id="lg-toggle"></div>
      <div id="lg-fields"></div>
    </div>
  </div>`;

const RANGES = [
  { key: "compactAt", min: 50, max: 90, step: 5, integer: true },
  { key: "reserve", min: 0.1, max: 0.9, step: 0.05, integer: false },
];
const PRESETS = {
  low: { compactAt: 85, reserve: 0.2 },
  medium: { compactAt: 75, reserve: 0.4 },
  high: { compactAt: 60, reserve: 0.6 },
};

let post: ReturnType<typeof vi.fn<(message: unknown) => void>>;
let setTip: ReturnType<typeof vi.fn<(el: HTMLElement, key: string, args?: unknown) => void>>;
let label: ReturnType<typeof vi.fn<(key: string) => string>>;
let activeId: string | undefined;
let locked: boolean;
let guardrails: Guardrails;

const el = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const radios = (): HTMLInputElement[] => [...document.querySelectorAll<HTMLInputElement>('input[name="lg-level"]')];
const radio = (value: string): HTMLInputElement => radios().find((r) => r.value === value)!;
const parValue = (): HTMLInputElement => el<HTMLInputElement>("par-value");
const parRange = (): HTMLInputElement => el<HTMLInputElement>("par-range");
const lgFields = (): HTMLDivElement => el<HTMLDivElement>("lg-fields");
const fieldValue = (key: string): HTMLInputElement => el<HTMLInputElement>(`lgv-${key}`);
const fieldRange = (key: string): HTMLInputElement => el<HTMLInputElement>(`lgr-${key}`);

/** The messages the guardrails may send, nothing else. */
const sent = (): { type: string; [k: string]: unknown }[] =>
  post.mock.calls.map((c) => c[0] as { type: string; [k: string]: unknown });
const sentOf = (type: string): { type: string; [k: string]: unknown }[] => sent().filter((m) => m.type === type);

/** One frame, so the throttled slider posts actually run. */
const frame = async (): Promise<void> => {
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
};

/** The tip keys given to one element, in order (the card also tips its fields). */
const tipKeys = (node: HTMLElement): string[] => setTip.mock.calls.filter((c) => c[0] === node).map((c) => c[1]);

const config = (extra: Partial<ConfigState> = {}): ConfigState =>
  ({ loopGuardRanges: RANGES, loopGuardPresets: PRESETS, ...extra }) as ConfigState;

beforeEach(() => {
  document.body.innerHTML = html;
  post = vi.fn<(message: unknown) => void>();
  setTip = vi.fn<(el: HTMLElement, key: string, args?: unknown) => void>();
  label = vi.fn<(key: string) => string>((key) => `label ${key}`);
  activeId = "s1";
  locked = false;
  guardrails = createGuardrails({
    post,
    setTip: (node, key, args) => setTip(node, key, args),
    label,
    activeId: () => activeId,
    locked: () => locked,
  });
  guardrails.render(config({ loopGuard: "medium", loopGuardParams: {} }));
});

describe("the card at rest", () => {
  it("starts with the parameters collapsed and explains the toggle by state", () => {
    const params = el("lg-params-field");
    const collapse = el<HTMLButtonElement>("lg-collapse");
    expect(params.classList.contains("hidden")).toBe(true);
    expect(collapse.getAttribute("aria-expanded")).toBe("false");
    expect(tipKeys(collapse).at(-1)).toBe("lg.collapse.expanded");
  });

  it("the chevron toggles it, and the tip follows what the click will DO", () => {
    const params = el("lg-params-field");
    const collapse = el<HTMLButtonElement>("lg-collapse");
    collapse.click();
    expect(params.classList.contains("hidden")).toBe(false);
    expect(collapse.getAttribute("aria-expanded")).toBe("true");
    expect(tipKeys(collapse).at(-1)).toBe("lg.collapse.collapsed");
    collapse.click();
    expect(params.classList.contains("hidden")).toBe(true);
    expect(collapse.getAttribute("aria-expanded")).toBe("false");
    expect(tipKeys(collapse).at(-1)).toBe("lg.collapse.expanded");
  });
});

describe("the parallel cap", () => {
  it("no override is NOT off: the box shows the default 4 and says sub-agents", () => {
    expect(parValue().value).toBe("4");
    expect(parRange().value).toBe("4");
    expect(parRange().getAttribute("aria-valuetext")).toBe("4 sub-agents");
  });

  it("an explicit 0 is no cap: blank box, thumb parked on the sentinel, 'No limit'", () => {
    guardrails.render(config({ maxParallelSubAgents: 0 }));
    expect(parValue().value).toBe("");
    expect(parRange().value).toBe("100");
    expect(parRange().getAttribute("aria-valuetext")).toBe("No limit");
  });

  it("clamps an over-cap in the render itself, and the singular is singular", () => {
    guardrails.render(config({ maxParallelSubAgents: 250 }));
    expect(parValue().value).toBe("99");
    expect(parRange().value).toBe("99");
    guardrails.render(config({ maxParallelSubAgents: 1 }));
    expect(parRange().getAttribute("aria-valuetext")).toBe("1 sub-agent");
  });

  it("a track drag posts the cap once per frame, and the sentinel posts 0", async () => {
    const range = parRange();
    range.value = "7";
    range.dispatchEvent(new Event("input"));
    range.value = "8";
    range.dispatchEvent(new Event("input"));
    expect(sentOf("setMaxParallelSubAgents")).toEqual([]);
    await frame();
    expect(sentOf("setMaxParallelSubAgents")).toEqual([{ type: "setMaxParallelSubAgents", value: 8 }]);

    range.value = "100";
    range.dispatchEvent(new Event("change"));
    expect(sentOf("setMaxParallelSubAgents")).toEqual([
      { type: "setMaxParallelSubAgents", value: 8 },
      { type: "setMaxParallelSubAgents", value: 0 },
    ]);
  });

  it("a typed number commits on Enter, clamped, and the box shows what survived", () => {
    parValue().value = "250";
    parValue().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    expect(sentOf("setMaxParallelSubAgents")).toEqual([{ type: "setMaxParallelSubAgents", value: 99 }]);
    expect(parValue().value).toBe("99");
    expect(parRange().value).toBe("99");
  });

  it("an emptied box commits 0, which the host reads as no cap", () => {
    parValue().value = "";
    parValue().dispatchEvent(new Event("blur"));
    expect(sentOf("setMaxParallelSubAgents")).toEqual([{ type: "setMaxParallelSubAgents", value: 0 }]);
    expect(parRange().value).toBe("100");
  });
});

describe("the Loop Guard sensitivity", () => {
  it("checks the level from the push; undefined normalizes to medium", () => {
    expect(radio("medium").checked).toBe(true);
    guardrails.render(config({ loopGuard: "high" }));
    expect(radio("high").checked).toBe(true);
    expect(radio("medium").checked).toBe(false);
    guardrails.render(config({ loopGuard: undefined }));
    expect(radio("medium").checked).toBe(true);
  });

  it("posts the level on change and refills the fields from that preset, saving nothing", () => {
    radio("low").checked = true;
    radio("low").dispatchEvent(new Event("change"));
    expect(sentOf("setLoopGuard")).toEqual([{ type: "setLoopGuard", value: "low" }]);
    expect(fieldValue("compactAt").value).toBe("85");
    expect(fieldValue("reserve").value).toBe("0.2");
    expect(sentOf("setLoopGuardOverrides")).toEqual([]);
  });

  it("the response flag follows the push and posts its checkbox on change", () => {
    guardrails.render(config({ loopGuardResponse: true }));
    expect(el<HTMLInputElement>("lg-response").checked).toBe(true);
    el<HTMLInputElement>("lg-response").checked = false;
    el("lg-response").dispatchEvent(new Event("change"));
    expect(sentOf("setLoopGuardResponse")).toEqual([{ type: "setLoopGuardResponse", value: false }]);
  });

  it("builds one labelled field per host range, with the same tip on name and value", () => {
    const cells = lgFields().querySelectorAll<HTMLElement>(".lg-field");
    expect(cells.length).toBe(2);
    const name = cells[0].querySelector(".lg-name")!;
    expect(name.textContent).toBe("label lg.p.compactAt");
    expect(setTip).toHaveBeenCalledWith(name, "lg.p.compactAt", { min: 50, max: 90 });
    expect(setTip).toHaveBeenCalledWith(fieldValue("compactAt"), "lg.p.compactAt", { min: 50, max: 90 });
    expect(fieldRange("compactAt").min).toBe("50");
    expect(fieldRange("compactAt").max).toBe("90");
    expect(fieldRange("compactAt").step).toBe("5");
  });

  it("falls back to the raw key when the catalog has no word for the parameter", () => {
    label.mockReturnValue("");
    // The fields are built once per module: a fresh card builds them again with the empty label.
    document.body.innerHTML = html;
    const fresh = createGuardrails({
      post,
      setTip: (node, key, args) => setTip(node, key, args),
      label,
      activeId: () => activeId,
      locked: () => locked,
    });
    fresh.render(config({ loopGuardRanges: [RANGES[0]] }));
    expect(lgFields().querySelector(".lg-name")!.textContent).toBe("compactAt");
  });

  it("the saved per-session params overlay the preset, and a field drag posts the whole map", async () => {
    activeId = "s2";
    guardrails.render(config({ loopGuard: "medium", loopGuardParams: { compactAt: 70 } }));
    expect(fieldValue("compactAt").value).toBe("70");
    expect(fieldValue("reserve").value).toBe("0.4");

    const range = fieldRange("compactAt");
    range.value = "65";
    range.dispatchEvent(new Event("input"));
    expect(sentOf("setLoopGuardOverrides")).toEqual([]);
    await frame();
    expect(sentOf("setLoopGuardOverrides")).toEqual([
      { type: "setLoopGuardOverrides", overrides: { compactAt: 65, reserve: 0.4 } },
    ]);
  });

  it("a typed field commits and posts the map; only the DIFFERENCE from the preset is the edit", () => {
    fieldValue("compactAt").value = "80";
    fieldValue("compactAt").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    expect(sentOf("setLoopGuardOverrides")).toEqual([
      { type: "setLoopGuardOverrides", overrides: { compactAt: 80, reserve: 0.4 } },
    ]);
    expect(fieldValue("compactAt").value).toBe("80");
  });

  it("a push with the same level and session never clobbers the live edits", () => {
    fieldValue("compactAt").value = "70";
    fieldValue("compactAt").dispatchEvent(new Event("blur"));
    expect(fieldValue("compactAt").value).toBe("70");
    guardrails.render(config({ loopGuard: "medium", loopGuardParams: {} }));
    expect(fieldValue("compactAt").value).toBe("70");
  });

  it("a different session refills the fields from the preset and the new saved params", () => {
    fieldValue("compactAt").value = "70";
    fieldValue("compactAt").dispatchEvent(new Event("blur"));
    activeId = "s2";
    guardrails.render(config({ loopGuard: "medium", loopGuardParams: { reserve: 0.5 } }));
    expect(fieldValue("compactAt").value).toBe("75");
    expect(fieldValue("reserve").value).toBe("0.5");
  });
});

describe("the push, when the host sends something odd", () => {
  /** A push with fields the host is not supposed to send: the card reads them defensively. */
  const odd = (patch: Record<string, unknown>): ConfigState =>
    ({ loopGuardRanges: RANGES, loopGuardPresets: PRESETS, loopGuard: "medium", ...patch }) as unknown as ConfigState;

  it("a cap that is not a finite number falls back to the default 4, not to the ceiling", () => {
    for (const bad of [Number.POSITIVE_INFINITY, Number.NaN, Number.NEGATIVE_INFINITY]) {
      guardrails.render(config({ maxParallelSubAgents: bad }));
      expect(parValue().value, String(bad)).toBe("4");
      expect(parRange().value, String(bad)).toBe("4");
    }
  });

  it("keeps the ranges it has when the push sends none, an empty list or plain garbage", () => {
    guardrails.render(odd({ loopGuardRanges: {}, loopGuard: "low" }));
    expect(lgFields().querySelectorAll(".lg-field").length).toBe(2);
    expect(fieldValue("compactAt").value).toBe("85");

    guardrails.render(odd({ loopGuardRanges: [], loopGuard: "high" }));
    expect(fieldValue("compactAt").value).toBe("60");
  });

  it("a push with a different level refills the fields from that level's preset", () => {
    guardrails.render(config({ loopGuard: "high" }));
    expect(fieldValue("compactAt").value).toBe("60");
    expect(fieldValue("reserve").value).toBe("0.6");
  });

  it("a preset that names no value for a field leaves that field blank", () => {
    document.body.innerHTML = html;
    const fresh = createGuardrails({
      post,
      setTip: (node, key, args) => setTip(node, key, args),
      label,
      activeId: () => activeId,
      locked: () => locked,
    });
    fresh.render(odd({ loopGuardPresets: { medium: { compactAt: 75 } } }));
    expect(fieldValue("compactAt").value).toBe("75");
    expect(fieldValue("reserve").value).toBe("");

    // …and the missing value is not quietly written into the track either: on a page whose track
    // is a plain box, that would show up as NaN.
    const plain = document.createElement("input");
    plain.id = "lgr-reserve";
    plain.type = "text";
    fieldRange("reserve").replaceWith(plain);
    activeId = "s2";
    fresh.render(odd({ loopGuardPresets: { medium: { compactAt: 75 } } }));
    expect(plain.value).toBe("");
  });
});

describe("what the fields are built from and what they refuse", () => {
  it("builds each field as a plain text box, keyboard by domain, dressed for the grid", () => {
    const integer = fieldValue("compactAt");
    expect(integer.type).toBe("text");
    expect(integer.inputMode).toBe("numeric");
    expect(integer.className).toBe("num-input lg-value");
    expect(fieldValue("reserve").inputMode).toBe("decimal");
    expect(fieldRange("compactAt").className).toBe("lg-range");
  });

  it("an integer field's box refuses the decimal separator, the track beside it does not", () => {
    const box = fieldValue("compactAt");
    box.value = "7";
    box.setSelectionRange(1, 1);
    const dot = new InputEvent("beforeinput", { data: ".", inputType: "insertText", cancelable: true });
    box.dispatchEvent(dot);
    expect(dot.defaultPrevented).toBe(true);

    const digit = new InputEvent("beforeinput", { data: "1", inputType: "insertText", cancelable: true });
    box.dispatchEvent(digit);
    expect(digit.defaultPrevented).toBe(false);
  });
});

describe("the saved params against the domain of the field", () => {
  it("clamps a saved param to the range the host gave the field", () => {
    activeId = "s2";
    guardrails.render(config({ loopGuardParams: { compactAt: 200 } }));
    expect(fieldRange("compactAt").value).toBe("90");
    expect(fieldValue("compactAt").value).toBe("90");
  });

  it("still fills the box of a field whose slider left the page", () => {
    fieldRange("compactAt").remove();
    radio("low").checked = true;
    radio("low").dispatchEvent(new Event("change"));
    expect(fieldValue("compactAt").value).toBe("85");
  });

  it("shrugs at a range key that arrives after the fields were already built", () => {
    activeId = "s2";
    guardrails.render(
      config({
        loopGuardRanges: [...RANGES, { key: "ghost", min: 0, max: 10, step: 1, integer: true }],
        loopGuardPresets: { medium: { compactAt: 75, reserve: 0.4, ghost: 7 } },
      }),
    );
    expect(fieldValue("compactAt").value).toBe("75");
    expect(sentOf("setLoopGuardOverrides")).toEqual([]);
  });
});

describe("a level change starts over", () => {
  it("drops the saved params for the preset of the level just picked", () => {
    activeId = "s2";
    guardrails.render(config({ loopGuardParams: { compactAt: 70 } }));
    expect(fieldValue("compactAt").value).toBe("70");

    radio("low").checked = true;
    radio("low").dispatchEvent(new Event("change"));
    expect(sentOf("setLoopGuard")).toEqual([{ type: "setLoopGuard", value: "low" }]);
    expect(fieldValue("compactAt").value).toBe("85");
    expect(fieldValue("reserve").value).toBe("0.2");
  });

  it("with no radio checked at all the card answers medium", () => {
    guardrails.render(config({ loopGuard: "high" }));
    expect(fieldValue("compactAt").value).toBe("60");

    for (const r of radios()) r.checked = false;
    radio("low").dispatchEvent(new Event("change"));
    expect(sentOf("setLoopGuard")).toEqual([{ type: "setLoopGuard", value: "medium" }]);
    expect(fieldValue("compactAt").value).toBe("75");
    expect(fieldValue("reserve").value).toBe("0.4");
  });
});

describe("the drag, end to end", () => {
  it("posts once per frame, and again on the next frame", async () => {
    const range = fieldRange("compactAt");
    range.value = "65";
    range.dispatchEvent(new Event("input"));
    range.value = "70";
    range.dispatchEvent(new Event("input"));
    expect(sentOf("setLoopGuardOverrides")).toEqual([]);
    await frame();
    expect(sentOf("setLoopGuardOverrides")).toEqual([
      { type: "setLoopGuardOverrides", overrides: { compactAt: 70, reserve: 0.4 } },
    ]);

    range.value = "60";
    range.dispatchEvent(new Event("input"));
    await frame();
    expect(sentOf("setLoopGuardOverrides").length).toBe(2);
    expect(sentOf("setLoopGuardOverrides").at(-1)).toEqual({
      type: "setLoopGuardOverrides",
      overrides: { compactAt: 60, reserve: 0.4 },
    });
  });

  it("a settled drag writes what it sent back into the box", () => {
    const range = fieldRange("compactAt");
    range.value = "60";
    range.dispatchEvent(new Event("change"));
    expect(fieldValue("compactAt").value).toBe("60");
    expect(sentOf("setLoopGuardOverrides")).toEqual([
      { type: "setLoopGuardOverrides", overrides: { compactAt: 60, reserve: 0.4 } },
    ]);
  });

  it("leaves out of the map a slider the page no longer has", () => {
    fieldRange("compactAt").remove();
    fieldValue("reserve").value = "0.5";
    fieldValue("reserve").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    expect(sentOf("setLoopGuardOverrides")).toEqual([{ type: "setLoopGuardOverrides", overrides: { reserve: 0.5 } }]);
  });

  it("leaves out of the map a slider that reports no number at all", () => {
    const broken = document.createElement("input");
    broken.id = "lgr-compactAt";
    broken.type = "text";
    broken.value = "nope";
    fieldRange("compactAt").replaceWith(broken);
    fieldValue("reserve").value = "0.5";
    fieldValue("reserve").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    expect(sentOf("setLoopGuardOverrides")).toEqual([{ type: "setLoopGuardOverrides", overrides: { reserve: 0.5 } }]);
  });

  it("a typed decimal in the cap box commits a whole number, rounded", () => {
    parValue().value = "4.7";
    parValue().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    expect(sentOf("setMaxParallelSubAgents")).toEqual([{ type: "setMaxParallelSubAgents", value: 5 }]);
    expect(parValue().value).toBe("5");
  });
});

describe("the OFF / locked state", () => {
  it("level off dims the fields and disables the row; the response flag is frozen too", () => {
    guardrails.render(config({ loopGuard: "off" }));
    expect(el<HTMLInputElement>("lg-response").disabled).toBe(true);
    expect(fieldValue("compactAt").disabled).toBe(true);
    expect(fieldRange("compactAt").disabled).toBe(true);
    expect(lgFields().classList.contains("is-off")).toBe(true);
  });

  it("a live level leaves them enabled; a working run freezes them without the off look", () => {
    guardrails.render(config({ loopGuard: "high" }));
    expect(el<HTMLInputElement>("lg-response").disabled).toBe(false);
    expect(fieldValue("compactAt").disabled).toBe(false);
    expect(lgFields().classList.contains("is-off")).toBe(false);

    locked = true;
    guardrails.syncEnabled(true);
    expect(el<HTMLInputElement>("lg-response").disabled).toBe(true);
    expect(fieldValue("compactAt").disabled).toBe(true);
    expect(lgFields().classList.contains("is-off")).toBe(false);

    locked = false;
    guardrails.syncEnabled(false);
    expect(el<HTMLInputElement>("lg-response").disabled).toBe(false);
    expect(fieldValue("compactAt").disabled).toBe(false);
  });

  it("a level change while locked keeps the lock (the run wins over the radio)", () => {
    locked = true;
    radio("low").checked = true;
    radio("low").dispatchEvent(new Event("change"));
    expect(el<HTMLInputElement>("lg-response").disabled).toBe(true);
    expect(fieldValue("compactAt").disabled).toBe(true);
  });
});
