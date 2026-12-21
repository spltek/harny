// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from "vitest";
import { posted, loadView, hostMessage, setupFixture } from "../../../tests/helpers/view-harness.test-utils";
import { tipTextOf } from "./tips";

// ONE fixture for the whole panel: every test starts from the same clean DOM, empty outbox and
// fresh module (see setupFixture in the harness).
beforeEach(() => {
  setupFixture();
});

describe("context metrics line", () => {
  it("shows tokens, percent and bar, and posts compact", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        models: [],
        providerModels: [],
        contextWindow: 200000,
        contextTokens: 100000,
      },
    });
    expect(document.getElementById("met-tokens")?.textContent).toBe("100k");
    expect(document.getElementById("met-ctx")?.textContent).toBe("200k");
    expect(document.getElementById("met-pct")?.textContent).toBe("(50%)");
    expect((document.getElementById("ctx-bar") as HTMLDivElement).style.width).toBe("50%");
    // The cache badge always occupies its slot (idle when not reported).
    const cache = document.getElementById("met-cache") as HTMLSpanElement;
    expect(cache.textContent).toContain("cache");
    expect(cache.classList.contains("idle")).toBe(true);

    (document.getElementById("compact-btn") as HTMLButtonElement).click();
    expect(posted).toContainEqual({ type: "compact" });
  });

  it("shows a cache badge that only WRITES (cold cache, this turn filled it)", async () => {
    // The two numbers are independent: a turn can fill the cache without reading it. Saying
    // "cache –" there would deny the write, and "cache 0 (0%)" would invent a read.
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        models: [],
        providerModels: [],
        contextWindow: 200000,
        contextTokens: 100000,
        cachedWrite: 12000,
      },
    });
    const cache = document.getElementById("met-cache") as HTMLSpanElement;
    expect(cache.textContent).toContain("write");
    expect(cache.textContent).toContain("12k");
    expect(cache.textContent).not.toContain("cache"); // no read to report
    expect(cache.classList.contains("idle")).toBe(false);
    expect(tipTextOf(cache).length).toBeGreaterThan(0);
  });

  it("flags >= 90% usage as warning", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        models: [],
        providerModels: [],
        contextWindow: 100000,
        contextTokens: 95000,
      },
    });
    expect((document.getElementById("ctx-bar") as HTMLDivElement).classList.contains("warn")).toBe(true);
  });

  it("measures the fill against the USABLE budget (window − reserve), not the raw window", async () => {
    await loadView();
    // The exact state that killed a real session: 1M window, 384k of output
    // reserved, 663.3k of input. Against the window it reads a harmless 66%,
    // while the provider was already rejecting the request (666.820 + 384.000
    // = 1.050.820 > 1.048.576). The usable budget is what must be shown.
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "deepseek-v4.1-flash",
        hasKey: true,
        models: [],
        providerModels: [],
        contextWindow: 1_048_576,
        contextUsable: 664_576,
        contextTokens: 663_300,
      },
    });
    expect(document.getElementById("met-ctx")?.textContent).toBe("664.6k");
    expect(document.getElementById("met-pct")?.textContent).toBe("(100%)");
    expect((document.getElementById("ctx-bar") as HTMLDivElement).style.width).toBe("100%");
    // …and the DECLARED window stays attached to the usable value, so "616k" is
    // never a number out of nowhere. Most contracted form: no connector words.
    expect(document.getElementById("met-window")?.textContent).toBe("/1M");
    // The breakdown stays reachable: window − reserved = usable.
    const title = tipTextOf(document.getElementById("met-ctx") as HTMLElement);
    expect(title).toContain("1M context window");
    expect(title).toContain("384k reserved for the response");
    expect(title).toContain("664.6k usable tokens");
  });

  it("shows no window suffix when nothing is reserved (no pointless '/1M')", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        models: [],
        providerModels: [],
        // usable === window: host pushed no reserve (older payload, or a session
        // whose output budget is not set yet).
        contextWindow: 200000,
        contextUsable: 200000,
        contextTokens: 50000,
      },
    });
    const note = document.getElementById("met-window") as HTMLSpanElement;
    expect(note.textContent).toBe("");
    // …and no card either: a note that says nothing has nothing to explain.
    expect(tipTextOf(note)).toBe("");
    // The empty span is hidden by CSS (#met-window:empty).
    expect(document.getElementById("met-ctx")?.textContent).toBe("200k");
    expect(document.getElementById("met-pct")?.textContent).toBe("(25%)");
  });

  it("prints the window the sliders are HOLDING, above the 2M fallback too", async () => {
    // A 4.2M model. The panel's own track ran to 4.2M, while this line clamped the same window with
    // the 2M fallback and printed "/2M" — two numbers for one window, an inch apart, and the one
    // under the track was the wrong one. The window is the HOST's: clamp it with the ceiling the
    // host published for the sliders (`maxContextWindow`), never with the fallback.
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "subq",
        model: "savant",
        hasKey: true,
        models: [],
        providerModels: [],
        contextWindow: 4_194_304,
        maxContextWindow: 4_194_304,
        contextUsable: 2_097_152,
        contextTokens: 0,
      },
    });
    expect(document.getElementById("met-ctx")?.textContent).toBe("2.1M");
    expect(document.getElementById("met-window")?.textContent).toBe("/4.2M");
    expect(document.getElementById("met-pct")?.textContent).toBe("(0%)");
    const title = tipTextOf(document.getElementById("met-ctx") as HTMLElement);
    expect(title).toContain("4.2M context window");
    expect(title).toContain("2.1M reserved for the response");
  });

  it("play on a session bigger than its context still SENDS: the host compacts first", async () => {
    // The state a smaller window leaves behind: 400k of transcript, 128k of usable context (a
    // 1M window reduced to 144k, or a model switch). The panel has no wall of its own — the
    // decision belongs to the turn (`compactBeforeRun`), which compacts BEFORE the request. So
    // the gesture is an ordinary send; only if the compaction frees nothing does the host take
    // the paint back with a typed refusal.
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        models: [],
        providerModels: [],
        contextWindow: 144000,
        contextUsable: 128000,
        contextTokens: 400000,
      },
    });
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "one more thing";
    posted.length = 0;
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    expect(posted.some((m: any) => m.type === "send")).toBe(true);
    expect(posted.some((m: any) => m.type === "contextBlocked")).toBe(false);
    // The footer says the same thing where the numbers are, and stays reachable.
    const card = tipTextOf(document.getElementById("met-pct") as HTMLElement);
    expect(card).toContain("400k");
    expect(card).toContain("128k");
  });

  it("a session that fits exactly (fill == usable) still sends", async () => {
    // The guard is `used > usable`, not `>=`: at the ceiling the request is still within the
    // window (the usable budget already has the reply reserve taken out of it).
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        models: [],
        providerModels: [],
        contextWindow: 144000,
        contextUsable: 128000,
        contextTokens: 128000,
      },
    });
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "still fits";
    posted.length = 0;
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    expect(posted.some((m: any) => m.type === "send")).toBe(true);
    expect(posted.some((m: any) => m.type === "contextBlocked")).toBe(false);
    // …and no card on the percentage: there is nothing to warn about.
    expect(tipTextOf(document.getElementById("met-pct") as HTMLElement)).toBe("");
  });

  it("the guard lets go once the session fits again (compaction, a bigger window)", async () => {
    await loadView();
    const blocked = {
      provider: "openai",
      model: "gpt-4o",
      hasKey: true,
      models: [],
      providerModels: [],
      contextWindow: 144000,
      contextUsable: 128000,
      contextTokens: 400000,
    };
    hostMessage({ type: "config", config: blocked });
    expect(tipTextOf(document.getElementById("met-pct") as HTMLElement).length).toBeGreaterThan(0);
    hostMessage({ type: "config", config: { ...blocked, contextTokens: 20000 } });
    expect(tipTextOf(document.getElementById("met-pct") as HTMLElement)).toBe("");
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "back to work";
    posted.length = 0;
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    expect(posted.some((m: any) => m.type === "send")).toBe(true);
  });

  it("gear opens the threshold form, prefills the current %, saves and posts", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        models: [],
        providerModels: [],
        contextWindow: 200000,
        compactionThresholdPercent: 60,
      },
    });
    const modal = document.getElementById("compact-settings-modal") as HTMLDivElement;
    expect(modal.classList.contains("hidden")).toBe(true);
    // The label already shows the session's saved threshold from the config push.
    expect(document.getElementById("compact-threshold-label")?.textContent).toBe("Auto 60% ctx · keep 8%");
    (document.getElementById("compact-settings-btn") as HTMLButtonElement).click();
    expect(modal.classList.contains("hidden")).toBe(false);
    const input = document.getElementById("compact-threshold-input") as HTMLInputElement;
    expect(input.value).toBe("60");
    input.value = "75";
    (document.getElementById("compact-settings-save") as HTMLButtonElement).click();
    expect(modal.classList.contains("hidden")).toBe(true);
    expect(posted).toContainEqual({ type: "setCompactionThreshold", value: 75 });
    // The label between Compact and the gear reflects the saved value.
    expect(document.getElementById("compact-threshold-label")?.textContent).toBe("Auto 75% ctx · keep 9%");

    // Reopening shows the value saved last (not the config one again).
    (document.getElementById("compact-settings-btn") as HTMLButtonElement).click();
    expect(input.value).toBe("75");
  });

  it("clamps an out-of-range typed threshold and cancels without posting", async () => {
    await loadView();
    const modal = document.getElementById("compact-settings-modal") as HTMLDivElement;
    (document.getElementById("compact-settings-btn") as HTMLButtonElement).click();
    const input = document.getElementById("compact-threshold-input") as HTMLInputElement;
    input.value = "250";
    (document.getElementById("compact-settings-save") as HTMLButtonElement).click();
    expect(posted).toContainEqual({ type: "setCompactionThreshold", value: 100 });
    (document.getElementById("compact-settings-btn") as HTMLButtonElement).click();
    input.value = "0";
    (document.getElementById("compact-settings-cancel") as HTMLButtonElement).click();
    expect(modal.classList.contains("hidden")).toBe(true);
    expect(posted).not.toContainEqual({ type: "setCompactionThreshold", value: 1 });
  });

  it("the gear also sets the LANDING point, with its own range", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        models: [],
        providerModels: [],
        contextWindow: 200000,
        compactionThresholdPercent: 60,
        compactionTargetPercent: 20,
        compactionTargetAuto: false,
      },
    });
    // The label shows the whole policy: the AUTO-compaction trigger, then how much survives.
    expect(document.getElementById("compact-threshold-label")?.textContent).toBe("Auto 60% ctx · keep 20%");

    (document.getElementById("compact-settings-btn") as HTMLButtonElement).click();
    const target = document.getElementById("compact-target-input") as HTMLInputElement;
    expect(target.value).toBe("20");
    // Its own range now: the knobs do not constrain each other, and the one rule between them
    // (landing < trigger) is applied when you save and stated in the label.
    expect(target.max).toBe("100");

    target.value = "55";
    target.dispatchEvent(new Event("input"));
    (document.getElementById("compact-settings-save") as HTMLButtonElement).click();
    expect(posted).toContainEqual({ type: "setCompactionTarget", value: 55 });
    expect(document.getElementById("compact-threshold-label")?.textContent).toBe("Auto 60% ctx · keep 55%");

    // Default: back to an eighth of the trigger (8 with 60). The SLIDER follows the derived
    // value and the label marks it as the default; Save posts no explicit value.
    (document.getElementById("compact-settings-btn") as HTMLButtonElement).click();
    (document.getElementById("compact-target-auto") as HTMLButtonElement).click();
    expect(target.value).toBe("8");
    expect((document.getElementById("compact-target-value") as HTMLInputElement).value).toBe("8");
    expect(document.getElementById("compact-target-auto")?.classList.contains("is-on")).toBe(true);
    (document.getElementById("compact-settings-save") as HTMLButtonElement).click();
    expect(posted).toContainEqual({ type: "setCompactionTarget", value: undefined });
    expect(document.getElementById("compact-threshold-label")?.textContent).toBe("Auto 60% ctx · keep 8%");
  });

  it("CANCEL throws the draft away: reopening shows the stored policy, not the edit", async () => {
    // The sliders used to mutate the LIVE state, so a cancelled edit stayed behind and reopening
    // showed a policy that was never saved.
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        models: [],
        providerModels: [],
        contextWindow: 200000,
        compactionThresholdPercent: 60,
      },
    });
    const label = () => document.getElementById("compact-threshold-label")?.textContent;
    expect(label()).toBe("Auto 60% ctx · keep 8%");
    const threshold = document.getElementById("compact-threshold-input") as HTMLInputElement;
    const target = document.getElementById("compact-target-input") as HTMLInputElement;

    (document.getElementById("compact-settings-btn") as HTMLButtonElement).click();
    threshold.value = "90";
    threshold.dispatchEvent(new Event("input"));
    (document.getElementById("compact-target-auto") as HTMLButtonElement).click();
    expect(threshold.value).toBe("90");
    (document.getElementById("compact-settings-cancel") as HTMLButtonElement).click();

    // Nothing was written…
    expect(posted.filter((m) => (m as { type: string }).type === "setCompactionThreshold")).toEqual([]);
    // …the footer still describes the STORED policy…
    expect(label()).toBe("Auto 60% ctx · keep 8%");
    // …and reopening starts from the stored values, not from the cancelled edit.
    (document.getElementById("compact-settings-btn") as HTMLButtonElement).click();
    expect(threshold.value).toBe("60");
    expect(target.value).toBe("8");
    expect((document.getElementById("compact-target-value") as HTMLInputElement).value).toBe("8");
    expect(document.getElementById("compact-target-auto")?.classList.contains("is-on")).toBe(true);
  });

  it("the transcript switch shows what the session STORES and is sent only when it moved", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        models: [],
        providerModels: [],
        contextWindow: 200000,
        compactionThresholdPercent: 60,
        // The host says this session PRUNES: the default, and what an existing session gets.
        keepTranscript: false,
      },
    });
    const box = document.getElementById("compact-keep-transcript") as HTMLInputElement;

    (document.getElementById("compact-settings-btn") as HTMLButtonElement).click();
    expect(box.checked).toBe(false);
    // Touching the sliders does not touch the switch: only an actual flip is a decision.
    (document.getElementById("compact-settings-save") as HTMLButtonElement).click();
    expect(posted.filter((m) => (m as { type: string }).type === "setKeepTranscript")).toEqual([]);

    // Flip it: Save posts the boolean, and nothing else is invented.
    (document.getElementById("compact-settings-btn") as HTMLButtonElement).click();
    expect(box.checked).toBe(false);
    box.checked = true;
    (document.getElementById("compact-settings-save") as HTMLButtonElement).click();
    expect(posted).toContainEqual({ type: "setKeepTranscript", value: true });

    // Reopening reads the committed value, not the widget left behind.
    (document.getElementById("compact-settings-btn") as HTMLButtonElement).click();
    expect(box.checked).toBe(true);
    // CANCEL throws the flip away like everything else on this card: a boolean with no Save is a
    // switch that lies about when it took effect.
    box.checked = false;
    (document.getElementById("compact-settings-cancel") as HTMLButtonElement).click();
    expect(posted.filter((m) => (m as { type: string }).type === "setKeepTranscript")).toEqual([
      { type: "setKeepTranscript", value: true },
    ]);
    (document.getElementById("compact-settings-btn") as HTMLButtonElement).click();
    expect(box.checked).toBe(true);
  });

  it("Save writes only what MOVED: an untouched card stores no explicit policy", async () => {
    // The two knobs used to be posted unconditionally, so merely opening the card and pressing
    // Save turned a session with NO override at all into an explicit "80% → 10%" one — the same
    // promise the transcript switch above already keeps.
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        models: [],
        providerModels: [],
        contextWindow: 200000,
      },
    });
    const policy = () =>
      posted.filter((m) => {
        const t = (m as { type: string }).type;
        return t === "setCompactionThreshold" || t === "setCompactionTarget" || t === "setKeepTranscript";
      });
    const open = () => (document.getElementById("compact-settings-btn") as HTMLButtonElement).click();
    const save = () => (document.getElementById("compact-settings-save") as HTMLButtonElement).click();
    const label = () => document.getElementById("compact-threshold-label")?.textContent;

    open();
    save();
    expect(policy()).toEqual([]); // open + Save is not a decision
    expect(label()).toBe("Auto 80% ctx · keep 10%"); // …and the policy on screen is unchanged

    // Only the TRIGGER moves: the landing point was AUTO and stays AUTO, so no second message —
    // and the label still follows the new trigger.
    open();
    const trigger = document.getElementById("compact-threshold-input") as HTMLInputElement;
    trigger.value = "60";
    trigger.dispatchEvent(new Event("input"));
    save();
    expect(policy()).toEqual([{ type: "setCompactionThreshold", value: 60 }]);
    expect(label()).toBe("Auto 60% ctx · keep 8%");

    // Only the LANDING point moves: no trigger write (that is the clamp's job on the host).
    posted.length = 0;
    open();
    const landing = document.getElementById("compact-target-input") as HTMLInputElement;
    landing.value = "20";
    landing.dispatchEvent(new Event("input"));
    save();
    expect(policy()).toEqual([{ type: "setCompactionTarget", value: 20 }]);
  });

  it("the landing slider reaches 0 (minimum) and the Default button restores the derived one", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        models: [],
        providerModels: [],
        contextWindow: 200000,
        compactionThresholdPercent: 80,
      },
    });
    (document.getElementById("compact-settings-btn") as HTMLButtonElement).click();
    const threshold = document.getElementById("compact-threshold-input") as HTMLInputElement;
    const target = document.getElementById("compact-target-input") as HTMLInputElement;
    const targetValue = document.getElementById("compact-target-value") as HTMLInputElement;
    // No override in the config: the slider shows the DERIVED default (an eighth of 80) and
    // the label says so — "Auto" belongs to the trigger, not to this knob.
    expect(target.value).toBe("10");
    expect(targetValue.value).toBe("10"); // the number that will be stored, not a word about it
    expect((document.getElementById("compact-threshold-value") as HTMLInputElement).value).toBe("80");

    // Moving the trigger moves the DEFAULT with it — AUTO is the one mode that follows — but the
    // landing slider's own range never shrinks.
    threshold.value = "50";
    threshold.dispatchEvent(new Event("input"));
    expect(target.value).toBe("6");
    expect(targetValue.value).toBe("6"); // the DEFAULT follows the trigger, so the box does too
    expect(target.max).toBe("100");

    // 0 is a POSITION, not a mode: it means "only the summary remains".
    target.value = "0";
    target.dispatchEvent(new Event("input"));
    expect(targetValue.value).toBe("0"); // 0 IS the minimum: it frees the most
    expect(document.getElementById("compact-target-auto")?.classList.contains("is-on")).toBe(false);
    threshold.value = "90";
    threshold.dispatchEvent(new Event("input"));
    expect(target.value).toBe("0"); // an explicit choice does not follow the trigger

    // Default puts it back on the derived value for the CURRENT trigger (round(90/8) = 11).
    (document.getElementById("compact-target-auto") as HTMLButtonElement).click();
    expect(target.value).toBe("11");
    expect(targetValue.value).toBe("11");
    expect(document.getElementById("compact-target-auto")?.classList.contains("is-on")).toBe(true);
  });

  it("renders the host's compaction plan in the modal", async () => {
    await loadView();
    (document.getElementById("compact-settings-btn") as HTMLButtonElement).click();
    hostMessage({
      type: "compactionPreview",
      thresholdPercent: 80,
      targetPercent: 20,
      minTargetPercent: 4,
      autoTargetPercent: 20,
      usableTokens: 100000,
      targetTokens: 20000,
      fillTokens: 90000,
      fillPercent: 90,
      aboveThreshold: true,
      summarizeCount: 12,
      summarizeTokens: 60000,
      keepCount: 5,
      keepTokens: 20000,
      summaryBudgetTokens: 6000,
      unreadableCount: 2,
    });
    const text = (document.getElementById("compact-preview") as HTMLPreElement).textContent ?? "";
    expect(text).toContain("now 90%");
    expect(text).toContain("12 message(s) → summary");
    expect(text).toContain("5 kept verbatim");
    expect(text).toContain("Lands at ~20k");
    // A span bigger than the model can read is NOT hidden: the reader learns the compaction
    // will be REFUSED until the model/context is bigger.
    expect(text).toContain("exceed what this model can read in one request");
    // Both derived bounds are reported: the DEFAULT and the smallest explicit value.
    expect(text).toContain("Auto = 20%");
    expect(text).toContain("smallest explicit = 4%");
    expect((document.getElementById("compact-target-input") as HTMLInputElement).value).toBe("10");
  });

  it("says there is nothing to compact yet when the fill is under the trigger", async () => {
    await loadView();
    (document.getElementById("compact-settings-btn") as HTMLButtonElement).click();
    hostMessage({
      type: "compactionPreview",
      thresholdPercent: 80,
      targetPercent: 20,
      minTargetPercent: 4,
      autoTargetPercent: 20,
      usableTokens: 100000,
      targetTokens: 20000,
      fillTokens: 41000,
      fillPercent: 41,
      aboveThreshold: false,
      summarizeCount: 0,
      keepCount: 0,
      summaryBudgetTokens: 0,
      unreadableCount: 0,
    });
    const text = (document.getElementById("compact-preview") as HTMLPreElement).textContent ?? "";
    expect(text).toContain("Nothing to compact yet");
    expect(text).toContain("41%");
    expect(text).toContain("trigger 80%");
  });

  it("a slider position below the derived floor means 0", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        models: [],
        providerModels: [],
        contextWindow: 200000,
        compactionThresholdPercent: 80,
      },
    });
    (document.getElementById("compact-settings-btn") as HTMLButtonElement).click();
    const target = document.getElementById("compact-target-input") as HTMLInputElement;
    const value = document.getElementById("compact-target-value") as HTMLInputElement;
    // The host's plan carries the floor: below it there is nothing left to free.
    hostMessage({
      type: "compactionPreview",
      thresholdPercent: 80,
      targetPercent: 10,
      minTargetPercent: 8,
      autoTargetPercent: 10,
      usableTokens: 100000,
      targetTokens: 10000,
      fillTokens: 90000,
      fillPercent: 90,
      aboveThreshold: true,
      summarizeCount: 10,
      summarizeTokens: 80000,
      keepCount: 4,
      keepTokens: 9000,
      summaryBudgetTokens: 8000,
      unreadableCount: 0,
    });

    // Below the floor the SLIDER keeps the position you chose (nothing jumps under your finger),
    // and the label states what will be stored: the floor rule is applied at save time.
    target.value = "4";
    target.dispatchEvent(new Event("input"));
    expect(target.value).toBe("4");
    expect(value.value).toBe("4"); // the number you chose stays in the box…
    expect(document.getElementById("compact-note")?.textContent).toContain("saved as 0%");
    posted.length = 0;
    (document.getElementById("compact-settings-save") as HTMLButtonElement).click();
    expect(posted).toContainEqual({ type: "setCompactionTarget", value: 0 });

    // A value AT the floor is a real choice and is kept as it is.
    (document.getElementById("compact-settings-btn") as HTMLButtonElement).click();
    target.value = "8";
    target.dispatchEvent(new Event("input"));
    expect(target.value).toBe("8");
    expect(value.value).toBe("8");
    expect(document.getElementById("compact-note")?.textContent).toBe("");
  });

  it("Escape closes the policy card, and the sliders do not post until Save", async () => {
    await loadView();
    const modal = document.getElementById("compact-settings-modal") as HTMLDivElement;
    (document.getElementById("compact-settings-btn") as HTMLButtonElement).click();
    const input = document.getElementById("compact-threshold-input") as HTMLInputElement;
    input.value = "90";
    // With sliders there is no Enter-to-save: the value is applied by Save only.
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(posted).not.toContainEqual({ type: "setCompactionThreshold", value: 90 });
    expect(modal.classList.contains("hidden")).toBe(false);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(modal.classList.contains("hidden")).toBe(true);
    expect(posted).not.toContainEqual({ type: "setCompactionThreshold", value: 80 }); // no extra post on Escape
  });
});
describe("context window slider", () => {
  it("renders the context value from config and posts on drag", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        models: [],
        providerModels: [],
        contextWindow: 200000,
      },
    });
    const range = document.getElementById("ctx-range") as HTMLInputElement;
    const label = document.getElementById("ctx-value") as HTMLInputElement;
    expect(label.value).toBe("200000");

    range.value = "300000";
    range.dispatchEvent(new Event("input"));
    expect(label.value).toBe("300000"); // live mirror
    range.dispatchEvent(new Event("change"));
    expect(posted).toContainEqual({ type: "setContextWindow", value: 300000 });
  });

  it("clamps an out-of-range slider value to the window bounds", async () => {
    await loadView();
    const range = document.getElementById("ctx-range") as HTMLInputElement;
    range.value = "10"; // below min -> 1000
    range.dispatchEvent(new Event("change"));
    expect(posted).toContainEqual({ type: "setContextWindow", value: 1000 });
  });

  it("sends the DRAG too, once per frame, not only the release", async () => {
    await loadView();
    const range = document.getElementById("ctx-range") as HTMLInputElement;
    const frame = (): Promise<void> => new Promise((r) => requestAnimationFrame(() => r()));
    const next = Number(range.value) + Number(range.step);
    posted.length = 0;
    range.value = String(next);
    range.dispatchEvent(new Event("input"));
    // The mirror moves at once; the POST is coalesced to one per frame (a drag fires `input` far
    // faster than the host reads). Without it the host only hears the number when the reader lets
    // go — so a run started mid-drag uses the window they have already left behind.
    await frame();
    expect(posted).toContainEqual({ type: "setContextWindow", value: next });
  });
});
describe("output tokens slider", () => {
  it("renders the value from config (default 16384) and posts on drag", async () => {
    await loadView();
    const range = document.getElementById("out-range") as HTMLInputElement;
    const label = document.getElementById("out-value") as HTMLInputElement;
    expect(label.value).toBe("16384");

    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        models: [],
        providerModels: [],
        outputTokens: 32768,
      },
    });
    expect(label.value).toBe("32768");

    range.value = "20000";
    range.dispatchEvent(new Event("input"));
    expect(label.value).toBe("20000");
    range.dispatchEvent(new Event("change"));
    expect(posted).toContainEqual({ type: "setOutputTokens", value: 20000 });
  });

  it("clamps an out-of-range slider value to the output bounds", async () => {
    await loadView();
    const range = document.getElementById("out-range") as HTMLInputElement;
    range.value = "100"; // below min -> 256
    range.dispatchEvent(new Event("change"));
    expect(posted).toContainEqual({ type: "setOutputTokens", value: 256 });
  });

  it("sends the DRAG too, once per frame, not only the release", async () => {
    await loadView();
    const range = document.getElementById("out-range") as HTMLInputElement;
    const frame = (): Promise<void> => new Promise((r) => requestAnimationFrame(() => r()));
    const next = Number(range.value) + Number(range.step);
    posted.length = 0;
    range.value = String(next);
    range.dispatchEvent(new Event("input"));
    await frame();
    expect(posted).toContainEqual({ type: "setOutputTokens", value: next });
  });
});
describe("sampler (radio + slider)", () => {
  it("renders the ACTIVE sampler value and posts on drag", async () => {
    await loadView();
    const range = document.getElementById("samp-range") as HTMLInputElement;
    const label = document.getElementById("samp-value") as HTMLInputElement;
    // Temperature by default, no value -> Auto: a BLANK box with Auto as its placeholder.
    expect(label.value).toBe("");
    expect(label.placeholder).toBe("Auto");
    // Auto snaps the slider to the default (1.0).
    expect(range.value).toBe("1");
    expect((document.getElementById("sampler-temp") as HTMLInputElement).checked).toBe(true);

    hostMessage({
      type: "config",
      config: { provider: "openai", model: "gpt-4o", hasKey: true, models: [], providerModels: [], temperature: 0.7 },
    });
    expect(label.value).toBe("0.7");

    range.value = "1.5";
    range.dispatchEvent(new Event("input"));
    expect(label.value).toBe("1.5");
    range.dispatchEvent(new Event("change"));
    expect(posted).toContainEqual({ type: "setSamplerValue", value: 1.5 });
  });

  it("takes a TYPED value: Enter posts it, and the draft never sent anything", async () => {
    await loadView();
    const range = document.getElementById("samp-range") as HTMLInputElement;
    const label = document.getElementById("samp-value") as HTMLInputElement;

    label.value = "1.3";
    label.dispatchEvent(new Event("input"));
    // Typing moves the track (the panel never contradicts itself) but sends nothing.
    expect(range.value).toBe("1.3");
    expect(posted.some((m) => (m as { type?: string }).type === "setSamplerValue")).toBe(false);

    label.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", cancelable: true }));
    expect(posted).toContainEqual({ type: "setSamplerValue", value: 1.3 });
    expect(label.value).toBe("1.3");
  });

  it("commits on blur, clamps what the typist cannot, and Escape throws the draft away", async () => {
    await loadView();
    const range = document.getElementById("samp-range") as HTMLInputElement;
    const label = document.getElementById("samp-value") as HTMLInputElement;

    label.value = "9"; // out of the temperature range
    label.dispatchEvent(new Event("blur"));
    expect(posted).toContainEqual({ type: "setSamplerValue", value: 2 });
    expect(label.value).toBe("2");
    expect(range.value).toBe("2");

    label.value = "0.4";
    label.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    expect(label.value).toBe("2");
    expect(posted).not.toContainEqual({ type: "setSamplerValue", value: 0.4 });
  });

  it("clears the box to Auto when the number is emptied — and zero is still a value", async () => {
    await loadView();
    const label = document.getElementById("samp-value") as HTMLInputElement;
    const auto = document.getElementById("samp-auto") as HTMLButtonElement;

    label.value = "0";
    label.dispatchEvent(new Event("blur"));
    expect(posted).toContainEqual({ type: "setSamplerValue", value: 0 });
    expect(auto.classList.contains("is-on")).toBe(false);

    label.value = ""; // blank = Auto, NOT a typed zero
    label.dispatchEvent(new Event("blur"));
    expect(posted).toContainEqual({ type: "setSamplerValue", value: null });
    expect(auto.classList.contains("is-on")).toBe(true);
    expect(label.value).toBe("");
  });

  it("clamps to the ACTIVE scale and the Auto button resets to null", async () => {
    await loadView();
    const range = document.getElementById("samp-range") as HTMLInputElement;
    const label = document.getElementById("samp-value") as HTMLInputElement;
    const auto = document.getElementById("samp-auto") as HTMLButtonElement;

    range.value = "2"; // temperature scale cap
    range.dispatchEvent(new Event("change"));
    expect(posted).toContainEqual({ type: "setSamplerValue", value: 2 });
    expect(label.value).toBe("2");

    // Switch to Top-P: the radio posts the mode AND the scale re-adapts
    // IMMEDIATELY (before the host config push), so the whole track is usable.
    (document.getElementById("sampler-topp") as HTMLInputElement).click();
    expect(posted).toContainEqual({ type: "setSamplerMode", mode: "topP" });
    expect(range.max).toBe("1");
    expect((document.getElementById("samp-range-label") as HTMLElement).textContent).toBe("(0.0 → 1.0)");

    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        models: [],
        providerModels: [],
        sampler: "topP",
        topP: 0.9,
      },
    });
    expect(label.value).toBe("0.9");
    expect((document.getElementById("sampler-topp") as HTMLInputElement).checked).toBe(true);

    auto.click();
    expect(posted).toContainEqual({ type: "setSamplerValue", value: null });
    expect(label.value).toBe("");
    // Auto SNAPS the slider to the sampler default (1.0).
    expect(range.value).toBe("1");
  });
});

