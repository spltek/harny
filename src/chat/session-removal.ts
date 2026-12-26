import type { ChatMessage } from "../core/history/types";
import type { SessionManager } from "../core/sessions/session-manager";
import { debugLog } from "../logger";
import { cleanupPlan, isRewindable, type CleanupAnswer } from "./session-cleanup";
import type { SessionRegistry } from "./session-registry";
import { contextTokensOf } from "./transcript-edit";

/**
 * The three destructive answers on a session, in the ONE order that cannot resurrect it.
 *
 * It DESTROYS and returns what happened; painting the result (config, transcript, tab, manager
 * form) stays with the caller — the same split every other slice here uses, and the reason this
 * needs seven collaborators instead of a view.
 */
export interface SessionRemovalDeps {
  registry: SessionRegistry;
  sessions: SessionManager;
  /** Detach the live stream: it must happen BEFORE the runtime closes, or a delta lands after. */
  detach: (id: string) => void;
  pending: { drop(sessionId: string): void };
  /** Working = a run is streaming OR the queue is still draining: both would write after us. */
  working: (id: string) => boolean;
  /** The three-answer question; `undefined` when the user dismissed it. */
  ask: (name: string, rewindable: boolean) => Promise<CleanupAnswer>;
  alert: (opts: { kind: "error"; title: string; message: string }) => void;
}

/** What the gesture DID, so the caller can repaint exactly that much. */
export type RemovalOutcome =
  | { action: "none" }
  /** The session survived with a shorter transcript. */
  | { action: "rewritten" }
  /**
   * The session is gone. `nextActive` is the tab to select when the deleted one was on screen:
   * the last still open, or none at all — a deleted session must not stay the one on screen.
   */
  | { action: "removed"; nextActive: string | undefined };

/**
 * The session's messages as the UI has them: the LIVE array when the session is
 * open, the stored one otherwise (the manager form can act on a closed session).
 */
export function transcriptOf(deps: SessionRemovalDeps, id: string): ChatMessage[] {
  const rt = deps.registry.get(id);
  if (rt) return rt.agent.getMessages();
  try {
    return deps.sessions.load(id).messages;
  } catch (e) {
    debugLog("cannot read the transcript", id, e);
    return [];
  }
}

/**
 * Replace a session's transcript with `kept`, keeping the SESSION (name,
 * settings, tab, position in the list): the shared body of "rewind" and "empty".
 *
 * Same bookkeeping as a ✂ cut down to zero messages — persist with `replace`,
 * re-estimate the context metric from what is left, drop the cache counters
 * (they described a prefix that no longer exists) — and it works for a CLOSED
 * session too: only the store is touched then.
 */
export function rewriteTranscript(deps: SessionRemovalDeps, id: string, kept: ChatMessage[]): void {
  const rt = deps.registry.get(id);
  if (rt) {
    rt.history.rebuild(kept);
  } else {
    // Closed session: nobody holds its token, so read the one on the row. The gap between this
    // read and the write is a single statement away — smaller than any conflict it could hide —
    // and a rebuild is the destructive write, so leaving it unguarded is worse.
    deps.sessions.saveMessages(id, kept, { replace: true, revision: deps.sessions.summary(id)?.revision });
  }
  // Measured on what the MODEL will see: the window opens at the newest
  // checkpoint, which after a rewind IS the summary that was kept.
  const tokens = contextTokensOf(kept);
  deps.sessions.saveSettings(id, { contextTokens: tokens });
  if (rt) {
    rt.history.replace(kept);
    rt.contextTokens = tokens;
    rt.cachedTokens = 0;
    rt.cachedWriteTokens = 0;
  }
}

/**
 * The 🗑 answer, carried out. The dialog is HUMAN time — the user reads, decides, maybe walks away —
 * and the session can start working during it (a background turn finishes, a timer fires, another
 * panel sends), so the "is it working" guard is asked TWICE: before the dialog and again after it.
 * Doing it under a live run is exactly how a deleted session came back (the run kept writing and
 * `saveMessages` recreated the row) and how a rewrite swallowed the turn that had just started.
 */
export async function deleteSessionFlow(deps: SessionRemovalDeps, id: string): Promise<RemovalOutcome> {
  const existing = deps.sessions.list().find((s) => s.id === id);
  // The 🗑 buttons are DISABLED while the session works (silent guard).
  if (deps.working(id)) return { action: "none" };
  const messages = transcriptOf(deps, id);
  // "Rewind" needs a checkpoint to rewind TO: a session that never compacted is
  // offered the other two answers and says why this one is unavailable.
  const answer = await deps.ask(existing?.name ?? id, isRewindable(messages));
  if (answer === undefined) return { action: "none" };
  if (deps.working(id)) {
    deps.alert({
      kind: "error",
      title: "Session is working",
      message: `"${existing?.name ?? id}" started working while the dialog was open. Stop it first, then try again.`,
    });
    return { action: "none" };
  }
  // `messages` is the snapshot read BEFORE the dialog: re-read it, so an answer means
  // "everything up to now" rather than "everything up to when the question was asked".
  // What the answer MEANS for that transcript is the module's call (see `session-cleanup`).
  const plan = cleanupPlan(answer, transcriptOf(deps, id));
  if (plan.action === "rewrite") {
    rewriteTranscript(deps, id, plan.messages);
    return { action: "rewritten" };
  }
  if (plan.action === "none") return { action: "none" };
  // DELETE, in the ONE order that cannot resurrect the row — the same order `closeTab`
  // uses: detach the live stream and CLOSE the runtime (its history flushes and
  // unsubscribes; nothing is left able to write) BEFORE the row goes, then drop the queue
  // so a parked message cannot fire into a session that no longer exists.
  deps.detach(id);
  deps.registry.close(id);
  deps.pending.drop(id);
  deps.sessions.remove(id);
  return { action: "removed", nextActive: deps.registry.listOpenIds().at(-1) };
}
