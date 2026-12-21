/**
 * THE TAB STRIP — the tabs of the sessions you have open, and everything the strip does to itself.
 *
 * Four things, one module, because they are one surface: drawing the tabs (the active one, the ×
 * a working session will not let go of, the folder that is gone), the wheel that scrolls the strip
 * SIDEWAYS, the drag that reorders it, and the lock `applyLocks` paints on a working session's ×.
 *
 * What this module owns is only what the host never sees: the last tab scrolled into view, the
 * drag in flight (the ghost, the slot, the grab point) and the grace window a drag leaves behind so
 * the trailing click does not switch session. The ORDER is the host's until a drag commits a new
 * one, and everything the tabs READ — the session on screen, the open tabs, the working sessions,
 * the sessions themselves — is asked to the panel through `deps`, because all of it moves without
 * the strip being touched (a turn starts, a session is renamed, a switch lands).
 */
import { icon } from "../icons";
import { setTip } from "./tips";
import type { SessionInfo } from "./state";

/** Window after a drag in which the trailing click must NOT switch tab. */
const DRAG_CLICK_GRACE_MS = 300;
const DRAG_THRESHOLD_PX = 4;
/** How close to the strip's edge the pointer must be for the strip to scroll itself. */
const DRAG_EDGE_PX = 24;
/** Pixels scrolled per move event while the pointer sits in the edge zone. */
const DRAG_EDGE_STEP_PX = 10;

export interface TabsElements {
  /** The strip itself (`#tabs`). */
  strip: HTMLElement;
}

export interface TabsDeps {
  /** The panel's single way out (a `vscode.postMessage`). */
  post(message: unknown): void;
  /** The session ON SCREEN: its tab is marked `active` and clicking it reloads nothing. */
  activeId(): string | undefined;
  /** The open tabs, in the order the strip must draw them. */
  openIds(): string[];
  /** The order a COMMITTED drag leaves behind: the strip is the truth until the host answers. */
  setOpenIds(ids: string[]): void;
  /** Sessions with a turn in flight: their × is inert, and their tab says so. */
  workingIds(): ReadonlySet<string>;
  /** The sessions on screen: a cancelled drag redraws the order the host still believes in. */
  sessions(): SessionInfo[];
  /** Say that a session is opening, before the host answers (see `showSwitchVeil`). */
  veil(name?: string): void;
}

export interface Tabs {
  render(sessions: SessionInfo[]): void;
  /** Disable the × of every WORKING session's tab (switching stays allowed). */
  applyLocks(): void;
}

