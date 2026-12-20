import { workspaceGoneSendNote } from "../workspace-gone-notes";
import { contextOverSendNote, overContext, type ContextOverFacts } from "../context-over-notes";
import type { SendIntent, SessionSendPort, SessionAbortPort } from "../session-engine";
import type { PendingInputQueue } from "../pending-input-queue";
import type { SessionRuntime } from "../session-registry";

export interface RunControlMessageDeps {
  pendingQueue: PendingInputQueue;
  activeRuntime(): SessionRuntime | undefined;
  workspaceReady(): boolean;
  currentFolder(): string;
  /** The session's fill against what its context can read — the context guard's two numbers.
   *  `undefined` until a first usage has landed (nothing to guard yet). */
  contextFacts(): ContextOverFacts | undefined;
  /** Say out loud why nothing can be sent (the host owns the modal queue and its surface). */
  contextAlert(facts: ContextOverFacts): void;
  enginePort(rt: SessionRuntime): SessionSendPort & SessionAbortPort;
  post(message: unknown): void;
}

/** Handles run submission, cancellation and pending-input controls. */
export class RunControlMessageHandler {
  private static readonly types = new Set([
    "send",
    "abort",
    "abortSubAgent",
    "cancelPending",
    "setPendingMode",
    "contextBlocked",
  ]);

  constructor(private readonly deps: RunControlMessageDeps) {}

  handles(type: unknown): boolean {
    return typeof type === "string" && RunControlMessageHandler.types.has(type);
  }

  async handle(msg: any): Promise<void> {
    const rt = this.deps.activeRuntime();
    switch (msg.type) {
      case "send":
        // The engine never ENTERS working without a usable root: with none, every tool would
        // run against a folder that is not there (and could recreate it). Defence in depth —
        // the panel disables the prompt too, but the HOST is what cannot be bypassed.
        if (!this.deps.workspaceReady()) {
          // A TYPED refusal, not a dialog: the panel takes back the paint it had already made
          // (the optimistic bubble and its "Working…" bar) and says why in the transcript,
          // where the message would have appeared. One surface — the one the user is looking
          // at — and nothing left hanging (see the `denied` handler in the webview).
          this.deps.post({
            type: "denied",
            action: "send",
            reason: workspaceGoneSendNote(this.deps.currentFolder()),
          });
          break;
        }
        // A session that holds more than its context can read has no room for another message:
        // the request would be refused by the provider (or by the overflow path, which cannot
        // summarize a span bigger than the model reads). Same TYPED refusal as above — the
        // panel takes the paint back and the note carries the numbers and the way out.
        const facts = this.deps.contextFacts();
        if (facts && overContext(facts)) {
          this.deps.post({ type: "denied", action: "send", reason: contextOverSendNote(facts) });
          break;
        }
        // The run SEQUENCE (lock, queue, status, refresh) lives in the session's
        // engine; this route only hands it the port (services + view posts).
        if (rt) await rt.engine.send(msg as SendIntent, this.deps.enginePort(rt));
        break;
      case "contextBlocked": {
        // The play key asking WHY it cannot send. Answering with a dialog and not with a send is
        // the whole point: the click is the question, the modal is the answer.
        const facts = this.deps.contextFacts();
        if (facts && overContext(facts)) this.deps.contextAlert(facts);
        break;
      }
      case "abort":
        if (rt) await rt.engine.abort(this.deps.enginePort(rt));
        break;
      case "abortSubAgent":
        // Stop ONE sub-agent (its Delegate bubble), leaving the run alive. The
        // orchestrator still receives that Delegate's tool result (interrupted)
        // so it can continue with the remaining work.
        if (rt && typeof msg.toolCallId === "string") {
          // Record the request FIRST: a rebuild must keep the ⏹ state on that
          // bubble instead of resurrecting an enabled abort button.
          rt.engine.live.markAbortRequested(msg.toolCallId);
          rt.agent.abortSubAgent(msg.toolCallId);
        }
        break;
      case "cancelPending":
        // Drop a queued/steer message the user changed their mind about.
        if (rt && typeof msg.id === "string") this.deps.pendingQueue.cancel(rt, msg.id);
        break;
      case "setPendingMode":
        // Convert a pending message between queue and steer. Not a cosmetic flip:
        // the two are delivered at different MOMENTS (see PendingInputQueue.setMode).
        if (rt && typeof msg.id === "string" && (msg.mode === "steer" || msg.mode === "queue")) {
          this.deps.pendingQueue.setMode(rt, msg.id, msg.mode);
        }
        break;
      default:
        return;
    }
  }
}
