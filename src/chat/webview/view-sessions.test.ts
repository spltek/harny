// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from "vitest";
import { vi } from "vitest";
import {
  posted,
  persistedState,
  setupDom,
  setupFixture,
  loadView,
  hostMessage,
} from "../../../tests/helpers/view-harness.test-utils";
import { tipTextOf } from "./tips";

// ONE fixture for the whole panel: every test starts from the same clean DOM, empty outbox and
// fresh module (see setupFixture in the harness).
beforeEach(() => {
  setupFixture();
});

describe("view webview client — tabs, veils, bubbles and the session list", () => {
  it("renders sessions, tabs and the active chat", async () => {
    await loadView();
    expect(document.querySelectorAll(".srow").length).toBe(2);
    expect(document.querySelectorAll(".tab").length).toBe(2);
    expect(document.querySelector(".msg.user")?.textContent).toBe("hello");
  });

  it("dragging a tab left or right reorders the strip and tells the host", async () => {
    await loadView();
    const order = () => [...document.querySelectorAll<HTMLElement>("#tabs .tab")].map((t) => t.dataset.id);
    expect(order()).toEqual(["a", "b"]);

    // jsdom has no layout, so every tab measures 0: a pointer past all midpoints
    // means "past the last tab" — the dragged one lands at the end.
    const first = document.querySelector<HTMLElement>('.tab[data-id="a"]')!;
    first.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 10 }));
    window.dispatchEvent(new MouseEvent("pointermove", { clientX: 120 }));
    window.dispatchEvent(new MouseEvent("pointerup"));

    expect(order()).toEqual(["b", "a"]);
    expect(posted).toContainEqual({ type: "reorderTabs", ids: ["b", "a"] });
  });

  it("while dragging, the tab lifts into a ghost and a slot shows where it lands", async () => {
    await loadView();
    // The strip as the user reads it: the ghost is the tab in flight, so it is not
    // part of "the order"; the SLOT is the hole it left.
    const slots = () =>
      [...document.querySelectorAll<HTMLElement>("#tabs > *")]
        .filter((el) => !el.classList.contains("dragging"))
        .map((el) => (el.classList.contains("tab-placeholder") ? "SLOT" : (el.dataset.id as string)));
    expect(slots()).toEqual(["a", "b"]);

    const first = document.querySelector<HTMLElement>('.tab[data-id="a"]')!;
    first.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 10 }));
    window.dispatchEvent(new MouseEvent("pointermove", { clientX: 120 }));

    // The tab is HELD: out of the flow, positioned at the pointer, and the strip now
    // shows the gap at the END — where it will drop.
    expect(first.classList.contains("dragging")).toBe(true);
    expect(first.style.left).not.toBe("");
    expect(slots()).toEqual(["b", "SLOT"]);

    // Dropped: the slot is gone and the tab sits exactly where it was drawn.
    window.dispatchEvent(new MouseEvent("pointerup"));
    expect(document.querySelector(".tab-placeholder")).toBeNull();
    expect(first.classList.contains("dragging")).toBe(false);
    expect(first.style.left).toBe("");
    expect(slots()).toEqual(["b", "a"]);
  });

  it("cancelling a drag snaps the strip back and posts nothing", async () => {
    await loadView();
    const first = document.querySelector<HTMLElement>('.tab[data-id="a"]')!;
    first.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 10 }));
    window.dispatchEvent(new MouseEvent("pointermove", { clientX: 120 }));
    window.dispatchEvent(new MouseEvent("pointercancel"));

    expect(document.querySelector(".tab-placeholder")).toBeNull();
    expect([...document.querySelectorAll<HTMLElement>("#tabs .tab")].map((t) => t.dataset.id)).toEqual(["a", "b"]);
    expect(posted.some((m: any) => m?.type === "reorderTabs")).toBe(false);
  });

  it("a tab dropped where it already was posts nothing, and the trailing click does not switch", async () => {
    await loadView();
    const second = document.querySelector<HTMLElement>('.tab[data-id="b"]')!;
    second.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 10 }));
    window.dispatchEvent(new MouseEvent("pointermove", { clientX: 120 }));
    window.dispatchEvent(new MouseEvent("pointerup"));

    // Already the last tab: nothing to report.
    expect(posted.some((m: any) => m?.type === "reorderTabs")).toBe(false);
    // The click the browser fires after a drag must NOT switch session.
    second.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(posted.some((m: any) => m?.type === "switchTab")).toBe(false);
  });

  it("clicking another tab veils the transcript until the new state arrives", async () => {
    await loadView();
    const veil = () => document.getElementById("switch-veil") as HTMLElement;
    const label = () => veil().querySelector(".switch-label")?.textContent;
    expect(veil().classList.contains("visible")).toBe(false);

    (document.querySelector('.tab[data-id="b"]') as HTMLElement).click();

    // Up immediately, named from the list the view ALREADY has (no round-trip on the
    // very click we are trying to make feel fast).
    expect(veil().classList.contains("visible")).toBe(true);
    expect(label()).toBe("Opening “Debug”…");
    expect(posted).toContainEqual({ type: "switchTab", id: "b" });

    hostMessage({
      type: "switchView",
      activeId: "b",
      openIds: ["a", "b"],
      messages: [],
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        models: [],
        providerModels: [],
        contextWindow: 128000,
      },
    });
    // The state is on screen: the veil has nothing left to announce.
    expect(veil().classList.contains("visible")).toBe(false);
  });

  it("a host-initiated switch veils too, and an unlisted session falls back to a generic label", async () => {
    await loadView();
    const veil = () => document.getElementById("switch-veil") as HTMLElement;
    const label = () => veil().querySelector(".switch-label")?.textContent;

    hostMessage({ type: "switching", id: "b" });
    expect(veil().classList.contains("visible")).toBe(true);
    expect(label()).toBe("Opening “Debug”…");

    // A session the strip has never listed (opened from the manager, a branch…).
    hostMessage({ type: "switching", id: "zzz" });
    expect(label()).toBe("Opening session…");
  });

  it("picking the session already on screen does not reload it: no veil, no openSession", async () => {
    await loadView();
    const veil = () => document.getElementById("switch-veil") as HTMLElement;
    const list = document.getElementById("sessions") as HTMLElement;

    // `a` IS the active session: choosing it again is a request to get the list out of the way,
    // not to open anything — it used to veil the transcript and ask the host to rebuild it.
    (document.querySelectorAll("#sessions .srow .name")[0] as HTMLElement).click();
    expect(posted.some((m: any) => m?.type === "openSession")).toBe(false);
    expect(veil().classList.contains("visible")).toBe(false);
    // The gesture still ENDS here: the list collapses either way.
    expect(list.classList.contains("hidden")).toBe(true);
  });

  it("a page drawn BEFORE the network says so in its state: the veil is up at boot, named", async () => {
    // The host hands the first page over without asking the providers for their model lists — that
    // fetch is what used to leave the panel blank after a reload — and marks the page so: see
    // `ViewState.veil`. The veil must be up BEFORE the `ready` hello, or the blank window returns.
    setupDom({ veil: true, veilName: "Refactor" });
    await loadView();
    const veil = () => document.getElementById("switch-veil") as HTMLElement;
    expect(veil().classList.contains("visible")).toBe(true);
    expect(veil().querySelector(".switch-label")?.textContent).toBe("Opening “Refactor”…");

    // The state it was waiting for is on screen: nothing left to announce.
    hostMessage({
      type: "switchView",
      activeId: "a",
      openIds: ["a", "b"],
      messages: [{ role: "user", content: "hello", timestamp: 1 }],
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        models: [],
        providerModels: [{ provider: "openai", model: "gpt-4o" }],
        contextWindow: 128000,
      },
    });
    expect(veil().classList.contains("visible")).toBe(false);
  });

  it("a switch that never completes takes the veil down on its own", async () => {
    await loadView();
    const veil = () => document.getElementById("switch-veil") as HTMLElement;
    vi.useFakeTimers();
    try {
      (document.querySelector('.tab[data-id="b"]') as HTMLElement).click();
      expect(veil().classList.contains("visible")).toBe(true);
      // No switchView ever arrives: the safety net must not leave a spinner forever.
      vi.advanceTimersByTime(8000);
      expect(veil().classList.contains("visible")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a plain tab switch keeps the LIST and the tab NAMES (an omitted list means unchanged)", async () => {
    // The host re-sends the session list only when it really changes (create, rename,
    // branch, delete, open-from-a-row); on a tab click it posts `sessions: undefined`,
    // meaning "keep what you have". Coercing that omission to `[]` — which is TRUTHY —
    // emptied the list on EVERY click, and with no id left to look up, every tab fell
    // back to the generic "Session" label. One coercion, two very visible symptoms.
    await loadView();
    expect(document.querySelectorAll(".srow").length).toBe(2);

    // NO `sessions` key at all: exactly the payload a tab click produces.
    hostMessage({
      type: "switchView",
      activeId: "b",
      openIds: ["a", "b"],
      messages: [],
      config: {},
      workingIds: [],
      switchSeq: 2,
    });

    expect(document.querySelectorAll(".srow").length).toBe(2);
    const nameOf = (id: string) => document.querySelector(`.tab[data-id="${id}"] span:first-child`)?.textContent;
    expect(nameOf("a")).toBe("Refactor");
    expect(nameOf("b")).toBe("Debug");
  });

  it("wraps the user text in a left-aligned shrink-to-fit block (centered by the bubble)", async () => {
    await loadView();
    const bubble = document.querySelector(".msg.user") as HTMLElement;
    const text = bubble.querySelector(".user-text") as HTMLElement;
    expect(text).toBeTruthy();
    expect(text.textContent).toBe("hello");
    // The text block is the FIRST child of the bubble (attachments follow it).
    expect(bubble.firstElementChild).toBe(text);
  });

  it("closes a typed prompt with the Harny mark, OUTSIDE the bubble", async () => {
    await loadView();
    const bubble = document.querySelector(".msg.user") as HTMLElement;
    const avatar = bubble.querySelector(":scope > .user-avatar") as HTMLElement;
    expect(avatar).toBeTruthy();
    // The mark itself is artwork from the family (the registry, never an inline copy): the brand
    // mark, not a person — the person said "a human typed this", which the orange bubble already
    // says, and the brand says WHOSE.
    expect(avatar.querySelector("svg")).toBeTruthy();
    expect(avatar.innerHTML).toContain('viewBox="0 0 24 17.6"');
    // The brand's own composition, WHOLE: the bubble asks and the answering caret answers, so both
    // are in the file and neither is cropped away. The canvas is the artwork's own box (15:11), so
    // the ink touches every edge: the bubble starts on the top edge and the tail reaches the bottom
    // — which is what makes the mark sit LEVEL with the bubble instead of a couple of pixels below.
    expect(avatar.innerHTML).toContain("M 1.91 0");
    expect(avatar.innerHTML).toContain("23.29,6.87");
    // …and no filled disc with a person's head and shoulders, which is what it replaced.
    expect(avatar.innerHTML).not.toContain("circle");
    // FILLED, in the bubble's own tan (the brand's original colour), with the prompt caret punched
    // out of the silhouette —
    // the one solid mark in the panel. Drawn as a hairline it read as a smaller thing than the
    // bubble it signs, which is exactly what a stroke drawing of a solid logo is.
    expect(avatar.innerHTML).toContain('fill="#d08856"');
    expect(avatar.innerHTML).toContain('fill-rule="evenodd"');
    // The ONE stroke is the answering caret (the brand draws it as a line with round caps), and it
    // is not asked for at the call site: the weight is the file's own.
    expect(avatar.innerHTML).toContain('stroke="#d08856"');
    expect(avatar.innerHTML).toContain('stroke-width="1.42"');
    // The artwork carries a size, but the CSS owns the MEASURE (the straight run of the bubble's
    // edge: one line box tall, and 15/11 as wide) and stretches the svg to it.
    expect(avatar.innerHTML).toMatch(/^<svg width="18" height="18" /);
    // Decoration: no text of its own, and nothing for a screen reader to announce once per
    // bubble on top of the orange bubble it sits next to.
    expect(avatar.textContent).toBe("");
    expect(avatar.getAttribute("aria-hidden")).toBe("true");
    // The marker class is what buys the column the mark hangs in (see the CSS) — and it buys
    // it with a MARGIN: the bubble keeps its shape, all four corners at the base 8px.
    expect(bubble.classList.contains("has-avatar")).toBe(true);
    expect(bubble.style.borderRadius).toBe("");
    // It follows the text, so the text keeps its own contract as the bubble's first child.
    expect(bubble.firstElementChild?.classList.contains("user-text")).toBe(true);
  });

  it("wears NO sign-off on a bubble the user did not type (nudge and checkpoint)", async () => {
    await loadView();
    hostMessage({
      type: "refresh",
      messages: [
        { role: "user", content: "loop guard says stop", timestamp: 1, harness: true },
        { role: "user", content: "Summary of past interactions", timestamp: 2, synthetic: true },
        { role: "assistant", content: "## Goal\nDid X", timestamp: 3, synthetic: true },
      ],
    });
    // Neither is a prompt the user wrote: the nudge is the system talking, and the
    // checkpoint is what a compaction leaves behind (it already wears the history mark).
    expect(document.querySelector(".msg.user .user-avatar")).toBeNull();
    expect(document.querySelector(".msg.user.has-avatar")).toBeNull();
    // …and the reserved margin goes with it: a full-width card keeps the whole width.
    const summary = document.querySelector(".msg.user.synthetic-summary") as HTMLElement;
    expect(summary).toBeTruthy();
    expect(summary.classList.contains("has-avatar")).toBe(false);
  });

  it("shows a user bubble with attachments as one LEFT-aligned block", async () => {
    await loadView();
    // The same path a delivered queue/steer message takes.
    hostMessage({
      type: "userMessage",
      content: "look at this",
      attachments: [{ name: "shot.png", size: 10, isImage: true, dataUri: "data:image/png;base64,AAAA" }],
    });
    const bubble = document.querySelectorAll(".msg.user")[1] as HTMLElement;
    // The text is still the shrink-to-fit span (its own contract)…
    expect(bubble.querySelector(":scope > .user-text")?.textContent).toBe("look at this");
    // …but the bubble now says it is wide for a reason of its own, which is what makes the
    // CSS give the text the full width instead of letting it float in the middle.
    expect(bubble.classList.contains("has-attachments")).toBe(true);
    expect(bubble.querySelector(".msg-attachments")).not.toBeNull();
    // A bubble with no attachments keeps the centred shrink-to-fit behaviour.
    const plain = document.querySelectorAll(".msg.user")[0] as HTMLElement;
    expect(plain.classList.contains("has-attachments")).toBe(false);
  });

  it("shows creation and last-modified dates BEFORE the session name", async () => {
    await loadView();
    const row = document.querySelector(".srow") as HTMLElement;
    const meta = row.querySelector(".smeta") as HTMLElement;
    const name = row.querySelector(".name") as HTMLElement;
    expect(meta).toBeTruthy();
    // The dates are the FIRST element of the row: before the name.
    expect(row.firstElementChild).toBe(meta);
    expect(name).toBeTruthy();
    expect(meta.textContent).toContain("created");
    expect(meta.textContent).toContain("updated");
    expect(tipTextOf(meta)).toContain("Created");
  });

  it("refreshes the meta dates on rename when timestamps are provided", async () => {
    await loadView();
    const row = document.querySelector(".srow") as HTMLElement;
    const id = row.dataset.id ?? "";
    const before = (row.querySelector(".smeta") as HTMLElement).textContent;
    hostMessage({ type: "renameSession", id, name: "New", createdAt: 1, updatedAt: 300000 });
    const after = (row.querySelector(".smeta") as HTMLElement).textContent;
    expect(before).not.toBe(after);
    expect(after).toContain("· updated ");
  });

  it("refreshes a row's dates IN PLACE when the host reports activity (sessionMeta)", async () => {
    await loadView();
    const row = document.querySelector(`.srow[data-id="a"]`) as HTMLElement;
    const meta = row.querySelector(".smeta") as HTMLElement;
    const before = meta.textContent;

    hostMessage({ type: "sessionMeta", meta: [{ id: "a", createdAt: 1, updatedAt: 1_700_000_000_000 }] });

    // Patched, not rebuilt: the very same element, so the action buttons under the
    // pointer (and the whole listing) are not thrown away mid-turn.
    expect(document.querySelector(`.srow[data-id="a"] .smeta`)).toBe(meta);
    expect(meta.textContent).not.toBe(before);
    expect(meta.textContent).toContain("created ");
    expect(meta.textContent).toContain("· updated ");
    // The tooltip carries the FULL date/time, so it has to move with the text.
    expect(tipTextOf(meta)).toContain(new Date(1_700_000_000_000).toLocaleString());
  });

  it("patches ONLY the main list: the All-sessions form is left alone (it reads the store on open)", async () => {
    await loadView();
    // Open the form the way the user does, so it holds its own rows.
    hostMessage({
      type: "sessionsManager",
      show: true,
      sessions: [{ id: "a", name: "A", createdAt: 1, updatedAt: 2, messageCount: 1 }],
    });
    const inForm = document.querySelector('.sm-row[data-id="a"] .sm-meta') as HTMLElement | null;
    expect(inForm).not.toBeNull();
    const before = inForm!.textContent;

    hostMessage({ type: "sessionMeta", meta: [{ id: "a", createdAt: 1, updatedAt: 1_700_000_000_000 }] });

    // The list follows live; the form keeps what it read when it opened (by design).
    expect((document.querySelector(`.srow[data-id="a"] .smeta`) as HTMLElement).textContent).toContain("· updated ");
    expect((document.querySelector('.sm-row[data-id="a"] .sm-meta') as HTMLElement).textContent).toBe(before);
  });

  it("ignores a patch for a session this list does not know (no crash, nothing touched)", async () => {
    await loadView();
    const row = document.querySelector(`.srow[data-id="a"] .smeta`) as HTMLElement;
    const before = row.textContent;

    // Another folder's session can commit while you look at this one: its id is real but
    // it has no row here.
    expect(() =>
      hostMessage({ type: "sessionMeta", meta: [{ id: "elsewhere", createdAt: 1, updatedAt: 9 }] }),
    ).not.toThrow();
    expect(row.textContent).toBe(before);
  });

  it("keeps the patched dates in the list's memory (a later re-render shows them)", async () => {
    await loadView();
    hostMessage({ type: "sessionMeta", meta: [{ id: "a", createdAt: 1, updatedAt: 1_700_000_000_000 }] });
    const patched = (document.querySelector(`.srow[data-id="a"] .smeta`) as HTMLElement).textContent;

    // Clearing the session search re-renders the list from its in-memory copy: the
    // patched date must survive, or the next keystroke would resurrect the old one.
    const search = document.getElementById("session-search") as HTMLInputElement;
    search.value = "";
    search.dispatchEvent(new Event("input"));

    expect((document.querySelector(`.srow[data-id="a"] .smeta`) as HTMLElement).textContent).toBe(patched);
  });

  /** Row ids in the order they are DRAWN (the list's visible order). */
  const rowIds = () => [...document.querySelectorAll("#sessions .srow")].map((r) => (r as HTMLElement).dataset.id);

  it("asks the host for the list when the section is OPENED (the order is re-evaluated on open)", async () => {
    // The dates follow live, the RANK does not (that is the point of patching instead of
    // re-rendering), so the order on screen is only as fresh as the last list the host
    // sent. Opening the section asks for it again: one SELECT *, no transcript rebuild.
    await loadView();
    const head = document.getElementById("session-head") as HTMLElement;
    posted.length = 0;

    head.click(); // collapse: nothing to re-evaluate, no round trip
    expect(posted).not.toContainEqual({ type: "refreshSessions" });

    head.click(); // open: re-read
    expect(posted).toContainEqual({ type: "refreshSessions" });
  });

  it("draws the fresh order the host sends back, and only the list", async () => {
    await loadView();
    expect(rowIds()).toEqual(["a", "b"]); // as the host ranked them
    const transcript = (document.getElementById("messages") as HTMLElement).innerHTML;

    // The host re-read the store on open and `b` is now the most recently touched.
    hostMessage({
      type: "sessions",
      sessions: [
        { id: "b", name: "Debug", createdAt: 2, updatedAt: 1_700_000_000_000, messageCount: 1 },
        { id: "a", name: "Refactor", createdAt: 1, updatedAt: 2, messageCount: 3 },
      ],
    });

    expect(rowIds()).toEqual(["b", "a"]);
    // A list refresh is NOT a switchView: the transcript is left alone.
    expect((document.getElementById("messages") as HTMLElement).innerHTML).toBe(transcript);
  });

  it("renames a session row and tab in place without rebuild", async () => {
    await loadView();
    const row = document.querySelector(".srow") as HTMLElement;
    const id = row.dataset.id ?? "";
    expect(id).not.toBe("");
    hostMessage({ type: "renameSession", id, name: "New Name" });
    expect(document.querySelector(`.srow[data-id="${id}"] .name`)?.textContent).toBe("New Name");
    expect(document.querySelector(`.tab[data-id="${id}"] span:first-child`)?.textContent).toBe("New Name");
    // no DOM rebuild → streaming state untouched implicitly (elements kept)
  });
});

