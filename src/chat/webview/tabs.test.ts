// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createTabs, type Tabs } from "./tabs";
import { KEY_ATTR, ARGS_ATTR } from "./tips";
import { createSessionClock, type SessionClock } from "./session-clock";
import type { SessionInfo } from "./state";

/**
 * The tab strip on its own: the tabs it draws, the two gestures a tab answers to (switch on the
 * body, close on the ×), the lock a working session holds over its own ×, the wheel that scrolls
 * the strip sideways, and the drag that reorders it.
 *
 * The rules worth pinning, because each of them is a mistake the strip once made: the tab of the
 * session ALREADY on screen must not ask to be switched to, a WORKING session's × must post
 * nothing, a drag must not ALSO count as a click on the tab it started on, and a drop where the
 * tab already was must not cost the host a message.
 */

let strip: HTMLDivElement;
let post: ReturnType<typeof vi.fn<(message: unknown) => void>>;
let veil: ReturnType<typeof vi.fn<(name?: string) => void>>;
let ui: Tabs;

let clock: SessionClock;

const session = (id: string, extra: Partial<SessionInfo> = {}): SessionInfo =>
  ({
    id,
    name: id.toUpperCase(),
    createdAt: 0,
    updatedAt: 0,
    messageCount: 3,
    folder: "/here",
    ...extra,
  }) as SessionInfo;

const tabs = (): HTMLDivElement[] => [...strip.querySelectorAll<HTMLDivElement>(".tab")];
const tabOf = (id: string): HTMLDivElement => tabs().find((t) => t.dataset.id === id)!;
const order = (): (string | undefined)[] => tabs().map((t) => t.dataset.id);
const closeOf = (id: string): HTMLElement => tabOf(id).querySelector<HTMLElement>(".close")!;

beforeEach(() => {
  document.body.innerHTML = '<div id="tabs"></div>';
  strip = document.getElementById("tabs") as HTMLDivElement;
  post = vi.fn<(message: unknown) => void>();
  veil = vi.fn<(name?: string) => void>();
  clock = createSessionClock({ sessions: [], openIds: [], messages: [], config: {} as never });
  ui = createTabs(
    { strip },
    {
      post,
      clock,
      veil,
    },
  );
});

afterEach(() => {
  vi.useRealTimers();
});

describe("drawing the strip", () => {
  it("draws one tab per open session, in the order it is given, with the active one marked", () => {
    clock.adoptTabs(["a", "b", "c"]);
    clock.adoptActive("b");
    clock.adoptList([session("a"), session("b"), session("c")]);
    ui.render(clock.sessions());

    expect(order()).toEqual(["a", "b", "c"]);
    expect(tabs().map((t) => t.classList.contains("active"))).toEqual([false, true, false]);
    expect(tabs().map((t) => t.textContent)).toEqual(["A", "B", "C"]);
  });

  it("names an open id the host has not listed yet, rather than drawing an empty tab", () => {
    clock.adoptTabs(["ghost"]);
    clock.adoptList([]);
    ui.render(clock.sessions());

    expect(order()).toEqual(["ghost"]);
    expect(tabOf("ghost").textContent).toBe("Session");
  });

  it("says on the TAB when the folder is gone: the label cannot explain why tools will fail", () => {
    clock.adoptTabs(["a", "b"]);
    clock.adoptList([session("a"), session("b", { folderMissing: true })]);
    ui.render(clock.sessions());

    expect(tabOf("b").classList.contains("missing")).toBe(true);
    expect(tabOf("b").getAttribute(KEY_ATTR)).toBe("tabs.folderGone");
    expect(tabOf("a").classList.contains("missing")).toBe(false);
  });

  it("scrolls the ACTIVE tab into view when it changes, and not on every re-render", () => {
    const scrolled: string[] = [];
    const spy = vi.fn(function (this: HTMLElement) {
      scrolled.push(this.dataset.id ?? "");
    });
    HTMLElement.prototype.scrollIntoView = spy;

    clock.adoptTabs(["a", "b"]);
    clock.adoptActive("a");
    clock.adoptList([session("a"), session("b")]);
    ui.render(clock.sessions());
    expect(scrolled).toEqual(["a"]);

    // Same active tab, new render: the strip must not be yanked again.
    ui.render(clock.sessions());
    expect(scrolled).toEqual(["a"]);

    clock.adoptActive("b");
    ui.render(clock.sessions());
    expect(scrolled).toEqual(["a", "b"]);
    spy.mockRestore();
  });
});

