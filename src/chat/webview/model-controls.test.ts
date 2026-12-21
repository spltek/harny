// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createModelControls, fmtTokens, type ModelControls } from "./model-controls";
import type { ConfigState } from "./state";

/**
 * The request-envelope widgets on their own: the context-window and output-token sliders, the three
 * sampling steppers and the footer metrics.
 *
 * `view.test.ts` walks a config push through the whole panel; these pin what THIS module owns: the
 * caps it reads from the model, the clamp every path ends in, the Auto state, the two messages it
 * posts and the numbers the footer prints.
 */

const html = `
  <input id="ctx-range" type="range" /><input id="ctx-value" /><span id="ctx-range-label"></span>
  <input id="out-range" type="range" /><input id="out-value" /><span id="out-range-label"></span>
  <input id="samp-range" type="range" /><span id="samp-range-label"></span><input id="samp-value" />
  <button id="samp-auto"></button>
  <input id="sampler-temp" type="radio" name="sampler" /><input id="sampler-topp" type="radio" name="sampler" />
  <input id="presence-range" type="range" /><input id="presence-value" /><button id="presence-auto"></button>
  <input id="freq-range" type="range" /><input id="freq-value" /><button id="freq-auto"></button>
  <span id="met-tokens"></span><span id="met-ctx"></span><span id="met-pct"></span>
  <span id="met-window"></span><span id="met-cache"></span><div id="ctx-bar"></div>`;

const el = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const config = (extra: Partial<ConfigState> = {}): ConfigState => extra as ConfigState;

let post: ReturnType<typeof vi.fn<(message: unknown) => void>>;
let setTip: ReturnType<typeof vi.fn<(el: HTMLElement, key: string, args?: unknown) => void>>;
let clearTip: ReturnType<typeof vi.fn<(el: HTMLElement) => void>>;
let controls: ModelControls;

/** Every message posted so far, as the host would see it. */
const posted = (): unknown[] => post.mock.calls.map((c) => c[0]);

/** Type a number into a box and commit it the way a person does (Enter). */
const type = (id: string, text: string): void => {
  const input = el<HTMLInputElement>(id);
  input.value = text;
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
};

beforeEach(() => {
  document.body.innerHTML = html;
  post = vi.fn<(message: unknown) => void>();
  setTip = vi.fn<(el: HTMLElement, key: string, args?: unknown) => void>();
  clearTip = vi.fn<(el: HTMLElement) => void>();
  controls = createModelControls({ post, setTip, clearTip });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the context-window slider", () => {
  it("takes its MAX from the model, not from the global ceiling", () => {
    controls.renderContextWindow(config({ maxContextWindow: 200_000, contextWindow: 200_000 }));
    const range = el<HTMLInputElement>("ctx-range");
    expect(range.max).toBe("200000");
    expect(range.step).toBe("1000"); // the nominal grain, untouched at this cap
    expect(el<HTMLInputElement>("ctx-value").value).toBe("200000");
    expect(el("ctx-range-label").textContent).toBe("(1k → 200k)");
    expect(posted()).toEqual([]); // a config push is not a decision
  });

  it("clamps a value the cap cannot hold and falls back to the default window", () => {
    controls.renderContextWindow(config({ maxContextWindow: 128_000, contextWindow: 999_999 }));
    expect(el<HTMLInputElement>("ctx-value").value).toBe("128000");
    controls.renderContextWindow(config({ maxContextWindow: 128_000 }));
    expect(el<HTMLInputElement>("ctx-value").value).toBe("128000");
  });

  it("a cap the nominal grain cannot land on gets a step that reaches it", () => {
    // 7 963 over a 1k grain: the last notch would stop short of the model's own maximum.
    controls.renderContextWindow(config({ maxContextWindow: 7_963, contextWindow: 7_963 }));
    expect(el<HTMLInputElement>("ctx-range").step).toBe("1");
    expect(el<HTMLInputElement>("ctx-range").max).toBe("7963");
  });

  it("drags: input paints and posts once per frame, change posts at once", () => {
    vi.useFakeTimers();
    controls.renderContextWindow(config({ maxContextWindow: 128_000, contextWindow: 128_000 }));
    const range = el<HTMLInputElement>("ctx-range");
    range.value = "64000";
    range.dispatchEvent(new Event("input"));
    range.value = "32000";
    range.dispatchEvent(new Event("input"));
    expect(el<HTMLInputElement>("ctx-value").value).toBe("32000");
    expect(posted()).toEqual([]); // still inside the same frame
    vi.advanceTimersByTime(32);
    expect(posted()).toEqual([{ type: "setContextWindow", value: 32000 }]); // only the last one
    range.value = "16000";
    range.dispatchEvent(new Event("change"));
    expect(posted().at(-1)).toEqual({ type: "setContextWindow", value: 16000 });
  });

  it("typed 2M against a 128k model comes back as 128k: one clamp, one message", () => {
    controls.renderContextWindow(config({ maxContextWindow: 128_000, contextWindow: 128_000 }));
    type("ctx-value", "2000000");
    expect(posted()).toEqual([{ type: "setContextWindow", value: 128_000 }]);
    expect(el<HTMLInputElement>("ctx-value").value).toBe("128000");
  });

  it("an emptied box is not an answer: the previous number comes back", () => {
    controls.renderContextWindow(config({ maxContextWindow: 128_000, contextWindow: 64000 }));
    type("ctx-value", "");
    expect(posted()).toEqual([]);
    expect(el<HTMLInputElement>("ctx-value").value).toBe("64000");
  });
});

