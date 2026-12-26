// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { installContextMenu, type ContextMenuDeps } from "./context-menu";

/**
 * THE TRANSCRIPT'S OWN CONTEXT MENU, and the Ctrl+click ambiguity that only exists on macOS.
 * Every rule is checked in both directions: prose inside the transcript opens OUR menu, a control
 * inside it does not, an editable field never does, and a text selection outranks every suppression.
 */
type Handler = (e: MouseEvent) => void;

function harness(opts: { mac?: boolean; selection?: boolean } = {}) {
  let handler: Handler | undefined;
  let installed: string | undefined;
  const doc = {
    addEventListener: (type: string, fn: Handler) => {
      installed = type;
      handler = fn;
    },
  } as unknown as Document;
  const clipboard = {
    showMenu: vi.fn((_x: number, _y: number) => {}),
    hasTextSelection: vi.fn(() => opts.selection ?? false),
  };
  const deps: ContextMenuDeps = { clipboard, isMac: () => opts.mac ?? false };
  installContextMenu(doc, deps);
  return { clipboard, installed, fire: (target: HTMLElement | null) => fire(handler, target) };
}

function fire(handler: Handler | undefined, target: HTMLElement | null) {
  const e = { target, clientX: 11, clientY: 22, preventDefault: vi.fn() };
  expect(handler, "no contextmenu listener was installed").toBeTypeOf("function");
  handler!(e as unknown as MouseEvent);
  return e;
}

const el = (id: string): HTMLElement => document.getElementById(id)!;

beforeEach(() => {
  document.body.innerHTML = [
    `<div id="messages">`,
    `  <p id="prose">the answer</p>`,
    `  <button id="in-btn">x</button>`,
    `  <div class="tool-header" id="in-head">tool</div>`,
    `  <textarea id="in-area"></textarea>`,
    `  <div id="in-edit" contenteditable="true"></div>`,
    `</div>`,
    `<div id="outside">`,
    `  <button id="out-btn">y</button>`,
    `  <p id="out-prose">nothing to do with the transcript</p>`,
    `  <input id="out-input">`,
    `</div>`,
  ].join("\n");
});

describe("the listener the page gets", () => {
  it("is installed on contextmenu, and a null target is ignored instead of throwing", () => {
    const { clipboard, installed, fire: fireWith } = harness();
    expect(installed).toBe("contextmenu");
    expect(() => fireWith(null)).not.toThrow();
    expect(clipboard.showMenu).not.toHaveBeenCalled();
  });
});

describe("prose inside the transcript", () => {
  it("opens OUR menu at the pointer, and suppressing the native one is the point", () => {
    const { clipboard, fire: fireWith } = harness();
    const e = fireWith(el("prose"));
    expect(clipboard.showMenu).toHaveBeenCalledWith(11, 22);
    expect(e.preventDefault).toHaveBeenCalledTimes(1);
  });

  it("opens it whether or not the platform has a native menu — the host is not a contract", () => {
    const { clipboard, fire: fireWith } = harness({ mac: true });
    fireWith(el("prose"));
    expect(clipboard.showMenu).toHaveBeenCalledTimes(1);
    // A selection inside prose is still a prose right-click: the custom menu has Copy too.
    const sel = harness({ mac: true, selection: true });
    const e = sel.fire(el("prose"));
    expect(sel.clipboard.showMenu).toHaveBeenCalledWith(11, 22);
    expect(e.preventDefault).toHaveBeenCalledTimes(1);
  });

  it("is not asked whether text is selected: the menu is opened regardless", () => {
    const { clipboard, fire: fireWith } = harness({ selection: true });
    fireWith(el("prose"));
    expect(clipboard.hasTextSelection).not.toHaveBeenCalled();
  });
});

describe("a control inside the transcript keeps the browser's own behaviour", () => {
  it("on Windows/Linux it is left completely alone", () => {
    const { clipboard, fire: fireWith } = harness();
    const e = fireWith(el("in-btn"));
    expect(clipboard.showMenu).not.toHaveBeenCalled();
    expect(e.preventDefault).not.toHaveBeenCalled();
  });

  it("a card header counts as a control, not as prose", () => {
    const { clipboard, fire: fireWith } = harness();
    fireWith(el("in-head"));
    expect(clipboard.showMenu).not.toHaveBeenCalled();
  });

  it("on macOS the native menu IS suppressed, or the Ctrl+click would be swallowed", () => {
    const { clipboard, fire: fireWith } = harness({ mac: true });
    const e = fireWith(el("in-btn"));
    expect(e.preventDefault).toHaveBeenCalledTimes(1);
    expect(clipboard.showMenu).not.toHaveBeenCalled();
  });
});

describe("outside the transcript nothing is ours", () => {
  it("prose keeps the native menu even on macOS, where Copy lives", () => {
    const { clipboard, fire: fireWith } = harness({ mac: true });
    const e = fireWith(el("out-prose"));
    expect(clipboard.showMenu).not.toHaveBeenCalled();
    expect(e.preventDefault).not.toHaveBeenCalled();
  });

  it("a control is suppressed on macOS", () => {
    const { fire: fireWith } = harness({ mac: true });
    const e = fireWith(el("out-btn"));
    expect(e.preventDefault).toHaveBeenCalledTimes(1);
  });
});

describe("a text selection is a copy request and outranks the suppression", () => {
  it("on macOS, over a control outside the transcript", () => {
    const { clipboard, fire: fireWith } = harness({ mac: true, selection: true });
    const e = fireWith(el("out-btn"));
    expect(clipboard.hasTextSelection).toHaveBeenCalledTimes(1);
    expect(e.preventDefault).not.toHaveBeenCalled();
  });

  it("even over a control INSIDE the transcript", () => {
    const { clipboard, fire: fireWith } = harness({ mac: true, selection: true });
    const e = fireWith(el("in-btn"));
    expect(clipboard.showMenu).not.toHaveBeenCalled();
    expect(e.preventDefault).not.toHaveBeenCalled();
  });
});

describe("fields the user types into", () => {
  it("a textarea inside the transcript keeps cut/copy/paste: no menu of ours, no suppression", () => {
    const { clipboard, fire: fireWith } = harness({ mac: true });
    const e = fireWith(el("in-area"));
    expect(clipboard.showMenu).not.toHaveBeenCalled();
    expect(clipboard.hasTextSelection).not.toHaveBeenCalled();
    expect(e.preventDefault).not.toHaveBeenCalled();
  });

  it("a contenteditable bubble is a field too", () => {
    const { clipboard, fire: fireWith } = harness({ mac: true });
    const e = fireWith(el("in-edit"));
    expect(clipboard.showMenu).not.toHaveBeenCalled();
    expect(e.preventDefault).not.toHaveBeenCalled();
  });

  it("an input outside the transcript is left to the browser as well", () => {
    const { fire: fireWith } = harness({ mac: true });
    const e = fireWith(el("out-input"));
    expect(e.preventDefault).not.toHaveBeenCalled();
  });
});
