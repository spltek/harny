import type { SessionRuntime } from "./session-registry";

/**
 * The `refresh` message: ONE place that assembles everything the transcript is about to show.
 *
 * The committed messages come from history, but the text of the in-flight turn lives in the
 * StreamTee (nothing has committed it yet): a refresh carrying only `messages` would wipe the
 * answer being written, and the deltas that follow would start a NEW bubble mid-word. So every
 * rebuild — a reopened tab, a compaction, the end of a run — goes through here and carries the
 * live text whenever this session is running.
 *
 * Three facts ride along as PRESENCE, never as defaults: `runMode`/`runParallel` only while the run
 * is alive, `liveThinking`/`liveAnswer` only when there is live text to replay. A panel that read
 * `runParallel: false` as a fact about a run that does not exist would pin a pill nothing is
 * holding; absent means "no run to describe", which is the only honest answer.
 *
 * Declared FACADE: it owns no state. The live text is the run's own projection, the policies are
 * the agent's getters, the skills catalog belongs to the caller.
 */

export interface PanelTranscriptDeps {
  /** Post to the page; a no-op when there is no page. */
  post: (message: unknown) => void;
  /** The installed-skills catalog — asked for only when the rebuild wants it. */
  skills: () => { name: string; description: string }[];
}

/** Rebuild the transcript in the view, WITHOUT losing a turn that is still streaming. */
export function postTranscriptRefresh(deps: PanelTranscriptDeps, rt: SessionRuntime, withSkills: boolean): void {
  const live = rt.engine.projection();
  deps.post({
    type: "refresh",
    // WHOSE transcript this is. The view already filters on it (it was the fix for the
    // "session opened from another folder showed an empty log" bug) — but only messages
    // that CARRY the id were filtered, and this one did not: a compaction or a run that
    // finished for session B while the user was reading A rebuilt A's transcript with B's
    // messages. The id makes the filter complete instead of selective.
    sessionId: rt.sessionId,
    messages: rt.agent.getMessages(),
    ...(withSkills ? { skills: deps.skills() } : {}),
    // `streaming` is a fact of its own: the RUN is alive. It must NOT depend on there
    // being live text to replay. A mid-run rebuild can land exactly on a turn boundary,
    // where the committed text was dropped from the projection (a summary-only run has
    // nothing left in it): pairing the two dropped the working bar AND the anchor the
    // answer bubble needs, so the rest of the run painted nowhere.
    streaming: rt.agent.streaming,
    // The policies the RUN is enforcing, alongside the streaming fact they qualify: a panel
    // rebuilt mid-run (a reopened tab, a switch back) paints the pill from these instead of
    // assuming the choice on screen is what the run is doing.
    ...(rt.agent.streaming ? { runMode: rt.agent.runMode, runParallel: rt.agent.runParallel } : {}),
    ...(rt.agent.streaming && live ? { liveThinking: live.thinking, liveAnswer: live.answer, liveTurn: live } : {}),
  });
}