describe("the output-tokens slider", () => {
  it("takes its MAX from the model and labels the track", () => {
    controls.renderOutputTokens(config({ maxOutputTokens: 32_000, outputTokens: 12_000 }));
    expect(el<HTMLInputElement>("out-range").max).toBe("32000");
    expect(el<HTMLInputElement>("out-value").value).toBe("12000");
    expect(el("out-range-label").textContent).toBe("(8 → 32k)");
    expect(posted()).toEqual([]);
  });

  it("without a host value it shows the default budget", () => {
    controls.renderOutputTokens(config({ maxOutputTokens: 32_000 }));
    expect(el<HTMLInputElement>("out-value").value).toBe("16384");
  });

  it("posts what the clamp kept, on drag end and on a typed number", () => {
    controls.renderOutputTokens(config({ maxOutputTokens: 32_000, outputTokens: 16_384 }));
    const range = el<HTMLInputElement>("out-range");
    range.value = "8000";
    range.dispatchEvent(new Event("change"));
    expect(posted()).toEqual([{ type: "setOutputTokens", value: 8000 }]);
    type("out-value", "999999");
    expect(posted().at(-1)).toEqual({ type: "setOutputTokens", value: 32_000 });
  });
});

describe("the sampling steppers", () => {
  it("Temperature selected: the track spans 0.0–2.0 and the card says temperature", () => {
    controls.renderSamplerControl(config({ sampler: "temperature", temperature: 0.7 }));
    expect(el<HTMLInputElement>("sampler-temp").checked).toBe(true);
    expect(el<HTMLInputElement>("samp-range").max).toBe("2");
    expect(el("samp-range-label").textContent).toBe("(0.0 → 2.0)");
    expect(el<HTMLInputElement>("samp-value").value).toBe("0.7");
    expect(setTip).toHaveBeenCalledWith(el("samp-value"), "param.temperature");
  });

  it("Top-P selected: the SAME track spans 0.0–1.0, so the whole of it stays usable", () => {
    controls.renderSamplerControl(config({ sampler: "topP", topP: 0.9 }));
    expect(el<HTMLInputElement>("sampler-topp").checked).toBe(true);
    expect(el<HTMLInputElement>("samp-range").max).toBe("1");
    expect(el("samp-range-label").textContent).toBe("(0.0 → 1.0)");
    expect(el<HTMLInputElement>("samp-value").value).toBe("0.9");
    expect(setTip).toHaveBeenCalledWith(el("samp-value"), "param.topP");
  });

  it("an unset sampler reads as Temperature", () => {
    controls.renderSamplerControl(config({}));
    expect(el<HTMLInputElement>("sampler-temp").checked).toBe(true);
    expect(el<HTMLInputElement>("samp-value").value).toBe("");
  });

  it("absent value = Auto: blank box, the button lights up, the card moves with the scale", () => {
    controls.renderSamplerControl(config({ sampler: "temperature" }));
    expect(el<HTMLInputElement>("samp-value").value).toBe("");
    expect(el<HTMLInputElement>("samp-range").value).toBe("1"); // the provider's default, on show
    expect(el("samp-auto").classList.contains("is-on")).toBe(true);
  });

  it("switching the radio re-scales the track and tells the host", () => {
    controls.renderSamplerControl(config({ sampler: "temperature", temperature: 1.5 }));
    const topp = el<HTMLInputElement>("sampler-topp");
    topp.checked = true;
    topp.dispatchEvent(new Event("change"));
    expect(el<HTMLInputElement>("samp-range").max).toBe("1");
    expect(el("samp-range-label").textContent).toBe("(0.0 → 1.0)");
    expect(posted()).toEqual([{ type: "setSamplerMode", mode: "topP" }]);
    const temp = el<HTMLInputElement>("sampler-temp");
    temp.checked = true;
    temp.dispatchEvent(new Event("change"));
    expect(posted().at(-1)).toEqual({ type: "setSamplerMode", mode: "temperature" });
  });

  it("a typed number is clamped to the track's scale before it is sent", () => {
    controls.renderSamplerControl(config({ sampler: "topP", topP: 0.9 }));
    type("samp-value", "1.4"); // beyond Top-P's cap: Temperature's number, not this one's
    expect(posted().at(-1)).toEqual({ type: "setSamplerValue", value: 1 });
  });

  it("the Auto button sends `null` — the host, not a number, decides the default", () => {
    controls.renderSamplerControl(config({ sampler: "temperature", temperature: 0.4 }));
    el("samp-auto").dispatchEvent(new MouseEvent("click"));
    expect(posted().at(-1)).toEqual({ type: "setSamplerValue", value: null });
    expect(el<HTMLInputElement>("samp-value").value).toBe("");
    expect(el("samp-auto").classList.contains("is-on")).toBe(true);
    expect(el("samp-auto").getAttribute("aria-pressed")).toBe("true");
  });

  it("presence and frequency ride the same factory with 0 as their Auto default", () => {
    controls.renderPresence(undefined);
    controls.renderFrequency(0.5);
    expect(el<HTMLInputElement>("presence-value").value).toBe("");
    expect(el<HTMLInputElement>("presence-range").value).toBe("0");
    expect(el("presence-auto").getAttribute("aria-pressed")).toBe("true");
    expect(el<HTMLInputElement>("freq-value").value).toBe("0.5");
    expect(el("freq-auto").getAttribute("aria-pressed")).toBe("false");
    const range = el<HTMLInputElement>("presence-range");
    range.value = "0.3";
    range.dispatchEvent(new Event("change"));
    expect(posted().at(-1)).toEqual({ type: "setPresencePenalty", value: 0.3 });
  });

  it("a config value with more precision than the box shows is rounded to its tenth", () => {
    controls.renderPresence(0.66666);
    expect(el<HTMLInputElement>("presence-value").value).toBe("0.7");
  });
});