describe("view webview client — the empty list and a switch that goes stale", () => {
  it("says WHY the list is empty (never claiming there are no sessions while a tab is open)", async () => {
    await loadView();
    const empty = () => (document.getElementById("sessions") as HTMLElement).textContent ?? "";
    hostMessage({
      type: "switchView",
      switchSeq: 1,
      sessions: [],
      openIds: ["b"],
      activeId: "b",
      messages: [],
      config: {},
      workingIds: [],
      streaming: false,
    });
    // "No sessions yet" was a lie in the case that actually happens — a folder switched
    // under your open tabs: there IS a session, it just is not from this folder.
    expect(empty()).toContain("No sessions in this folder");
  });

  it("lists an OPEN session of another folder, dimmed and explained", async () => {
    await loadView();
    hostMessage({
      type: "switchView",
      switchSeq: 1,
      sessions: [
        { id: "a", name: "Local", createdAt: 1, updatedAt: 3, messageCount: 1, folder: "/home/me/a" },
        {
          id: "b",
          name: "Elsewhere",
          createdAt: 1,
          updatedAt: 2,
          messageCount: 1,
          folder: "/home/me/b",
          foreign: true,
        },
        // A foreign session the host knows NO folder for (a tab restored from a window whose
        // folder is not in this one): the row still has to say it is not local.
        { id: "c", name: "Nowhere", createdAt: 1, updatedAt: 2, messageCount: 1, foreign: true },
      ],
      openIds: ["b"],
      activeId: "b",
      messages: [],
      config: {},
      workingIds: [],
      streaming: false,
    });

    const row = document.querySelector('.srow[data-id="b"]') as HTMLElement;
    expect(row.classList.contains("foreign")).toBe(true);
    expect(row.classList.contains("open")).toBe(true);
    // It says WHERE it lives instead of pretending to be local.
    expect(tipTextOf(row)).toContain("/home/me/b");
    // With no folder to name, the card says that much and nothing more — no dangling separator,
    // no empty quotes, no claim about a place it cannot point at.
    const unknown = document.querySelector('.srow[data-id="c"]') as HTMLElement;
    expect(unknown.classList.contains("foreign")).toBe(true);
    const nowhere = tipTextOf(unknown);
    expect(nowhere.length).toBeGreaterThan(0);
    expect(nowhere).not.toContain("/home");
    expect(nowhere).toMatch(/outside a workspace folder/i);
    // The folder's own session carries no such mark.
    const local = document.querySelector('.srow[data-id="a"]') as HTMLElement;
    expect(local.classList.contains("foreign")).toBe(false);
    expect(tipTextOf(local)).toBe("");
  });

  it("a row whose folder is GONE asks for a folder instead of doing nothing", async () => {
    // Reachable: the open workspace folder (or a foreign session's folder) is deleted on
    // disk. `openSession` is refused by the host, so that click used to show an
    // "opening…" veil and then nothing at all.
    await loadView();
    hostMessage({
      type: "switchView",
      switchSeq: 1,
      sessions: [
        { id: "a", name: "Gone", createdAt: 1, updatedAt: 2, messageCount: 1, folder: "/p/gone", folderMissing: true },
      ],
      openIds: ["a"],
      activeId: undefined,
      messages: [],
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        models: [],
        providerModels: [],
        contextWindow: 128000,
        workspaceReady: true,
      },
      workingIds: [],
    });
    const row = document.querySelector('.srow[data-id="a"]') as HTMLElement;
    expect(tipTextOf(row)).toContain("no longer exists");
    // Said IN the row, not only in a tooltip: a row that looks healthy is how you end up
    // clicking a session that cannot open.
    const marker = row.querySelector(".srow-folder") as HTMLElement;
    expect(marker.classList.contains("missing")).toBe(true);
    expect(marker.textContent).toBe("/p/gone — missing");
    // …and on the TAB: its transcript still opens, but the agent has nowhere to work.
    const tab = document.querySelector('.tab[data-id="a"]') as HTMLElement;
    expect(tab.classList.contains("missing")).toBe(true);
    expect(tipTextOf(tab)).toContain("folder no longer exists");
    (row.querySelector(".name") as HTMLElement).click();
    expect(posted).toContainEqual({ type: "openSessionFolder", id: "a" });
    expect(posted.some((m: any) => m.type === "openSession")).toBe(false);
    // No veil for something that will never open, and the list stays where it is (the
    // alert + picker are overlays, not a navigation).
    expect(document.getElementById("switch-veil")?.classList.contains("visible")).toBe(false);
    expect(document.getElementById("sessions")?.classList.contains("hidden")).toBe(false);
  });

  it("ignores a STALE switchView (two quick clicks resolving out of order)", async () => {
    // The host posts one switchView per click and each awaits a config build, so
    // the OLDER one can land last. Applying it would jump the UI back to the tab
    // the user already left.
    await loadView();
    const A = { id: "a", name: "A", createdAt: 1, updatedAt: 2, messageCount: 1 };
    const B = { id: "b", name: "B", createdAt: 1, updatedAt: 2, messageCount: 1 };
    hostMessage({
      type: "switchView",
      switchSeq: 2,
      sessions: [A, B],
      openIds: ["a", "b"],
      activeId: "b",
      messages: [],
      config: {},
      workingIds: [],
    });
    hostMessage({
      type: "switchView",
      switchSeq: 1,
      sessions: [A, B],
      openIds: ["a", "b"],
      activeId: "a",
      messages: [{ role: "user", content: "stale", timestamp: 1 }],
      config: {},
      workingIds: [],
    });
    expect(document.querySelector(".tab.active")?.getAttribute("data-id")).toBe("b");
    expect(document.getElementById("messages")?.textContent).not.toContain("stale");
  });

  it("drops a streamed message addressed to ANOTHER session", async () => {
    // A delta of the session you just switched TO can arrive before its switchView.
    // It must never be drawn into the tab you are leaving (nothing is lost: the
    // switchView replays that session's live turn).
    await loadView();
    const A = { id: "a", name: "A", createdAt: 1, updatedAt: 2, messageCount: 1 };
    hostMessage({
      type: "switchView",
      switchSeq: 1,
      sessions: [A],
      openIds: ["a"],
      activeId: "a",
      messages: [],
      config: {},
      workingIds: ["a"],
      streaming: true,
    });

    hostMessage({ type: "textDelta", sessionId: "b", content: "di B" });
    expect(document.querySelector(".msg.assistant")).toBe(null);

    hostMessage({ type: "textDelta", sessionId: "a", content: "di A" });
    expect(document.querySelector(".msg.assistant")?.textContent).toContain("di A");
  });

  it("restores the Compacting bubble on a tab switch (it used to vanish for good)", async () => {
    await loadView();
    hostMessage({ type: "compactStart" });
    expect(document.querySelector("#messages .working")?.textContent).toContain("Compacting…");

    // A switch rebuilds the transcript: the bubble is DOM-only, so it must come
    // back from the host's per-session flag.
    const A = { id: "a", name: "A", createdAt: 1, updatedAt: 2, messageCount: 1 };
    hostMessage({
      type: "switchView",
      switchSeq: 1,
      sessions: [A],
      openIds: ["a"],
      activeId: "a",
      messages: [{ role: "user", content: "go", timestamp: 1 }],
      config: {},
      workingIds: ["a"],
      streaming: false,
      compacting: true,
    });
    expect(document.querySelector("#messages .working")?.textContent).toContain("Compacting…");
  });

  it("renders the Diff section after a refresh re-render of tool results", async () => {
    await loadView();
    hostMessage({
      type: "refresh",
      messages: [
        { role: "user", content: "edit this", timestamp: 1 },
        {
          role: "assistant",
          content: "🔧 Tools: Edit",
          timestamp: 2,
          toolCalls: [{ id: "e1", name: "Edit", arguments: { path: "a.js" } }],
        },
        {
          role: "tool",
          toolCallId: "e1",
          content: "Diff (+1/-1):\n```diff\n@@ -1,2 +1,2 @@\n-old\n+new\n```",
          timestamp: 3,
        },
        { role: "assistant", content: "done", timestamp: 4 },
      ],
    });
    // the diff becomes a third section INSIDE the tool bubble (Input/Output/Diff)
    const diff = document.querySelector(".msg.tool .tool-diff");
    expect(diff).not.toBeNull();
    expect(diff?.querySelector(".fd-add")?.textContent).toBe("+new");
    expect(diff?.querySelector(".fd-del")?.textContent).toBe("-old");
  });

  it("previewReady renders a STATIC 'switch to Build' note (no button)", async () => {
    await loadView();
    hostMessage({ type: "previewReady" });
    const cta = document.querySelector(".build-cta") as HTMLElement;
    expect(cta).toBeTruthy();
    expect(cta.classList.contains("build-cta-static")).toBe(true);
    expect(cta.querySelector(".build-cta-text")?.textContent).toContain("switch to Build");
    // The ACTION is the one-shot host modal, not a persistent button.
    expect(document.querySelector(".build-cta-btn")).toBeFalsy();
  });

  it("does NOT ask to switch to Build when the user already did (a pending switch)", async () => {
    // Analyze prepared the previews and the user flipped to Build while that run worked: the
    // banner would tell them to do what they have done, so it is not shown.
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        mode: "agent",
        models: [],
        providerModels: [],
        contextWindow: 128000,
      },
    });
    hostMessage({ type: "previewReady" });
    expect(document.querySelector(".build-cta")).toBeFalsy();

    // Still in Analyze → the banner IS the point.
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        mode: "analyze",
        models: [],
        providerModels: [],
        contextWindow: 128000,
      },
    });
    hostMessage({ type: "previewReady" });
    expect(document.querySelector(".build-cta")).toBeTruthy();
  });

  it("previewReady `reason: blocked` names the STEP, not a file waiting to be applied", async () => {
    await loadView();
    hostMessage({ type: "previewReady", reason: "blocked" });
    const cta = document.querySelector(".build-cta") as HTMLElement;
    expect(cta).toBeTruthy();
    expect(cta.querySelector(".build-cta-text")?.textContent).toContain("This step needs Build");
    // The two notes describe OPPOSITE situations — "apply these" vs "nothing could run" — so
    // naming a preview over a blocked step sends the reader looking for a change that is not
    // there. Same element, same non-action: still a static note, never a button.
    expect(cta.querySelector(".build-cta-text")?.textContent).not.toContain("Prepared as previews");
    expect(cta.classList.contains("build-cta-static")).toBe(true);
    expect(document.querySelector(".build-cta-btn")).toBeFalsy();
  });

  it("ignores a STALE config push (out-of-order async responses)", async () => {
    await loadView();
    hostMessage({ type: "config", config: { mode: "agent" }, configSeq: 5 });
    expect(document.getElementById("mode-btn-label")?.textContent).toBe("Build");

    // A slower, OLDER response arrives late: it must NOT revert the mode.
    hostMessage({ type: "config", config: { mode: "analyze" }, configSeq: 4 });
    expect(document.getElementById("mode-btn-label")?.textContent).toBe("Build");

    // A NEWER one still applies.
    hostMessage({ type: "config", config: { mode: "analyze" }, configSeq: 6 });
    expect(document.getElementById("mode-btn-label")?.textContent).toBe("Analyze");
  });

  it("a switchView advances the config sequence (later stale configs ignored)", async () => {
    await loadView();
    hostMessage({
      type: "switchView",
      sessions: [],
      openIds: [],
      activeId: "a",
      messages: [],
      config: { mode: "agent" },
      configSeq: 10,
      workingIds: [],
    });
    expect(document.getElementById("mode-btn-label")?.textContent).toBe("Build");

    hostMessage({ type: "config", config: { mode: "analyze" }, configSeq: 9 });
    expect(document.getElementById("mode-btn-label")?.textContent).toBe("Build");
  });

  it("re-renders the static note on refresh from the message flag (no button)", async () => {
    await loadView();
    hostMessage({
      type: "refresh",
      messages: [
        { role: "user", content: "fix it", timestamp: 1 },
        {
          role: "assistant",
          // The model wrote its OWN hint line: the static note still appears
          // because the FLAG says a preview was prepared.
          content: "Done.\n\n➡️ Switch to **Build** to apply the changes.",
          previewPrepared: true,
          timestamp: 2,
        },
      ],
    });
    expect(document.querySelector(".build-cta-static")).toBeTruthy();
    expect(document.querySelector(".build-cta-btn")).toBeFalsy();
  });

  it("re-renders the BLOCKED note on refresh from the message flag", async () => {
    await loadView();
    hostMessage({
      type: "refresh",
      messages: [
        { role: "user", content: "create the file", timestamp: 1 },
        // A blocked step leaves no preview and no tool call — only the answer and the flag, so
        // the reload has to rebuild the note from the FLAG or the wall disappears on reload.
        { role: "assistant", content: "I cannot create files in Analyze.", buildRequired: true, timestamp: 2 },
      ],
    });
    const cta = document.querySelector(".build-cta-static") as HTMLElement;
    expect(cta).toBeTruthy();
    expect(cta.querySelector(".build-cta-text")?.textContent).toContain("This step needs Build");
  });

  it("does NOT show the CTA from the text alone (no preview flag)", async () => {
    await loadView();
    hostMessage({
      type: "refresh",
      messages: [
        { role: "user", content: "answer", timestamp: 1 },
        { role: "assistant", content: "➡️ Switch to **Build** to apply the changes.", timestamp: 2 },
      ],
    });
    expect(document.querySelector(".build-cta")).toBeFalsy();
  });

  it("renders a loop-intervention notice as an amber (non-error) bubble", async () => {
    await loadView();
    hostMessage({
      type: "loopIntervention",
      loopType: "reasoning",
      level: 1,
      message: "reasoning loop detected — cut short and told to act.",
    });
    const el = [...document.querySelectorAll(".msg.assistant.loop")].at(-1) as HTMLElement;
    expect(el).toBeTruthy();
    expect(el.textContent).toContain("Loop guard");
    expect(el.textContent).toContain("reasoning");
    expect(el.classList.contains("error")).toBe(false);
  });

  it("re-renders a persisted loop notice with the amber class on refresh", async () => {
    await loadView();
    hostMessage({
      type: "refresh",
      messages: [
        { role: "user", content: "q", timestamp: 1 },
        { role: "assistant", content: "🔁 **Loop guard** [empty] — empty turn nudged.", timestamp: 2, uiOnly: true },
        { role: "assistant", content: "answer", timestamp: 3 },
      ],
    });
    const el = document.querySelector(".msg.assistant.loop") as HTMLElement;
    expect(el).toBeTruthy();
    expect(el.textContent).toContain("Loop guard");
    // Loop notices are system annotations: not branchable.
    expect(el.querySelector(".branch-at")).toBeNull();
  });

  it("on refresh keeps the assistant preamble ABOVE its sub-agent bubbles", async () => {
    await loadView();
    hostMessage({
      type: "refresh",
      messages: [
        { role: "user", content: "do the thing", timestamp: 1 },
        {
          role: "assistant",
          content: "Good idea: I'll split this into 4 independent sub-tasks.",
          timestamp: 2,
          toolCalls: [
            { id: "s1", name: "Delegate", arguments: { id: "A", goal: "Analyze a", access: "read" } },
            { id: "s2", name: "Delegate", arguments: { id: "B", goal: "Analyze b", access: "read" } },
          ],
        },
      ],
    });
    const order = [...document.querySelectorAll("#messages > *")].map((el) => el.className);
    const answerAt = order.findIndex((c) => c.includes("assistant") && !c.includes("tool"));
    const firstSubagentAt = order.findIndex((c) => c.includes("subagent"));
    expect(answerAt).toBeGreaterThanOrEqual(0);
    expect(firstSubagentAt).toBeGreaterThanOrEqual(0);
    // The preamble bubble precedes the sub-agent bubbles (chronology), matching
    // the live stream instead of jumping below them after the refresh.
    expect(answerAt).toBeLessThan(firstSubagentAt);
  });
});