export function createTabs(els: TabsElements, deps: TabsDeps): Tabs {
  const { strip } = els;
  /** Last active tab scrolled into view (avoid yanking the strip on every render). */
  let lastActiveTabId: string | undefined;
  /** The tab being dragged, floating out of the flow (undefined = no drag). */
  let dragTab: HTMLElement | undefined;
  /** The slot showing where the dragged tab will land. */
  let dragPlaceholder: HTMLElement | undefined;
  /** Where the pointer went down: the threshold is what separates a click from a drag. */
  let dragStartX = 0;
  /** Pointer position inside the tab at grab time, so the ghost does not jump on lift. */
  let dragOffsetX = 0;
  let dragOffsetY = 0;
  /** True once the pointer travelled past the threshold. */
  let dragMoved = false;
  /** When the last drag ended (see DRAG_CLICK_GRACE_MS). */
  let dragEndedAt = 0;

  function render(sessions: SessionInfo[]): void {
    const activeId = deps.activeId();
    strip.innerHTML = "";
    const byId = new Map(sessions.map((s) => [s.id, s]));
    for (const id of deps.openIds()) {
      const s = byId.get(id);
      const tab = document.createElement("div");
      tab.className = "tab" + (id === activeId ? " active" : "");
      tab.dataset.id = id;
      // A tab whose folder is gone: the transcript still opens (`switchTab` needs no root),
      // but the agent has nowhere to work — say it on the TAB, not only after a failed tool.
      if (s?.folderMissing) {
        tab.classList.add("missing");
        // The tab's own label already names the session: the card explains the one thing the label
        // cannot — why opening it leaves the agent with nowhere to work.
        setTip(tab, "tabs.folderGone");
      }
      const label = document.createElement("span");
      label.textContent = s?.name || "Session";
      const close = document.createElement("span");
      close.className = "close";
      close.innerHTML = icon("close", 11);
      close.addEventListener("click", (e) => {
        e.stopPropagation();
        // A WORKING session's tab cannot be closed: stop it first.
        if (deps.workingIds().has(id)) return;
        deps.post({ type: "closeTab", id });
      });
      tab.appendChild(label);
      tab.appendChild(close);
      strip.appendChild(tab);
      tab.addEventListener("click", () => {
        // A drag that just ended still fires a CLICK on the tab it started on: the
        // tab was being moved, so it must not also switch session.
        if (Date.now() - dragEndedAt < DRAG_CLICK_GRACE_MS) return;
        if (id === deps.activeId()) return;
        // Veil AT ONCE: the host cannot post the new state until it has rebuilt the
        // config, and a switch that looks like a lost click is worse than a spinner.
        deps.veil(s?.name);
        deps.post({ type: "switchTab", id });
      });
    }
    applyLocks();
    // Keep the ACTIVE tab visible when it CHANGES (the strip may be scrolled).
    if (activeId !== lastActiveTabId) {
      lastActiveTabId = activeId;
      strip.querySelector<HTMLElement>(".tab.active")?.scrollIntoView?.({ inline: "nearest", block: "nearest" });
    }
  }

  // The tab strip has no vertical content: a vertical wheel scrolls it SIDEWAYS,
  // so many (non-shrinking) tabs stay reachable. Horizontal trackpad deltas are
  // left to the native overflow scroll.
  strip.addEventListener(
    "wheel",
    (e) => {
      if (e.deltaY === 0 || e.deltaX !== 0) return;
      const before = strip.scrollLeft;
      strip.scrollLeft += e.deltaY;
      if (strip.scrollLeft !== before) e.preventDefault();
    },
    { passive: false },
  );

  // ── Dragging a tab to reorder the strip ──
  // POINTER EVENTS, not HTML5 drag & drop: installDragAndDrop() claims dragenter /
  // dragover / drop on the WINDOW to attach dropped FILES, so a native tab drag would
  // be read as a file drop (empty dataTransfer, the "drag-over" glow, a pointless
  // attach attempt). Pointer events stay inside the strip and give the visuals for free.
  //
  // TWO visuals, because "what am I dragging?" and "where will it land?" are two
  // different questions:
  //  · the GHOST — the dragged tab ITSELF is lifted out of the flow (position: fixed;
  //    the same node, so its name and listeners travel with it) and follows the
  //    pointer, tilted and shadowed, so it reads as held in the hand;
  //  · the SLOT — a dashed placeholder of exactly the tab's width stays IN the strip
  //    and hops between the other tabs as the pointer crosses their midpoints, so the
  //    landing position is visible BEFORE releasing, and the tab lands exactly there.
  // Nothing is re-rendered mid-drag (a re-render would destroy the nodes the gesture
  // lives on): only the slot moves.

  strip.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest(".close")) return; // the × is not a drag handle
    const tab = target?.closest<HTMLElement>(".tab");
    if (!tab) return;
    dragTab = tab;
    dragStartX = e.clientX;
    dragMoved = false;
    // Keep receiving move/up even if the pointer leaves the panel: without the capture
    // a drag that ends outside the bar would leave the strip mid-reorder, with no
    // pointerup to commit it. jsdom has no capture — hence the optional call.
    tab.setPointerCapture?.(e.pointerId);
  });

  /** Lift the dragged tab into a floating ghost and open the slot it leaves behind. */
  function startTabGhost(tab: HTMLElement, pointerX: number, pointerY: number): void {
    const r = tab.getBoundingClientRect();
    // The EXACT grab point: the ghost must not jump under the cursor when it lifts.
    dragOffsetX = pointerX - r.left;
    dragOffsetY = pointerY - r.top;
    const slot = document.createElement("div");
    slot.className = "tab-placeholder";
    // The SAME box as the tab it replaces: the strip's layout must not jump either.
    slot.style.width = r.width + "px";
    slot.style.height = r.height + "px";
    strip.insertBefore(slot, tab);
    dragPlaceholder = slot;
    tab.classList.add("dragging");
    tab.style.width = r.width + "px";
    tab.style.height = r.height + "px";
    tab.style.left = r.left + "px";
    tab.style.top = r.top + "px";
    strip.classList.add("reordering");
  }

  /** Move the slot to the index the pointer is over: before the first tab whose
   * midpoint lies to its right, else at the end. The ghost and the slot are skipped —
   * they are the gesture, not targets. */
  function moveTabSlot(ghost: HTMLElement, pointerX: number): void {
    const slot = dragPlaceholder;
    if (!slot?.isConnected) return;
    const tabs = [...strip.querySelectorAll<HTMLElement>(".tab")].filter((t) => t !== ghost);
    const before = tabs.find((t) => {
      const r = t.getBoundingClientRect();
      return pointerX < r.left + r.width / 2;
    });
    if (before) {
      if (slot.nextElementSibling !== before) strip.insertBefore(slot, before);
    } else if (strip.lastElementChild !== slot) {
      strip.appendChild(slot);
    }
  }

  /** Scroll the strip while the pointer is held near one of its edges: a long row of
   * tabs must stay reachable WITHOUT dropping the tab first. */
  function autoScrollStrip(pointerX: number): void {
    const r = strip.getBoundingClientRect();
    if (!r.width) return; // no layout yet (or nothing to scroll)
    if (pointerX < r.left + DRAG_EDGE_PX) strip.scrollLeft -= DRAG_EDGE_STEP_PX;
    else if (pointerX > r.right - DRAG_EDGE_PX) strip.scrollLeft += DRAG_EDGE_STEP_PX;
  }

  window.addEventListener("pointermove", (e) => {
    const tab = dragTab;
    // A rebuild (switchView / refresh) replaced the nodes: that drag is over. Bailing
    // out here is what keeps a stale reference from moving a node nobody can see.
    if (!tab?.isConnected) {
      dragTab = undefined;
      dragPlaceholder = undefined; // it went with the rebuild
      strip.classList.remove("reordering");
      return;
    }
    if (!dragMoved) {
      if (Math.abs(e.clientX - dragStartX) < DRAG_THRESHOLD_PX) return;
      dragMoved = true;
      startTabGhost(tab, e.clientX, e.clientY);
    }
    e.preventDefault();
    // The GHOST follows the pointer…
    tab.style.left = e.clientX - dragOffsetX + "px";
    tab.style.top = e.clientY - dragOffsetY + "px";
    // …and the SLOT says where it will land.
    moveTabSlot(tab, e.clientX);
    autoScrollStrip(e.clientX);
  });

  /** Drop the ghost: put the tab where the slot is, or snap back when cancelled. */
  function endTabDrag(commit: boolean): void {
    const tab = dragTab;
    const slot = dragPlaceholder;
    const moved = dragMoved;
    dragTab = undefined;
    dragPlaceholder = undefined;
    dragMoved = false;
    strip.classList.remove("reordering");
    if (!tab) return;
    tab.classList.remove("dragging");
    // Back into the flow BEFORE it is re-inserted, or it would keep its floating box.
    tab.style.left = "";
    tab.style.top = "";
    tab.style.width = "";
    tab.style.height = "";
    // The tab LANDS exactly where the slot was drawn: the preview cannot lie.
    if (slot?.isConnected) {
      if (tab.isConnected) slot.parentNode?.replaceChild(tab, slot);
      else slot.remove();
    }
    if (!moved) return; // a plain click: nothing to reorder
    dragEndedAt = Date.now();
    if (!commit || !tab.isConnected) {
      // Cancelled: the strip goes back to the order the host still believes in.
      if (tab.isConnected) render(deps.sessions());
      return;
    }
    const ids = [...strip.querySelectorAll<HTMLElement>(".tab")].map((t) => t.dataset.id ?? "").filter(Boolean);
    const openIds = deps.openIds();
    // Only a REAL change travels: dropping a tab where it already was must not
    // cost the host a message.
    if (ids.length !== openIds.length || ids.some((id, i) => id !== openIds[i])) {
      deps.setOpenIds(ids); // the strip IS the order until the host sends the next state
      deps.post({ type: "reorderTabs", ids });
    }
  }

  window.addEventListener("pointerup", () => endTabDrag(true));
  window.addEventListener("pointercancel", () => endTabDrag(false));

  /** Disable the × of every WORKING session's tab (switching stays allowed). */
  function applyLocks(): void {
    const workingIds = deps.workingIds();
    for (const tab of strip.querySelectorAll<HTMLElement>(".tab")) {
      const w = workingIds.has(tab.dataset.id ?? "");
      tab.classList.toggle("is-working", w);
      const close = tab.querySelector<HTMLElement>(".close");
      if (close) {
        close.classList.toggle("disabled", w);
        setTip(close, w ? "tabs.locked.close" : "tabs.close");
      }
    }
  }

  return { render, applyLocks };
}