describe("the gestures a tab answers to", () => {
  it("asks the host to switch and raises the veil at once, naming the session", () => {
    clock.adoptTabs(["a", "b"]);
    clock.adoptActive("a");
    clock.adoptList([session("a"), session("b")]);
    ui.render(clock.sessions());

    tabOf("b").dispatchEvent(new MouseEvent("click", { bubbles: true }));

    expect(post).toHaveBeenCalledWith({ type: "switchTab", id: "b" });
    expect(veil).toHaveBeenCalledWith("B");
  });

  it("does nothing for the tab already on screen", () => {
    clock.adoptTabs(["a"]);
    clock.adoptActive("a");
    clock.adoptList([session("a")]);
    ui.render(clock.sessions());

    tabOf("a").dispatchEvent(new MouseEvent("click", { bubbles: true }));

    expect(post).not.toHaveBeenCalled();
    expect(veil).not.toHaveBeenCalled();
  });

  it("closes a tab on the ×, without the × counting as a switch", () => {
    clock.adoptTabs(["a", "b"]);
    clock.adoptActive("a");
    clock.adoptList([session("a"), session("b")]);
    ui.render(clock.sessions());

    closeOf("b").dispatchEvent(new MouseEvent("click", { bubbles: true }));

    expect(post).toHaveBeenCalledWith({ type: "closeTab", id: "b" });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("refuses to close a WORKING session's tab, and says so on the ×", () => {
    clock.adoptTabs(["a"]);
    clock.adoptBusy(["a"]);
    clock.adoptList([session("a")]);
    ui.render(clock.sessions());

    closeOf("a").dispatchEvent(new MouseEvent("click", { bubbles: true }));

    expect(post).not.toHaveBeenCalled();
    expect(tabOf("a").classList.contains("is-working")).toBe(true);
    expect(closeOf("a").classList.contains("disabled")).toBe(true);
    expect(closeOf("a").getAttribute(KEY_ATTR)).toBe("tabs.locked.close");
  });

  it("reads the working set at gesture time: a turn that starts after the render still locks", () => {
    clock.adoptTabs(["a"]);
    clock.adoptList([session("a")]);
    ui.render(clock.sessions());
    expect(closeOf("a").getAttribute(KEY_ATTR)).toBe("tabs.close");

    clock.adoptBusy(["a"]);
    closeOf("a").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(post).not.toHaveBeenCalled();

    ui.applyLocks();
    expect(closeOf("a").classList.contains("disabled")).toBe(true);
  });

  it("paints the lock in place, so a status message does not rebuild the strip", () => {
    clock.adoptTabs(["a", "b"]);
    clock.adoptList([session("a"), session("b")]);
    ui.render(clock.sessions());
    const before = tabOf("a");

    clock.adoptBusy(["b"]);
    ui.applyLocks();

    expect(tabOf("a")).toBe(before);
    expect(tabOf("a").classList.contains("is-working")).toBe(false);
    expect(tabOf("b").classList.contains("is-working")).toBe(true);
    expect(closeOf("a").getAttribute(ARGS_ATTR)).toBeNull();
  });
});

describe("the wheel", () => {
  it("scrolls the strip sideways on a vertical wheel, and only then claims the event", () => {
    clock.adoptTabs(["a", "b"]);
    clock.adoptList([session("a"), session("b")]);
    ui.render(clock.sessions());
    Object.defineProperty(strip, "scrollLeft", { value: 0, writable: true, configurable: true });

    const vertical = new WheelEvent("wheel", { deltaY: 40, deltaX: 0, cancelable: true });
    strip.dispatchEvent(vertical);
    expect(strip.scrollLeft).toBe(40);
    expect(vertical.defaultPrevented).toBe(true);

    // A horizontal trackpad delta is the native overflow scroll's business.
    const horizontal = new WheelEvent("wheel", { deltaY: 0, deltaX: 40, cancelable: true });
    strip.dispatchEvent(horizontal);
    expect(strip.scrollLeft).toBe(40);
    expect(horizontal.defaultPrevented).toBe(false);

    // Nothing to scroll: the event is not claimed either. (A getter that never moves is
    // how jsdom says "this strip does not overflow".)
    let scroll = 0;
    Object.defineProperty(strip, "scrollLeft", {
      configurable: true,
      get: () => scroll,
      set: () => {},
    });
    const stuck = new WheelEvent("wheel", { deltaY: 40, deltaX: 0, cancelable: true });
    strip.dispatchEvent(stuck);
    expect(scroll).toBe(0);
    expect(stuck.defaultPrevented).toBe(false);
  });
});

describe("dragging a tab", () => {
  const pointerDown = (id: string, x = 10) =>
    tabOf(id).dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: x }));

  /** Give the tabs of the strip a real row of boxes (jsdom has no layout: everything measures 0). */
  const layout = (lefts: number[], width = 50): void => {
    tabs().forEach((tab, i) => {
      tab.getBoundingClientRect = () =>
        ({ left: lefts[i], right: lefts[i] + width, width, top: 0, bottom: 20, height: 20 }) as DOMRect;
    });
  };

  it("lifts the tab into a ghost and leaves a slot that hops to where it will land", () => {
    clock.adoptTabs(["a", "b", "c"]);
    clock.adoptList([session("a"), session("b"), session("c")]);
    ui.render(clock.sessions());
    const box = () =>
      [...strip.children].map((el) =>
        el.classList.contains("tab-placeholder") ? "SLOT" : (el as HTMLElement).dataset.id,
      );

    pointerDown("a");
    // Below the threshold: nothing has been lifted yet.
    window.dispatchEvent(new MouseEvent("pointermove", { clientX: 11 }));
    expect(tabOf("a").classList.contains("dragging")).toBe(false);
    expect(box()).toEqual(["a", "b", "c"]);

    // Past the threshold: the tab is out of the flow and the slot takes its place.
    window.dispatchEvent(new MouseEvent("pointermove", { clientX: 120 }));
    expect(tabOf("a").classList.contains("dragging")).toBe(true);
    expect(strip.classList.contains("reordering")).toBe(true);

    window.dispatchEvent(new MouseEvent("pointerup"));
    expect(strip.querySelector(".tab-placeholder")).toBeNull();
    expect(tabOf("a").classList.contains("dragging")).toBe(false);
    expect(strip.classList.contains("reordering")).toBe(false);
    expect(tabOf("a").style.left).toBe("");
  });

  it("commits the new order and tells the host", () => {
    clock.adoptTabs(["a", "b"]);
    clock.adoptList([session("a"), session("b")]);
    ui.render(clock.sessions());

    pointerDown("a");
    window.dispatchEvent(new MouseEvent("pointermove", { clientX: 120 }));
    window.dispatchEvent(new MouseEvent("pointerup"));

    expect(order()).toEqual(["b", "a"]);
    // …and the order the strip just committed IS the clock's until the host answers.
    expect(clock.openIds()).toEqual(["b", "a"]);
    expect(post).toHaveBeenCalledWith({ type: "reorderTabs", ids: ["b", "a"] });
  });

  it("posts nothing when the tab lands where it already was", () => {
    clock.adoptTabs(["a", "b"]);
    clock.adoptList([session("a"), session("b")]);
    ui.render(clock.sessions());
    // jsdom has no layout: two tabs of 50px side by side are the strip a drop is judged against.
    layout([0, 50]);

    pointerDown("a", 10);
    // A pointer still over the first half of the strip: the slot stays where `a` was.
    window.dispatchEvent(new MouseEvent("pointermove", { clientX: 20 }));
    window.dispatchEvent(new MouseEvent("pointerup"));

    expect(order()).toEqual(["a", "b"]);
    expect(post).not.toHaveBeenCalled();
    expect(clock.openIds()).toEqual(["a", "b"]);
  });

  it("cancelling snaps the strip back to the host's order and posts nothing", () => {
    clock.adoptTabs(["a", "b"]);
    clock.adoptList([session("a"), session("b")]);
    ui.render(clock.sessions());

    pointerDown("a");
    window.dispatchEvent(new MouseEvent("pointermove", { clientX: 120 }));
    window.dispatchEvent(new MouseEvent("pointercancel"));

    expect(strip.querySelector(".tab-placeholder")).toBeNull();
    expect(order()).toEqual(["a", "b"]);
    expect(post).not.toHaveBeenCalled();
  });

  it("a drag does not also switch session on the click it leaves behind", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    clock.adoptTabs(["a", "b"]);
    clock.adoptActive("a");
    clock.adoptList([session("a"), session("b")]);
    ui.render(clock.sessions());

    pointerDown("b");
    window.dispatchEvent(new MouseEvent("pointermove", { clientX: 200 }));
    window.dispatchEvent(new MouseEvent("pointerup"));
    // The trailing click lands inside the grace window.
    tabOf("b").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(post.mock.calls.some(([m]) => (m as { type: string }).type === "switchTab")).toBe(false);

    // …and a real click after it switches as usual.
    vi.advanceTimersByTime(500);
    tabOf("b").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(post).toHaveBeenCalledWith({ type: "switchTab", id: "b" });
  });

  it("gives up on a drag whose tab was rebuilt out from under it", () => {
    clock.adoptTabs(["a", "b"]);
    clock.adoptList([session("a"), session("b")]);
    ui.render(clock.sessions());
    pointerDown("a");
    window.dispatchEvent(new MouseEvent("pointermove", { clientX: 120 }));

    // A refresh replaced the strip: the tab in flight is gone from the document.
    strip.innerHTML = "";
    expect(() => window.dispatchEvent(new MouseEvent("pointermove", { clientX: 160 }))).not.toThrow();
    expect(strip.classList.contains("reordering")).toBe(false);

    // The pointerup that follows must not post an order read from a strip that no longer holds it.
    window.dispatchEvent(new MouseEvent("pointerup"));
    expect(post).not.toHaveBeenCalled();
  });

  it("ignores a pointerdown that is not a drag handle: the × and anything outside a tab", () => {
    clock.adoptTabs(["a"]);
    clock.adoptList([session("a")]);
    ui.render(clock.sessions());

    closeOf("a").dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 10 }));
    window.dispatchEvent(new MouseEvent("pointermove", { clientX: 120 }));
    expect(tabOf("a").classList.contains("dragging")).toBe(false);

    strip.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 2, clientX: 10 }));
    window.dispatchEvent(new MouseEvent("pointermove", { clientX: 120 }));
    expect(tabOf("a").classList.contains("dragging")).toBe(false);

    strip.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 10 }));
    window.dispatchEvent(new MouseEvent("pointermove", { clientX: 120 }));
    expect(tabOf("a").classList.contains("dragging")).toBe(false);
  });

  it("scrolls the strip while the pointer is held near one of its edges", () => {
    clock.adoptTabs(["a", "b"]);
    clock.adoptList([session("a"), session("b")]);
    ui.render(clock.sessions());
    Object.defineProperty(strip, "scrollLeft", { value: 100, writable: true });
    strip.getBoundingClientRect = () =>
      ({ left: 0, right: 200, width: 200, top: 0, bottom: 20, height: 20 }) as DOMRect;
    // Every tab starts at 0, so the pointer to the right is "after them all".
    pointerDown("a", 10);
    window.dispatchEvent(new MouseEvent("pointermove", { clientX: 195 }));
    expect(strip.scrollLeft).toBe(110);

    window.dispatchEvent(new MouseEvent("pointermove", { clientX: 5 }));
    expect(strip.scrollLeft).toBe(100);
  });
});
