/**
 * The error a promise was EXPECTED to reject with.
 *
 * `await p.catch((e) => e as Error)` reads well, but its type is `void | Error`: the value of the
 * happy path stays in the union, so every use of `err.message` needs a cast — and if the promise
 * RESOLVES, the test goes on with `undefined` and fails somewhere else, with a message about the
 * wrong thing. This says what the test means, in the type and in the failure.
 */
export async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (e) {
    return e instanceof Error ? e : new Error(String(e));
  }
  throw new Error("expected the promise to reject, but it resolved");
}
