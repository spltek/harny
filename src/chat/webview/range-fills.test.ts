// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from "vitest";
import { installRangeFills, RANGE_FILL_EVENTS, syncRangeFills } from "./range-fills";

function slider(attrs: Record<string, string>): HTMLInputElement {
  const el = document.createElement("input");
  el.type = "range";
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  document.body.appendChild(el);
  return el;
}

const fill = (el: HTMLInputElement): string => el.style.getPropertyValue("--fill");

describe("syncRangeFills — the value, as a percentage of the track", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  it("fills a slider to where its value sits between min and max", () => {
    const el = slider({ min: "0", max: "200", value: "50" });
    syncRangeFills();
    expect(fill(el)).toBe("25%");
  });

  it("takes the browser's own bounds when the slider declares none", () => {
    const el = slider({ value: "40" });
    syncRangeFills();
    expect(fill(el)).toBe("40%");
  });

  it("fills from whatever value the browser settled on when the slider declared none", () => {
    // A range with no `value` attribute has one the browser picked (jsdom answers its own default,
    // out of the declared bounds): the fill is read off the DOM value, and the clamp keeps it sane.
    const el = slider({ min: "10", max: "20" });
    expect(el.value).toBe("50");
    syncRangeFills();
    expect(fill(el)).toBe("100%");
  });

  it("answers 0% when the track has no span at all (min == max), not a division by nothing", () => {
    const el = slider({ min: "5", max: "5", value: "5" });
    syncRangeFills();
    expect(fill(el)).toBe("0%");
  });

  it("clamps a value below the minimum to 0% and one above the maximum to 100%", () => {
    const low = slider({ min: "10", max: "20", value: "0" });
    const high = slider({ min: "10", max: "20", value: "99" });
    syncRangeFills();
    expect(fill(low)).toBe("0%");
    expect(fill(high)).toBe("100%");
  });

  it("measures from the slider's own minimum, not from zero", () => {
    const el = slider({ min: "10", max: "20", value: "15" });
    syncRangeFills();
    expect(fill(el)).toBe("50%");
  });

  it("leaves every other control alone: only a range has a track to fill", () => {
    const text = document.createElement("input");
    text.type = "text";
    text.value = "50";
    document.body.appendChild(text);
    syncRangeFills();
    expect(fill(text)).toBe("");
  });

  it("paints one slider per range on the page, each from its own value", () => {
    const a = slider({ min: "0", max: "4", value: "1" });
    const b = slider({ min: "0", max: "4", value: "3" });
    syncRangeFills();
    expect([fill(a), fill(b)]).toEqual(["25%", "75%"]);
  });
});

describe("syncRangeFills — it writes only what drifted", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  it("leaves the style untouched when the fill already says the same thing", () => {
    const el = slider({ min: "0", max: "100", value: "30" });
    el.style.setProperty("--fill", "30%");
    let writes = 0;
    const real = el.style.setProperty.bind(el.style);
    el.style.setProperty = (name: string, value: string, priority?: string) => {
      writes++;
      real(name, value, priority);
    };
    syncRangeFills();
    expect(writes).toBe(0);
    expect(fill(el)).toBe("30%");
  });

  it("overwrites a stale fill — the knob moved and nothing repainted", () => {
    const el = slider({ min: "0", max: "100", value: "100" });
    el.style.setProperty("--fill", "67%");
    syncRangeFills();
    expect(fill(el)).toBe("100%");
  });
});

describe("installRangeFills — the four events that can move a knob", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  it("repaints on input, change and click — and on the host's message", () => {
    installRangeFills();
    const el = slider({ min: "0", max: "100", value: "20" });
    for (const type of ["input", "change", "click"] as const) {
      el.value = "60";
      el.style.setProperty("--fill", "20%");
      el.dispatchEvent(new Event(type, { bubbles: true }));
      expect(fill(el), type).toBe("60%");
    }
    el.value = "80";
    el.style.setProperty("--fill", "60%");
    window.dispatchEvent(new Event("message"));
    expect(fill(el)).toBe("80%");
  });

  it("names exactly the three page events a knob moves on", () => {
    expect([...RANGE_FILL_EVENTS]).toEqual(["input", "change", "click"]);
  });
});
