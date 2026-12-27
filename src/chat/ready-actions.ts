import { debugLog } from "../logger";

/**
 * Gestures that arrived BEFORE the page could show them.
 *
 * Activation happens before the first `resolveWebviewView` (the panel may not even be visible) and
 * the page HTML is sent asynchronously, so a `postMessage` in that window lands nowhere: a modal
 * opened that way would simply never appear. Until the page says it is there, the action waits
 * here; the drain runs what was waiting, in the order it arrived, exactly once.
 */
export class ReadyActions {
  private readonly waiting: Array<() => void> = [];

  /** Keep `action` until the page can show it. */
  add(action: () => void): void {
    this.waiting.push(action);
  }

  /**
   * Run everything that was waiting. One throwing action must NOT take the panel — or the actions
   * behind it — down with it: it is logged and the rest still get their turn. What an action adds
   * WHILE the drain runs waits for the next one.
   */
  drain(): void {
    for (const action of this.waiting.splice(0)) {
      try {
        action();
      } catch (e) {
        debugLog("deferred panel action failed", e);
      }
    }
  }
}
