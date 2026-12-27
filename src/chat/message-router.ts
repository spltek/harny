/**
 * WHO gets a message from the page.
 *
 * The panel's page talks to the host in one flat stream of `{ type: … }` objects; each family of
 * messages is a handler that knows its own types. The route is the ORDER the handlers are asked
 * in, and two things about it are rules rather than plumbing:
 *
 *   - the first family that CLAIMS the type handles it, and the promise it returns is handed back
 *     UNTOUCHED. Awaiting it here would add a microtask to every round trip, and the page's own
 *     timing is what the reply is racing;
 *   - nothing claiming it is not an error: a message for a family that no longer exists is
 *     answered with a resolved promise, because the page has no way to act on a rejection and
 *     logging it would only make an old tab noisy.
 *
 * Declared FACADE: the handlers belong to the provider and are built there; this owns no state.
 */

export interface ViewMessageHandler {
  /** Does this family own the type? */
  handles(type: unknown): boolean;
  /** Handle it, returning the promise the caller must own. */
  handle(msg: any): Promise<void>;
}

/** Route one message from the page: the FIRST handler that claims its type owns it. */
export function routeViewMessage(msg: { type?: unknown }, handlers: ViewMessageHandler[]): Promise<void> {
  for (const handler of handlers) {
    if (handler.handles(msg.type)) return handler.handle(msg);
  }
  return Promise.resolve();
}
