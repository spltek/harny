import type { SessionConflictError } from "../core/sessions/session-conflict";
import type { AlertRequest } from "./panel-alert";

/**
 * Telling the user what happened to THEIR session, once, in words that say what is true and what
 * they can do about it.
 *
 * Two things go wrong quietly and must not: a session that was SALVAGED on load (a transcript that
 * came back short reads exactly like one that was always that short), and a write the store REFUSED
 * because another window changed the session first (the messages on screen are then the only copy,
 * and they are saved nowhere).
 *
 * Declared FACADE: it owns no state. The wordless part — the recovery flag being consumed, the
 * revision being read — is the caller's, and the alert itself is `panel-alert`.
 */

export interface SessionReportDeps {
  /** Ask the user; the answer is not wanted here, only the telling. */
  alert: (opts: AlertRequest) => Promise<unknown>;
}

/**
 * `name` is the session's name as the user knows it — absent means the row is already gone, which
 * is why the message falls back to "This session" instead of an empty subject.
 */
export async function reportWriteConflict(
  deps: SessionReportDeps,
  name: string | undefined,
  error: SessionConflictError,
): Promise<void> {
  await deps.alert({
    kind: "error",
    title: "Session changed in another window",
    message:
      `${name ?? "This session"} was saved by another window while this one was open, so this ` +
      "window's last messages were NOT written: saving them would have overwritten the other " +
      "window's turns.\n\n" +
      `Nothing on disk was damaged (it holds revision ${error.storedRevision}, the other window's ` +
      "version), and what is on this screen is still here. Copy anything you need from this tab, " +
      "then close it and reopen the session from the list to keep working on the stored version.",
  });
}

/** What a salvaged session carries home (see `session-registry` and `session-recovery`). */
export interface RecoveredSession {
  recovered?: { dropped: number; reason: "unreadable" | "invalid_tail" };
}

/**
 * Say it ONCE: the flag is consumed here, so reopening the session is quiet.
 *
 * Nothing to salvage = nothing to say (the common case never reaches the alert).
 */
export async function reportRecovery(deps: SessionReportDeps, rt: RecoveredSession): Promise<void> {
  const repaired = rt.recovered;
  if (!repaired) return;
  rt.recovered = undefined;
  const what =
    repaired.reason === "unreadable"
      ? "part of the stored transcript was unreadable"
      : "the end of the transcript was incomplete (a tool call without its results)";
  await deps.alert({
    kind: "info",
    title: "Session recovered",
    message:
      `This session was damaged: ${what}.\n\n` +
      `${repaired.dropped} message(s) at the end of it could not be used and were left out. ` +
      "Everything before them is intact and you can keep working; the trimmed version replaces " +
      "the stored one on the next message you send.",
  });
}
