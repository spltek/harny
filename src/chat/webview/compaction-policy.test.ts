// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import { createCompactionPolicy, type CompactionPolicy, type CompactionPreview } from "./compaction-policy";

/**
 * The compaction policy card on its own.
 *
 * The panel's tests walk the whole webview (config in → click → message out); these pin what THIS
 * module owns: the DRAFT rule (nothing is stored until Save, Cancel is only "drop the drafts"),
 * the two independent knobs with the one relation between them, Save writing only the
 * DIFFERENCES, and the host's preview drawn as counts and tokens.
 */

let post: ReturnType<typeof vi.fn<(message: unknown) => void>>;
let setLabel: ReturnType<typeof vi.fn<(text: string) => void>>;
let policy: CompactionPolicy;

const html = `
  <button id="compact-settings-btn"></button>
  <div id="compact-settings-modal" class="hidden">
    <div class="cs-backdrop"></div>
    <div class="cs-card">
      <input id="compact-threshold-input" type="range" min="1" max="100" step="1" />
      <input id="compact-threshold-value" type="text" />
      <input id="compact-target-input" type="range" min="0" max="100" step="1" />
      <input id="compact-target-value" type="text" />
      <button id="compact-target-auto"></button>
      <p id="compact-note"></p>
      <pre id="compact-preview"></pre>
      <input id="compact-keep-transcript" type="checkbox" />
      <button id="compact-settings-cancel"></button>
      <button id="compact-settings-save"></button>
    </div>
  </div>`;

const el = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const thresholdSlider = (): HTMLInputElement => el<HTMLInputElement>("compact-threshold-input");
const targetSlider = (): HTMLInputElement => el<HTMLInputElement>("compact-target-input");
const targetBox = (): HTMLInputElement => el<HTMLInputElement>("compact-target-value");
const preview = (): HTMLElement => el<HTMLElement>("compact-preview");
const note = (): HTMLElement => el<HTMLElement>("compact-note");
const keepSwitch = (): HTMLInputElement => el<HTMLInputElement>("compact-keep-transcript");

const STORED = { threshold: 60, target: 8, targetAuto: true, keepTranscript: false };

/** One frame, so the throttled preview request actually runs. */
const frame = async (): Promise<void> => {
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
};

/** The three policy messages the card may send, and nothing else. */
const sent = (): unknown[] =>
  post.mock.calls
    .map((call) => call[0])
    .filter((m) => /^(setCompaction|setKeepTranscript|previewCompaction)/.test((m as { type: string }).type));

const previews = async (): Promise<unknown> => {
  await frame();
  return sent().filter((m) => (m as { type: string }).type === "previewCompaction");
};

describe("the card window", () => {
  it("reopening drops the previous plan: the host's answer has to be asked for again", () => {
    policy.applyPolicy(STORED);
    el<HTMLButtonElement>("compact-settings-btn").click();
    policy.renderPreview({ thresholdPercent: 60, minTargetPercent: 12, aboveThreshold: true, fillPercent: 40 });
    expect(preview().textContent).not.toBe("");
    policy.close();
    el<HTMLButtonElement>("compact-settings-btn").click();
    expect(preview().textContent).toBe("");
  });

  it("opens with the cursor already in the trigger box", () => {
    policy.applyPolicy(STORED);
    el<HTMLButtonElement>("compact-settings-btn").click();
    expect(document.activeElement).toBe(el("compact-threshold-input"));
  });

  it("a shell with no backdrop still builds, and Cancel still closes it", () => {
    document.body.innerHTML = html.replace('<div class="cs-backdrop"></div>', "");
    const bare = createCompactionPolicy({ post, setLabel });
    bare.applyPolicy(STORED);
    el<HTMLButtonElement>("compact-settings-btn").click();
    expect(bare.isOpen()).toBe(true);
    el<HTMLButtonElement>("compact-settings-cancel").click();
    expect(bare.isOpen()).toBe(false);
  });

  it("dragging the landing, and going back to Default, both ask the host for a fresh plan", async () => {
    policy.applyPolicy(STORED);
    el<HTMLButtonElement>("compact-settings-btn").click();
    await previews();
    post.mockClear();
    targetSlider().value = "30";
    targetSlider().dispatchEvent(new Event("input"));
    expect(await previews()).toEqual([{ type: "previewCompaction", thresholdPercent: 60, targetPercent: 30 }]);
    post.mockClear();
    el<HTMLButtonElement>("compact-target-auto").click();
    expect(targetSlider().value).toBe("8");
    expect(await previews()).toEqual([{ type: "previewCompaction", thresholdPercent: 60, targetPercent: 8 }]);
  });
});

