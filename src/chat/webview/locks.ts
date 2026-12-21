/**
 * THE LOCK TABLE — the only place that decides what is inert while a run works.
 *
 * It was seven functions and three call paths, which is how the same bug got reported four times in
 * two days: each fix was right and each landed on one path. Two axes, and they are not the same
 * question:
 *
 *   · `activeBusy` — the session you are LOOKING AT is running. Everything that would change the
 *     REQUEST it already sent: the model, the mode and Parallel pills, and the numbers that frame
 *     the context (window, output, sampling).
 *   · `anyBusy` — anything at all is running. Every GEAR, because a gear is an editor of what
 *     OUTLIVES the turn (no test could make this family coherent one control at a time: the first
 *     four answers all came out different):
 *     · the door to the all-sessions manager: its rows open folders, and opening a folder reloads
 *       the window and takes every live run with it (`openSessionAt` → `openFolder` with
 *       `forceReuseWindow`). The card in the panel already does every per-folder job, so the closed
 *       door costs nothing day to day;
 *     · the providers editor: a save rewrites the endpoint and key that EVERY open run resolves on
 *       its next request — the host already refuses it while anything works (`saveProviders`);
 *     · the MCP editor: a save reconnects the server and swaps its tools under every run that has
 *       it in scope. The host's own rule is finer (a REMOVAL is refused only while a working
 *       session uses that server) and it stays the authority: the door is coarser on purpose,
 *       since an edit or an addition breaks a turn off screen just the same;
 *     · the compaction policy: stored per session, so its reach stops at the tab — but read at every
 *       turn boundary of a run already in flight, and a knob that decides when that run compacts is
 *       not something to move from behind a modal.
 *
 * Absence is a decision too: a control that no run can make inert is simply not a row — which is
 * how "is this a decision or a forgotten line?" gets an answer with no `never` rule to explain it.
 *
 * The panel owns WHERE the controls sit and what makes a session busy; this module owns the rules.
 */

/** Everything the table locks is a control the browser can disable: a button or a field. Typing it this
 *  way is what lets the loop write `.disabled` with no cast, and `el` stays non-null because every
 *  binding under the table is a cast (`as HTMLButtonElement`) or a queried list — a control the panel
 *  did not render is not a rule, and a guard for it would be a branch no test could ever reach. */
export type Lockable = HTMLButtonElement | HTMLInputElement;

/** What all the locks are decided from. Snapshotted ONCE per pass. */
export interface LockSnapshot {
  /** The session on screen is running. */
  activeBusy: boolean;
  /** Any session is running. */
  anyBusy: boolean;
  /** The model on screen declares a thinking control. */
  thinkingCapable: boolean;
}

/** One row of the lock table: a control and the rule that makes it inert. */
interface LockRule {
  el: Lockable;
  /** Locked when this is true. Written as a predicate so a compound rule (a model that cannot
   *  think AND a live run) stays on one readable line instead of a special case. */
  lock: (s: LockSnapshot) => boolean;
  /** The catalog KEY of the card, given the snapshot and whether the control is locked now. A lock
   *  is a question — "why is this greyed out?" — and the answer belongs in the same card, so the
   *  rule swaps the key instead of stacking a second (OS) tooltip on top of the first. Controls
   *  without a rule keep the key their markup carries: a disabled control still explains what it
   *  DOES, which is often enough. */
  tip?: (s: LockSnapshot, locked: boolean) => string;
}

/** The controls the table speaks for. The panel hands them over once, at load: a control the panel
 *  did not render is not a rule. */
export interface LockControls {
  /** The model dropdown (per REQUEST, so it follows the session on screen). */
  model: Lockable;
  /** The mode pill and the padlock face it swaps for its chevron while held. */
  mode: Lockable;
  modePadlock: HTMLElement;
  parallel: Lockable;
  /** The compaction toggle on the footer, and its policy gear. */
  compact: Lockable;
  compactSettings: Lockable;
  /** The request envelope: window, output, sampling, presence, frequency, guardrails, effort. */
  envelope: Lockable[];
  /** The thinking-level radios (a model that cannot think keeps them inert even with no run). */
  thinkingRadios: Lockable[];
  /** Machine-wide doors: the providers editor, the MCP editor, the all-sessions manager. */
  providers: Lockable;
  mcpConfigure: Lockable;
  sessionsGear: Lockable;
  /** The Follow: the ONE control inert the other way round (see its row below). */
  follow: Lockable;
}

