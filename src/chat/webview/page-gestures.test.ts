// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createPageGestures, SWITCH_VEIL_TIMEOUT_MS, type PageGestures } from "./page-gestures";

/**
 * The page's own furniture, driven the way the browser drives it: real elements, real click events,
 * fake timers for the safety net. The host's memory is a stub — the panel must ASK, never remember.
 */

const markup = (): string => `
  <div id="switch-veil"><span class="switch-label"></span></div>
  <button id="help-toggle" aria-pressed="false">?</button>`;

let gestures: PageGestures;
let helpEnabled: boolean[];
let posted: unknown[];

const veil = (): HTMLElement => document.getElementById("switch-veil") as HTMLElement;
const label = (): HTMLElement => veil().querySelector(".switch-label") as HTMLElement;
const toggle = (): HTMLButtonElement => document.getElementById("help-toggle") as HTMLButtonElement;
const isUp = (): boolean => veil().classList.contains("visible");

function build(veilEl: HTMLElement | null = veil()): PageGestures {
  return createPageGestures({
    veil: veilEl,
    helpToggle: toggle(),
    setHelpEnabled: (on) => helpEnabled.push(on),
    post: (m) => posted.push(m),
  });
}

beforeEach(() => {
  document.body.innerHTML = markup();
  helpEnabled = [];
  posted = [];
  vi.useFakeTimers();
  gestures = build();
});

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
});

describe("the switch veil", () => {
  it("names the session and stays up until something takes it down", () => {
    gestures.showVeil("Build the parser");
    expect(isUp()).toBe(true);
    expect(label().textContent).toBe("Opening “Build the parser”…");
  });

  it("has a name for a switch that does not name a session", () => {
    gestures.showVeil();
    expect(label().textContent).toBe("Opening session…");
    expect(isUp()).toBe(true);
  });

  it("never leaves the veil up forever: the safety net takes it down", () => {
    gestures.showVeil("A");
    vi.advanceTimersByTime(SWITCH_VEIL_TIMEOUT_MS - 1);
    expect(isUp()).toBe(true);
    vi.advanceTimersByTime(1);
    expect(isUp()).toBe(false);
  });

  it("shows the LAST switch when a second one lands while the veil is up", () => {
    gestures.showVeil("A");
    vi.advanceTimersByTime(SWITCH_VEIL_TIMEOUT_MS - 100);
    gestures.showVeil("B");
    expect(label().textContent).toBe("Opening “B”…");
    // …and the net is measured from the second switch, not the first.
    vi.advanceTimersByTime(SWITCH_VEIL_TIMEOUT_MS - 1);
    expect(isUp()).toBe(true);
    vi.advanceTimersByTime(1);
    expect(isUp()).toBe(false);
  });

  it("takes the veil down at once when the state it waited for arrives", () => {
    gestures.showVeil("A");
    expect(vi.getTimerCount()).toBe(1);
    gestures.hideVeil();
    expect(isUp()).toBe(false);
    // The net is CANCELLED, not left to fire: nothing is pending any more.
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(SWITCH_VEIL_TIMEOUT_MS * 2);
    expect(isUp()).toBe(false);
  });

  it("keeps ONE net pending however many switches land", () => {
    gestures.showVeil("A");
    gestures.showVeil("B");
    gestures.showVeil("C");
    expect(vi.getTimerCount()).toBe(1);
  });

  it("takes down a veil that was never up without complaining", () => {
    expect(() => gestures.hideVeil()).not.toThrow();
    expect(isUp()).toBe(false);
  });

  it("switches on a page built without a veil", () => {
    const bare = build(null);
    expect(() => bare.showVeil("A")).not.toThrow();
    expect(() => bare.hideVeil()).not.toThrow();
    expect(() => vi.advanceTimersByTime(SWITCH_VEIL_TIMEOUT_MS)).not.toThrow();
  });

  it("survives a veil with no label slot", () => {
    document.body.innerHTML = `<div id="switch-veil"></div><button id="help-toggle"></button>`;
    const unlabelled = build();
    unlabelled.showVeil("A");
    expect(isUp()).toBe(true);
  });
});

describe("the interactive-help switch", () => {
  it("mirrors the host's answer in the element and in the panel's explanations", () => {
    gestures.applyHelp(true);
    expect(toggle().getAttribute("aria-pressed")).toBe("true");
    expect(helpEnabled).toEqual([true]);

    gestures.applyHelp(false);
    expect(toggle().getAttribute("aria-pressed")).toBe("false");
    expect(helpEnabled).toEqual([true, false]);
  });

  it("starts off, so a page nobody told about help shows none", () => {
    expect(toggle().getAttribute("aria-pressed")).toBe("false");
    expect(helpEnabled).toEqual([]);
  });

  it("turns itself on with a click and asks the HOST to remember it", () => {
    toggle().click();
    expect(toggle().getAttribute("aria-pressed")).toBe("true");
    expect(helpEnabled).toEqual([true]);
    expect(posted).toEqual([{ type: "setInteractiveHelp", on: true }]);
  });

  it("turns itself off again, and the host is told the new answer", () => {
    gestures.applyHelp(true);
    helpEnabled = [];
    posted = [];
    toggle().click();
    expect(toggle().getAttribute("aria-pressed")).toBe("false");
    expect(helpEnabled).toEqual([false]);
    expect(posted).toEqual([{ type: "setInteractiveHelp", on: false }]);
  });

  it("does not let the click reach the head that collapses the session list", () => {
    let head = 0;
    const headEl = document.createElement("div");
    headEl.addEventListener("click", () => head++);
    document.body.appendChild(headEl);
    const btn = toggle();
    headEl.appendChild(btn);
    btn.click();
    expect(head).toBe(0);
  });
});

describe("the queued-message ids", () => {
  it("hands out one id per message, in order", () => {
    expect(gestures.nextPendingId()).toBe("c1");
    expect(gestures.nextPendingId()).toBe("c2");
    expect(gestures.nextPendingId()).toBe("c3");
  });

  it("counts per page: a second panel starts again", () => {
    gestures.nextPendingId();
    const other = build();
    expect(other.nextPendingId()).toBe("c1");
    expect(gestures.nextPendingId()).toBe("c2");
  });
});
