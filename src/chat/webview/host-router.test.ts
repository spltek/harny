// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from "vitest";
import { createHostRouter, type HostHandler } from "./host-router";

/** One router per test: `window` is shared, so the listener goes away in `afterEach`. */
const listeners: EventListener[] = [];
const realAdd = window.addEventListener.bind(window);

function listen(deps: Parameters<typeof createHostRouter>[0]): void {
  window.addEventListener = function (type: string, fn: EventListener, options?: unknown) {
    if (type === "message") listeners.push(fn);
    return (realAdd as (t: string, f: EventListener, o?: unknown) => void)(type, fn, options);
  } as typeof window.addEventListener;
  try {
    createHostRouter(deps);
  } finally {
    window.addEventListener = realAdd;
  }
}

/** What the host says: `MessageEvent` with the payload as its `data`. */
function host(data: unknown): void {
  window.dispatchEvent(new MessageEvent("message", { data }));
}

afterEach(() => {
  for (const fn of listeners.splice(0)) window.removeEventListener("message", fn);
});

function setup(activeId = "S1") {
  const seen: string[] = [];
  const routes: Record<string, HostHandler> = {
    textDelta: (msg) => seen.push("textDelta:" + msg.content),
  };
  const bypass: Record<string, HostHandler> = {
    steerReturned: (msg) => seen.push("steerReturned:" + msg.text),
  };
  listen({ activeId: () => activeId, bypass, routes });
  return { seen };
}

describe("the host router", () => {
  it("hands a message to the route its type names", () => {
    const { seen } = setup();
    host({ type: "textDelta", sessionId: "S1", content: "hi" });
    expect(seen).toEqual(["textDelta:hi"]);
  });

  it("ignores a message whose body is null or missing (the listener must not throw)", () => {
    const { seen } = setup();
    expect(() => host(null)).not.toThrow();
    host(undefined);
    expect(seen).toEqual([]);
  });

  it("drops a message addressed to ANOTHER session, and keeps one that names none", () => {
    const { seen } = setup();
    host({ type: "textDelta", sessionId: "S2", content: "theirs" });
    expect(seen).toEqual([]);
    // A message that names no session at all is not session-scoped: the panel answers it.
    host({ type: "textDelta", content: "ours" });
    expect(seen).toEqual(["textDelta:ours"]);
  });

  it("filters on a STRING sessionId only: any other value names no session to compare", () => {
    const { seen } = setup();
    host({ type: "textDelta", sessionId: 1, content: "numeric" });
    expect(seen).toEqual(["textDelta:numeric"]);
  });

  it("routes a bypass message BEFORE the session filter (it names its own session)", () => {
    const { seen } = setup();
    host({ type: "steerReturned", sessionId: "S9", text: "typed elsewhere" });
    expect(seen).toEqual(["steerReturned:typed elsewhere"]);
  });

  it("leaves a type no table knows alone, without throwing", () => {
    const { seen } = setup();
    expect(() => host({ type: "whoKnows", sessionId: "S1" })).not.toThrow();
    expect(seen).toEqual([]);
  });

  it("does not mistake an Object.prototype member for a route", () => {
    const { seen } = setup();
    // `toString` is on the table's prototype: calling it would hand the payload in as `this`
    // and report a handled message.
    expect(() => host({ type: "toString", sessionId: "S1" })).not.toThrow();
    expect(() => host({ type: "constructor", sessionId: "S1" })).not.toThrow();
    expect(seen).toEqual([]);
  });

  it("needs a STRING type, not just a truthy one — an array must not coerce into a route name", () => {
    const { seen } = setup();
    expect(() => host({ type: 0, sessionId: "S1" })).not.toThrow();
    expect(() => host({ sessionId: "S1" })).not.toThrow();
    // `Object.hasOwn(table, ["textDelta"])` coerces the array to the string and WOULD find the
    // route: only a plain string may name one.
    host({ type: ["textDelta"], sessionId: "S1", content: "coerced" });
    expect(seen).toEqual([]);
  });

  it("runs the active session's id at dispatch time, not at wiring time", () => {
    const seen: string[] = [];
    let active: string | undefined = "S1";
    listen({
      activeId: () => active,
      bypass: {},
      routes: { textDelta: (msg) => seen.push(msg.content) },
    });
    active = "S2";
    host({ type: "textDelta", sessionId: "S1", content: "left behind" });
    expect(seen).toEqual([]);
    host({ type: "textDelta", sessionId: "S2", content: "now" });
    expect(seen).toEqual(["now"]);
  });

  it("answers a message once per dispatch (no double call from the two tables)", () => {
    const spy = vi.fn();
    listen({ activeId: () => "S1", bypass: {}, routes: { textDelta: spy } });
    host({ type: "textDelta", sessionId: "S1" });
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
