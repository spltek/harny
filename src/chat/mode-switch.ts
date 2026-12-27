import type { SessionRuntime } from "./session-registry";

/**
 * Asking ONCE whether to switch to Build.
 *
 * A FACADE: the question is the panel's (the modal, the mode write), the words are here. Two
 * reasons lead to the same prompt, because they are the same decision:
 *
 *   · `preview` — Analyze prepared previews that are not applied;
 *   · `blocked` — the mode blocked the work outright.
 *
 * A blocked operation must not be a dead end the reader has to work out on their own, and a
 * declined question leaves no state behind: no pending marker, no half-applied change, and the
 * mode button still works.
 */

/** Why the question is being asked; it changes only the words. */
export type SwitchReason = "preview" | "blocked";

export interface ModeSwitchDeps {
  /** The session in question, if it is still open. */
  session(sessionId: string): SessionRuntime | undefined;
  /** Is the window's folder TRUSTED? In Restricted Mode Build is not on offer at all. */
  trusted(): boolean;
  /** The note that explains WHY a mode switch is refused in Restricted Mode. */
  untrustedNote(): string;
  /** Tells the page an action was denied (`{ type: "denied", action: "setMode" }`). */
  post(message: unknown): void;
  /** Show the confirm in the panel. Resolves false when the reader declines (or closes it). */
  confirm(opts: { title: string; message: string; confirmText: string }): Promise<boolean>;
  /** The single path to the switch: sets the agent AND persists the mode. */
  apply(rt: SessionRuntime): void;
}

export async function promptSwitchToBuild(
  deps: ModeSwitchDeps,
  sessionId: string,
  reason?: SwitchReason,
): Promise<void> {
  const before = deps.session(sessionId);
  if (!before || before.mode === "agent") return; // already in Build (or gone)
  // Restricted Mode: the CTA offers a mode the host will not run. Asking a question whose answer
  // cannot be honoured is worse than saying no — so say WHY (the same note the pill's refused
  // switch writes), and send the user to Workspace Trust instead of Build.
  if (!deps.trusted()) {
    deps.post({ type: "denied", action: "setMode", reason: deps.untrustedNote() });
    return;
  }
  const ok = await deps.confirm({
    title: "Switch to Build?",
    message: switchPromptMessage(reason),
    confirmText: "Switch to Build",
  });
  if (!ok) return;
  // The session may have been closed or switched while the modal was open.
  const rt = deps.session(sessionId);
  if (!rt || rt.mode === "agent") return;
  deps.apply(rt);
}

/** The question, in the words each reason deserves; no reason means the preview case. */
export function switchPromptMessage(reason?: SwitchReason): string {
  return reason === "blocked"
    ? "This step needs Build: Analyze can only read, so it could not run it.\n\n" +
        "Switching now keeps this conversation — no file was changed and nothing was " +
        "prepared as a preview, so there is nothing to lose by continuing here.\n\n" +
        "Send the request again once you are in Build."
    : "Changes were prepared as previews — nothing has been written to disk yet, and the " +
        "run stopped here: in Analyze there is nothing further to reach.\n\n" +
        "Switch to Build to apply them.\n\n" +
        "Tip: restart the chat — start a NEW session and repeat your request. Applying the " +
        "changes from a clean Build context is more reliable than continuing this Analyze " +
        "transcript, where the previews can make the model think the work is already done.";
}