beforeEach(() => {
  document.body.innerHTML = html;
  post = vi.fn<(message: unknown) => void>();
  setLabel = vi.fn<(text: string) => void>();
  policy = createCompactionPolicy({ post, setLabel });
});

describe("the stored policy", () => {
  it("writes the label from the host push, and the card opens on the values it stored", () => {
    policy.applyPolicy(STORED);
    expect(setLabel).toHaveBeenLastCalledWith("Auto 60% ctx · keep 8%");
    el<HTMLButtonElement>("compact-settings-btn").click();
    expect(thresholdSlider().value).toBe("60");
    expect(targetSlider().value).toBe("8");
    expect(targetBox().value).toBe("8");
    expect(note().textContent).toBe("");
  });

  it("opens on the module's own defaults before the host has said anything", () => {
    el<HTMLButtonElement>("compact-settings-btn").click();
    expect(thresholdSlider().value).toBe("80");
    expect(targetSlider().value).toBe("10");
    expect(el<HTMLButtonElement>("compact-target-auto").classList.contains("is-on")).toBe(true);
    expect(keepSwitch().checked).toBe(false);
  });

  it("a policy push draws the DRAFTS, and the card re-reads the policy when it opens", () => {
    policy.applyPolicy(STORED); // stored 60 / 8, Default
    // The closed form keeps showing the module's own drafts; only `open` copies the policy in.
    expect(el<HTMLInputElement>("compact-threshold-value").value).toBe("80");
    expect(targetBox().value).toBe("10");
    el<HTMLButtonElement>("compact-settings-btn").click();
    expect(el<HTMLInputElement>("compact-threshold-value").value).toBe("60");
    expect(targetBox().value).toBe("8");
  });

  it("an explicit landing is shown as itself, not derived from the trigger", () => {
    policy.applyPolicy({ ...STORED, target: 20, targetAuto: false });
    expect(setLabel).toHaveBeenLastCalledWith("Auto 60% ctx · keep 20%");
    el<HTMLButtonElement>("compact-settings-btn").click();
    expect(targetSlider().value).toBe("20");
    expect(el<HTMLButtonElement>("compact-target-auto").classList.contains("is-on")).toBe(false);
  });

  it("starts closed and opens on the gear, asking the host for the plan as it opens", async () => {
    expect(policy.isOpen()).toBe(false);
    policy.applyPolicy(STORED);
    el<HTMLButtonElement>("compact-settings-btn").click();
    expect(policy.isOpen()).toBe(true);
    expect(thresholdSlider().value).toBe("60");
    await previews();
    expect(sent()).toContainEqual({ type: "previewCompaction", thresholdPercent: 60, targetPercent: 8 });
  });

  it("closes on Cancel and on the backdrop, publishing nothing", async () => {
    policy.applyPolicy(STORED);
    el<HTMLButtonElement>("compact-settings-btn").click();
    await previews();
    post.mockClear();
    el<HTMLButtonElement>("compact-settings-cancel").click();
    expect(policy.isOpen()).toBe(false);
    el<HTMLButtonElement>("compact-settings-btn").click();
    await previews();
    post.mockClear();
    document.querySelector<HTMLElement>(".cs-backdrop")!.click();
    expect(policy.isOpen()).toBe(false);
    expect(sent()).toEqual([]);
  });
});

