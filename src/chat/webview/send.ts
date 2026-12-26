/**
 * THE SEND — what the two ways of sending (the play button and Enter in the prompt) do with the
 * message as it stands: the folder that refuses it, the chip that must be re-attached, the message a
 * WORKING session queues, and the optimistic bubble a stopped one paints before the host answers.
 *
 * It owns nothing. The box and its chips belong to `composition.ts`/`attachments.ts`, the pending
 * queue to the host, the bubble and its pill to `bubbles.ts`/`bubble-actions.ts`, the Working state
 * to `run-chrome.ts`. The panel decides WHEN — the button, the key — and this module decides WHAT
 * that gesture does.
 */
import type { Attachments } from "./attachments";
import type { Compositions } from "./composition";
import type { LiveTurn } from "./live-turn";
import type { SessionClock } from "./session-clock";

export interface SendDeps {
  /** Where we are: the session on screen and the folder its row carries. */
  clock: Pick<SessionClock, "activeId" | "sessions">;
  /** The box the message is typed in — read for its text, emptied by the send that took it. */
  prompt: { text(): string; clear(): void };
  /** The chips that ride with the message: the queue as it stands, emptied by the send that took it. */
  files: Pick<Attachments, "files" | "clear">;
  /** The draft parked per session, dropped by the send that took it. */
  drafts: Pick<Compositions, "clear">;
  /** What the send PAINTS: the bubble it shows and the action pill that bubble carries. */
  paint: {
    addMessage(role: string, content: string, attachments?: ReturnType<Attachments["files"]>): HTMLElement;
    attachActions(el: HTMLElement, index: number, text: string, kind: "cut"): void;
  };
  /** The turn the optimistic send opens: its Working bar, the bubble it may have to take back. */
  turn: Pick<LiveTurn, "begin" | "markOptimistic" | "takeHistoryIndex" | "showWorking">;
  /** The run on screen: whether the message must QUEUE, and whether this send is the one that starts it. */
  run: { active(): boolean; start(): void };
  /** The host, the pending bubble's id, the mode the message is sent with and the hint that names it. */
  wire: {
    post(message: unknown): void;
    nextPendingId(): string;
    mode(): "queue" | "steer";
    renderHint(): void;
  };
}

export interface Send {
  /** The gesture: send what is in the box, or say why it cannot be sent. */
  press(): void;
}

export function createSend(deps: SendDeps): Send {
  const { clock, prompt, files, drafts, paint, turn, run, wire } = deps;

  function press(): void {
    const activeId = clock.activeId();
    if (!activeId) return;
    // A dead workspace folder: the run must not even START. The host refuses it anyway, but the
    // optimistic "Working…" this function paints would then hang for ever — nothing would ever
    // arrive to clear it (reported from the field: play with an image, "Working…" until reload).
    // One gesture is left: re-point the session, which is the only way forward.
    if (clock.sessions().find((s) => s.id === activeId)?.folderMissing) {
      wire.post({ type: "openSessionFolder", id: activeId });
      return;
    }
    // No context wall here: a session bigger than its context can read is compacted BEFORE the
    // request (the host decides per turn, in `compactBeforeRun`), so the gesture is a normal send
    // — the paint, the compaction and the run. Only if the compaction frees nothing does the host
    // take the paint back with a typed refusal. The footer still carries the fact as a card.
    const text = prompt.text().trim();
    const attachments = files.files();
    // A file whose payload could not survive a reload must NOT be sent as an empty
    // attachment: the model would receive a name and nothing else, and the mistake would
    // look like a successful send. Ask for it again instead.
    const stuck = attachments.find((f) => f.needsReattach);
    if (stuck) {
      // A LOCAL refusal, not a host round-trip: the run never starts, and the note goes
      // away on the next refresh because it is not part of the conversation.
      paint.addMessage("assistant", `❌ Re-attach "${stuck.name}": it was too large to keep across a reload.`);
      return;
    }
    if (!text && attachments.length === 0) return;
    const effectiveMode = wire.mode();
    prompt.clear();
    files.clear();
    drafts.clear(activeId);
    if (run.active()) {
      // The session works: the message is pending. The HOST owns the bubble (it
      // re-pushes the list on reload), so do NOT append a user bubble here.
      wire.post({
        type: "send",
        mode: effectiveMode,
        id: wire.nextPendingId(),
        text,
        ...(attachments.length > 0 ? { attachments } : {}),
      });
      wire.renderHint();
      return;
    }
    turn.begin();
    // Show the user's message immediately (don't wait for the turn to finish).
    // Attachments render as chips; the bubble text is just the typed prompt.
    // `turn.markOptimistic` remembers it: if the HOST refuses the send, this bubble must be taken
    // back — a message shown as sent that never was is worse than no message at all.
    const userEl = paint.addMessage("user", text, attachments);
    turn.markOptimistic(userEl);
    // The action pill on the LIVE bubble too: the ✂ cut key (disabled while working, like every
    // other) and, beside it, a copy key that stays live; the index is the position the host is
    // about to append it at.
    paint.attachActions(userEl, turn.takeHistoryIndex(), text, "cut");
    turn.showWorking();
    wire.post({ type: "send", text, ...(attachments.length > 0 ? { attachments } : {}) });
    run.start(); // the run starts where the reader is looking: the Follow grants itself
  }

  return { press };
}