describe("per-turn metrics badge (webview)", () => {
  it("renders a compact badge under an assistant bubble (real usage + timings)", async () => {
    await loadView();
    hostMessage({
      type: "refresh",
      messages: [
        { role: "user", content: "hi", timestamp: 1 },
        {
          role: "assistant",
          content: "hello",
          timestamp: 2,
          meta: {
            inputTokens: 1200,
            outputTokens: 340,
            totalTokens: 1540,
            cachedTokens: 800,
            cachedWriteTokens: 100,
            durationMs: 3400,
            ttftMs: 800,
          },
        },
      ],
    });
    const badge = document.querySelector(".msg-meta") as HTMLElement;
    expect(badge).toBeTruthy();
    expect(badge.textContent).toContain("1.2k in");
    expect(badge.textContent).toContain("340 out");
    expect(badge.textContent).toContain("⚡ 800");
    expect(badge.textContent).toContain("elapsed 3.4s");
    expect(badge.textContent).toContain("first token 800ms");
    expect(badge.title).toContain("input: 1200 tokens");
    expect(badge.title).toContain("cache write: 100 tokens");
    // The badge sits right AFTER the assistant bubble.
    expect(badge.previousElementSibling!.classList.contains("assistant")).toBe(true);
  });

  it("renders no badge when a message carries no meta", async () => {
    await loadView();
    hostMessage({ type: "refresh", messages: [{ role: "assistant", content: "hello", timestamp: 2 }] });
    expect(document.querySelector(".msg-meta")).toBeNull();
  });

  it("shows WHICH model served the turn, first on the line, with the budget in the tooltip", async () => {
    await loadView();
    // A session that switches model mid-flight: the two turns differ only in the
    // meta, and the badge must make that visible — otherwise the token counts
    // have no unit (32k llama-local vs 1M opencode in the same transcript).
    hostMessage({
      type: "refresh",
      messages: [
        { role: "user", content: "go", timestamp: 1 },
        {
          role: "assistant",
          content: "first",
          timestamp: 2,
          meta: {
            model: "qwen3-32b",
            provider: "llama-local",
            contextWindow: 32768,
            maxTokens: 8192,
            inputTokens: 12000,
            durationMs: 900,
          },
        },
        {
          role: "assistant",
          content: "second",
          timestamp: 3,
          meta: {
            model: "deepseek-v4.1-flash",
            provider: "opencode-go",
            contextWindow: 1_048_576,
            maxTokens: 377_084,
            inputTokens: 663_300,
            durationMs: 2200,
          },
        },
      ],
    });
    const badges = Array.from(document.querySelectorAll(".msg-meta")) as HTMLElement[];
    expect(badges.length).toBe(2);
    expect(badges[0].textContent).toContain("qwen3-32b");
    expect(badges[0].textContent).toContain("12k in");
    expect(badges[1].textContent).toContain("deepseek-v4.1-flash");
    // The model is the FIRST part: the row is nowrap + ellipsized, so whatever
    // gets cut has to be the least important thing.
    expect(badges[1].textContent!.indexOf("deepseek-v4.1-flash")).toBe(0);
    // The provider is NOT on the row — it is one hover away.
    expect(badges[1].textContent).not.toContain("opencode-go");
    // The full budget of the turn stays one hover away.
    expect(badges[1].title).toContain("model: deepseek-v4.1-flash");
    expect(badges[1].title).toContain("provider: opencode-go");
    expect(badges[1].title).toContain("context window: 1048576 tokens");
    expect(badges[1].title).toContain("output budget: 377084 tokens");
    expect(badges[1].title).toContain("input: 663300 tokens");
  });
});
describe("per-turn metrics badge — tool-only turns", () => {
  it("shows a badge for a TOOL-ONLY assistant turn (no text bubble)", async () => {
    await loadView();
    hostMessage({
      type: "refresh",
      messages: [
        { role: "user", content: "go", timestamp: 1 },
        {
          role: "assistant",
          content: "🔧 Tool: Read",
          timestamp: 2,
          meta: { inputTokens: 900, outputTokens: 12, durationMs: 1500 },
          toolCalls: [{ id: "t1", name: "Read", arguments: {} }],
        },
        { role: "tool", content: "out", toolCallId: "t1", timestamp: 3 },
      ],
    });
    const badges = document.querySelectorAll(".msg-meta");
    expect(badges.length).toBe(1);
    expect(badges[0].textContent).toContain("900 in");
    expect(badges[0].textContent).toContain("elapsed 1.5s");
  });
});
describe("per-turn metrics badge — live turnMeta", () => {
  it("appends a badge IMMEDIATELY on turnMeta, with no re-render", async () => {
    await loadView();
    hostMessage({ type: "refresh", messages: [{ role: "user", content: "q", timestamp: 1 }] });
    expect(document.querySelectorAll(".msg-meta").length).toBe(0);

    hostMessage({ type: "turnMeta", meta: { inputTokens: 1500, outputTokens: 30, durationMs: 1200, ttftMs: 300 } });

    const badge = document.querySelector(".msg-meta") as HTMLElement;
    expect(badge).toBeTruthy();
    expect(badge.textContent).toContain("1.5k in");
    expect(badge.textContent).toContain("elapsed 1.2s");
    expect(badge.textContent).toContain("first token 300ms");
  });

  it("leads the badge with the mode the turn ran in", async () => {
    // Reported as a want: which turns WROTE and which only prepared previews is not
    // something you should have to dig out of Output > Harny. The mode leads the badge,
    // as a chip you can scan a long transcript for.
    await loadView();
    hostMessage({
      type: "turnMeta",
      meta: { model: "gpt-4o", provider: "openai", mode: "agent", inputTokens: 1000, durationMs: 900 },
    });

    const chip = document.querySelector(".msg-meta .meta-mode") as HTMLElement;
    expect(chip).toBeTruthy();
    expect(chip.textContent).toBe("Build");
    expect(chip.classList.contains("build")).toBe(true);
    expect(tipTextOf(chip)).toContain("wrote for real");
    // The rest of the row follows, and the mode is in the tooltip too.
    expect((document.querySelector(".msg-meta") as HTMLElement).textContent).toContain("gpt-4o");
    expect((document.querySelector(".msg-meta") as HTMLElement).title).toContain("mode: Build");
  });

  it("keeps the provider OFF the badge line, in the tooltip only", async () => {
    // The row repeats under every turn and is nowrap + ellipsized: the gateway (which the model
    // selector already names) would cost width and say nothing new. One hover keeps it available.
    await loadView();
    hostMessage({ type: "turnMeta", meta: { model: "openrouter/free", provider: "openrouter", inputTokens: 10 } });
    const badge = document.querySelector(".msg-meta") as HTMLElement;
    expect(badge.textContent).toContain("openrouter/free");
    expect(badge.textContent).not.toContain("openrouter ·");
    expect(badge.title).toContain("provider: openrouter");
  });

  it("marks an Analyze turn as such, and shows NO chip on turns recorded before the mode existed", async () => {
    await loadView();
    hostMessage({ type: "turnMeta", meta: { mode: "analyze", inputTokens: 10, durationMs: 100 } });
    const chip = document.querySelector(".msg-meta .meta-mode") as HTMLElement;
    expect(chip.textContent).toBe("Analyze");
    expect(chip.classList.contains("analyze")).toBe(true);
    // Analyze keeps the quiet gray chip: no .build on it, and the line is never tinted.
    expect(chip.classList.contains("build")).toBe(false);
    expect((document.querySelector(".msg-meta") as HTMLElement).classList.contains("build")).toBe(false);

    // An old transcript has no mode in its meta: the chip is simply absent (no
    // placeholder, no "unknown") and so is the Build tint.
    hostMessage({ type: "turnMeta", meta: { inputTokens: 20, durationMs: 200 } });
    const badges = document.querySelectorAll(".msg-meta");
    expect(badges[1].querySelector(".meta-mode")).toBe(null);
    expect(badges[1].textContent).toContain("20 in");
    expect(badges[1].classList.contains("build")).toBe(false);
  });

  it("puts the accent on the WORD Build only, never on the whole badge line", async () => {
    await loadView();
    hostMessage({ type: "turnMeta", meta: { mode: "agent", model: "gpt-4o", inputTokens: 1000, durationMs: 900 } });
    // The chip carries the flag the CSS colours; the line around it stays gray.
    const badge = document.querySelector(".msg-meta") as HTMLElement;
    const chip = badge.querySelector(".meta-mode") as HTMLElement;
    expect(chip.classList.contains("build")).toBe(true);
    expect(chip.textContent).toBe("Build");
    expect(badge.classList.contains("build")).toBe(false);
  });
});
describe("DB vacuum modal (webview)", () => {
  const stats = { pageCount: 100, freePages: 50, pageSize: 4096, bytesFree: 204800, bytesTotal: 409600, ratio: 0.5 };

  it("opens on the dbVacuum modal kind, rendering the stats and the threshold", async () => {
    await loadView();
    hostMessage({ type: "modal", modalId: 7, kind: "dbVacuum", threshold: 20, minFreeMB: 10, stats });
    expect((document.getElementById("db-vacuum-modal") as HTMLElement).classList.contains("hidden")).toBe(false);
    expect((document.getElementById("db-vacuum-stats") as HTMLElement).textContent).toContain("50%");
    expect((document.getElementById("db-vacuum-info") as HTMLElement).textContent).toContain("20%");
    expect((document.getElementById("db-vacuum-info") as HTMLElement).textContent).toContain("10 MB");
  });

  it("the modal shows the footprint BEFORE any click, not only in the report", async () => {
    await loadView();
    // The host sends `dbVacuumStats()`, which now carries the file size too: the line the user
    // watches ("8.8 MB on disk, 64 KB in the WAL") must be on screen while the button is still
    // un-clicked, or the first click has nothing to be compared with.
    hostMessage({
      type: "modal",
      modalId: 7,
      kind: "dbVacuum",
      stats: {
        ...stats,
        freePages: 21,
        bytesFree: 86_016,
        ratio: 21 / 2224,
        pageCount: 2224,
        bytesTotal: 2224 * 4096,
        bytesOnDisk: 8_800_000,
        walBytes: 65_536,
      },
    });
    const shown = (document.getElementById("db-vacuum-stats") as HTMLElement).textContent ?? "";
    expect(shown).toContain("on disk");
    expect(shown).toContain("in the WAL");
  });

  it("Close posts modalResponse for the modal id", async () => {
    await loadView();
    hostMessage({ type: "modal", modalId: 7, kind: "dbVacuum", stats });
    (document.getElementById("db-vacuum-close") as HTMLButtonElement).click();
    expect(posted).toContainEqual({ type: "modalResponse", id: 7, value: true });
  });

  it("Compact now posts runVacuum, shows the before → after result, and SAYS it is the plateau", async () => {
    await loadView();
    hostMessage({ type: "modal", modalId: 7, kind: "dbVacuum", stats });
    (document.getElementById("db-vacuum-run") as HTMLButtonElement).click();
    expect(posted).toContainEqual({ type: "runVacuum" });

    hostMessage({
      type: "dbVacuumResult",
      result: {
        vacuumed: true,
        before: stats,
        after: { ...stats, freePages: 0, bytesFree: 0, ratio: 0 },
        durationMs: 1200,
      },
    });
    const msg = (document.getElementById("db-vacuum-msg") as HTMLElement).textContent ?? "";
    expect(msg).toContain("1.2s");
    // Reported from the field: "always two VACUUM & optimize to reach the plateau". The SECOND
    // click was the panel admitting what the FIRST had already done — the run that empties the
    // free list is the last one, so this pass has to say it, and the button must stop asking.
    expect(msg).toContain("plateau");
    expect(msg).toContain("no second pass");
    const run = document.getElementById("db-vacuum-run") as HTMLButtonElement;
    expect(run.disabled).toBe(true);
    expect(run.textContent).toBe("Nothing left to reclaim");
  });

  it("a pass that wrote NOTHING shows ONE block, with no invented 'after'", async () => {
    await loadView();
    hostMessage({ type: "modal", modalId: 7, kind: "dbVacuum", stats });
    hostMessage({
      type: "dbVacuumResult",
      result: {
        vacuumed: false,
        before: { ...stats, freePages: 0, bytesFree: 0, ratio: 0, bytesOnDisk: 9_000_000, walBytes: 0 },
        after: { ...stats, freePages: 0, bytesFree: 0, ratio: 0, bytesOnDisk: 9_000_000, walBytes: 0 },
        durationMs: 0,
        pendingMaintenance: "none",
      },
    });
    const shown = (document.getElementById("db-vacuum-stats") as HTMLElement).textContent ?? "";
    // Nothing was written, so there is no second state: the arrow and the duplicated numbers made
    // a no-op look like half of a two-click job, which is exactly what the user then kept doing.
    expect(shown).not.toContain("↓ after the VACUUM");
    // One block, one "on disk" line: the same numbers printed twice was the "after" that was not.
    expect(shown.match(/on disk/g)?.length).toBe(1);
    const run = document.getElementById("db-vacuum-run") as HTMLButtonElement;
    expect(run.disabled).toBe(true);
    expect(run.textContent).toBe("Nothing left to reclaim");
  });

  it("a QUEUED pass keeps the button usable: the debt is real, only the moment was not ours", async () => {
    await loadView();
    hostMessage({ type: "modal", modalId: 7, kind: "dbVacuum", stats });
    hostMessage({
      type: "dbVacuumResult",
      result: {
        vacuumed: false,
        before: stats,
        after: stats,
        durationMs: 3,
        walCheckpointBusy: true,
        pendingMaintenance: "compact",
      },
    });
    // The other reader can leave between the click and the next one: unlike the plateau, this is
    // a state that CAN change by itself, so the button is not the panel's to disable.
    const run = document.getElementById("db-vacuum-run") as HTMLButtonElement;
    expect(run.disabled).toBe(false);
    expect(run.textContent).toBe("VACUUM & optimize again");
    expect((document.getElementById("db-vacuum-stats") as HTMLElement).textContent).not.toContain("↓ after the VACUUM");
  });

  it("a compaction that FAILED says so — it never claims there was nothing to reclaim", async () => {
    await loadView();
    hostMessage({ type: "modal", modalId: 7, kind: "dbVacuum", stats });
    hostMessage({
      type: "dbVacuumResult",
      result: { vacuumed: false, before: stats, after: stats, durationMs: 5, error: "database is locked" },
    });
    const msg = (document.getElementById("db-vacuum-msg") as HTMLElement).textContent ?? "";
    expect(msg).toContain("database is locked");
    // The old wording ("nothing to reclaim") sent the user to click again on a database that
    // nobody had touched — and made the click that finally worked look like the only one that did.
    expect(msg).not.toContain("Nothing to reclaim");
    expect((document.getElementById("db-vacuum-run") as HTMLButtonElement).disabled).toBe(false);
  });

  it("a VACUUM whose checkpoint could not run says the FILE has not moved yet (and shows both sizes)", async () => {
    await loadView();
    hostMessage({ type: "modal", modalId: 7, kind: "dbVacuum", stats });
    hostMessage({
      type: "dbVacuumResult",
      result: {
        vacuumed: true,
        before: { ...stats, bytesOnDisk: 5_000_000, walBytes: 3_000_000 },
        after: { ...stats, freePages: 0, bytesFree: 0, ratio: 0, bytesOnDisk: 2_000_000, walBytes: 1_000_000 },
        durationMs: 2000,
        walCheckpointBusy: true,
      },
    });
    const msg = (document.getElementById("db-vacuum-msg") as HTMLElement).textContent ?? "";
    expect(msg).toContain("2.0s");
    expect(msg).toContain("keeps its old size");
    // The logical pages and the real file are two different numbers: both are on screen, so
    // "compacted but the file is still huge" stops being a mystery.
    const shown = (document.getElementById("db-vacuum-stats") as HTMLElement).textContent ?? "";
    expect(shown).toContain("on disk");
    expect(shown).toContain("in the WAL");
  });

  it("a compaction with another connection READING the file writes nothing, and says it is QUEUED", async () => {
    await loadView();
    hostMessage({ type: "modal", modalId: 7, kind: "dbVacuum", stats });
    hostMessage({
      type: "dbVacuumResult",
      result: {
        vacuumed: false,
        before: stats,
        after: stats,
        durationMs: 3,
        walCheckpointBusy: true,
        pendingMaintenance: "compact",
      },
    });
    const msg = (document.getElementById("db-vacuum-msg") as HTMLElement).textContent ?? "";
    expect(msg).toContain("Another connection is reading");
    // The request is not lost, so telling the user to click again would be the bug itself: the
    // store keeps it owed and pays it at the first quiet moment.
    expect(msg).toContain("QUEUED");
    expect(msg).toContain("by itself");
    expect(msg).not.toContain("Close the other");
    // Not a failure (nothing threw) and not "nothing to reclaim" (there WAS space to reclaim).
    expect(msg).not.toContain("FAILED");
    expect(msg).not.toContain("Nothing to reclaim");
  });

  it("compacted but pinned: says the pages are done and only the COPY is missing", async () => {
    await loadView();
    hostMessage({ type: "modal", modalId: 7, kind: "dbVacuum", stats });
    hostMessage({
      type: "dbVacuumResult",
      result: {
        vacuumed: true,
        before: stats,
        after: { ...stats, freePages: 0, bytesFree: 0, ratio: 0 },
        durationMs: 900,
        walCheckpointBusy: true,
        pendingMaintenance: "copy",
      },
    });
    const msg = (document.getElementById("db-vacuum-msg") as HTMLElement).textContent ?? "";
    expect(msg).toContain("0.9s");
    expect(msg).toContain("COPIED");
    // A second VACUUM is the one thing that must NOT be suggested: it rewrites every page for
    // nothing and re-appends a copy to a WAL nobody can truncate.
    expect(msg).toContain("no second VACUUM");
    expect(msg).not.toContain("Nothing to reclaim");
  });

  it("the settled copy reports what it moved, instead of 'nothing to reclaim'", async () => {
    await loadView();
    hostMessage({ type: "modal", modalId: 7, kind: "dbVacuum", stats });
    hostMessage({
      type: "dbVacuumResult",
      result: {
        vacuumed: false,
        copied: true,
        before: { ...stats, bytesOnDisk: 7_340_032, walBytes: 1_048_576 },
        after: { ...stats, freePages: 0, bytesFree: 0, ratio: 0, bytesOnDisk: 2_097_152, walBytes: 0 },
        durationMs: 4,
        pendingMaintenance: "none",
      },
    });
    const msg = (document.getElementById("db-vacuum-msg") as HTMLElement).textContent ?? "";
    expect(msg).toContain("Finished");
    expect(msg).toContain("8.0 MB"); // 5 + 3: what the user saw in Finder before
    expect(msg).toContain("2.0 MB"); // and after
    expect(msg).not.toContain("Nothing to reclaim");
  });

  it("a click on a database with nothing free says SO, with the numbers, instead of claiming work", async () => {
    await loadView();
    hostMessage({ type: "modal", modalId: 7, kind: "dbVacuum", stats });
    hostMessage({
      type: "dbVacuumResult",
      result: {
        vacuumed: false,
        before: { ...stats, freePages: 0, bytesFree: 0, ratio: 0, bytesOnDisk: 9_000_000, walBytes: 0 },
        after: { ...stats, freePages: 0, bytesFree: 0, ratio: 0, bytesOnDisk: 9_000_000, walBytes: 0 },
        durationMs: 0,
        pendingMaintenance: "none",
      },
    });
    const msg = (document.getElementById("db-vacuum-msg") as HTMLElement).textContent ?? "";
    // Reported from the panel: "I click again and again and nothing changes". The click DID stop
    // changing anything — because there was no free page left — but it used to answer "Vacuumed &
    // optimized in 0.0s", so the user kept clicking. Say the state, with the numbers that prove it.
    expect(msg).toContain("Nothing to reclaim");
    expect(msg).toContain("0 free of 100 pages");
    expect(msg).toContain("nothing was written");
    expect(msg).not.toContain("Vacuumed");
  });

  it("a busy checkpoint on a pass that wrote nothing does NOT announce a queue", async () => {
    await loadView();
    hostMessage({ type: "modal", modalId: 7, kind: "dbVacuum", stats });
    hostMessage({
      type: "dbVacuumResult",
      result: {
        vacuumed: false,
        before: { ...stats, freePages: 0, bytesFree: 0, ratio: 0, bytesOnDisk: 9_000_000, walBytes: 0 },
        after: { ...stats, freePages: 0, bytesFree: 0, ratio: 0, bytesOnDisk: 9_000_000, walBytes: 0 },
        durationMs: 0,
        walCheckpointBusy: true,
        pendingMaintenance: "none",
      },
    });
    const msg = (document.getElementById("db-vacuum-msg") as HTMLElement).textContent ?? "";
    // No free page means nothing was written, so a busy checkpoint owes nothing: promising a
    // queued run would be the same lie as "Vacuumed & optimized".
    expect(msg).not.toContain("QUEUED");
    expect(msg).toContain("Nothing to reclaim");
  });

  it("the All-Sessions footer renders the stats + both settings and posts the manual open", async () => {
    await loadView();
    hostMessage({
      type: "sessionsManager",
      sessions: [],
      vacuum: { stats, threshold: 25, minFreeMB: 15 },
      show: false,
    });
    expect((document.getElementById("sm-vacuum-stats") as HTMLElement).textContent).toContain("50%");
    expect((document.getElementById("sm-vacuum-threshold") as HTMLInputElement).value).toBe("25");
    expect((document.getElementById("sm-vacuum-min") as HTMLInputElement).value).toBe("15");
    (document.getElementById("sm-vacuum-btn") as HTMLButtonElement).click();
    expect(posted).toContainEqual({ type: "openVacuumModal" });
  });
});
describe("DB vacuum — sliders, info-only modal, live settings", () => {
  const stats = { pageCount: 100, freePages: 50, pageSize: 4096, bytesFree: 204800, bytesTotal: 409600, ratio: 0.5 };

  it("sliders update their value labels live and persist on change", async () => {
    await loadView();
    const th = document.getElementById("sm-vacuum-threshold") as HTMLInputElement;
    const thVal = document.getElementById("sm-vacuum-threshold-val") as HTMLInputElement;
    const min = document.getElementById("sm-vacuum-min") as HTMLInputElement;
    const minVal = document.getElementById("sm-vacuum-min-val") as HTMLInputElement;

    th.value = "42";
    th.dispatchEvent(new Event("input", { bubbles: true }));
    expect(thVal.value).toBe("42");
    th.dispatchEvent(new Event("change", { bubbles: true }));
    expect(posted).toContainEqual({ type: "setVacuumThreshold", percent: 42 });

    min.value = "33";
    min.dispatchEvent(new Event("input", { bubbles: true }));
    expect(minVal.value).toBe("33");
    min.dispatchEvent(new Event("change", { bubbles: true }));
    expect(posted).toContainEqual({ type: "setVacuumMinFreeMB", mb: 33 });
  });

  it("dbVacuumSettings updates both sliders + their labels", async () => {
    await loadView();
    hostMessage({ type: "dbVacuumSettings", threshold: 30, minFreeMB: 40 });
    expect((document.getElementById("sm-vacuum-threshold") as HTMLInputElement).value).toBe("30");
    expect((document.getElementById("sm-vacuum-threshold-val") as HTMLInputElement).value).toBe("30");
    expect((document.getElementById("sm-vacuum-min") as HTMLInputElement).value).toBe("40");
    expect((document.getElementById("sm-vacuum-min-val") as HTMLInputElement).value).toBe("40");
  });

  it("the dbVacuum modal is INFO ONLY (no editable input inside it)", async () => {
    await loadView();
    hostMessage({ type: "modal", modalId: 7, kind: "dbVacuum", threshold: 20, minFreeMB: 10, stats });
    expect(document.querySelector("#db-vacuum-modal input")).toBeNull();
    // The message says it OPTIMIZES the indexes, not only compacts.
    expect((document.getElementById("db-vacuum-msg") as HTMLElement).textContent).toContain("OPTIMIZES");
    expect((document.getElementById("db-vacuum-info") as HTMLElement).textContent).toContain("All sessions");
  });

  it("dbVacuumRunning shows the waiting message", async () => {
    await loadView();
    hostMessage({ type: "modal", modalId: 7, kind: "dbVacuum", stats });
    hostMessage({ type: "dbVacuumRunning" });
    expect((document.getElementById("db-vacuum-msg") as HTMLElement).textContent).toContain("idle");
  });
});
