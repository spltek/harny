/**
 * WHICH session is on screen.
 *
 * One string, owned here because three different gestures write it and they have to agree:
 * opening a tab (`show`), closing the tab that is open (`drop`), and deleting the session that is
 * open (`handOver`). The last two move the tab ONLY when the session they are about IS the one on
 * screen — a background tab closing, or a session deleted from the manage form while another is
 * being read, is a change to the LIST, not to what the user is looking at.
 *
 * The view's protocol still names it `activeId`; the panel reads `id`, compares with `is`, and
 * never writes the string itself — the rules above are the only ways it moves.
 */
export class ActiveSession {
  private current: string | undefined;

  /** The session on screen, or nothing when the panel shows none. */
  get id(): string | undefined {
    return this.current;
  }

  /** Is THIS the session on screen? Nothing on screen is never it. */
  is(id: string): boolean {
    return this.current === id;
  }

  /** Put `id` on screen: a tab switch, or a session just opened. */
  show(id: string): void {
    this.current = id;
  }

  /**
   * `from` was on screen and is going away on behalf of `to` (a deletion, a rewind that emptied
   * it). The tab follows ONLY if `from` was the one being read; otherwise the tab stays put.
   */
  handOver(from: string, to: string | undefined): void {
    if (this.current === from) this.current = to;
  }

  /**
   * `id`'s tab is gone: the tab falls to the LAST of what is still open — the newest one in the
   * strip — or to nothing when that was the last tab. Closing a background tab moves nothing.
   */
  drop(id: string, stillOpen: string[]): void {
    if (this.current !== id) return;
    this.current = stillOpen.at(-1);
  }
}

/**
 * Is this session already open AND the one on screen? Then a gesture that asks to open or switch to
 * it has nothing left to do: `openSession` would re-read the messages, rebuild the transcript and
 * re-post the list, and `setActiveFlow` posts `switching` — which raises the veil over the very log
 * the user is reading — followed by a full `switchView`. The click is not a request to reload
 * anything. A session whose runtime is gone (closed, deleted) is NOT showing, whatever `is` still
 * says about the tab.
 */
export function isShowing(active: ActiveSession, registry: { get(id: string): unknown }, id: string): boolean {
  return active.is(id) && registry.get(id) !== undefined;
}
