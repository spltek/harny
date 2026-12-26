import type { ChatMessage } from "../core/history/types";
import { estimateContextTokens } from "../core/sessions/compactor";
import type { SessionManager } from "../core/sessions/session-manager";
import type { SessionRuntime } from "./session-registry";
import { branchEnd, branchSettings, cutConfirm, cutPlan } from "./transcript-edit";

/**
 * The ⎇ branch and the ✂ cut: the three gestures that take the transcript apart.
 *
 * One module because they are one question asked three ways — "from HERE, what is left and what is
 * copied". The boundaries themselves live in `transcript-edit` (where a copy stops, where a cut
 * lands, what a branch inherits); what lives here is the ORDER: the guards before the question,
 * the question before the write, and the write before anything is repainted.
 *
 * Both guards are SILENT. The buttons are disabled while a session works, so a refusal here is a
 * safety net, not a message: an alert would be the panel explaining a click it never offered.
 * `working` and not just `streaming` — the send PREAMBLE (attachments, pre-request compaction) is
 * work too, and a run being prepared must not be branched or cut away underneath itself.
 *
 * Nothing is painted here: each flow RETURNS what it did (`BranchOutcome`) and the panel shows
 * exactly that (see `finishBranch` / the cut's repaint). That keeps the deps at the five the
 * gestures actually ask questions of.
 */

/** What a branch or a cut needs from the panel. Five, and every one of them is a question. */
export interface BranchDeps {
  /** The session store: the rows, their transcripts and their settings. */
  sessions: SessionManager;
  /** Is this session working? A silent refusal, never a message. */
  working: (id: string) => boolean;
  /** The session the panel is showing, when there is one. */
  active: () => SessionRuntime | undefined;
  /** Ask for the copy's name; `undefined` = dismissed or refused as taken. */
  askName: (id: string) => Promise<string | undefined>;
  /** Ask before cutting: the removed tail is NOT kept. */
  confirm: (question: ReturnType<typeof cutConfirm>) => Promise<boolean>;
}

/** What a gesture did, for the panel to repaint: nothing, a new branch, or a shortened session. */
export type BranchOutcome =
  { action: "none" } | { action: "opened"; id: string } | { action: "cut"; rt: SessionRuntime };

/**
 * Branch (copy) a session at its current state into a new session: messages + ALL per-session
 * settings.
 */
export async function branchSessionFlow(deps: BranchDeps, id: string): Promise<BranchOutcome> {
  const existing = deps.sessions.list().find((s) => s.id === id);
  if (!existing) return { action: "none" };
  if (deps.working(id)) return { action: "none" };
  const name = await deps.askName(id);
  if (name === undefined) return { action: "none" };
  const loaded = deps.sessions.load(id);
  return createBranch(deps, id, name, loaded.messages);
}

/**
 * Branch from a specific reply: copies the transcript UP TO AND INCLUDING the message at `index`
 * (the blue-bubble ⎇ action) into a new session.
 */
export async function branchAtFlow(deps: BranchDeps, index: number): Promise<BranchOutcome> {
  const rt = deps.active();
  if (!rt) return { action: "none" };
  if (deps.working(rt.sessionId)) return { action: "none" };
  if (!Number.isInteger(index) || index < 0) return { action: "none" };
  const loaded = deps.sessions.load(rt.sessionId);
  if (index >= loaded.messages.length) return { action: "none" }; // stale bubble, treat as gone
  const name = await deps.askName(rt.sessionId);
  if (name === undefined) return { action: "none" };
  // Copy the WHOLE turn the clicked reply belongs to, unless that turn is itself damaged: where
  // the copy stops is the module's call (see `branchEnd`).
  const end = branchEnd(loaded.messages, index);
  return createBranch(deps, rt.sessionId, name, loaded.messages.slice(0, end));
}

/**
 * Cut the ACTIVE session's transcript from the message at `index` (a USER prompt bubble) DOWNWARD:
 * that message and everything after it are removed, IN PLACE, after a confirmation. The destructive
 * companion to {@link branchAtFlow}, used to "sanitize" a conversation that took a bad turn and
 * continue from a clean point. The removed tail is NOT kept — branch first to preserve it.
 */
export async function truncateAtFlow(deps: BranchDeps, index: number): Promise<BranchOutcome> {
  const rt = deps.active();
  if (!rt) return { action: "none" };
  if (deps.working(rt.sessionId)) return { action: "none" };
  if (!Number.isInteger(index) || index < 0) return { action: "none" };
  // Slice the SAME array the UI rendered (the agent's in-memory history), so the bubble index
  // matches exactly.
  const messages = rt.agent.getMessages();
  if (index >= messages.length) return { action: "none" }; // stale bubble, treat as gone
  // Keeping [0, turnStart) drops that message and the whole tail, so a tool-call is never left
  // without its tool results (see `cutPlan`).
  const { kept, removed } = cutPlan(messages, index);
  const ok = await deps.confirm(cutConfirm(removed));
  if (!ok) return { action: "none" };
  rt.history.rebuild(kept);
  // Per-interaction accounting: providers report only the TOTAL input per turn, never per message,
  // so we ESTIMATE each interaction and, after a cut, keep the tokens of the KEPT messages only —
  // i.e. subtract the removed ones. Cutting everything leaves 0 (as expected); a partial cut drops
  // by the removed share. PERSIST it: `saveMessages` carries the previous `contextTokens` over, so
  // without this write a reload (tab switch / panel reload / restart) would restore the pre-cut
  // count and the bar would jump back up.
  rt.contextTokens = estimateContextTokens(rt.history.conversation());
  deps.sessions.saveSettings(rt.sessionId, { contextTokens: rt.contextTokens });
  // Any previously reported cache hit is meaningless for the new layout.
  rt.cachedTokens = 0;
  rt.cachedWriteTokens = 0;
  return { action: "cut", rt };
}

/** Shared branch core: new session + slicing done by the caller. */
async function createBranch(
  deps: BranchDeps,
  sourceId: string,
  name: string,
  messages: ChatMessage[],
): Promise<BranchOutcome> {
  const existing = deps.sessions.list().find((s) => s.id === sourceId);
  const created = deps.sessions.create(name);
  if (messages.length > 0) deps.sessions.saveMessages(created.id, messages);
  // Copy EVERY per-session setting over to the branch in one atomic write (see `branchSettings`:
  // never a hand-written subset).
  if (existing) {
    const settings = branchSettings(existing as unknown as Record<string, unknown>);
    if (Object.keys(settings).length > 0) deps.sessions.saveSettings(created.id, settings);
  }
  // The row exists; the panel OPENS it (`registry.openOrCreate` + the active tab), because
  // `sessions.create()` writes a row, not a runtime: without that step the branch was "activated"
  // with no tab, no history and nothing that could send — the panel came back EMPTY and the session
  // only opened when the user clicked it again.
  return { action: "opened", id: created.id };
}
