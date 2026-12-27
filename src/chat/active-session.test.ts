import { describe, it, expect } from "vitest";
import { ActiveSession } from "./active-session";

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
