import { describe, it, expect, vi } from "vitest";
import { createTurnEnd, type TurnEndDeps } from "./turn-end";

/**
 * A TURN IS OVER: the release is UNCONDITIONAL (it is a statement, not an edge), it reaches BOTH
 * halves the panel ORs into `sessionBusy()`, and it repairs the Follow's last paint FIRST — before
 * the clock stops and before the chrome drops the run, which is the only order in which the
 * measurement has an honest answer.
 */
function harness(opts: { following?: boolean } = {}) {
  const calls: string[] = [];
  const deps = {
    follow: {
      following: vi.fn(() => opts.following ?? true),
      setFollow: vi.fn((on: boolean) => {
        calls.push(`setFollow:${on}`);
      }),
      pinToBottom: vi.fn(() => {
        calls.push("pinToBottom");
      }),
      recoverPosition: vi.fn((atEnd: boolean) => {
        calls.push(`recoverPosition:${atEnd}`);
      }),
    },
    clock: {
      release: vi.fn(() => {
        calls.push("release");
      }),
    },
    chrome: {
      setStreaming: vi.fn((on: boolean) => {
        calls.push(`setStreaming:${on}`);
      }),
    },
    focusPrompt: vi.fn(() => {
      calls.push("focusPrompt");
    }),
  } satisfies TurnEndDeps;
  return { deps, calls, turn: createTurnEnd(deps) };
}

describe("endTurn — a turn is over", () => {
  it("repairs the last paint, then releases the session, then drops the run's chrome", () => {
    const { deps, calls, turn } = harness({ following: true });
    turn.endTurn();
    expect(calls).toEqual(["recoverPosition:true", "release", "setStreaming:false"]);
    expect(deps.clock.release).toHaveBeenCalledTimes(1);
    expect(deps.chrome.setStreaming).toHaveBeenCalledTimes(1);
    expect(deps.chrome.setStreaming).toHaveBeenCalledWith(false);
  });

  it("asks the Follow where the reader was — a reader who parked is not moved", () => {
    const { deps, turn } = harness({ following: false });
    turn.endTurn();
    expect(deps.follow.recoverPosition).toHaveBeenCalledWith(false);
  });

  it("does not touch the Follow's switch, and does not steal the caret", () => {
    const { deps, turn } = harness();
    turn.endTurn();
    expect(deps.follow.setFollow).not.toHaveBeenCalled();
    expect(deps.follow.pinToBottom).not.toHaveBeenCalled();
    expect(deps.focusPrompt).not.toHaveBeenCalled();
  });
});

describe("releaseActive — the session on screen is not working", () => {
  it("releases the clock and nothing else", () => {
    const { deps, calls, turn } = harness();
    turn.releaseActive();
    expect(calls).toEqual(["release"]);
    expect(deps.clock.release).toHaveBeenCalledTimes(1);
    expect(deps.chrome.setStreaming).not.toHaveBeenCalled();
    expect(deps.follow.recoverPosition).not.toHaveBeenCalled();
  });
});

describe("goLive — back to the live edge and back into the prompt", () => {
  it("turns the Follow on, pins to the bottom and returns the caret — in that order", () => {
    const { deps, calls, turn } = harness({ following: false });
    turn.goLive();
    expect(calls).toEqual(["setFollow:true", "pinToBottom", "focusPrompt"]);
    expect(deps.follow.setFollow).toHaveBeenCalledWith(true);
    expect(deps.follow.pinToBottom).toHaveBeenCalledTimes(1);
    expect(deps.focusPrompt).toHaveBeenCalledTimes(1);
  });

  it("says nothing about the run: it neither releases nor drops the chrome", () => {
    const { deps, turn } = harness();
    turn.goLive();
    expect(deps.clock.release).not.toHaveBeenCalled();
    expect(deps.chrome.setStreaming).not.toHaveBeenCalled();
    expect(deps.follow.recoverPosition).not.toHaveBeenCalled();
  });
});
