/**
 * The ONE listener for what the HOST says, and the two rules that come BEFORE any handler reads the
 * payload:
 *
 * - a body at all: `e.data` is the host's and `any` by DOM typing. A null one used to reach
 *   `msg.type` and throw INSIDE the listener, which VS Code reports as a webview error while the
 *   panel looks like it stopped answering — for a message that carried nothing to answer;
 * - which SESSION it belongs to: a streamed message names one, and a delta of the session you just
 *   switched TO can arrive before its `switchView` (the switch awaits a config build). Drawing it
 *   into the tab you are leaving loses nothing: the switch replays that session's whole live turn.
 *
 * A few messages are session-scoped WITHOUT being about the visible tab — a hand-back carries the
 * words typed in another session — so they are routed through `bypass`, ahead of that filter.
 *
 * The ROUTES are plain tables (message type → handler), one per module that owns the reacting state;
 * this file owns only the listener, the two rules, and the dispatch.
 */
export type HostHandler = (msg: HostMessage) => void;

/** The host's payload: `e.data` is `any` by DOM typing and no schema is promised here — every
 *  handler reads the fields it needs and defends itself, the way the switch it replaces did. */
export type HostMessage = Record<string, any>;

export interface HostRouterDeps {
  /** The session on screen: the `sessionId` a routed message must name to be drawn. */
  activeId: () => string | undefined;
  /** The messages that name their own session in the payload and must not be filtered. */
  bypass: Record<string, HostHandler>;
  /** Every other message, by type. */
  routes: Record<string, HostHandler>;
}

/** The handler a table holds for this type, or nothing.
 *
 * The `typeof` is the payload's, not a state's: `msg.type` is whatever the host sent. The `hasOwn`
 * is the TABLE's: a message whose type happens to be `"toString"` names no route, it must not call
 * `Object.prototype.toString` with the payload as its `this` and look like a handled message. */
function lookup(table: Record<string, HostHandler>, type: unknown): HostHandler | undefined {
  return typeof type === "string" && Object.hasOwn(table, type) ? table[type] : undefined;
}

export function createHostRouter(deps: HostRouterDeps): void {
  window.addEventListener("message", (e) => {
    const msg = e.data;
    if (!msg) return;
    const type = msg.type as unknown;
    const direct = lookup(deps.bypass, type);
    if (direct) {
      direct(msg);
      return;
    }
    if (typeof msg.sessionId === "string" && msg.sessionId !== deps.activeId()) return;
    const handler = lookup(deps.routes, type);
    if (handler) handler(msg);
  });
}
