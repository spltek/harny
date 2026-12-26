// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import { createTranscriptActions, TRANSCRIPT_SECTIONS } from "./transcript-actions";

/**
 * THE TRANSCRIPT'S ACTION ROW: "Collapse all" is only ever DISABLED (never hidden) and only while
 * nothing is open; the Follow pill is lit ONLY when the box is both following AND working; one
 * collapse pass folds the whole batch and answers how many sections it closed; and a find match
 * behind a fold opens its way up to the transcript — and no further.
 */
let transcript: HTMLElement;
let collapseAllBtn: HTMLButtonElement;
let followPill: HTMLButtonElement;

/** A section as the transcript really builds it: a header (arrow + announced state) and a body. */
function section(cls: string, headerCls = "tool-head"): { header: HTMLElement; body: HTMLElement } {
  const header = document.createElement("div");
  header.className = headerCls;
  header.innerHTML = '<span class="tool-toggle is-open"></span>';
  header.setAttribute("aria-expanded", "true");
  const body = document.createElement("div");
  body.className = cls;
  transcript.appendChild(header);
  header.after(body);
  return { header, body };
}

function mount(opts: { following?: boolean; busy?: boolean } = {}) {
  return createTranscriptActions({
    transcript,
    collapseAll: collapseAllBtn,
    followPill,
    follow: { following: () => opts.following ?? true },
    busy: () => opts.busy ?? true,
  });
}

beforeEach(() => {
  document.body.innerHTML = "";
  transcript = document.createElement("div");
  document.body.appendChild(transcript);
  collapseAllBtn = document.createElement("button");
  followPill = document.createElement("button");
});

describe("update — the pills the reader can press", () => {
  it("enables Collapse all while a section is open, and disables it when every one is folded", () => {
    const { body } = section("tool-details");
    const actions = mount();

    actions.update();
    expect(collapseAllBtn.disabled).toBe(false);

    body.classList.add("collapsed");
    actions.update();
    expect(collapseAllBtn.disabled).toBe(true);
  });

  it("counts any of the three section kinds — thinking, tool and sub-agent", () => {
    for (const cls of ["thinking-body", "tool-details", "subagent-body"]) {
      transcript.innerHTML = "";
      const { body } = section(cls);
      const actions = mount();
      actions.update();
      expect(collapseAllBtn.disabled).toBe(false);
      body.classList.add("collapsed");
      actions.update();
      expect(collapseAllBtn.disabled).toBe(true);
    }
    expect(TRANSCRIPT_SECTIONS).toBe(".thinking-body, .tool-details, .subagent-body");
  });

  it("has nothing to collapse on a transcript with no section at all", () => {
    mount().update();
    expect(collapseAllBtn.disabled).toBe(true);
  });

  it("lights the Follow pill only while the box is BOTH following and working", () => {
    const cases: Array<[boolean, boolean, string]> = [
      [true, true, "true"],
      [true, false, "false"],
      [false, true, "false"],
      [false, false, "false"],
    ];
    for (const [following, busy, expected] of cases) {
      mount({ following, busy }).update();
      expect(followPill.getAttribute("aria-pressed")).toBe(expected);
    }
  });
});

describe("collapseAll — one pass, one fold", () => {
  it("folds every open section, announcing it on the header, and answers how many it closed", () => {
    const a = section("thinking-body");
    const b = section("tool-details");
    const c = section("subagent-body", "sub-head");
    // already folded, header and all: not one of the sections this pass closes
    c.body.classList.add("collapsed");
    c.header.setAttribute("aria-expanded", "false");
    c.header.querySelector(".tool-toggle")?.classList.remove("is-open");
    const actions = mount();

    expect(actions.collapseAll()).toBe(2);

    for (const { body, header } of [a, b, c]) {
      expect(body.classList.contains("collapsed")).toBe(true);
      expect(header.getAttribute("aria-expanded")).toBe("false");
      expect(header.querySelector(".tool-toggle")?.classList.contains("is-open")).toBe(false);
    }
  });

  it("answers 0 when nothing was open, and folds nothing that was already folded", () => {
    const { body, header } = section("tool-details");
    body.classList.add("collapsed");
    header.setAttribute("aria-expanded", "false");
    expect(mount().collapseAll()).toBe(0);
    expect(body.classList.contains("collapsed")).toBe(true);
  });
});

describe("revealForMatch — the match behind a fold", () => {
  it("opens the folded body and every folded ancestor, header arrow and state included", () => {
    const outer = section("tool-details");
    const inner = document.createElement("div");
    inner.className = "tool-details collapsed";
    const leaf = document.createElement("span");
    leaf.textContent = "needle";
    inner.appendChild(leaf);
    outer.body.classList.add("collapsed");
    outer.body.appendChild(inner);

    mount().revealForMatch(leaf);

    expect(inner.classList.contains("collapsed")).toBe(false);
    expect(outer.body.classList.contains("collapsed")).toBe(false);
    expect(outer.header.getAttribute("aria-expanded")).toBe("true");
    expect(outer.header.querySelector(".tool-toggle")?.classList.contains("is-open")).toBe(true);
  });

  it("opens a folded body that IS the node, not only one of its ancestors", () => {
    const { body, header } = section("tool-details");
    body.classList.add("collapsed");
    header.setAttribute("aria-expanded", "false");
    header.querySelector(".tool-toggle")?.classList.remove("is-open");

    mount().revealForMatch(body);

    expect(body.classList.contains("collapsed")).toBe(false);
    expect(header.getAttribute("aria-expanded")).toBe("true");
    expect(header.querySelector(".tool-toggle")?.classList.contains("is-open")).toBe(true);
  });

  it("takes a text node by its parent, and leaves an unfolded ancestor alone", () => {
    const outer = section("tool-details");
    const inner = document.createElement("div");
    inner.className = "tool-details collapsed";
    const text = document.createTextNode("needle");
    inner.appendChild(text);
    outer.body.appendChild(inner);
    const opened = vi.spyOn(outer.header, "setAttribute"); // the open ancestor is never re-announced

    mount().revealForMatch(text);

    expect(inner.classList.contains("collapsed")).toBe(false);
    expect(opened).not.toHaveBeenCalled();
  });

  it("stops at the transcript: the walk never clambers out past it", () => {
    const above = document.createElement("div");
    above.className = "tool-details collapsed";
    document.body.appendChild(above);
    above.appendChild(transcript);
    const { body } = section("tool-details");
    const leaf = document.createElement("span");
    body.appendChild(leaf);
    body.classList.add("collapsed");

    mount().revealForMatch(leaf);

    expect(body.classList.contains("collapsed")).toBe(false);
    expect(above.classList.contains("collapsed")).toBe(true);
  });
});
