// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createPromptEvents, type PromptEventsDeps } from "./prompt-events";

/**
 * THE PROMPT'S OWN EVENTS: a paste is swallowed by the attachment gesture (never typed as text),
 * the drop is installed beside it, one `input` event does TWO jobs (measure + slash predicate), a
 * resize gesture measures ONCE per frame, a hidden tab remembers where the reader was and a
 * visible one flushes and recovers — and the box claims only the two keys that are its own: Enter
 * (unless Shift) sends, Esc stops a run that is live and never touches an overlay's Esc.
 */
function harness(opts: { overlay?: boolean; resumeAtEnd?: boolean; disabled?: boolean } = {}) {
  const input = document.createElement("textarea");
  document.body.appendChild(input);
  const button = document.createElement("button");
  button.disabled = opts.disabled ?? false;
  const messages = document.createElement("div");
  messages.innerHTML =
    '<div class="msg tool">a</div><div class="msg tool subagent">b</div>' +
    '<div class="msg tool subagent">c</div><div class="msg assistant">d</div>';
  document.body.appendChild(messages);

  const calls: string[] = [];
  const deps = {
    input,
    attach: {
      handlePaste: vi.fn(() => {
        calls.push("paste");
        return Promise.resolve();
      }),
      installDragAndDrop: vi.fn(),
    },
    resize: vi.fn(() => {
      calls.push("resize");
    }),
    slash: {
      update: vi.fn(() => {
        calls.push("slash.update");
      }),
      handleKey: vi.fn(() => false),
    },
    typing: {
      steer: { holdIfModifier: vi.fn(() => calls.push("hold")) },
      send: { press: vi.fn(() => calls.push("press")) },
    },
    keyboard: { isOverlayVisible: vi.fn(() => opts.overlay ?? false) },
    abort: {
      button,
      post: vi.fn(() => {
        calls.push("abort");
      }),
    },
    hidden: {
      turn: { flush: vi.fn(() => calls.push("turn.flush")) },
      subAgents: {
        flush: vi.fn((scope: Element) => calls.push(`sub.flush:${scope.textContent}`)),
      },
      messages,
      follow: {
        rememberGap: vi.fn(() => calls.push("rememberGap")),
        resumeFromHidden: vi.fn(() => {
          calls.push("resume");
          return opts.resumeAtEnd ?? true;
        }),
        recoverPosition: vi.fn((atEnd: boolean, otherwise?: () => void) => {
          calls.push(`recover:${atEnd}`);
          otherwise?.();
        }),
        syncLedger: vi.fn(() => calls.push("syncLedger")),
      },
    },
  } satisfies PromptEventsDeps;

  const events = createPromptEvents(deps);
  events.install(window, document);
  return { deps, calls, input, button, events };
}

/** A keydown the way the box sees it: the target, the key, and whether it was prevented. */
function key(el: HTMLElement, init: KeyboardEventInit): KeyboardEvent {
  const e = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  el.dispatchEvent(e);
  return e;
}

function visibility(state: DocumentVisibilityState): void {
  Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
  document.body.innerHTML = "";
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (globalThis as unknown as { ResizeObserver?: unknown }).ResizeObserver;
});

describe("install — the gestures the box is the target of", () => {
  it("hands a paste to the attachment gesture (a path-like paste must not be typed as text)", () => {
    const { deps, input } = harness();
    input.dispatchEvent(new Event("paste", { bubbles: true, cancelable: true }));
    expect(deps.attach.handlePaste).toHaveBeenCalledTimes(1);
    expect(deps.attach.handlePaste).toHaveBeenCalledWith(expect.any(Event));
  });

  it("installs the drop gesture", () => {
    const { deps } = harness();
    expect(deps.attach.installDragAndDrop).toHaveBeenCalledTimes(1);
  });

  it("does TWO jobs on one `input` event: measure the box and re-read the slash predicate", () => {
    const { deps, calls, input } = harness();
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(deps.resize).toHaveBeenCalledTimes(1);
    expect(deps.slash.update).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(["resize", "slash.update"]);
  });
});

