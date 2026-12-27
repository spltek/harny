import type { CompactionEvent } from "./compaction-service";
import type { SessionRuntime } from "./session-registry";

/**
 * What the PANEL says when a session compacts — and, above all, when it says it.
 *
 * Every one of these news items is about the session on screen: a compaction in a background tab is
 * the tab's own business, and posting it would put a meter on a log the user is not reading. So the
 * active session is the first thing checked, once, and everything else is per event:
 *
 *  - `runStarted` — raise the meter (`compactStart`); nothing else changes yet.
 *  - `contextAdopted` — the window was adopted from the model's own answer: the config on screen is
 *    stale, and the CONFIG push is the thing that knows how to coalesce a burst of these.
 *  - `overflowFinished` — the run hit the ceiling and the compaction was the answer: only a real
 *    compaction (`compacted`) is worth redrawing the transcript for, and the push goes out NOW,
 *    since the very next thing the user sees is how much room is left.
 *  - `runFinished` — the run is over: lower the meter with the verdict (`ok`), redraw the transcript
 *    if it was compacted, and let the coalesced push follow. The meter is lowered even when the
 *    compaction failed, or it would stay up forever saying "compacting…".
 *
 * Declared FACADE: the subscription, the page and the config push all belong to the provider.
 */

export interface CompactionNoticeDeps {
  /** Is this the session on screen? Anything else is not the panel's news. */
  active: (rt: SessionRuntime) => boolean;
  /** Post to the page; a no-op when there is no page. */
  post: (message: unknown) => void;
  /** Coalesced config push — for news that can wait a beat. */
  soon: () => void;
  /** Config push NOW — for news the user is about to look for. */
  now: () => void;
  /** Redraw the transcript of a session whose messages were rewritten. */
  transcript: (rt: SessionRuntime) => void;
}

export function notifyCompaction(deps: CompactionNoticeDeps, event: CompactionEvent): void {
  if (!deps.active(event.rt)) return;
  switch (event.type) {
    case "runStarted":
      deps.post({ type: "compactStart", sessionId: event.rt.sessionId });
      return;
    case "contextAdopted":
      deps.soon();
      return;
    case "overflowFinished":
      if (event.compacted) {
        deps.transcript(event.rt);
        deps.now();
      }
      return;
    case "runFinished":
      if (event.compacted) deps.transcript(event.rt);
      deps.post({ type: "compactDone", ok: event.compacted, sessionId: event.rt.sessionId });
      deps.soon();
      return;
  }
}
