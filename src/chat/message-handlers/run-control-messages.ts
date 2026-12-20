import { workspaceGoneSendNote } from "../workspace-gone-notes";
import type { SendIntent, SessionSendPort, SessionAbortPort } from "../session-engine";
import type { PendingInputQueue } from "../pending-input-queue";
import type { SessionRuntime } from "../session-registry";

export interface RunControlMessageDeps {
  pendingQueue: PendingInputQueue;
  activeRuntime(): SessionRuntime | undefined;
  workspaceReady(): boolean;
  currentFolder(): string;
  enginePort(rt: SessionRuntime): SessionSendPort & SessionAbortPort;
  post(message: unknown): void;
}

/** Handles run submission, cancellation and pending-input controls. */
export class RunControlMessageHandler {
  private static readonly types = new Set(["send", "abort", "abortSubAgent", "cancelPending", "setPendingMode"]);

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
        // No context guard here: whether the window can hold another message is decided per
        // turn, INSIDE the run sequence (`compactBeforeRun`), where a fill over the threshold —
        // even one already past what the context can read — is compacted first. The route only
        // hands the intent over; the engine refuses it if the compaction made no room.
        // The run SEQUENCE (lock, queue, status, refresh) lives in the session's
        // engine; this route only hands it the port (services + view posts).
        if (rt) await rt.engine.send(msg as SendIntent, this.deps.enginePort(rt));
        break;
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
