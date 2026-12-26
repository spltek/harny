import type { ConfigPayload } from "./config-payload";
import type { PendingInput } from "./pending-input-queue";
import type { SessionRow } from "./session-list";
import type { SessionRuntime } from "./session-registry";

/**
 * Pushing the WHOLE view state without reloading the page (`switchView`).
 *
 * A tab switch is not a repaint: the webview keeps its document and receives the state of the
 * session now in front — its transcript, its config, its live turn — plus, sometimes, the session
 * list.
 *
 * Two things make this more than a `postMessage`:
 *
 *   · the config AWAITS (host models, skills, MCP status), so a second click can start while the
 *     first is still building. Posting the older one LAST would pair the transcript of the current
 *     tab with the config of the tab the user already left — the sequence is checked AFTER the
 *     await, and a switch that lost the race posts nothing at all;
 *   · the list is OPTIONAL (`includeSessions`). A plain click does not re-send it: that is a
 *     `SELECT *` on the session table and pure waste on every click — the list only changes when a
 *     session is created, branched, renamed or closed, and those paths ask for it. `undefined`
 *     tells the page to keep what it already has.
 *
 * The counter of the sequence lives here: it is the state of the switch, not of the panel.
 */

/** Where a switch payload goes. No view, nothing to send. */
export interface SwitchTarget {
  postMessage(message: unknown): void;
}

export interface SwitchViewDeps {
  /** The panel's webview, if there is one at all. */
  target(): SwitchTarget | undefined;
  /** The session in front of the user, if any. */
  active(): SessionRuntime | undefined;
  /** The config of the tab being shown — it AWAITS. */
  config(): Promise<ConfigPayload>;
  /** The sequence the config push stamps on the config going out. */
  configSeq(): number;
  /** The rows of the main list, and the pending date patches they make redundant. */
  list(): { rows: SessionRow[]; dropped(): void };
  /** What the page shows about the tabs: which one is active, which are open, which are busy. */
  panel(): { activeId: string | undefined; openIds: string[]; workingIds: string[] };
  /** In-flight state of ONE session: a compaction running, and what is queued to be sent. */
  tab(sessionId: string): { compacting: boolean; pending: PendingInput[] };
  log(message: string, error: unknown): void;
}

export class SwitchView {
  /** The token of the NEWEST switch: a config build that finishes after a newer switch started
   * must not post its (older) state over the newer one. SEPARATE from the config push's ids on
   * purpose: a sibling config push (a model-limits adoption, a metrics update) takes one of ITS
   * ids, and sharing the counter would let an unrelated push invalidate a legitimate tab switch. */
  private seq = 0;

  constructor(private readonly deps: SwitchViewDeps) {}

  /** Post the full state of the active session. `includeSessions = false` keeps the page's list. */
  async post(includeSessions = true): Promise<void> {
    const target = this.deps.target();
    if (!target) return;
    try {
      const active = this.deps.active();
      const seq = ++this.seq;
      const configSeq = this.deps.configSeq();
      const config = await this.deps.config();
      // A STALER switch must never be applied: `config` awaits, and a second switch can start
      // while this one is in flight. Posting the older one LAST would pair the transcript of the
      // current tab with the config of the tab the user already left (model, mode, Parallel,
      // window…).
      if (seq !== this.seq) return;
      const live = active?.engine.projection();
      // A session can be busy BEFORE the agent streams (attachment build, auto-compaction in the
      // send preamble): switching away and back must not make the working bar and the input lock
      // disappear.
      const busy = !!active && active.engine.working;
      // The list going out below carries fresh dates: the patches still pending are already in it
      // (see `dropPendingSessionMeta`).
      const list = includeSessions ? this.deps.list() : undefined;
      if (list) list.dropped();
      const tab = active ? this.deps.tab(active.sessionId) : undefined;
      const panel = this.deps.panel();
      target.postMessage({
        type: "switchView",
        activeId: panel.activeId,
        openIds: panel.openIds,
        // A plain tab switch does NOT re-send the list: it is `SELECT *` on the
        // session table, and on every click it is pure waste (the list only changes
        // when a session is created, branched, renamed or closed — those paths ask
        // for it). `undefined` means "keep what you have".
        sessions: list?.rows,
        messages: active ? active.agent.getMessages() : [],
        config,
        configSeq,
        switchSeq: seq,
        workingIds: panel.workingIds,
        streaming: busy,
        compacting: tab?.compacting ?? false,
        pending: tab?.pending ?? [],
        liveThinking: live?.thinking ?? "",
        liveAnswer: live?.answer ?? "",
        // The WHOLE in-flight turn (tool calls + sub-agents), so the view can
        // rebuild the bubbles the history does not contain yet.
        ...(live ? { liveTurn: live } : {}),
      });
    } catch (e) {
      this.deps.log("postSwitchView failed", e);
    }
  }
}
