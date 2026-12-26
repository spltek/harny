// ── The page's own buttons: what each one posts, toggles or delegates ──
//
// Nine elements, one listener each, and not one of them is a rule of its own: Stop posts abort, the
// stack toggle flips a class and remembers it, "Collapse all"/Focus/Follow must never bubble up to
// that toggle, a click inside the transcript or the pending list re-reads what is open, and the
// window regaining focus re-reads the skills (an install/removal must show up without a reload).
// They sit together because the ORDER of a click's journey — the row first, the strip after — is
// the same contract in all of them.

import type { Follow } from "./follow";

/** The three things a button here tells the host, and nothing else. */
export type PageWiringMessage = { type: "abort" } | { type: "getSkills" } | { type: "newSession" };

export interface PageWiringDeps {
  /** The elements whose own listeners this module owns. */
  els: {
    abortBtn: HTMLButtonElement;
    /** The strip's own header, which is what toggles the stack. */
    ctlToggle: HTMLElement;
    collapseAllBtn: HTMLButtonElement;
    focusModeBtn: HTMLButtonElement;
    followPill: HTMLButtonElement;
    newSessionBtn: HTMLButtonElement;
    sessionHead: HTMLElement;
    messages: HTMLElement;
    pendingArea: HTMLElement;
  };
  /** What the page remembers across reloads, and what it tells the host. */
  host: { state(): object | undefined; save(state: object): void; post(message: PageWiringMessage): void };
  /** The control stack: the class the body carries, which is the state the toggle flips. */
  stack: { body: HTMLElement };
  /** What "Collapse all" does, and the row that reads what is open. */
  transcript: { collapseAll(): void; updateActions(): void };
  /** Focus is a MODE: the pill flips it and the mode itself stays in `focus.ts`. */
  focus: { armed(): boolean; set(on: boolean): void };
  /** The Follow's pill IS the switch, in both directions. */
  follow: Pick<Follow, "following" | "setFollow" | "pinToBottom">;
  /** The sessions list and the one rule the head applies to it. */
  sessions: { list: HTMLElement; setExpanded(on: boolean): void };
}

export interface PageWiring {
  /** Register the listeners. */
  install(win: Window): void;
}

export function createPageWiring(deps: PageWiringDeps): PageWiring {
  const { els, host, stack, transcript, focus, follow, sessions } = deps;

  function install(win: Window): void {
    els.abortBtn.addEventListener("click", () => host.post({ type: "abort" }));
    // Collapse/expand the control stack (model, window, sampling, metrics).
    els.ctlToggle.addEventListener("click", () => {
      const collapsed = stack.body.classList.toggle("controls-collapsed");
      els.ctlToggle.setAttribute("aria-expanded", String(!collapsed));
      const prev = host.state();
      host.save({ ...(prev ?? {}), controlsCollapsed: collapsed });
      // Re-read the installed skills when the stack is shown (fresh after an install).
      if (!collapsed) host.post({ type: "getSkills" });
    });
    // "Collapse all": closes every expanded section at once. The WHOLE strip
    // toggles the control stack, so this click must never bubble up to it.
    els.collapseAllBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      // The bottom is re-asserted INSIDE, once for the whole batch, when the reader was following.
      transcript.collapseAll();
      transcript.updateActions();
    });
    // "Focus": a MODE, not an action — it arms and stays armed, so the whole strip must not toggle
    // the control stack here either. The mode itself (what it opens, what it lets go of) is in
    // `focus.ts`; this only flips the flag and repaints the pill.
    els.focusModeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      focus.set(!focus.armed());
    });
    // The "Follow" pill IS the switch, in BOTH directions — the only thing a reader can use to take
    // the Follow back, and the only thing that gives it up. Turning it ON also takes the end, so "on"
    // can never mean "following from somewhere up the transcript"; turning it OFF moves nothing at
    // all — the reader stays exactly where they were, which is what "parked" means.
    els.followPill.addEventListener("click", (e) => {
      e.stopPropagation();
      follow.setFollow(!follow.following());
      follow.pinToBottom();
    });
    // Any click inside the transcript can change what is expanded: the section
    // headers toggle themselves and their event bubbles here AFTER their own
    // handler ran, so one delegated listener keeps the tab in sync instead of
    // patching all three toggle handlers.
    els.messages.addEventListener("click", transcript.updateActions);
    // Same deal for the pending list: a fold there changes what "Collapse all" would close.
    els.pendingArea.addEventListener("click", transcript.updateActions);
    // The skills list can change at any time (npx skills add/remove): re-read it
    // whenever the panel regains focus, so a removal/install shows up without a
    // manual reload.
    win.addEventListener("focus", () => host.post({ type: "getSkills" }));
    els.newSessionBtn.addEventListener("click", () => host.post({ type: "newSession" }));

    els.sessionHead.addEventListener("click", () => {
      // Collapsed -> expand.
      sessions.setExpanded(sessions.list.classList.contains("hidden"));
    });
  }

  return { install };
}