describe("empty shell (no open session)", () => {
  it("hides the control stack and shows the hero when no session is active", async () => {
    setupDom({ sessions: [], openIds: [], activeId: undefined, messages: [] });
    await loadView();
    expect(document.body.classList.contains("no-session")).toBe(true);
    expect((document.getElementById("input-area") as HTMLElement).style.display).toBe(""); // hidden via CSS class
    expect(document.querySelector(".empty-hero")).not.toBeNull();
    expect(document.querySelector(".empty-hero h2")?.textContent).toContain("Harny");
  });

  it("loads the brand mark from the external media/icon.svg URI", async () => {
    setupDom({
      sessions: [],
      openIds: [],
      activeId: undefined,
      messages: [],
      logoUri: "vscode-webview://x/media/icon.svg?v=42",
    });
    await loadView();
    const img = document.querySelector<HTMLImageElement>(".empty-hero .empty-logo img");
    expect(img?.getAttribute("src")).toBe("vscode-webview://x/media/icon.svg?v=42");
  });

  it("inlines NOTHING when the host sends no logo URI", async () => {
    setupDom({ sessions: [], openIds: [], activeId: undefined, messages: [] });
    await loadView();
    expect(document.querySelector(".empty-hero .empty-logo img")).toBeNull();
    expect(document.querySelector(".empty-hero .empty-logo svg")).toBeNull();
  });

  it("creates a new session from the hero CTA", async () => {
    setupDom({ sessions: [], openIds: [], activeId: undefined, messages: [] });
    await loadView();
    (document.getElementById("empty-new-session") as HTMLButtonElement).click();
    expect(posted).toContainEqual({ type: "newSession" });
  });

  it("restores controls and chat when a session becomes active", async () => {
    setupDom({ sessions: [], openIds: [], activeId: undefined, messages: [] });
    await loadView();
    expect(document.body.classList.contains("no-session")).toBe(true);

    hostMessage({
      type: "switchView",
      sessions: [{ id: "a", name: "Refactor", createdAt: 1, updatedAt: 2, messageCount: 1 }],
      openIds: ["a"],
      activeId: "a",
      messages: [{ role: "user", content: "hello", timestamp: 1 }],
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        models: [],
        providerModels: [],
        contextWindow: 128000,
      },
      workingIds: [],
    });
    expect(document.body.classList.contains("no-session")).toBe(false);
    expect(document.querySelector(".empty-hero")).toBeNull();
    expect(document.querySelector("#messages .msg.user")?.textContent).toBe("hello");
  });

  describe("home shell (no single folder open)", () => {
    /** What the host sends when there is no usable root: `workspaceReady: false`. */
    const HOME_CONFIG = {
      provider: "openai",
      model: "gpt-4o",
      hasKey: true,
      models: [],
      providerModels: [],
      contextWindow: 128000,
      workspaceReady: false,
    };
    /** Two sessions of two DIFFERENT workspaces, most recent first. */
    const TWO_FOLDERS = [
      { id: "a", name: "Home", createdAt: 1, updatedAt: 9, messageCount: 25, folder: "/p/harny" },
      { id: "b", name: "Test", createdAt: 2, updatedAt: 8, messageCount: 6, folder: "/p/test" },
    ];

    function setupHome(overrides: Record<string, unknown> = {}, config: Record<string, unknown> = {}): void {
      setupDom({
        sessions: TWO_FOLDERS,
        openIds: [],
        activeId: undefined,
        messages: [],
        ...overrides,
        config: { ...HOME_CONFIG, ...config },
      });
    }

    it("keeps the sessions list on screen: the history says WHICH workspace to open", async () => {
      setupHome();
      await loadView();
      expect(document.body.classList.contains("no-workspace")).toBe(true);
      expect(document.body.classList.contains("no-session")).toBe(false);
      // The card and its search field are NOT hidden: they are the picker now.
      expect(document.getElementById("sessions")!.classList.contains("hidden")).toBe(false);
      expect(document.getElementById("session-search-row")!.classList.contains("hidden")).toBe(false);
      // Every folder's sessions, and each row names its folder.
      expect(document.querySelectorAll(".srow.home").length).toBe(2);
      expect(document.querySelector('.srow[data-id="a"] .srow-folder')?.textContent).toBe("/p/harny");
      expect(document.querySelector('.srow[data-id="b"] .srow-folder')?.textContent).toBe("/p/test");
    });

    it("a row opens its FOLDER, never the session (no root means no working directory)", async () => {
      setupHome();
      await loadView();
      const row = document.querySelector('.srow[data-id="b"]') as HTMLElement;
      row.click();
      expect(posted).toContainEqual({ type: "openSessionFolder", id: "b" });
      expect(posted.some((m: any) => m.type === "openSession")).toBe(false);
      // The whole row is a real control, so the keyboard must work too.
      row.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
      expect(posted.filter((m: any) => m.type === "openSessionFolder").length).toBe(2);
    });

    it("offers the PICKER when the folder is gone, and says so in red", async () => {
      setupHome({
        sessions: [
          {
            id: "g",
            name: "Gone",
            createdAt: 1,
            updatedAt: 2,
            messageCount: 1,
            folder: "/p/gone",
            folderMissing: true,
          },
        ],
      });
      await loadView();
      const row = document.querySelector('.srow[data-id="g"]') as HTMLElement;
      // "Open session" would reload the window onto a path that does not exist.
      expect(row.querySelector(".srow-open")?.textContent).toBe("Change folder & open…");
      expect((row.querySelector(".srow-folder") as HTMLElement).classList.contains("missing")).toBe(true);
      expect(tipTextOf(row)).toContain("not available");
      row.click();
      // One message either way: the HOST decides (open vs pick) for both surfaces.
      expect(posted).toContainEqual({ type: "openSessionFolder", id: "g" });
    });

    it("ignores keys that are not Enter/Space (typing must not reload the window)", async () => {
      setupHome();
      await loadView();
      const row = document.querySelector('.srow[data-id="a"]') as HTMLElement;
      row.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
      row.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab" }));
      expect(posted.some((m: any) => m.type === "openSessionFolder")).toBe(false);
    });

    it("carries rename and delete, but NOT branch: a copy needs a folder, and home IS 'no folder'", async () => {
      setupHome();
      await loadView();
      const row = document.querySelector('.srow[data-id="a"]') as HTMLElement;
      expect(row.getAttribute("role")).toBe("button");
      // The two keys that act BY ID on the stored row need no working directory: they are
      // what you want when you land here and notice a session you would rather not keep.
      expect(row.querySelector(".srow-actions .rename")).toBeTruthy();
      expect(row.querySelector(".srow-actions .del")).toBeTruthy();
      // …branch does: the store stamps the CURRENT root on `create`, so a copy made in this
      // state would be born outside every workspace and live nowhere. All sessions has it.
      expect(row.querySelector(".srow-actions .branch")).toBeNull();
      expect(row.querySelectorAll("button").length).toBe(2);
    });

    it("rename/delete act on the row WITHOUT choosing the folder — by click and by keyboard", async () => {
      setupHome();
      await loadView();
      const row = document.querySelector('.srow[data-id="a"]') as HTMLElement;
      const rename = row.querySelector(".srow-actions .rename") as HTMLButtonElement;
      const del = row.querySelector(".srow-actions .del") as HTMLButtonElement;
      rename.click();
      expect(posted).toContainEqual({ type: "renameSession", id: "a" });
      del.click();
      expect(posted).toContainEqual({ type: "deleteSession", id: "a" });
      // ⏎ on ✎ bubbles to the row, which would pick a WORKSPACE instead of renaming: a
      // write gesture disguised as another one. The row listens to its own keys only.
      rename.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      del.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
      expect(posted.filter((m: any) => m.type === "openSessionFolder").length).toBe(0);
    });

    it("a WORKING session's keys are disabled here too (one rule for both lists)", async () => {
      setupHome({ workingIds: ["a"] });
      await loadView();
      const row = document.querySelector('.srow[data-id="a"]') as HTMLElement;
      const del = row.querySelector(".srow-actions .del") as HTMLButtonElement;
      const rename = row.querySelector(".srow-actions .rename") as HTMLButtonElement;
      expect(del.disabled).toBe(true);
      expect(tipTextOf(del)).toContain("stop it before deleting");
      expect(rename.disabled).toBe(true);
      expect(tipTextOf(rename)).toContain("stop it before renaming");
    });

    it("names WHY it cannot work: no folder, or more than one", async () => {
      setupHome();
      await loadView();
      expect(document.querySelector(".empty-hero p")?.textContent).toBe("No folder is open.");

      // Telling someone with three open roots that no folder is open reads like a bug.
      setupHome({}, { workspaceFolderCount: 3 });
      await loadView();
      expect(document.querySelector(".empty-hero p")?.textContent).toContain("3 folders are open");
    });

    it("keeps the CHAT — and its STOP — when a session is open and the folder is gone", async () => {
      // Seen in the field: the watcher rebuilt the panel while a run was streaming, the
      // panel became the workspace picker, and a LIVE turn was left with no way to stop it
      // (the control stack is hidden there) while the stream drew over the hero.
      setupHome(
        {
          sessions: [
            {
              id: "a",
              name: "Working",
              createdAt: 1,
              updatedAt: 9,
              messageCount: 3,
              folder: "/p/gone",
              folderMissing: true,
            },
          ],
          openIds: ["a"],
          activeId: "a",
          messages: [{ role: "user", content: "hi" }],
          workingIds: ["a"],
        },
        { workspaceFolderCount: 1, workspaceFolder: "/p/gone" },
      );
      await loadView();
      // A session is open: the CHAT is the screen, not the picker…
      expect(document.body.classList.contains("no-workspace")).toBe(false);
      expect(document.body.classList.contains("no-session")).toBe(false);
      expect(document.querySelector(".empty-hero")).toBeNull();
      expect(document.querySelector("#messages .msg.user")?.textContent).toBe("hi");
      // The prompt stays YOURS (typing and attaching are allowed — the decision may be "later"),
      // but PLAY cannot start a run: it opens the re-point dialog instead of painting an
      // optimistic "Working…" that nothing would ever clear.
      expect((document.getElementById("user-input") as HTMLTextAreaElement).disabled).toBe(false);
      (document.getElementById("user-input") as HTMLTextAreaElement).value = "hello";
      document.getElementById("send-btn")?.click();
      expect(posted).toContainEqual({ type: "openSessionFolder", id: "a" });
      expect(posted.some((m) => (m as { type: string }).type === "send")).toBe(false);
      // …and no "Working…" was painted: the run never started.
      expect(document.querySelector(".working")).toBeNull();
      // The NOTICE is the host's dialog (`warnLostFolder` → the same "Folder no longer
      // available" alert as the red row), not a banner drawn here: one voice, and the panel
      // stays readable. What stays local is the inert prompt.
      expect(document.querySelector(".ws-gone")).toBeNull();
    });

    it("names a workspace folder that is GONE, and offers another one", async () => {
      // `workspaceReady: false` with ONE folder means exactly one thing: it no longer
      // exists. Reporting that as "no folder is open" reads like a bug.
      setupHome({}, { workspaceFolderCount: 1, workspaceFolder: "/p/gone" });
      await loadView();
      expect(document.querySelector(".empty-hero p")?.textContent).toBe(
        "The workspace folder /p/gone no longer exists.",
      );
      // The path is the one fact that says WHAT is missing.
      expect(document.querySelector(".empty-hero .folder-path")?.textContent).toBe("/p/gone");
      expect(document.querySelector(".empty-hero .empty-hint")?.textContent).toContain("Your sessions are safe");
      expect(document.getElementById("home-open-folder")?.textContent).toBe("Open another folder…");
    });

    it("asks the host for a folder from the hero's CTA (and nothing else)", async () => {
      setupHome();
      await loadView();
      const cta = document.getElementById("home-open-folder") as HTMLButtonElement;
      expect(cta).not.toBeNull();
      expect(cta.textContent).toBe("Open folder…");
      cta.click();
      expect(posted).toContainEqual({ type: "openWorkspace" });
      // No session is created from here: the folder comes first.
      expect(posted.some((m: any) => m.type === "newSession")).toBe(false);
    });

    it("an empty history still points at the folder instead of claiming there is nothing", async () => {
      setupHome({ sessions: [] });
      await loadView();
      expect(document.querySelector("#sessions .empty")?.textContent).toContain("Open a folder to start one");
    });

    it("goes back to normal rows as soon as a folder IS open (the mode is per render)", async () => {
      setupHome();
      await loadView();
      expect(document.querySelector(".srow.home")).not.toBeNull();

      hostMessage({
        type: "switchView",
        switchSeq: 1,
        sessions: [{ id: "a", name: "Home", createdAt: 1, updatedAt: 9, messageCount: 25, folder: "/p/harny" }],
        openIds: [],
        activeId: undefined,
        messages: [],
        config: { ...HOME_CONFIG, workspaceReady: true, workspaceFolderCount: 1 },
        workingIds: [],
      });
      expect(document.body.classList.contains("no-workspace")).toBe(false);
      expect(document.querySelector(".srow.home")).toBeNull();
      // …and the row is a SESSION control again.
      (document.querySelector(".srow .name") as HTMLElement).click();
      expect(posted).toContainEqual({ type: "openSession", id: "a" });
    });
  });

  it("credits the publisher next to the version, linked to the repository", async () => {
    setupDom({
      sessions: [],
      openIds: [],
      activeId: undefined,
      messages: [],
      version: "0.2.1",
      brand: { name: "SPLTek", url: "https://github.com/spltek/harny" },
    });
    await loadView();
    const line = document.querySelector(".empty-hero .empty-version");
    expect(line?.textContent).toBe("v0.2.1 · by SPLTek");
    expect(line!.querySelector<HTMLAnchorElement>("a.brand-link")?.getAttribute("href")).toBe(
      "https://github.com/spltek/harny",
    );
  });

  it("shows the publisher as plain text when the manifest has no repository", async () => {
    setupDom({
      sessions: [],
      openIds: [],
      activeId: undefined,
      messages: [],
      version: "0.2.1",
      brand: { name: "SPLTek" },
    });
    await loadView();
    const line = document.querySelector(".empty-hero .empty-version");
    expect(line?.textContent).toBe("v0.2.1 · by SPLTek");
    expect(line!.querySelector("a")).toBeNull();
  });

  it("omits the meta line entirely with neither version nor brand", async () => {
    setupDom({ sessions: [], openIds: [], activeId: undefined, messages: [] });
    await loadView();
    expect(document.querySelector(".empty-hero .empty-version")).toBeNull();
  });
});
describe("welcome greeting (open session, no messages)", () => {
  it("shows the real brand mark instead of the 👋 emoji", async () => {
    setupDom({ messages: [], logoUri: "vscode-webview://x/media/icon.svg?v=7" });
    await loadView();
    const welcome = document.querySelector(".msg.welcome");
    expect(welcome).not.toBeNull();
    expect(welcome!.textContent).not.toContain("👋");
    const img = welcome!.querySelector<HTMLImageElement>("img.welcome-logo");
    expect(img?.getAttribute("src")).toBe("vscode-webview://x/media/icon.svg?v=7");
  });

  it("renders plain text (no stray markup) when the host sends no logo URI", async () => {
    setupDom({ messages: [] });
    await loadView();
    const welcome = document.querySelector(".msg.welcome");
    expect(welcome!.querySelector("img")).toBeNull();
    expect(welcome!.textContent).toBe("HarnyWrite a message and press Enter");
  });
});
describe("session name modal (unique names)", () => {
  it("blocks duplicate names for create and lets unique ones pass", async () => {
    await loadView();
    hostMessage({ type: "modal", modalId: 10, kind: "name", mode: "create", current: undefined });
    const input = document.getElementById("name-input") as HTMLInputElement;
    const ok = document.getElementById("name-ok") as HTMLButtonElement;
    const err = document.getElementById("name-error") as HTMLDivElement;
    // Fixture sessions: a = Refactor, b = Debug.
    input.value = "Refactor"; // duplicates session a
    input.dispatchEvent(new Event("input"));
    expect(ok.disabled).toBe(true);
    expect(err.textContent).toContain("already exists");
    input.value = "Refactor 2";
    input.dispatchEvent(new Event("input"));
    expect(ok.disabled).toBe(false);
    expect(err.textContent).toBe("");
    ok.click();
    expect(posted).toContainEqual({ type: "modalResponse", id: 10, value: "Refactor 2" });
  });

  it("rename keeps its own name valid and Enter cannot bypass a duplicate", async () => {
    await loadView();
    hostMessage({ type: "modal", modalId: 11, kind: "name", mode: "rename", id: "a", current: "Refactor" });
    const input = document.getElementById("name-input") as HTMLInputElement;
    const ok = document.getElementById("name-ok") as HTMLButtonElement;
    // Own current name stays valid (self excluded from the check).
    expect(ok.disabled).toBe(false);
    // Renaming to the OTHER session's name is blocked.
    input.value = "Debug";
    input.dispatchEvent(new Event("input"));
    expect(ok.disabled).toBe(true);
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(posted.some((m: any) => m.type === "modalResponse")).toBe(false);
  });

  it("defaults a branch to the original name and requires it to be unique", async () => {
    await loadView();
    hostMessage({ type: "modal", modalId: 12, kind: "name", mode: "branch", id: "a", current: "Refactor" });
    const input = document.getElementById("name-input") as HTMLInputElement;
    expect(input.value).toBe("Refactor");
    expect((document.getElementById("name-ok") as HTMLButtonElement).disabled).toBe(true);
    expect((document.getElementById("name-modal-title") as HTMLElement).textContent).toBe("Branch session");
  });
});
describe("main sessions list search", () => {
  it("filters the MAIN list by full-text search and clears it", async () => {
    await loadView(); // init sessions: a (Refactor), b (Debug)
    expect(document.querySelectorAll("#sessions .srow").length).toBe(2);

    const input = document.getElementById("session-search") as HTMLInputElement;
    input.value = "debug";
    input.dispatchEvent(new Event("input"));
    // Debounced: asks the host with scope "main".
    await vi.waitFor(() =>
      expect(posted.some((m: any) => m.type === "searchSessions" && m.scope === "main" && m.query === "debug")).toBe(
        true,
      ),
    );

    // Host replies: only the matching session stays visible.
    hostMessage({
      type: "sessionsSearchResult",
      scope: "main",
      query: "debug",
      matches: [{ sessionId: "b", snippet: "x" }],
    });
    const rows = document.querySelectorAll("#sessions .srow");
    expect(rows.length).toBe(1);
    expect(rows[0].textContent).toContain("Debug");

    // Clearing the field restores the whole (current-folder) list.
    input.value = "";
    input.dispatchEvent(new Event("input"));
    expect(document.querySelectorAll("#sessions .srow").length).toBe(2);
  });

  it("hides the search field when the sessions section is collapsed", async () => {
    await loadView();
    const row = document.getElementById("session-search-row") as HTMLElement;
    const head = document.getElementById("session-head") as HTMLElement;
    const arrow = document.querySelector("#session-head .toggle") as HTMLElement;
    expect(row.classList.contains("hidden")).toBe(false);
    expect(arrow.classList.contains("is-open")).toBe(true);

    head.click(); // collapse
    expect(row.classList.contains("hidden")).toBe(true);
    expect(arrow.classList.contains("is-open")).toBe(false); // the arrow never contradicts the list

    head.click(); // expand again
    expect(row.classList.contains("hidden")).toBe(false);
    expect(arrow.classList.contains("is-open")).toBe(true);
  });

  it("Interactive help: OFF by default, and the switch is the only thing that asks", async () => {
    await loadView();
    const toggle = document.getElementById("help-toggle") as HTMLButtonElement;
    const list = document.getElementById("sessions") as HTMLElement;
    // OFF unless asked for: an explanation nobody requested is noise on a panel this dense.
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(document.body.classList.contains("help-on")).toBe(false);

    toggle.click();
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(document.body.classList.contains("help-on")).toBe(true);
    // The switch governs the PANEL, not the list: clicking it must not collapse Sessions.
    expect(list.classList.contains("hidden")).toBe(false);
    // The HOST keeps the answer (this page dies whenever the panel is hidden) — but on disk: never.
    expect(posted).toContainEqual({ type: "setInteractiveHelp", on: true });

    toggle.click();
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(document.body.classList.contains("help-on")).toBe(false);
    expect(posted).toContainEqual({ type: "setInteractiveHelp", on: false });
    // Nothing written to the webview state: this is not a preference, it is this run's mood.
    expect(persistedState.helpEnabled).toBeUndefined();
  });

  it("…and a page the host says was already asked comes back with help ON", async () => {
    setupFixture({
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        models: [],
        providerModels: [],
        contextWindow: 128000,
        interactiveHelp: true,
      },
    });
    await loadView();
    const toggle = document.getElementById("help-toggle") as HTMLButtonElement;
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(document.body.classList.contains("help-on")).toBe(true);
  });

  it("collapses the sessions section when a session is picked, and the header reopens it", async () => {
    await loadView();
    const list = document.getElementById("sessions") as HTMLElement;
    const searchRow = document.getElementById("session-search-row") as HTMLElement;
    const arrow = document.querySelector("#session-head .toggle") as HTMLElement;
    expect(list.classList.contains("hidden")).toBe(false);

    (document.querySelectorAll("#sessions .srow .name")[1] as HTMLElement).click();

    // The click still opens the session…
    expect(posted).toContainEqual({ type: "openSession", id: "b" });
    // …and the list gets out of the way, search field and arrow included.
    expect(list.classList.contains("hidden")).toBe(true);
    expect(searchRow.classList.contains("hidden")).toBe(true);
    expect(arrow.classList.contains("is-open")).toBe(false);

    (document.getElementById("session-head") as HTMLElement).click();
    expect(list.classList.contains("hidden")).toBe(false);
    expect(searchRow.classList.contains("hidden")).toBe(false);
    expect(arrow.classList.contains("is-open")).toBe(true);
  });

  it("leaves the sessions section OPEN for a row action: only PICKING a session collapses", async () => {
    await loadView();
    const list = document.getElementById("sessions") as HTMLElement;
    const buttons = document.querySelectorAll("#sessions .srow-actions button");
    // Branch/rename/delete act ON a row without choosing it, so the list must
    // stay where it is — collapsing here would hide the list mid-management.
    (buttons[1] as HTMLElement).click(); // rename
    expect(posted).toContainEqual({ type: "renameSession", id: "a" });
    expect(list.classList.contains("hidden")).toBe(false);
  });
});
describe("all-sessions manager (gear)", () => {
  it("filters sessions by a full-text search (host FTS) and clears it", async () => {
    await loadView();
    hostMessage({
      type: "sessionsManager",
      show: true,
      currentFolder: "/home/me/a",
      sessions: [
        {
          id: "x",
          name: "Rome trip",
          createdAt: 1,
          updatedAt: 9,
          messageCount: 2,
          folder: "/home/me/a",
          folderMissing: false,
        },
        {
          id: "y",
          name: "Florence trip",
          createdAt: 1,
          updatedAt: 5,
          messageCount: 1,
          folder: "/home/me/b",
          folderMissing: false,
        },
      ],
    });
    expect(document.querySelectorAll("#sessions-manager-list .sm-row").length).toBe(2);

    const input = document.getElementById("sessions-search") as HTMLInputElement;
    input.value = "rome";
    input.dispatchEvent(new Event("input"));
    // Debounced: the host is asked for the FTS matches.
    await vi.waitFor(() =>
      expect(posted.some((m: any) => m.type === "searchSessions" && m.query === "rome")).toBe(true),
    );

    // Host replies with the matching ids + snippet: only that row remains.
    hostMessage({
      type: "sessionsSearchResult",
      query: "rome",
      matches: [{ sessionId: "x", snippet: "in [Rome] today" }],
    });
    const rows = document.querySelectorAll("#sessions-manager-list .sm-row");
    expect(rows.length).toBe(1);
    expect(rows[0].textContent).toContain("Rome trip");
    expect(rows[0].querySelector(".sm-snippet")?.textContent).toContain("in Rome today");

    // A stale reply for a different query is ignored.
    hostMessage({ type: "sessionsSearchResult", query: "florence", matches: [{ sessionId: "y", snippet: "x" }] });
    expect(document.querySelectorAll("#sessions-manager-list .sm-row").length).toBe(1);

    // Clearing the field shows every session again.
    input.value = "";
    input.dispatchEvent(new Event("input"));
    expect(document.querySelectorAll("#sessions-manager-list .sm-row").length).toBe(2);
  });

  it("the gear button asks the host for every session", async () => {
    await loadView();
    (document.getElementById("sessions-gear-btn") as HTMLButtonElement).click();
    expect(posted.some((m: any) => m.type === "getAllSessions")).toBe(true);
  });

  it("renders rows with folder + actions (open / change folder / delete)", async () => {
    await loadView();
    hostMessage({
      type: "sessionsManager",
      currentFolder: "/home/me/a",
      sessions: [
        {
          id: "x",
          name: "Local",
          createdAt: 1,
          updatedAt: 9,
          messageCount: 2,
          folder: "/home/me/a",
          folderMissing: false,
        },
        {
          id: "b",
          name: "Foreign",
          createdAt: 1,
          updatedAt: 7,
          messageCount: 1,
          folder: "/home/me/b",
          folderMissing: false,
        },
        {
          id: "d",
          name: "Gone",
          createdAt: 1,
          updatedAt: 5,
          messageCount: 1,
          folder: "/home/me/gone",
          folderMissing: true,
        },
        {
          id: "c",
          name: "NoFolder",
          createdAt: 1,
          updatedAt: 3,
          messageCount: 0,
          folder: undefined,
          folderMissing: false,
        },
      ],
    });
    const rows = document.querySelectorAll("#sessions-manager-list .sm-row");
    expect(rows.length).toBe(4);
    // Current-folder row carries the "this folder" tag.
    expect(rows[0].textContent).toContain("this folder");
    // KNOWN but missing folder: red row with "— missing".
    expect(rows[2].textContent).toContain("missing");
    // UNKNOWN folder: neutral "folder not set", NOT red.
    const unknownFolder = rows[3].querySelector(".sm-folder") as HTMLElement;
    expect(unknownFolder.classList.contains("unset")).toBe(true);
    expect(unknownFolder.classList.contains("missing")).toBe(false);
    expect(unknownFolder.textContent).toContain("folder not set");
    // Existing folder that is NOT the open one: Open session (no picker).
    const openBtn = rows[1].querySelector("button.folder-btn") as HTMLButtonElement;
    expect(openBtn.textContent).toBe("Open session");
    expect(tipTextOf(openBtn)).toContain("switches to its folder first");
    openBtn.click();
    expect(posted.some((m: any) => m.type === "sessionsManagerOpenFolder" && m.id === "b")).toBe(true);
    // …and no second button: moving it elsewhere can wait until the session is open.
    expect(rows[1].querySelector("button.move-btn")).toBeNull();
    // THIS folder: the session opens here, with no picker and no reload…
    const hereBtn = rows[0].querySelector("button.folder-btn") as HTMLButtonElement;
    expect(hereBtn.textContent).toBe("Open session");
    expect(tipTextOf(hereBtn)).toContain("nothing reloads");
    hereBtn.click();
    expect(posted.some((m: any) => m.type === "sessionsManagerOpenFolder" && m.id === "x")).toBe(true);
    // …while the picker is still there, as a SEPARATE action: it is how the session is taken to
    // another folder (the pointer changes, the transcript stays, and it opens where it points).
    const moveBtn = rows[0].querySelector("button.move-btn") as HTMLButtonElement;
    expect(moveBtn.textContent).toBe("Open elsewhere…");
    expect(tipTextOf(moveBtn)).toContain("another folder");
    moveBtn.click();
    expect(posted.some((m: any) => m.type === "sessionsManagerChangeFolder" && m.id === "x")).toBe(true);
    // Missing / unset folder: the picker is the ONLY action — there is no session to open until
    // the pointer is repaired, and nothing to move it away from.
    for (const i of [2, 3]) {
      const btn = rows[i].querySelector("button.folder-btn") as HTMLButtonElement;
      expect(btn.textContent).toBe("Change folder & open…");
      expect(rows[i].querySelector("button.move-btn")).toBeNull();
    }
    (rows[2].querySelector("button.folder-btn") as HTMLButtonElement).click();
    expect(posted.some((m: any) => m.type === "sessionsManagerChangeFolder" && m.id === "d")).toBe(true);
    (rows[2].querySelector("button.del-btn") as HTMLButtonElement).click(); // delete
    expect(posted.some((m: any) => m.type === "deleteSession" && m.id === "d")).toBe(true);
  });

  it("matches the current folder cross-platform (Windows separators/case, POSIX case-sensitive)", async () => {
    await loadView();
    // Windows: same folder despite `\` vs `/` and case; a different folder opens.
    hostMessage({
      type: "sessionsManager",
      currentFolder: "C:\\Users\\Me\\Proj",
      sessions: [
        {
          id: "w1",
          name: "WinSame",
          createdAt: 1,
          updatedAt: 9,
          messageCount: 0,
          folder: "c:/users/me/proj/",
          folderMissing: false,
        },
        {
          id: "w2",
          name: "WinOther",
          createdAt: 1,
          updatedAt: 5,
          messageCount: 0,
          folder: "C:\\Users\\Me\\Other",
          folderMissing: false,
        },
      ],
    });
    let rows = document.querySelectorAll("#sessions-manager-list .sm-row");
    expect(rows[0].textContent).toContain("this folder");
    expect((rows[0].querySelector("button.folder-btn") as HTMLButtonElement).textContent).toBe("Open session");
    expect((rows[0].querySelector("button.move-btn") as HTMLButtonElement).textContent).toBe("Open elsewhere…");
    expect(rows[1].textContent).not.toContain("this folder");
    expect((rows[1].querySelector("button.folder-btn") as HTMLButtonElement).textContent).toBe("Open session");

    // POSIX: case matters, so a case-different path is NOT the current folder.
    hostMessage({
      type: "sessionsManager",
      currentFolder: "/home/me/proj",
      sessions: [
        {
          id: "p1",
          name: "PosixSame",
          createdAt: 1,
          updatedAt: 9,
          messageCount: 0,
          folder: "/home/me/proj/",
          folderMissing: false,
        },
        {
          id: "p2",
          name: "PosixCase",
          createdAt: 1,
          updatedAt: 5,
          messageCount: 0,
          folder: "/home/me/Proj",
          folderMissing: false,
        },
      ],
    });
    rows = document.querySelectorAll("#sessions-manager-list .sm-row");
    expect(rows[0].textContent).toContain("this folder");
    expect(rows[1].textContent).not.toContain("this folder");
  });

  it("every GEAR locks on ANY run — one axis for the family, whatever the run is doing elsewhere", async () => {
    // The family's single rule: a gear edits what OUTLIVES the turn (folders, endpoints, tool
    // servers, the compaction policy), so it closes while any run works. Written down after the
    // four gears came out answering differently one at a time.
    await loadView();
    const mcpGear = document.getElementById("mcp-configure") as HTMLButtonElement;
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    expect(mcpGear.disabled).toBe(false);

    input.value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    expect(mcpGear.disabled).toBe(true);
    expect(tipTextOf(mcpGear)).toContain("Stop every run first");

    hostMessage({ type: "status", active: false });
    expect(mcpGear.disabled).toBe(false);
    expect(tipTextOf(mcpGear)).toContain("Configure MCP servers");

    // ANOTHER session works while this one is idle: a reconnect would swap the tools under THAT run,
    // so the editor stays shut — the blanket the old version of this test called a bug.
    hostMessage({ type: "status", active: false, workingIds: ["other"] });
    expect(mcpGear.disabled).toBe(true);
  });

  it("starting a run FROM this panel locks the models gear immediately (no status message needed)", async () => {
    // The reported bug, reproduced: the optimistic send path (typing + Play) never goes through a
    // `status` message, so the lock that lived only there never ran and the gear stayed clickable.
    await loadView();
    const gear = document.getElementById("gear-btn") as HTMLButtonElement;
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    expect(gear.disabled).toBe(true);

    // The run ends (the host reports it): the gear comes back.
    hostMessage({ type: "status", active: false });
    expect(gear.disabled).toBe(false);
  });

  it("all four gears follow one axis: ANY run, and each says the reason on hover", async () => {
    // Four gears, one axis — a gear edits what OUTLIVES the turn, so all of them close on `anyBusy`:
    // the sessions door (its rows open folders, and `openSessionAt` → `openFolder` with
    // `forceReuseWindow` reloads the window and every live run with it), the providers editor (a save
    // rewrites the endpoint and key each run resolves on its next request — the host refuses it while
    // anything works), the MCP editor (a save reconnects the server and swaps its tools under every
    // run that has it in scope) and the compaction policy (per session, but read at every turn
    // boundary of a run in flight). Each tooltip names ITS reason, not a generic “busy”.
    setupDom({ workingIds: ["a"] }); // "a" is the ACTIVE session, and it is working
    await loadView();
    const GEARS = [
      // [ element, the words when it is SHUT (its own reason), the words when it is open ]
      ["sessions-gear-btn", "opening a session's folder reloads this window", "Manage all sessions (every folder)"],
      ["gear-btn", "every open run resolves this endpoint and key", "Configure providers & models"],
      ["mcp-configure", "swaps the tool list of any turn in flight", "Configure MCP servers"],
      ["compact-settings-btn", "the policy is read at every turn boundary", "Compaction policy for THIS session"],
    ] as const;
    const gears = GEARS.map(([id]) => document.getElementById(id) as HTMLButtonElement);
    const shuts = (): boolean[] => gears.map((el) => el.disabled);
    // Every gear is shut, and each one says its OWN reason — not a shared “busy”.
    expect(shuts()).toEqual([true, true, true, true]);
    GEARS.forEach(([, locked], i) => expect(tipTextOf(gears[i])).toContain(locked));

    // Nothing working: every door opens and every title goes back to neutral.
    hostMessage({ type: "status", active: false, workingIds: [] });
    expect(shuts()).toEqual([false, false, false, false]);
    GEARS.forEach(([, , open], i) => expect(tipTextOf(gears[i])).toContain(open));

    // ANOTHER session works while this one is idle: the whole family stays shut, because every one of
    // these four edits something a run in ANOTHER tab is currently resolving against.
    hostMessage({ type: "status", active: false, workingIds: ["b"] });
    expect(shuts()).toEqual([true, true, true, true]);
    GEARS.forEach(([, locked], i) => expect(tipTextOf(gears[i])).toContain(locked));

    // Row buttons in the manage form stay ENABLED regardless (only the gear locks were ever about
    // the gears — the rows are the host's business, and a modal already on screen when a run starts
    // must not fight the user).
    hostMessage({
      type: "sessionsManager",
      currentFolder: "/home/me/a",
      sessions: [
        {
          id: "a",
          name: "Local",
          createdAt: 1,
          updatedAt: 5,
          messageCount: 0,
          folder: "/home/me/a",
          folderMissing: false,
        },
      ],
    });
    const row = document.querySelector<HTMLElement>(".sm-row");
    expect(row!.querySelector<HTMLButtonElement>("button.folder-btn")!.disabled).toBe(false);
    expect(row!.querySelector<HTMLButtonElement>("button.del-btn")!.disabled).toBe(false);

    // The OPTIMISTIC half of a send: the host's `status` has not landed yet, so `workingIds` is
    // still empty — and every door must already be shut. That frame is the worst one, because a Send
    // is exactly when a reload (or a provider rewrite) costs a run.
    hostMessage({ type: "status", active: false, workingIds: [] });
    expect(shuts()).toEqual([false, false, false, false]);
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "go";
    input.dispatchEvent(new Event("input"));
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    // …and the frame is caught by `applyLocks()` inside `setStreaming`, not by the round trip: every
    // gear is already shut, with its own reason on it, before the host has said anything.
    expect(shuts()).toEqual([true, true, true, true]);
    GEARS.forEach(([, locked], i) => expect(tipTextOf(gears[i])).toContain(locked));
  });

  it("a compaction card already OPEN stays open when a run starts: the door shuts, not the dialog", async () => {
    // The lock is on the DOOR — the same choice the sessions form makes. A modal that vanishes under
    // the cursor is worse than a knob that commits (the policy is this session's own, so nothing it
    // writes can reach the run that just started somewhere else), and closing it would also throw
    // away a draft the reader is in the middle of comparing.
    await loadView();
    const gear = document.getElementById("compact-settings-btn") as HTMLButtonElement;
    const modal = document.getElementById("compact-settings-modal") as HTMLDivElement;
    gear.click();
    expect(modal.classList.contains("hidden")).toBe(false);

    hostMessage({ type: "status", active: false, workingIds: ["b"] }); // somebody else's run
    expect(gear.disabled).toBe(true); // the door is shut for the next open…
    expect(tipTextOf(gear)).toContain("the policy is read at every turn boundary");
    expect(modal.classList.contains("hidden")).toBe(false); // …the card you are reading is not

    // And Save still lands: it writes THIS session's policy, which no other run resolves against.
    const input = document.getElementById("compact-threshold-input") as HTMLInputElement;
    input.value = "65";
    (document.getElementById("compact-settings-save") as HTMLButtonElement).click();
    expect(posted).toContainEqual({ type: "setCompactionThreshold", value: 65 });
  });

  it("an empty form shows the empty hint and Close hides it", async () => {
    await loadView();
    hostMessage({ type: "sessionsManager", show: true, sessions: [] });
    const modal = document.getElementById("sessions-modal") as HTMLDivElement;
    expect(modal.classList.contains("hidden")).toBe(false);
    expect(document.querySelector("#sessions-manager-list .sm-empty")?.textContent).toContain("No sessions yet");
    (document.getElementById("sessions-close") as HTMLButtonElement).click();
    expect(modal.classList.contains("hidden")).toBe(true);
  });

  it("the host closes the form once the open is LAUNCHED — and never pops it", async () => {
    // The click that opened this list ends with a session on screen, so the list steps aside. It is
    // the HOST that says when: only it knows the open really went through, so a cancelled
    // `Open elsewhere…` picker (which posts nothing) leaves the form exactly where it is.
    await loadView();
    const modal = document.getElementById("sessions-modal") as HTMLDivElement;
    hostMessage({ type: "sessionsManager", show: true, sessions: [] });
    expect(modal.classList.contains("hidden")).toBe(false);
    hostMessage({ type: "sessionsManagerClose" });
    expect(modal.classList.contains("hidden")).toBe(true);
    // A close is not an open: away from the form it is silent, because the home list opens sessions
    // through the same host path and has no form to close.
    hostMessage({ type: "sessionsManagerClose" });
    expect(modal.classList.contains("hidden")).toBe(true);
  });

  it("a silent sessionsManager refresh never opens the form — only show:true does", async () => {
    await loadView();
    const modal = document.getElementById("sessions-modal") as HTMLDivElement;
    const data = {
      type: "sessionsManager",
      currentFolder: "/home/me/a",
      sessions: [
        {
          id: "x",
          name: "Local",
          createdAt: 1,
          updatedAt: 5,
          messageCount: 0,
          folder: "/home/me/a",
          folderMissing: false,
        },
      ],
    };
    // Silent refresh (open/close/delete paths): rows are rendered, modal stays closed.
    hostMessage(data);
    expect(modal.classList.contains("hidden")).toBe(true);
    expect(document.querySelectorAll(".sm-row").length).toBe(1);
    // Gear click path (show:true): the modal opens with the fresh data.
    hostMessage({ ...data, show: true });
    expect(modal.classList.contains("hidden")).toBe(false);
    expect(document.querySelectorAll(".sm-row").length).toBe(1);
  });
});