describe("the drafts", () => {
  it("Cancel throws the edits away: the label and the next open keep the stored policy", () => {
    policy.applyPolicy(STORED);
    el<HTMLButtonElement>("compact-settings-btn").click();
    thresholdSlider().value = "90";
    thresholdSlider().dispatchEvent(new Event("input"));
    el<HTMLButtonElement>("compact-settings-cancel").click();
    expect(sent()).toEqual([]);
    expect(setLabel).toHaveBeenLastCalledWith("Auto 60% ctx · keep 8%");
    el<HTMLButtonElement>("compact-settings-btn").click();
    expect(thresholdSlider().value).toBe("60");
    expect(targetBox().value).toBe("8");
  });

  it("Save writes the differences only: an untouched card posts nothing at all", async () => {
    policy.applyPolicy(STORED);
    el<HTMLButtonElement>("compact-settings-btn").click();
    await previews();
    post.mockClear();
    el<HTMLButtonElement>("compact-settings-save").click();
    expect(sent()).toEqual([]);
    expect(policy.isOpen()).toBe(false);
  });

  it("a moved trigger is posted alone, and the label follows the save", () => {
    policy.applyPolicy(STORED);
    el<HTMLButtonElement>("compact-settings-btn").click();
    thresholdSlider().value = "75";
    thresholdSlider().dispatchEvent(new Event("input"));
    el<HTMLButtonElement>("compact-settings-save").click();
    expect(sent()).toEqual([{ type: "setCompactionThreshold", value: 75 }]);
    expect(setLabel).toHaveBeenLastCalledWith("Auto 75% ctx · keep 9%");
  });

  it("in Default the landing follows the trigger: an eighth, and nothing is posted for it", () => {
    policy.applyPolicy(STORED);
    el<HTMLButtonElement>("compact-settings-btn").click();
    thresholdSlider().value = "75";
    thresholdSlider().dispatchEvent(new Event("input"));
    // The landing slider never drags the draft on an explicit value, and here it is Default.
    expect(targetBox().value).toBe("9");
    expect(targetSlider().value).toBe("9");
    el<HTMLButtonElement>("compact-settings-save").click();
    // Still Default: the host derives the eighth from the trigger it was just given.
    expect(sent()).toEqual([{ type: "setCompactionThreshold", value: 75 }]);
  });

  it("a TYPED trigger drags the Default landing too, and asks the host for a fresh plan", async () => {
    policy.applyPolicy(STORED);
    el<HTMLButtonElement>("compact-settings-btn").click();
    await previews();
    post.mockClear();
    const box = el<HTMLInputElement>("compact-threshold-value");
    box.value = "72";
    box.dispatchEvent(new Event("blur"));
    expect(thresholdSlider().value).toBe("72");
    expect(targetSlider().value).toBe("9");
    expect(targetBox().value).toBe("9");
    expect(await previews()).toEqual([{ type: "previewCompaction", thresholdPercent: 72, targetPercent: 9 }]);
  });

  it("a TYPED landing moves its own slider, and asks the host for a fresh plan", async () => {
    policy.applyPolicy(STORED);
    el<HTMLButtonElement>("compact-settings-btn").click();
    await previews();
    post.mockClear();
    targetBox().value = "33";
    targetBox().dispatchEvent(new Event("blur"));
    expect(targetSlider().value).toBe("33");
    expect(await previews()).toEqual([{ type: "previewCompaction", thresholdPercent: 60, targetPercent: 33 }]);
  });

  it("an explicit landing dragged onto the value it already has is not a change", () => {
    policy.applyPolicy({ ...STORED, target: 20, targetAuto: false });
    el<HTMLButtonElement>("compact-settings-btn").click();
    targetSlider().value = "20";
    targetSlider().dispatchEvent(new Event("input"));
    el<HTMLButtonElement>("compact-settings-save").click();
    expect(sent()).toEqual([]);
  });

  it("the card opens on the RULE, not on a stale landing the host sent with Auto on", () => {
    policy.applyPolicy({ threshold: 80, target: 5, targetAuto: true, keepTranscript: false });
    el<HTMLButtonElement>("compact-settings-btn").click();
    expect(targetSlider().value).toBe("10");
    expect(targetBox().value).toBe("10");
  });

  it("an explicit landing is posted as itself, and Default puts the row back on Auto", () => {
    policy.applyPolicy(STORED);
    el<HTMLButtonElement>("compact-settings-btn").click();
    targetSlider().value = "55";
    targetSlider().dispatchEvent(new Event("input"));
    expect(el<HTMLButtonElement>("compact-target-auto").classList.contains("is-on")).toBe(false);
    el<HTMLButtonElement>("compact-settings-save").click();
    expect(sent()).toEqual([{ type: "setCompactionTarget", value: 55 }]);
    expect(setLabel).toHaveBeenLastCalledWith("Auto 60% ctx · keep 55%");

    el<HTMLButtonElement>("compact-settings-btn").click();
    el<HTMLButtonElement>("compact-target-auto").click();
    expect(targetBox().value).toBe("8");
    el<HTMLButtonElement>("compact-settings-save").click();
    expect(sent()).toContainEqual({ type: "setCompactionTarget", value: undefined });
    expect(setLabel).toHaveBeenLastCalledWith("Auto 60% ctx · keep 8%");
  });

  it("0 is a position, not an absence: landing at 0 is saved as 0", () => {
    policy.applyPolicy(STORED);
    el<HTMLButtonElement>("compact-settings-btn").click();
    targetSlider().value = "0";
    targetSlider().dispatchEvent(new Event("input"));
    el<HTMLButtonElement>("compact-settings-save").click();
    expect(sent()).toEqual([{ type: "setCompactionTarget", value: 0 }]);
    expect(setLabel).toHaveBeenLastCalledWith("Auto 60% ctx · keep 0%");
  });

  it("a typed landing is a draft too: the box commits it, the Default key turns off", () => {
    policy.applyPolicy(STORED);
    el<HTMLButtonElement>("compact-settings-btn").click();
    targetBox().value = "33";
    targetBox().dispatchEvent(new Event("blur"));
    expect(el<HTMLButtonElement>("compact-target-auto").classList.contains("is-on")).toBe(false);
    el<HTMLButtonElement>("compact-settings-save").click();
    expect(sent()).toEqual([{ type: "setCompactionTarget", value: 33 }]);
  });

  it("an emptied threshold box is not an answer: the stored value comes back", () => {
    policy.applyPolicy(STORED);
    el<HTMLButtonElement>("compact-settings-btn").click();
    const box = el<HTMLInputElement>("compact-threshold-value");
    box.value = "";
    box.dispatchEvent(new Event("blur"));
    expect(box.value).toBe("60");
    el<HTMLButtonElement>("compact-settings-save").click();
    expect(sent()).toEqual([]);
  });

  it("the transcript switch is stored on Save and posted only when it moved", () => {
    policy.applyPolicy(STORED);
    el<HTMLButtonElement>("compact-settings-btn").click();
    keepSwitch().checked = true;
    el<HTMLButtonElement>("compact-settings-cancel").click();
    expect(sent()).toEqual([]);

    el<HTMLButtonElement>("compact-settings-btn").click();
    expect(keepSwitch().checked).toBe(false); // the stored value, not the cancelled edit
    keepSwitch().checked = true;
    el<HTMLButtonElement>("compact-settings-save").click();
    expect(sent()).toEqual([{ type: "setKeepTranscript", value: true }]);

    el<HTMLButtonElement>("compact-settings-btn").click();
    expect(keepSwitch().checked).toBe(true);
    keepSwitch().checked = false;
    el<HTMLButtonElement>("compact-settings-save").click();
    expect(sent()).toContainEqual({ type: "setKeepTranscript", value: false });
  });
});

