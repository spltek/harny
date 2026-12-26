// ── The boot: the initial render, and the hello the host waits for ──
//
// The order here is the whole point of the file. The control stack comes back COLLAPSED unless the
// page remembered otherwise; the drafts that survived the reload are loaded BEFORE the paint and
// the parked one is restored AFTER it; Focus is seeded BEFORE the first transcript render (so the
// first live section of a run that resumes with the panel reopening opens as it would have without
// the reload); the HOST stays authoritative for mode + Parallel (the panel reflects `init.config`
// and must never reset them); and the very last thing is the `ready` hello — a `postMessage` sent
// before it is DROPPED, not queued (see ChatViewProvider.onMessage, case "ready").

import type { Compositions } from "./composition";
import type { Focus } from "./focus";
import type { LiveTurn } from "./live-turn";
import type { PageGestures } from "./page-gestures";
import type { PendingSection } from "./pending-section";
import type { SessionShow } from "./session-show";
import type { InitState } from "./state";

/** The two things the boot tells the host. */
type BootMessage = { type: "getConfig" } | { type: "ready" };

export interface BootDeps {
  /** The page itself: the class the stack collapses on, the strip that announces it, the tips. */
  page: { body: HTMLElement; toggle: HTMLElement; installTips(): void };
  /** What the page remembered across the reload, and what the host must be told. */
  host: { state(): { controlsCollapsed?: boolean } | undefined; post(message: BootMessage): void };
  /** The drafts that survived: loaded before the paint, the parked one restored after it. */
  compositions: Pick<Compositions, "load" | "restore">;
  /** Focus is a MODE per session, and what it is armed for is the session on screen. */
  focus: Pick<Focus, "seedLegacy" | "applyFor">;
  /** The session on screen and everything showing it owns. */
  session: {
    activeId(): string | undefined;
    show: Pick<SessionShow, "applyView" | "replayLive">;
    turn: Pick<LiveTurn, "ensureCompaction">;
    pending: Pick<PendingSection, "render">;
    setStreaming(on: boolean): void;
  };
  /** The page's own gestures: the interactive-help switch and the veil. */
  gestures: Pick<PageGestures, "applyHelp" | "showVeil">;
  /** Where the caret lands, once there is a session to land in. */
  focusPrompt(): void;
  init: InitState;
}

export function boot(deps: BootDeps): void {
  const { page, host, compositions, focus, session, gestures, init } = deps;

  // A previously chosen stack state wins; collapsed is the default.
  const collapsedDefault = host.state()?.controlsCollapsed ?? true;
  compositions.load();
  page.body.classList.toggle("controls-collapsed", collapsedDefault);
  page.toggle.setAttribute("aria-expanded", String(!collapsedDefault));
  focus.seedLegacy(session.activeId());
  focus.applyFor(session.activeId());
  session.show.applyView({
    sessions: init.sessions || [],
    openIds: init.openIds || [],
    activeId: init.activeId,
    messages: init.messages || [],
    config: init.config || {},
    workingIds: init.workingIds || [],
  });
  session.show.replayLive(init);
  if (init.compacting) session.turn.ensureCompaction();
  // The initial render did not switch session (prev === active), so the parked draft of the session
  // we are opening is restored HERE.
  compositions.restore(session.activeId());
  session.setStreaming(!!init.streaming);
  session.pending.render(init.pending || []);
  if (session.activeId()) host.post({ type: "getConfig" });
  // Opening the panel on a session lands the caret in the prompt.
  if (session.activeId()) deps.focusPrompt();

  // One delegated listener serves every control's hover explanation; the text comes from the
  // catalog under src/i18n/.
  page.installTips();
  // Interactive help: OFF unless the host says this panel already asked for it (the switch's state
  // lives in the host's memory, because this page is destroyed every time the panel is hidden).
  gestures.applyHelp(init.config?.interactiveHelp === true);

  // The veil goes up BEFORE the hello: a page drawn without the network (the first paint after a
  // reload) says so in its state, and this is the last moment it can be shown without a flash —
  // the `switchView` that answers `ready` takes it down.
  if (init.veil) gestures.showVeil(init.veilName);
  host.post({ type: "ready" });
}
