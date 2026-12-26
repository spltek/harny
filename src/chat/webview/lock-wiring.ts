/**
 * WHAT IS INERT WHILE A RUN WORKS — the one reading of "is this session running" the lock table is
 * fed with, the table itself (its rules live in ./locks), and the single pass every path to a run
 * goes through.
 *
 * The snapshot is built ONCE per pass and the Follow rides it: this is the only place that sees
 * every EDGE of "the session on screen is busy" — the host's `status`, the optimistic send, a run
 * ending, a session opened — so a second copy of the condition is exactly how the same bug landed
 * four times.
 */
import { createLockTable, type LockControls, type LockSnapshot } from "./locks";

/** The set of sessions the host (or an optimistic send) reports as working. */
interface WorkingIds {
  has(id: string): boolean;
  size: number;
}

export interface LockWiringDeps {
  /** Every control the table speaks for: a control the panel did not render is not a rule. */
  controls: LockControls;
  /** The shared hover card. */
  tip(el: HTMLElement, key: string): void;
  /** Is the MODE held by the running mode? (Parallel pins it; see policy.ts.) */
  pinned(): boolean;
  /** Where "busy" is read from. */
  session: {
    /** The session on screen. */
    activeId(): string | undefined;
    /** Every session a run is working on. */
    workingIds(): WorkingIds;
    /** Is the run on screen streaming? */
    isActive(): boolean;
    /** Does the model on screen declare a thinking control? */
    thinkingCapable(): boolean;
  };
  /** The Follow pill's own lock is the mirror image of this one (see follow.ts). */
  syncFollowToWork(busy: boolean): void;
}

export interface LockWiring {
  /** Is the session ON SCREEN streaming? The one reading the per-session locks use. */
  sessionBusy(): boolean;
  /** Apply the table to a fresh snapshot. */
  applyLocks(): void;
}

export function createLockWiring(deps: LockWiringDeps): LockWiring {
  const { session, syncFollowToWork } = deps;
  const locks = createLockTable({ controls: deps.controls, tip: deps.tip, pinned: deps.pinned });

  function sessionBusy(): boolean {
    const activeId = session.activeId();
    return session.isActive() || (!!activeId && session.workingIds().has(activeId));
  }

  function applyLocks(): void {
    const snap: LockSnapshot = {
      activeBusy: sessionBusy(),
      // `anyBusy` counts the OPTIMISTIC half of a send too: the panel marks its own session
      // streaming the instant Send is clicked, while the host's `status` (the id landing in
      // `workingIds`) arrives a frame later. Without it the machine-wide lock would be clickable
      // for exactly that frame — the worst one, since a send is when a reload costs a run.
      anyBusy: session.workingIds().size > 0 || session.isActive(),
      thinkingCapable: session.thinkingCapable(),
    };
    locks.apply(snap);
    // The Follow rides the same snapshot, and this is the only place that sees every edge of it.
    syncFollowToWork(snap.activeBusy);
  }

  return { sessionBusy, applyLocks };
}