export interface LockTableDeps {
  controls: LockControls;
  /** The shared hover card. */
  tip(el: HTMLElement, key: string): void;
  /** Is the MODE held by the running mode? (Parallel pins it; see policy.ts.) */
  pinned(): boolean;
}

export interface LockTable {
  /** Apply the table to a snapshot. */
  apply(snap: LockSnapshot): void;
}

export function createLockTable(deps: LockTableDeps): LockTable {
  const { controls, tip } = deps;
  const whenActive = (s: LockSnapshot): boolean => s.activeBusy;

  /** The ONE row whose lock also has a FACE (`showModeLock`), kept by NAME because `apply`
   *  reconciles that face on every pass, whatever the table does: a face updated only when its row
   *  is visited is a face that can freeze on the last run. Same predicate OBJECT as the row below
   *  it, so the pill and its padlock are consulted from one expression, never from a copy. */
  const modeLock: LockRule = {
    el: controls.mode,
    lock: (s) => s.activeBusy && deps.pinned(),
  };

  const LOCKS: readonly LockRule[] = [
    // ── the model: per REQUEST, so the dropdown follows the session on screen ──
    { el: controls.model, lock: whenActive }, // its card names the current model (config push)
    // ── the manager that edits PROVIDERS: machine-wide, like the save behind it ──
    // A provider edit rewrites the endpoint and key every open run resolves on its NEXT request, so
    // the host refuses the save while ANY session works. The door follows the same axis: the form
    // is only worth opening when it can be saved.
    {
      el: controls.providers,
      lock: (s) => s.anyBusy,
      tip: (_s, locked) => (locked ? "locked.gear" : "providers.configure"),
    },
    // ── the tool list: saving a server reconnects it and swaps the tools of any turn in flight ──
    // Machine-wide for the same reason as the providers editor above, and the host draws the line
    // narrowly (it refuses a REMOVAL only when a working session uses that server,
    // `saveMcpServers`): an edit or an addition still reconnects the server under every run that has
    // it in scope. The fine rule stays the host's; the door is coarser on purpose, because a gear
    // that opens onto a save which can break somebody else's turn is a promise the panel cannot
    // keep either.
    {
      el: controls.mcpConfigure,
      lock: (s) => s.anyBusy,
      tip: (_s, locked) => (locked ? "locked.mcp" : "mcp.configure"),
    },
    // ── a run is born with its Parallel setting, and keeps its mode for as long as that setting
    //    makes a switch unsafe (see Agent.turnMode / Agent.runDelegation) ──
    // Parallel is ALWAYS locked by a run: it is frozen to the last tool result, and freeing it would
    // offer a switch that half the run could never take. The MODE is locked only when the run can
    // be broken by the switch — with Parallel OFF the run re-reads the mode at every turn boundary,
    // so the click lands on the next turn and the pill says so; with Parallel ON there is a
    // sub-agent in flight whose contract would stop being true, so the click can only land on the
    // NEXT run. `pinned()` is the fallback for the very first lock (setStreaming(true) applies the
    // table before the snapshot is read): at the instant a run starts, the choice IS what the run
    // uses. Named above (`modeLock`) because it is the one row that also has a face to keep in step.
    modeLock,
    { el: controls.parallel, lock: whenActive },
    // ── compaction ──
    { el: controls.compact, lock: whenActive },
    // The policy is per SESSION (written to `rt.sessionId`), so its reach stops at this tab — and it
    // still moves on `anyBusy`, with the rest of the gear family: the value is read at every turn
    // boundary of a run already in flight, and the numbers stay legible in the footer label and the
    // context bar while the card is shut. The reason goes on the tooltip exactly like the other
    // three: a gear that is greyed with nothing to say is the question this table exists to answer.
    {
      el: controls.compactSettings,
      lock: (s) => s.anyBusy,
      tip: (_s, locked) => (locked ? "locked.compact" : "compact.policy"),
    },
    // ── the request envelope, fixed for the run ──
    ...controls.envelope.map((el): LockRule => ({ el, lock: whenActive })),
    // A model that cannot think AND a live run: the lock is still this table's business.
    ...controls.thinkingRadios.map((el): LockRule => ({ el, lock: (s) => s.activeBusy || !s.thinkingCapable })),
    // ── the ONE control on the machine-wide axis: the door to EVERY other session ──
    // The card above already does everything for THIS folder's sessions — rename, branch, delete —
    // inert only on the rows that are working, so nothing the panel offers day to day is lost while
    // a run works. What the manager adds is the rows of OTHER folders, and those rows open folders:
    // `openSessionAt` → `vscode.openFolder(…, { forceReuseWindow: true })` reloads the window and
    // takes every live run with it, this tab's included. The lock sits on the DOOR and not on the
    // click that reloads, because with the door shut there is no row to press — and with the modal
    // open nothing can start a run from behind it.
    {
      el: controls.sessionsGear,
      lock: (s) => s.anyBusy,
      tip: (_s, locked) => (locked ? "sessions.manageBusy" : "sessions.manage"),
    },
    // ── the Follow: the ONE control that is inert the other way round ──
    // It is the light of a LIVE edge, so it exists only while the session on screen works: locked
    // when idle (and its card says why), and an `aria-pressed` switch for as long as a run is
    // writing into the box. Every other lock protects the request a run already sent; this one
    // protects a state that would otherwise describe an edge nobody is writing to.
    {
      el: controls.follow,
      lock: (s) => !s.activeBusy,
      tip: (_s, locked) => (locked ? "transcript.follow.idle" : "transcript.follow"),
    },
  ];

  function apply(snap: LockSnapshot): void {
    for (const rule of LOCKS) {
      const locked = rule.lock(snap);
      rule.el.disabled = locked;
      if (rule.tip) tip(rule.el, rule.tip(snap, locked));
    }
    // The one lock with a FACE, reconciled on EVERY pass and after the loop: from its own rule, so a
    // pass that finds no run clears the face instead of leaving the last run's on screen, and never
    // from a value carried across the loop (a row that moved would freeze it there for good).
    showModeLock(modeLock.lock(snap));
  }

  /**
   * THE PADLOCK — the ONE control that says "held", and only where being greyed out cannot explain
   * itself.
   *
   * Every other lock in the table is a consequence of one visible fact: a run is working, so the
   * request it already sent is frozen (model, envelope, gear managers). The card says it, and a
   * reader who finds the model grey has nowhere else to look, because there is nowhere else it
   * could come from. The MODE is the exception twice over: its cause is ANOTHER PILL on the same
   * row (Parallel), which nothing on the mode pill points at, and its value is a choice for the
   * NEXT run as much as for this one, so dimming it reads as "this is off" rather than "this is
   * kept".
   *
   * So while Parallel holds the mode for a live run, the chevron - a menu that will not open, i.e.
   * a promise the pill cannot keep - gives way to a padlock, and the pill relaxes the 45 % wash it
   * shares with the genuinely unavailable controls. Only the MODE: the padlock belongs on what is
   * held, not on the switch that holds it.
   *
   * Nothing here re-reads the rule: `apply` evaluates the row's own predicate on its snapshot and
   * hands over the verdict, so the pill and its face can never disagree about when a run holds the
   * mode — and nothing in this function knows what makes a run hold it.
   */
  function showModeLock(locked: boolean): void {
    controls.mode.classList.toggle("is-locked", locked);
    controls.modePadlock.classList.toggle("hidden", !locked);
  }

  return { apply };
}