describe("the knobs", () => {
  it("landing at or above the trigger frees nothing: the note says so and Save stores the clamp", () => {
    policy.applyPolicy(STORED); // threshold 60
    el<HTMLButtonElement>("compact-settings-btn").click();
    targetSlider().value = "70";
    targetSlider().dispatchEvent(new Event("input"));
    expect(note().textContent).toContain("would free nothing");
    expect(note().textContent).toContain("59%");
    el<HTMLButtonElement>("compact-settings-save").click();
    expect(sent()).toContainEqual({ type: "setCompactionTarget", value: 59 });
  });

  it("the floor the host derived travels with the preview, and below it only the summary remains", async () => {
    policy.applyPolicy(STORED);
    el<HTMLButtonElement>("compact-settings-btn").click();
    await previews();
    policy.renderPreview({ thresholdPercent: 60, minTargetPercent: 12, aboveThreshold: true });
    targetSlider().value = "5";
    targetSlider().dispatchEvent(new Event("input"));
    expect(note().textContent).toContain("nothing left to free");
    expect(note().textContent).toContain("Below 12%");
    el<HTMLButtonElement>("compact-settings-save").click();
    // Below the floor the only thing left to free is what the summary does not cover: 0.
    expect(sent()).toContainEqual({ type: "setCompactionTarget", value: 0 });
    expect(setLabel).toHaveBeenLastCalledWith("Auto 60% ctx · keep 0%");
  });

  it("landing EXACTLY on the trigger is still 'nothing freed': the note says so and Save clamps below it", () => {
    policy.applyPolicy(STORED); // threshold 60
    el<HTMLButtonElement>("compact-settings-btn").click();
    targetSlider().value = "60";
    targetSlider().dispatchEvent(new Event("input"));
    expect(note().textContent).toContain("would free nothing");
    expect(note().textContent).toContain("59%");
  });

  it("a floor that arrives AFTER the draft changes what the draft does, and says so at once", () => {
    policy.applyPolicy(STORED);
    el<HTMLButtonElement>("compact-settings-btn").click();
    targetSlider().value = "5";
    targetSlider().dispatchEvent(new Event("input"));
    expect(note().textContent).toBe(""); // the floor is still the module's own 1%
    policy.renderPreview({ thresholdPercent: 60, minTargetPercent: 12, aboveThreshold: true });
    expect(note().textContent).toContain("Below 12%");
  });

  it("0 is the minimum, not 'below the floor': there is nothing to warn about", () => {
    policy.applyPolicy(STORED);
    el<HTMLButtonElement>("compact-settings-btn").click();
    policy.renderPreview({ thresholdPercent: 60, minTargetPercent: 12, aboveThreshold: true });
    targetSlider().value = "0";
    targetSlider().dispatchEvent(new Event("input"));
    expect(note().textContent).toBe("");
  });

  it("both number boxes are whole percentages: a decimal separator never enters them", () => {
    policy.applyPolicy(STORED);
    el<HTMLButtonElement>("compact-settings-btn").click();
    for (const id of ["compact-threshold-value", "compact-target-value"]) {
      const box = el<HTMLInputElement>(id);
      box.value = "5";
      const keystroke = new InputEvent("beforeinput", { data: ".", inputType: "insertText", cancelable: true });
      expect(box.dispatchEvent(keystroke)).toBe(false);
    }
  });

  it("a typed fractional trigger lands on the whole number, not on its truncated integer part", () => {
    policy.applyPolicy(STORED);
    el<HTMLButtonElement>("compact-settings-btn").click();
    const box = el<HTMLInputElement>("compact-threshold-value");
    box.value = "50.7";
    box.dispatchEvent(new Event("blur"));
    expect(box.value).toBe("51");
  });

  it("a drag asks the host for the plan once per frame, with the drafts, never with a guess", async () => {
    policy.applyPolicy(STORED);
    el<HTMLButtonElement>("compact-settings-btn").click();
    await previews();
    post.mockClear();
    thresholdSlider().value = "70";
    thresholdSlider().dispatchEvent(new Event("input"));
    thresholdSlider().value = "75";
    thresholdSlider().dispatchEvent(new Event("input"));
    expect(await previews()).toEqual([{ type: "previewCompaction", thresholdPercent: 75, targetPercent: 9 }]);
  });
});

