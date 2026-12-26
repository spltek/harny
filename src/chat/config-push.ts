/**
 * Coalescing window for BACKGROUND config pushes (see `ConfigPush.soon`): a burst
 * of usage reports collapses into one build+post. Small enough to be invisible,
 * large enough to swallow a whole turn's worth of noise from several sessions.
 */
export const CONFIG_COALESCE_MS = 120;

export interface ConfigPushDeps {
  /** Build the config payload. Awaited: `buildConfig` reads live session state,
   *  so an older build can resolve AFTER a newer one. */
  build(): Promise<unknown>;
  /** Hand a fresh config to the webview, stamped with the seq it was built for. */
  post(config: unknown, seq: number): void;
  /** A failed push is logged, never thrown: the next push recovers the UI. */
  log(message: string, error: unknown): void;
}

/**
 * The panel's `config` channel. It owns the ONE monotonic id every payload the
 * webview may see is stamped with (an immediate push, a coalesced one, and the
 * `switchView` posted by another path) and the ONE coalescing timer: a burst of
 * background changes costs a single build + post.
 *
 * Monotonic ids exist because building a config is async: an older build can
 * resolve after a newer one and would clobber the UI (e.g. revert the mode).
 */
export class ConfigPush {
  private seq = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly deps: ConfigPushDeps) {}

  /** Next id for a payload of ANOTHER type (`switchView`) that shares this counter:
   *  taking one also invalidates a config push still in flight. */
  nextSeq(): number {
    return ++this.seq;
  }

  /** Build and post a config NOW. Never rejects: a failure is logged. */
  async now(): Promise<void> {
    try {
      const seq = ++this.seq;
      const config = await this.deps.build();
      // Drop a STALE result: an older `buildConfig` can resolve after a newer one.
      if (seq !== this.seq) return;
      this.deps.post(config, seq);
    } catch (e) {
      this.deps.log("pushConfig failed", e);
    }
  }

  /** The coalesced variant for BACKGROUND pushes (a usage report from a session you
   *  are not watching, a compaction that is not on screen): N calls in a burst
   *  collapse into ONE build + ONE post. */
  soon(): void {
    if (this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.now();
    }, CONFIG_COALESCE_MS);
    this.timer.unref?.();
  }

  /** Cancel the pending push: the panel is going away and nobody is listening. */
  dispose(): void {
    if (this.timer === undefined) return;
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}
