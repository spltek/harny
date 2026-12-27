import { describe, it, expect } from "vitest";
import { routeViewMessage, type ViewMessageHandler } from "./message-router";

/** A family that claims the types it is given and records that it was asked. */
function family(name: string, types: string[], asked: string[], handled: string[]): ViewMessageHandler {
  return {
    handles: (type) => {
      asked.push(name);
      return typeof type === "string" && types.includes(type);
    },
    handle: async (msg) => {
      handled.push(String(msg.type));
    },
  };
}

describe("routeViewMessage", () => {
  it("hands the message to the first family that CLAIMS its type", async () => {
    const asked: string[] = [];
    const handled: string[] = [];
    await routeViewMessage({ type: "getSkills" }, [
      family("config", ["getConfig"], asked, handled),
      family("settings", ["getSkills"], asked, handled),
      family("late", ["getSkills"], asked, handled),
    ]);

    expect(handled).toEqual(["getSkills"]);
    // The first family declined, the second claimed it — and the third was never asked, even
    // though it lists the same type: ONE message has ONE owner.
    expect(asked).toEqual(["config", "settings"]);
  });

  it("returns the handler's OWN promise, not a promise around it", () => {
    // Awaiting inside the router would add a microtask to every round trip; the page's timing is
    // what the reply is racing. Same object, so nothing was introduced in between.
    const owned = Promise.resolve();
    const claim: ViewMessageHandler = {
      handles: () => true,
      handle: () => owned,
    };

    expect(routeViewMessage({ type: "send" }, [claim])).toBe(owned);
  });

  it("a type nobody claims resolves quietly — an old tab is not an error", async () => {
    const asked: string[] = [];
    const handled: string[] = [];
    await expect(
      routeViewMessage({ type: "retired" }, [
        family("config", ["getConfig"], asked, handled),
        family("run", ["send"], asked, handled),
      ]),
    ).resolves.toBeUndefined();

    expect(handled).toEqual([]);
    expect(asked).toEqual(["config", "run"]);
  });

  it("a message with no type at all is still routed (and claimed by nobody)", async () => {
    const asked: string[] = [];
    const handled: string[] = [];
    await routeViewMessage({}, [family("run", ["send"], asked, handled)]);

    expect(asked).toEqual(["run"]);
    expect(handled).toEqual([]);
  });
});
