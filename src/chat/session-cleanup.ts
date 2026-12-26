import { firstCheckpointEnd } from "../core/history/conversation-validity";
import type { ChatMessage } from "../core/history/types";

/**
 * The session ROW edits that ask a question first: renaming (a name that is already taken), and the
 * 🗑 gesture with its THREE answers — delete the session, rewind it to its first compaction summary,
 * or empty its transcript.
 *
 * The words live here, next to the decisions they name, for one reason: the questions and the plan
 * must not drift apart. "Rewind" is offered disabled when there is no summary to rewind TO, and the
 * answer the user picked resolves to the SAME plan the dialog described — which is why the mapping
 * from a pick, the mapping from the panel's value, and the plan itself are one module and not three
 * string switches inside the provider.
 */

/** What the user picked: `undefined` means the dialog was dismissed. */
export type CleanupAnswer = "delete" | "rewind" | "empty" | undefined;

/** What the answer leads to: nothing, a rewrite of the transcript, or the removal of the session. */
export type CleanupPlan = { action: "none" } | { action: "rewrite"; messages: ChatMessage[] } | { action: "delete" };

/** The labels of the window dialog (VS Code message items). */
export const CLEANUP_DELETE = "Delete";
export const CLEANUP_REWIND = "Rewind to first summary";
export const CLEANUP_EMPTY = "Empty transcript";

/** The question, the same in both dialogs: the three answers are one gesture. */
export function cleanupMessage(name: string): string {
  return (
    `What do you want to do with "${name}"?\n\n` +
    "Rewind: keep the session up to its first compaction summary and drop everything after it.\n" +
    "Empty: keep the session and its settings, drop the whole transcript.\n" +
    "Delete: remove the session itself, transcript and settings included."
  );
}

/**
 * The items of the WINDOW dialog. With no summary to rewind to the answer is HIDDEN there (VS Code
 * has no disabled item) while the panel shows it disabled — the two surfaces differ on purpose: the
 * panel can explain why, a message box cannot.
 */
export function cleanupPickItems(rewindable: boolean): string[] {
  return rewindable ? [CLEANUP_DELETE, CLEANUP_REWIND, CLEANUP_EMPTY] : [CLEANUP_DELETE, CLEANUP_EMPTY];
}

/** The window dialog's pick → the answer. Anything else (dismissed) is `undefined`. */
export function cleanupAnswerFromPick(pick: string | undefined): CleanupAnswer {
  return pick === CLEANUP_DELETE
    ? "delete"
    : pick === CLEANUP_REWIND
      ? "rewind"
      : pick === CLEANUP_EMPTY
        ? "empty"
        : undefined;
}

/** The panel's value → the answer: `true` is its confirm button, a string its extra action. */
export function cleanupAnswer(value: unknown): CleanupAnswer {
  return value === true ? "delete" : value === "rewind" ? "rewind" : value === "empty" ? "empty" : undefined;
}

/**
 * The panel's question: all THREE answers are destructive and none can be undone, so each asks once
 * more INSIDE the same dialog, with the consequences named. The panel only knows how to show a
 * second step; what it says is decided here.
 */
export function cleanupPanelRequest(name: string, rewindable: boolean): Record<string, unknown> {
  return {
    kind: "alert",
    alertKind: "confirm",
    title: "Delete or empty session",
    message: cleanupMessage(name),
    confirmText: "Delete",
    danger: true,
    confirm: {
      title: "Delete the session permanently?",
      message:
        `"${name}" is removed with its transcript and its settings, and it disappears from every ` +
        "list. There is no undo.",
      confirmText: "Yes, delete it",
    },
    extraActions: [
      {
        value: "rewind",
        text: "Rewind",
        title: rewindable
          ? "Keep everything up to the first compaction summary and drop what came after it"
          : "This session has no summary to rewind to yet",
        disabled: !rewindable,
        confirm: {
          title: "Rewind to the first summary?",
          message:
            `Everything after the first compaction summary of "${name}" is dropped. The summary ` +
            "itself and what came before it stay. There is no undo.",
          confirmText: "Yes, rewind",
        },
      },
      {
        value: "empty",
        text: "Empty",
        title: "Keep the session and its settings, drop the whole transcript",
        confirm: {
          title: "Empty the transcript?",
          message:
            `"${name}" keeps its name, its settings and its place in the list, but every message ` +
            "is dropped. There is no undo.",
          confirmText: "Yes, empty it",
        },
      },
    ],
  };
}

/** Is there a checkpoint to rewind TO? "Rewind" needs one, and says so when there is none. */
export function isRewindable(messages: readonly ChatMessage[]): boolean {
  return firstCheckpointEnd(messages) > 0;
}

/**
 * The answer → what to do with the transcript AS IT IS NOW.
 *
 * The transcript is re-read AFTER the dialog on purpose: the dialog is human time, and an answer
 * means "everything up to now", not "everything up to when the question was asked". `none` is a
 * rewind with no checkpoint to land on — refused rather than turned into an EMPTY wearing another
 * name.
 */
export function cleanupPlan(answer: Exclude<CleanupAnswer, undefined>, current: ChatMessage[]): CleanupPlan {
  if (answer === "empty") return { action: "rewrite", messages: [] };
  if (answer === "rewind") {
    // Leave the summary, drop what came after it: the transcript ends where the FIRST summary
    // ends, so the model's window opens on that state document.
    const end = firstCheckpointEnd(current);
    return end > 0 ? { action: "rewrite", messages: current.slice(0, end) } : { action: "none" };
  }
  return { action: "delete" };
}

/**
 * Is the name already used in the list on screen? Case and surrounding space do not count, and the
 * session being renamed is excluded (a same-name rename is allowed, any OTHER collision is not).
 */
export function nameTaken(
  sessions: readonly { id: string; name?: string }[],
  name: string,
  excludeId?: string,
): boolean {
  const n = name.trim().toLowerCase();
  return sessions.some((s) => s.id !== excludeId && (s.name || "").trim().toLowerCase() === n);
}

/** The refusal shown when a rename collides with another session of the same workspace. */
export function nameTakenAlert(name: string): { kind: "error"; title: string; message: string } {
  return {
    kind: "error",
    title: "Name already in use",
    message: `A session named "${name}" already exists in this workspace. Pick another name.`,
  };
}