describe("install — the measure is COALESCED, one per frame", () => {
  it("a burst of window resizes measures once, on the frame", async () => {
    const { deps } = harness();
    window.dispatchEvent(new Event("resize"));
    window.dispatchEvent(new Event("resize"));
    window.dispatchEvent(new Event("resize"));
    // Nothing is measured under the hand: the read happens on the frame.
    expect(deps.resize).not.toHaveBeenCalled();
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    expect(deps.resize).toHaveBeenCalledTimes(1);
  });

  it("the box's own ResizeObserver feeds the same coalesced measure", async () => {
    const observed: Element[] = [];
    const callbacks: (() => void)[] = [];
    class Fake {
      constructor(cb: () => void) {
        callbacks.push(cb);
      }
      observe(el: Element): void {
        observed.push(el);
      }
    }
    vi.stubGlobal("ResizeObserver", Fake);
    const { deps, input } = harness();
    expect(observed).toEqual([input]);
    expect(callbacks).toHaveLength(1);
    callbacks[0]();
    callbacks[0]();
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    expect(deps.resize).toHaveBeenCalledTimes(1);
  });
});

describe("install — a hidden tab and the way back", () => {
  it("going AWAY only remembers where the reader was — nothing is flushed, nothing is moved", () => {
    const { deps, calls } = harness();
    visibility("hidden");
    expect(calls).toEqual(["rememberGap"]);
    expect(deps.hidden.turn.flush).not.toHaveBeenCalled();
    expect(deps.hidden.follow.recoverPosition).not.toHaveBeenCalled();
  });

  it("coming BACK flushes the turn and every sub-agent bubble, then recovers the position", () => {
    const { deps, calls } = harness({ resumeAtEnd: true });
    visibility("visible");
    expect(calls).toEqual(["turn.flush", "sub.flush:b", "sub.flush:c", "resume", "recover:true", "syncLedger"]);
    expect(deps.hidden.follow.recoverPosition).toHaveBeenCalledWith(true, deps.hidden.follow.syncLedger);
  });

  it("a reader who had PARKED gets the recovery answer `false` — and the ledger as the fallback", () => {
    const { deps, calls } = harness({ resumeAtEnd: false });
    visibility("visible");
    expect(calls).toContain("recover:false");
    expect(deps.hidden.follow.recoverPosition).toHaveBeenCalledWith(false, deps.hidden.follow.syncLedger);
  });
});

describe("install — Enter sends (unless Shift)", () => {
  it("Enter: prevents the newline, holds the modifier, presses send", () => {
    const { deps, calls, input } = harness();
    const e = key(input, { key: "Enter" });
    expect(e.defaultPrevented).toBe(true);
    expect(calls).toEqual(["hold", "press"]);
    expect(deps.typing.steer.holdIfModifier).toHaveBeenCalledWith(e);
    expect(deps.typing.send.press).toHaveBeenCalledTimes(1);
  });

  it("Shift+Enter leaves the newline alone and sends nothing", () => {
    const { deps, input } = harness();
    const e = key(input, { key: "Enter", shiftKey: true });
    expect(e.defaultPrevented).toBe(false);
    expect(deps.typing.steer.holdIfModifier).not.toHaveBeenCalled();
    expect(deps.typing.send.press).not.toHaveBeenCalled();
  });

  it("a key the slash menu CLAIMS is consumed whole: it neither sends nor newlines", () => {
    const { deps, input } = harness();
    deps.slash.handleKey.mockReturnValue(true);
    const e = key(input, { key: "Enter" });
    expect(deps.slash.handleKey).toHaveBeenCalledWith(e);
    expect(e.defaultPrevented).toBe(false);
    expect(deps.typing.send.press).not.toHaveBeenCalled();
  });

  it("any other key does nothing at all", () => {
    const { deps, calls, input } = harness();
    key(input, { key: "a" });
    expect(calls).toEqual([]);
    expect(deps.hidden.follow.rememberGap).not.toHaveBeenCalled();
  });
});

describe("install — Esc stops a run that is live, and ONLY that", () => {
  it("No overlay and the Stop button live: the host is told to abort", () => {
    const { deps, input } = harness({ disabled: false });
    key(input, { key: "Escape" });
    expect(deps.keyboard.isOverlayVisible).toHaveBeenCalledTimes(1);
    expect(deps.abort.post).toHaveBeenCalledTimes(1);
  });

  it("an open overlay owns Esc: the run is NOT stopped", () => {
    const { deps, input } = harness({ overlay: true });
    key(input, { key: "Escape" });
    expect(deps.abort.post).not.toHaveBeenCalled();
  });

  it("a disabled Stop button means nothing is running: no abort is posted", () => {
    const { deps, input } = harness({ disabled: true });
    key(input, { key: "Escape" });
    expect(deps.keyboard.isOverlayVisible).toHaveBeenCalledTimes(1);
    expect(deps.abort.post).not.toHaveBeenCalled();
  });
});
