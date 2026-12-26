// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createSessionsChrome } from "./sessions-chrome";

/**
 * THE SESSIONS SECTION'S CHROME: the list and its search field move together, the arrow can never
 * contradict the list, and opening the section is what re-reads the order from the host.
 * The busy lock is painted in place on rows that already exist, and it never forgets the tab strip.
 */
function harness(opts: { working?: string[] } = {}) {
  const list = document.createElement("div");
  const searchRow = document.createElement("div");
  const head = document.createElement("div");
  head.innerHTML = `<span class="toggle"></span>`;
  const post = vi.fn();
  const applyTabLocks = vi.fn();
  const chrome = createSessionsChrome({
    list,
    searchRow,
    head,
    post,
    workingIds: () => new Set(opts.working ?? []),
    applyTabLocks,
  });
  return { list, searchRow, head, post, applyTabLocks, chrome };
}

/** A row as `session-list.ts` builds it: a `.srow` whose buttons are the actions inside it. */
function row(id: string): HTMLDivElement {
  const el = document.createElement("div");
  el.className = "srow";
  el.dataset.id = id;
  el.innerHTML = `<button class="srow-open">open</button><button class="srow-close">x</button>`;
  return el;
}

const buttons = (el: HTMLElement): HTMLButtonElement[] => [...el.querySelectorAll("button")];

beforeEach(() => {
  document.body.innerHTML = "";
});

describe("showing and hiding the section", () => {
  it("hides the list AND the search field together, and shows both again", () => {
    const { list, searchRow, chrome } = harness();
    chrome.setExpanded(false);
    expect(list.classList.contains("hidden")).toBe(true);
    expect(searchRow.classList.contains("hidden")).toBe(true);
    chrome.setExpanded(true);
    expect(list.classList.contains("hidden")).toBe(false);
    expect(searchRow.classList.contains("hidden")).toBe(false);
  });

  it("keeps the header's arrow in sync in both directions", () => {
    const { head, chrome } = harness();
    chrome.setExpanded(true);
    expect(head.getAttribute("aria-expanded")).toBe("true");
    expect(head.querySelector(".toggle")!.classList.contains("is-open")).toBe(true);
    chrome.setExpanded(false);
    expect(head.getAttribute("aria-expanded")).toBe("false");
    expect(head.querySelector(".toggle")!.classList.contains("is-open")).toBe(false);
  });
});

describe("opening re-reads the order from the host", () => {
  it("asks for a fresh list when it expands", () => {
    const { post, chrome } = harness();
    chrome.setExpanded(true);
    expect(post).toHaveBeenCalledWith({ type: "refreshSessions" });
  });

  it("does not ask when it collapses — nothing became visible", () => {
    const { post, chrome } = harness();
    chrome.setExpanded(false);
    expect(post).not.toHaveBeenCalled();
  });
});

describe("the busy lock on the rows", () => {
  it("locks the working session's row and its buttons, and leaves the others alone", () => {
    const { list, chrome } = harness({ working: ["a"] });
    const a = row("a");
    const b = row("b");
    list.append(a, b);
    chrome.applyWorkingRows();
    expect(a.classList.contains("is-working")).toBe(true);
    expect(buttons(a).every((x) => x.disabled)).toBe(true);
    expect(b.classList.contains("is-working")).toBe(false);
    expect(buttons(b).some((x) => x.disabled)).toBe(false);
  });

  it("unlocks a row that stopped working — the lock is painted, not accumulated", () => {
    const working = ["a"];
    const list = document.createElement("div");
    const chrome = createSessionsChrome({
      list,
      searchRow: document.createElement("div"),
      head: document.createElement("div"),
      post: vi.fn(),
      workingIds: () => new Set(working),
      applyTabLocks: vi.fn(),
    });
    const a = row("a");
    list.append(a);
    chrome.applyWorkingRows();
    expect(a.classList.contains("is-working")).toBe(true);
    working.length = 0;
    chrome.applyWorkingRows();
    expect(a.classList.contains("is-working")).toBe(false);
    expect(buttons(a).some((x) => x.disabled)).toBe(false);
  });

  it("a row with no id at all is matched as the EMPTY id, never as undefined", () => {
    const nameless = document.createElement("div");
    nameless.className = "srow";
    const { list, chrome } = harness({ working: ["a"] });
    list.append(nameless);
    chrome.applyWorkingRows();
    expect(nameless.classList.contains("is-working")).toBe(false);
    // …and an empty id in the working set is exactly what such a row answers to.
    const empty = harness({ working: [""] });
    const namelessToo = document.createElement("div");
    namelessToo.className = "srow";
    empty.list.append(namelessToo);
    empty.chrome.applyWorkingRows();
    expect(namelessToo.classList.contains("is-working")).toBe(true);
  });

  it("locks the tab strip too — a working session's × must not be clickable", () => {
    const { applyTabLocks, chrome } = harness();
    chrome.applyWorkingRows();
    expect(applyTabLocks).toHaveBeenCalledTimes(1);
  });
});
