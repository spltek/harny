/**
 * Coalesce a burst of `input` events (a slider drag) into one call per frame.
 *
 * Shared by the panel and the modules that own a slider (compaction policy): the trailing call is
 * what the host sees, so a drag becomes one message per frame instead of one per pixel.
 */
export function rafThrottle(fn: () => void): () => void {
  let pending = false;
  return () => {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      fn();
    });
  };
}
