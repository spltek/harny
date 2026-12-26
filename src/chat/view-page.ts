import type { ConfigPayload } from "./config-payload";
import type { PendingInput } from "./pending-input-queue";
import type { SessionRow } from "./session-list";
import type { SessionRuntime } from "./session-registry";
import { renderViewHtml } from "./view-html";

/**
 * The page HTML.
 *
 * A FACADE: the state it lays out is the panel's, assembled here so that the whole page — the
 * list, the transcript, the config, the live turn, the veil — is described in ONE place, next to
 * the reason each piece is there.
 *
 * `firstPaint`: the FIRST page after a reload. It SKIPS the host-model fetches (see `buildConfig`)
 * and raises the veil, so the panel and its transcript are on screen at once instead of an empty
 * area for the seconds the network takes. What is still missing — the live model lists, a session
 * the reload is about to open — arrives through the `ready` handshake, which posts `switchView`
 * and takes the veil down. A second `webview.html` is NOT an option: it would reload the page,
 * throwing away the transcript just drawn.
 *
 * The veil NAMES what is opening when the host already knows: a reload that is about to open a
 * session (a row clicked on the home list) has no active runtime yet, so there is nothing to name
 * and the veil says "Opening session…".
 */

/** What the host says about the page itself: its assets, its CSP source and who publishes it. */
export interface ViewPageMeta {
  cspSource: string;
  /** The webview bundle, already cache-busted. */
  scriptUri: string;
  /** The brand mark, already cache-busted. */
  logoUri: string;
  /** The extension's version, for the page's footer; undefined when the manifest is not readable. */
  version: string | undefined;
  /** The publisher credit of the empty hero. `url` is set ONLY when the manifest names a public
   *  `homepage`: linking a `repository` may hand every user a 404. */
  brand: { name: string; url: string | undefined };
}

export interface ViewPageDeps {
  /** The session in front of the user, if any. */
  active(): SessionRuntime | undefined;
  /** The config of this page; `firstPaint` skips the host-model fetches. It AWAITS. */
  config(firstPaint: boolean): Promise<ConfigPayload>;
  meta(): ViewPageMeta;
  /** The panel's look: the editor's font size, and `harny.theme`. */
  look(): { editorFontSizePx: number; theme: "auto" | "dark" | "light" };
  /** The rows of the main list. */
  sessions(): SessionRow[];
  /** What the page shows about the tabs. */
  tabs(): { openIds: string[]; activeId: string | undefined; workingIds: string[] };
  compacting(sessionId: string): boolean;
  /** What is queued to be sent in that session. */
  pending(sessionId: string): PendingInput[];
}

export async function viewHtml(deps: ViewPageDeps, opts: { firstPaint?: boolean } = {}): Promise<string> {
  const active = deps.active();
  const messages = active ? active.agent.getMessages() : [];
  const live = active?.engine.projection();
  const config = await deps.config(opts.firstPaint === true);
  const meta = deps.meta();
  const look = deps.look();
  const sessions = deps.sessions();
  const tabs = deps.tabs();
  return renderViewHtml({
    cspSource: meta.cspSource,
    scriptUri: meta.scriptUri,
    editorFontSizePx: look.editorFontSizePx,
    theme: look.theme,
    state: {
      sessions,
      openIds: tabs.openIds,
      activeId: tabs.activeId,
      messages,
      config,
      version: meta.version,
      logoUri: meta.logoUri,
      brand: meta.brand,
      workingIds: tabs.workingIds,
      // A session can be busy BEFORE the agent streams (attachment build, auto-compaction in the
      // send preamble): the page must show the working bar from the first paint.
      streaming: !!active && active.engine.working,
      compacting: !!active && deps.compacting(active.sessionId),
      pending: active ? deps.pending(active.sessionId) : [],
      liveThinking: live?.thinking ?? "",
      liveAnswer: live?.answer ?? "",
      // The WHOLE in-flight turn (tool calls + sub-agents), so the view can rebuild the bubbles
      // the history does not contain yet.
      ...(live ? { liveTurn: live } : {}),
      ...(opts.firstPaint ? { veil: true, ...(active ? { veilName: veilName(sessions, active) } : {}) } : {}),
    },
  });
}

/** The name of the session the veil is opening: the row's, when the list carries one. */
function veilName(sessions: SessionRow[], active: SessionRuntime): string | undefined {
  return sessions.find((s) => s.id === active.sessionId)?.name;
}