describe("the footer metrics", () => {
  it("prints what the session holds against the USABLE budget, with the reserve attached", () => {
    controls.renderMetrics(
      config({ contextWindow: 200_000, maxContextWindow: 200_000, contextUsable: 150_000, contextTokens: 30_000 }),
    );
    expect(el("met-tokens").textContent).toBe("30k");
    expect(el("met-ctx").textContent).toBe("150k");
    expect(el("met-window").textContent).toBe("/200k"); // the window the usable value came from
    expect(el("met-pct").textContent).toBe("(20%)");
    expect(el<HTMLDivElement>("ctx-bar").style.width).toBe("20%");
    expect(el("met-pct").classList.contains("warn")).toBe(false);
    expect(setTip).toHaveBeenCalledWith(el("met-tokens"), "metrics.tokensExact", { used: 30_000 });
    expect(setTip).toHaveBeenCalledWith(el("met-ctx"), "metrics.ctx", {
      window: "200k",
      reserve: "50k",
      usable: "150k",
    });
  });

  it("with no reserve the window IS the usable budget and no `/window` is printed", () => {
    controls.renderMetrics(config({ contextWindow: 128_000, contextUsable: 128_000, contextTokens: 0 }));
    expect(el("met-ctx").textContent).toBe("128k");
    expect(el("met-window").textContent).toBe("");
    expect(setTip).toHaveBeenCalledWith(el("met-ctx"), "metrics.ctxNoReserve", { window: "128k" });
    expect(clearTip).toHaveBeenCalledWith(el("met-window"));
  });

  it("never reports the usable budget against the GLOBAL ceiling instead of the model's", () => {
    // A 4.2M model: the old line clamped to 2M and printed "/2M" under a 4.2M track.
    controls.renderMetrics(config({ contextWindow: 4_200_000, maxContextWindow: 4_200_000 }));
    expect(el("met-ctx").textContent).toBe("4.2M");
    expect(el("met-window").textContent).toBe("");
  });

  it("arms the warning at 90%", () => {
    controls.renderMetrics(config({ contextWindow: 100_000, contextUsable: 100_000, contextTokens: 95_000 }));
    expect(el("met-pct").textContent).toBe("(95%)");
    expect(el("met-pct").classList.contains("warn")).toBe(true);
    expect(el<HTMLDivElement>("ctx-bar").classList.contains("warn")).toBe(true);
    expect(clearTip).toHaveBeenCalledWith(el("met-pct")); // 95% still fits: nothing to explain
  });

  it("past the usable budget the percent card says why nothing can be sent", () => {
    controls.renderMetrics(config({ contextWindow: 100_000, contextUsable: 100_000, contextTokens: 105_000 }));
    expect(el("met-pct").textContent).toBe("(100%)"); // the bar never overflows its box
    expect(el("met-pct").classList.contains("warn")).toBe(true);
    expect(setTip).toHaveBeenCalledWith(el("met-pct"), "metrics.over", { used: "105k", usable: "100k" });
  });

  it("under the ceiling the percent card says nothing", () => {
    controls.renderMetrics(config({ contextWindow: 100_000, contextUsable: 100_000, contextTokens: 1_000 }));
    expect(clearTip).toHaveBeenCalledWith(el("met-pct"));
  });

  it("cache badge: the read/write split, the write-only turn and the empty slot", () => {
    controls.renderMetrics(
      config({ contextUsable: 100_000, contextTokens: 10_000, cachedTokens: 8_000, cachedWrite: 2_000 }),
    );
    expect(el("met-cache").textContent).toBe("⚡ cache 8k (80%) · write 2k");
    expect(el("met-cache").classList.contains("idle")).toBe(false);

    controls.renderMetrics(config({ contextUsable: 100_000, contextTokens: 10_000, cachedWrite: 4_000 }));
    expect(el("met-cache").textContent).toBe("⚡ write 4k");
    expect(el("met-cache").classList.contains("idle")).toBe(false);

    controls.renderMetrics(config({ contextUsable: 100_000, contextTokens: 10_000 }));
    expect(el("met-cache").textContent).toBe("⚡ cache –");
    expect(el("met-cache").classList.contains("idle")).toBe(true);
  });

  it("a cached count can never print more than 100%", () => {
    controls.renderMetrics(config({ contextUsable: 100_000, contextTokens: 10_000, cachedTokens: 12_000 }));
    expect(el("met-cache").textContent).toBe("⚡ cache 12k (100%)");
  });
});

describe("fmtTokens", () => {
  it("keeps whole tokens, rounds thousands and millions to one decimal without a trailing .0", () => {
    expect(fmtTokens(0)).toBe("0");
    expect(fmtTokens(999)).toBe("999");
    expect(fmtTokens(1_000)).toBe("1k");
    expect(fmtTokens(12_345)).toBe("12.3k");
    expect(fmtTokens(1_000_000)).toBe("1M");
    expect(fmtTokens(2_500_000)).toBe("2.5M");
  });
});
