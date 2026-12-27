import { describe, it, expect } from "vitest";
import { ActiveSession, isShowing } from "./active-session";

/** A panel with `id` on screen. */
function showing(id: string): ActiveSession {
  const active = new ActiveSession();
  active.show(id);
  return active;
}

describe("ActiveSession", () => {
  it("starts with nothing on screen, and nothing is nobody's session", () => {
    const active = new ActiveSession();

    expect(active.id).toBeUndefined();
    expect(active.is("a")).toBe(false);
  });

  it("remembers who was shown, and only that one is on screen", () => {
    const active = showing("a");

    expect(active.id).toBe("a");
    expect(active.is("a")).toBe(true);
    expect(active.is("b")).toBe(false);
    expect(active.is("")).toBe(false);
  });

  it("a switch replaces what was on screen", () => {
    const active = showing("a");
    active.show("b");

    expect(active.id).toBe("b");
    expect(active.is("a")).toBe(false);
  });

  it("handing over FOLLOWS the open session only when it was the one being read", () => {
    const active = showing("a");
    active.handOver("a", "b");
    expect(active.id).toBe("b");

    // A deletion elsewhere is a change to the list, not to the tab.
    active.handOver("c", "d");
    expect(active.id).toBe("b");

    // …and handing over to nothing leaves the panel with no session.
    active.handOver("b", undefined);
    expect(active.id).toBeUndefined();
  });

  it("closing the open tab falls to the LAST still open — the newest in the strip", () => {
    const active = showing("b");
    active.drop("b", ["a", "c", "d"]);

    expect(active.id).toBe("d");
  });

  it("closing the last tab leaves nothing on screen", () => {
    const active = showing("b");
    active.drop("b", []);

    expect(active.id).toBeUndefined();
  });

  it("closing a background tab moves nothing", () => {
    const active = showing("a");
    active.drop("b", ["c"]);

    expect(active.id).toBe("a");
  });
});

describe("isShowing", () => {
  const registryWith = (...ids: string[]) => ({ get: (id: string) => (ids.includes(id) ? {} : undefined) });

  it("is true only for the session on screen whose runtime is still alive", () => {
    expect(isShowing(showing("a"), registryWith("a", "b"), "a")).toBe(true);
  });

  it("is false for a session that is open but not on screen", () => {
    expect(isShowing(showing("a"), registryWith("a", "b"), "b")).toBe(false);
  });

  it("is false for the session on screen when its runtime is gone (closed, deleted)", () => {
    expect(isShowing(showing("a"), registryWith("b"), "a")).toBe(false);
  });

  it("is false when nothing is on screen, even for a session that is open", () => {
    expect(isShowing(new ActiveSession(), registryWith("a"), "a")).toBe(false);
  });
});