describe("the preview", () => {
  const plan: CompactionPreview = {
    thresholdPercent: 80,
    targetPercent: 10,
    autoTargetPercent: 10,
    minTargetPercent: 4,
    usableTokens: 148000,
    targetTokens: 14800,
    fillTokens: 132000,
    fillPercent: 89,
    aboveThreshold: true,
    summarizeCount: 12,
    summarizeTokens: 121000,
    summaryBudgetTokens: 4000,
    keepCount: 3,
    keepTokens: 11000,
    unreadableCount: 0,
  };

  beforeEach(() => {
    policy.applyPolicy({ threshold: 80, target: 10, targetAuto: true, keepTranscript: false });
    el<HTMLButtonElement>("compact-settings-btn").click();
  });

  it("draws the host's numbers as counts and tokens, and how much survives", () => {
    policy.renderPreview(plan);
    const text = preview().textContent ?? "";
    expect(text).toContain("now 89% (132k of 148k)");
    expect(text).toContain("12 message(s) → summary (reads 121k, writes ≤4k)");
    expect(text).toContain("3 kept verbatim (~11k)");
    expect(text).toContain("Lands at ~15k (10% of the usable context)");
    expect(text).toContain("Auto = 10% · smallest explicit = 4%");
    expect(text).not.toContain("REFUSED");
  });

  it("says there is nothing to compact yet when the window is under the trigger", () => {
    policy.renderPreview({ thresholdPercent: 80, usableTokens: 148000, fillPercent: 41, aboveThreshold: false });
    expect(preview().textContent).toBe("Nothing to compact yet: 41% of 148k usable (trigger 80%).");
  });

  it("names the refusal when a message exceeds what the model can read in one request", () => {
    policy.renderPreview({ ...plan, unreadableCount: 2 });
    expect(preview().textContent).toContain("2 message(s) exceed what this model can read in one request");
    expect(preview().textContent).toContain("REFUSED");
  });

  it("draws the plan as one line per fact", () => {
    policy.renderPreview(plan);
    expect(preview().textContent!.split("\n")).toHaveLength(5);
  });

  it("a plan with no numbers at all counts zeros instead of throwing", () => {
    policy.renderPreview(undefined as unknown as CompactionPreview);
    expect(preview().textContent).toBe("Nothing to compact yet: 0% of 0 usable (trigger 0%).");
  });

  it("counts a missing number as zero — never the word `undefined` — and a round thousand as `1k`", () => {
    policy.renderPreview({ aboveThreshold: true, thresholdPercent: 40, fillPercent: 50 });
    const text = preview().textContent ?? "";
    expect(text).not.toContain("undefined");
    expect(text).toContain("0 message(s) → summary (reads 0, writes ≤0)");
    expect(text).toContain("0 kept verbatim (~0)");
    expect(text).toContain("Lands at ~0 (0% of the usable context)");
    expect(text).toContain("Auto = 5%"); // the eighth of the trigger in THIS answer, not the stored one
    policy.renderPreview({ aboveThreshold: true, fillPercent: 50, usableTokens: 1000, fillTokens: 500 });
    expect(preview().textContent).toContain("now 50% (500 of 1k)");
  });

  it("a later plan with no floor keeps the last floor the host sent", () => {
    policy.renderPreview({ thresholdPercent: 80, minTargetPercent: 12, aboveThreshold: true });
    policy.renderPreview({ thresholdPercent: 80, aboveThreshold: true });
    expect(preview().textContent).toContain("smallest explicit = 12%");
  });

  it("a preview never moves the widget the user is holding", () => {
    targetSlider().value = "30";
    targetSlider().dispatchEvent(new Event("input"));
    policy.renderPreview({ ...plan, minTargetPercent: 20 });
    expect(targetSlider().value).toBe("30");
    expect(targetBox().value).toBe("30");
  });
});
