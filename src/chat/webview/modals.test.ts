// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import { createAlertModal, createNameModal, type AlertField, type AlertModal, type NameModal } from "./modals";

/**
 * The two dialogs the host ASKS for, on their own.
 *
 * The panel's tests already walk the whole webview (message in → click → message out); these pin
 * what THIS module owns, which is the PROTOCOL: every way out of a dialog has to answer with the
 * same `modalId`, and a question with numbers must answer with the numbers, not with `true`.
 */

let post: ReturnType<typeof vi.fn<(message: unknown) => void>>;
let alert: AlertModal;
let name: NameModal;
let sessions: { id: string; name?: string }[];

const html = `
  <div id="alert-modal" class="hidden">
    <div class="alert-backdrop"></div>
    <div class="alert-card">
      <h3 id="alert-title"></h3>
      <div id="alert-message"></div>
      <div id="alert-fields" class="alert-fields hidden"></div>
      <div class="alert-actions">
        <button id="alert-cancel" class="secondary">Cancel</button>
        <button id="alert-ok">OK</button>
      </div>
    </div>
  </div>
  <div id="name-modal" class="hidden">
    <div class="name-modal-backdrop"></div>
    <div class="name-modal-card">
      <h3 id="name-modal-title"></h3>
      <input id="name-input" type="text" />
      <div id="name-error"></div>
      <div class="name-modal-actions">
        <button id="name-cancel" class="secondary">Cancel</button>
        <button id="name-ok">Create</button>
      </div>
    </div>
  </div>`;

const el = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

beforeEach(() => {
  document.body.innerHTML = html;
  post = vi.fn<(message: unknown) => void>();
  sessions = [{ id: "s1", name: "Existing" }];
  alert = createAlertModal({ post });
  name = createNameModal({ post, sessions: () => sessions });
});

describe("the alert", () => {
  const ask = (extra: Partial<Parameters<AlertModal["open"]>[0]> = {}): void =>
    alert.open({ modalId: 7, kind: "alert", title: "T", message: "M", ...extra });

  it("starts closed and opens on request", () => {
    expect(alert.isOpen()).toBe(false);
    ask({ alertKind: "confirm" });
    expect(alert.isOpen()).toBe(true);
    expect(el("alert-title").textContent).toBe("T");
    expect(el("alert-message").textContent).toBe("M");
  });

  it("answers OK with `true` and Cancel with `false`, both under the same id", () => {
    ask({ alertKind: "confirm" });
    el<HTMLButtonElement>("alert-ok").click();
    expect(post).toHaveBeenCalledWith({ type: "modalResponse", id: 7, value: true });

    ask({ alertKind: "confirm" });
    el<HTMLButtonElement>("alert-cancel").click();
    expect(post).toHaveBeenLastCalledWith({ type: "modalResponse", id: 7, value: false });
    expect(alert.isOpen()).toBe(false);
  });

  it("a question posts nothing when closed twice, and hides Cancel when there is no question", () => {
    ask();
    expect(el<HTMLButtonElement>("alert-cancel").style.display).toBe("none");
    el<HTMLButtonElement>("alert-ok").click();
    el<HTMLButtonElement>("alert-ok").click();
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("builds the extra answers from the request, disabled ones included", () => {
    ask({
      alertKind: "confirm",
      extraActions: [
        { value: "rewind", text: "Rewind", disabled: true },
        { value: "delete", text: "Delete" },
      ],
    });
    const buttons = [...document.querySelectorAll<HTMLButtonElement>(".alert-extra")];
    expect(buttons.map((b) => b.textContent)).toEqual(["Rewind", "Delete"]);
    expect(buttons[0].disabled).toBe(true);
    buttons[1].click();
    expect(post).toHaveBeenCalledWith({ type: "modalResponse", id: 7, value: "delete" });
  });

  it("asks a second step before executing a destructive answer, and posts THAT answer", () => {
    ask({
      alertKind: "confirm",
      confirmText: "Delete session",
      extraActions: [
        {
          value: "delete",
          text: "Delete",
          confirm: { title: "Really?", message: "The transcript goes with it.", confirmText: "Yes, delete" },
        },
      ],
    });
    const del = document.querySelector<HTMLButtonElement>(".alert-extra")!;
    del.click();
    // Nothing is posted yet: the same dialog now asks the one question that matters.
    expect(post).not.toHaveBeenCalled();
    expect(el("alert-title").textContent).toBe("Really?");
    expect(el<HTMLButtonElement>("alert-ok").textContent).toBe("Yes, delete");
    expect(el<HTMLButtonElement>("alert-ok").classList.contains("danger")).toBe(true);
    expect(document.querySelectorAll(".alert-extra")).toHaveLength(0);
    el<HTMLButtonElement>("alert-ok").click();
    expect(post).toHaveBeenCalledWith({ type: "modalResponse", id: 7, value: "delete" });
  });

  it("a destructive PRIMARY answer confirms first: Cancel does not post `true`", () => {
    ask({
      alertKind: "confirm",
      confirm: { title: "Sure?", message: "Gone is gone." },
    });
    el<HTMLButtonElement>("alert-ok").click();
    expect(post).not.toHaveBeenCalled();
    expect(el("alert-title").textContent).toBe("Sure?");
    el<HTMLButtonElement>("alert-cancel").click();
    expect(post).toHaveBeenCalledWith({ type: "modalResponse", id: 7, value: false });

    ask({ alertKind: "confirm", confirm: { title: "Sure?", message: "Gone is gone." } });
    el<HTMLButtonElement>("alert-ok").click();
    el<HTMLButtonElement>("alert-ok").click();
    expect(post).toHaveBeenLastCalledWith({ type: "modalResponse", id: 7, value: true });
  });

  it("a question with FIELDS answers with the numbers, the box being the truth", () => {
    ask({
      alertKind: "confirm",
      fields: [{ key: "contextWindow", label: "Context window", min: 0, max: 128000, step: 1000, value: 32768 }],
    });
    // The slider snaps to its step; the box keeps what the host detected.
    const range = el("alert-fields").querySelector<HTMLInputElement>(".num-range")!;
    const box = el("alert-fields").querySelector<HTMLInputElement>(".num-input")!;
    expect(box.value).toBe("32768");
    expect(range.value).toBe("32768");
    // Typing a legal number and leaving the box (what a click on OK does first) carries it.
    box.value = "64000";
    box.dispatchEvent(new Event("input"));
    box.dispatchEvent(new Event("blur"));
    el<HTMLButtonElement>("alert-ok").click();
    expect(post).toHaveBeenCalledWith({
      type: "modalResponse",
      id: 7,
      value: { contextWindow: 64000 },
    });

    // Moving the slider moves the agreement point.
    ask({
      alertKind: "confirm",
      fields: [{ key: "contextWindow", label: "C", min: 0, max: 128000, step: 1000, value: 8000 }],
    });
    const r = el("alert-fields").querySelector<HTMLInputElement>(".num-range")!;
    r.value = "16000";
    r.dispatchEvent(new Event("input"));
    el<HTMLButtonElement>("alert-ok").click();
    expect(post).toHaveBeenLastCalledWith({
      type: "modalResponse",
      id: 7,
      value: { contextWindow: 16000 },
    });
  });

  it("clears the fields when the dialog closes, so the next alert starts empty", () => {
    ask({
      alertKind: "confirm",
      fields: [{ key: "k", label: "L", min: 0, max: 10, step: 1, value: 5 }],
    });
    el<HTMLButtonElement>("alert-cancel").click();
    expect(el("alert-fields").children).toHaveLength(0);
    expect(el("alert-fields").innerHTML).toBe("");
    expect(el("alert-fields").classList.contains("hidden")).toBe(true);

    ask({ alertKind: "confirm" });
    el<HTMLButtonElement>("alert-ok").click();
    expect(post).toHaveBeenLastCalledWith({ type: "modalResponse", id: 7, value: true });
  });

  const askNumbers = (over: Partial<AlertField> = {}): { range: HTMLInputElement; box: HTMLInputElement } => {
    ask({
      alertKind: "confirm",
      fields: [{ key: "k", label: "Context window", min: 0, max: 128000, step: 1000, value: 32768, ...over }],
    });
    const strip = el("alert-fields");
    return {
      range: strip.querySelector<HTMLInputElement>(".num-range")!,
      box: strip.querySelector<HTMLInputElement>(".num-input")!,
    };
  };

  it("builds the numeric row the request describes, tooltip on BOTH halves", () => {
    ask({
      alertKind: "confirm",
      fields: [
        {
          key: "k",
          label: "Context window",
          min: 0,
          max: 128000,
          step: 1000,
          value: 32768,
          hintKey: "cw.why",
          hintArgs: { min: 1 },
        },
      ],
    });
    const strip = el("alert-fields");
    expect(strip.classList.contains("hidden")).toBe(false);
    expect(strip.childNodes).toHaveLength(1);
    const row = strip.querySelector<HTMLElement>(".alert-field")!;
    expect(row.querySelector(".alert-field-label span")!.textContent).toBe("Context window");
    expect(row.querySelector(".range-label")!.textContent).toBe("(0 → 128k)");
    expect(row.querySelector(".num-row")).not.toBeNull();
    const range = row.querySelector<HTMLInputElement>(".num-range")!;
    const box = row.querySelector<HTMLInputElement>(".num-input")!;
    expect(range.type).toBe("range");
    expect(range.min).toBe("0");
    expect(range.max).toBe("128000");
    expect(range.step).toBe("1000");
    expect(box.type).toBe("text");
    expect(box.inputMode).toBe("numeric");
    // The slider is as much a control as the box: it explains itself too.
    expect(range.getAttribute("data-tip")).toBe("cw.why");
    expect(range.getAttribute("data-tip-args")).toBe("min=1");
    expect(box.getAttribute("data-tip")).toBe("cw.why");
    expect(box.getAttribute("data-tip-args")).toBe("min=1");
  });

  it("a field the host gave no tooltip gets none, on either half", () => {
    const { range, box } = askNumbers();
    expect(range.hasAttribute("data-tip")).toBe(false);
    expect(box.hasAttribute("data-tip")).toBe(false);
  });

  it("a fractional step asks for a decimal keypad; a step of zero does not freeze the slider", () => {
    ask({
      alertKind: "confirm",
      fields: [
        { key: "t", label: "Temperature", min: 0, max: 2, step: 0.5, value: 0.7 },
        { key: "n", label: "Nudges", min: 0, max: 10, step: 0, value: 3 },
      ],
    });
    const boxes = [...el("alert-fields").querySelectorAll<HTMLInputElement>(".num-input")];
    const ranges = [...el("alert-fields").querySelectorAll<HTMLInputElement>(".num-range")];
    expect(boxes[0].inputMode).toBe("decimal");
    expect(boxes[1].inputMode).toBe("numeric");
    expect(ranges[0].step).toBe("0.5");
    expect(ranges[1].step).toBe("1");
  });

  it("the arrows nudge by the field's grain, and a step of zero means one", () => {
    const { box } = askNumbers();
    box.value = "5";
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp" }));
    expect(box.value).toBe("1005");
    el<HTMLButtonElement>("alert-ok").click();
    expect(post).toHaveBeenLastCalledWith({ type: "modalResponse", id: 7, value: { k: 1005 } });

    const zero = askNumbers({ step: 0 });
    zero.box.value = "5";
    zero.box.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp" }));
    expect(zero.box.value).toBe("6");
    el<HTMLButtonElement>("alert-ok").click();
    expect(post).toHaveBeenLastCalledWith({ type: "modalResponse", id: 7, value: { k: 6 } });
  });

  it("a field nobody touched answers with the value the host sent", () => {
    askNumbers();
    el<HTMLButtonElement>("alert-ok").click();
    expect(post).toHaveBeenLastCalledWith({ type: "modalResponse", id: 7, value: { k: 32768 } });
  });

  it("a draft OUTSIDE the scale moves neither the answer nor the slider", () => {
    // The mask refuses a digit that would overflow the cap, so this guard is what keeps a pasted
    // or programmatic number from answering nonsense in either direction.
    const below = askNumbers({ min: -100, max: 100, step: 1, value: 0 });
    below.box.value = "-500";
    below.box.dispatchEvent(new Event("input"));
    expect(below.range.value).toBe("0");
    el<HTMLButtonElement>("alert-ok").click();
    expect(post).toHaveBeenLastCalledWith({ type: "modalResponse", id: 7, value: { k: 0 } });

    const above = askNumbers();
    above.box.value = "999999";
    above.box.dispatchEvent(new Event("input"));
    expect(above.range.value).toBe("32768");
    el<HTMLButtonElement>("alert-ok").click();
    expect(post).toHaveBeenLastCalledWith({ type: "modalResponse", id: 7, value: { k: 32768 } });
  });

  it("an empty box is not an answer: the field keeps the number it had", () => {
    const { box } = askNumbers();
    box.value = "";
    box.dispatchEvent(new Event("input"));
    el<HTMLButtonElement>("alert-ok").click();
    expect(post).toHaveBeenLastCalledWith({ type: "modalResponse", id: 7, value: { k: 32768 } });
  });

  it("the ends of the scale ARE answers", () => {
    const bottom = askNumbers();
    bottom.box.value = "0";
    bottom.box.dispatchEvent(new Event("input"));
    el<HTMLButtonElement>("alert-ok").click();
    expect(post).toHaveBeenLastCalledWith({ type: "modalResponse", id: 7, value: { k: 0 } });

    const top = askNumbers();
    top.box.value = "128000";
    top.box.dispatchEvent(new Event("input"));
    el<HTMLButtonElement>("alert-ok").click();
    expect(post).toHaveBeenLastCalledWith({ type: "modalResponse", id: 7, value: { k: 128000 } });
  });

  it("a second question starts from a clean strip: the rows of the first are gone", () => {
    askNumbers({ key: "first" });
    askNumbers({ key: "second" });
    expect(el("alert-fields").childNodes).toHaveLength(1);
    el<HTMLButtonElement>("alert-ok").click();
    // The key the previous question asked for is NOT in the answer.
    expect(post).toHaveBeenLastCalledWith({ type: "modalResponse", id: 7, value: { second: 32768 } });
  });

  it("an extra answer carries a tooltip only when it was given one", () => {
    ask({
      alertKind: "confirm",
      extraActions: [
        { value: "delete", text: "Delete", title: "Gone for good" },
        { value: "empty", text: "Empty" },
      ],
    });
    const buttons = [...document.querySelectorAll<HTMLButtonElement>(".alert-extra")];
    expect(buttons[0].title).toBe("Gone for good");
    expect(buttons[1].hasAttribute("title")).toBe(false);
  });

  it("a reopened alert forgets the confirms of the question before it", () => {
    const confirm = { title: "Really?", message: "M" };
    ask({ alertKind: "confirm", extraActions: [{ value: "delete", text: "Delete", confirm }] });
    document.querySelector<HTMLButtonElement>(".alert-extra")!.click();
    expect(post).not.toHaveBeenCalled();
    // The same value, asked again WITHOUT a confirm, executes straight away.
    ask({ alertKind: "confirm", extraActions: [{ value: "delete", text: "Delete" }] });
    document.querySelector<HTMLButtonElement>(".alert-extra")!.click();
    expect(post).toHaveBeenCalledWith({ type: "modalResponse", id: 7, value: "delete" });
  });

  it("a closed alert's extra button stays dead, the confirming one included", () => {
    const confirm = { title: "Really?", message: "M" };
    ask({ alertKind: "confirm", extraActions: [{ value: "delete", text: "Delete", confirm }] });
    alert.close(false);
    // The button is still in the DOM: clicking a dismissed dialog's answer must not bring the
    // question back on screen, not even the second step of a destructive one.
    document.querySelector<HTMLButtonElement>(".alert-extra")!.click();
    expect(alert.isOpen()).toBe(false);
  });

  it("a confirm shows Cancel and the danger face; a plain alert forgets both", () => {
    ask({ alertKind: "confirm", danger: true });
    expect(el<HTMLButtonElement>("alert-cancel").style.display).toBe("");
    expect(el<HTMLButtonElement>("alert-ok").textContent).toBe("OK");
    expect(el<HTMLButtonElement>("alert-ok").classList.contains("danger")).toBe(true);

    // `kind` alone is enough, the words are the host's, and danger is not inherited.
    ask({ kind: "confirm", confirmText: "Delete it" });
    expect(el<HTMLButtonElement>("alert-cancel").style.display).toBe("");
    expect(el<HTMLButtonElement>("alert-ok").textContent).toBe("Delete it");
    expect(el<HTMLButtonElement>("alert-ok").classList.contains("danger")).toBe(false);

    // A plain alert hides Cancel — and the NEXT confirm shows it again.
    ask();
    expect(el<HTMLButtonElement>("alert-cancel").style.display).toBe("none");
    ask({ alertKind: "confirm" });
    expect(el<HTMLButtonElement>("alert-cancel").style.display).toBe("");
  });

  it("the second step brings Cancel back and puts the focus on the safe choice", () => {
    ask({ confirm: { title: "Sure?", message: "M" } });
    expect(el<HTMLButtonElement>("alert-cancel").style.display).toBe("none");
    el<HTMLButtonElement>("alert-ok").click();
    expect(el<HTMLButtonElement>("alert-cancel").style.display).toBe("");
    expect(el<HTMLButtonElement>("alert-ok").textContent).toBe("Yes, do it");
    expect(document.activeElement).toBe(el("alert-cancel"));
  });

  it("opening puts the focus on OK", () => {
    el<HTMLButtonElement>("alert-cancel").focus();
    ask({ alertKind: "confirm" });
    expect(document.activeElement).toBe(el("alert-ok"));
  });

  it("a dialog with no id answers nobody; an id of 0 IS an id", () => {
    alert.open({ kind: "alert", alertKind: "confirm", title: "T", message: "M" });
    el<HTMLButtonElement>("alert-ok").click();
    expect(post).not.toHaveBeenCalled();

    alert.open({ id: 0, kind: "alert", alertKind: "confirm", title: "T", message: "M" });
    el<HTMLButtonElement>("alert-ok").click();
    expect(post).toHaveBeenCalledWith({ type: "modalResponse", id: 0, value: true });
  });

  it("a shell without the backdrop does not take the panel down", () => {
    document.querySelector(".alert-backdrop")!.remove();
    const bare = createAlertModal({ post });
    expect(() => bare.open({ modalId: 1, kind: "alert", title: "T", message: "M" })).not.toThrow();
  });

  it("the backdrop is a Cancel, and the id falls back to `id`", () => {
    alert.open({ id: 3, kind: "alert", alertKind: "confirm", title: "T", message: "M" });
    el("alert-modal").querySelector<HTMLElement>(".alert-backdrop")!.click();
    expect(post).toHaveBeenCalledWith({ type: "modalResponse", id: 3, value: false });
  });

  it("closing an already-closed alert posts nothing", () => {
    alert.close(false);
    expect(post).not.toHaveBeenCalled();
  });
});

describe("the session-name dialog", () => {
  it("opens with the mode's words and the name to edit", () => {
    name.open({ mode: "create", modalId: 11, current: "New Session" });
    expect(name.isOpen()).toBe(true);
    expect(el("name-modal-title").textContent).toBe("Name the new session");
    expect(el<HTMLButtonElement>("name-ok").textContent).toBe("Create");
    expect(el<HTMLInputElement>("name-input").value).toBe("New Session");

    name.open({ mode: "rename", modalId: 12, id: "s1", current: "Existing" });
    expect(el("name-modal-title").textContent).toBe("Rename session");
    expect(el<HTMLButtonElement>("name-ok").textContent).toBe("Rename");

    name.open({ mode: "branch", modalId: 13, id: "s1", current: "Existing" });
    expect(el("name-modal-title").textContent).toBe("Branch session");
    expect(el<HTMLButtonElement>("name-ok").textContent).toBe("Branch");
  });

  it("refuses an empty name and one already taken in the workspace", () => {
    name.open({ mode: "create", modalId: 11 });
    const input = el<HTMLInputElement>("name-input");
    const ok = el<HTMLButtonElement>("name-ok");

    input.value = "   ";
    input.dispatchEvent(new Event("input"));
    expect(ok.disabled).toBe(true);
    expect(el("name-error").textContent).toBe("Name cannot be empty");

    input.value = "existing";
    input.dispatchEvent(new Event("input"));
    expect(ok.disabled).toBe(true);
    expect(el("name-error").textContent).toContain("already exists");

    input.value = "Fresh";
    input.dispatchEvent(new Event("input"));
    expect(ok.disabled).toBe(false);
    expect(el("name-error").textContent).toBe("");
  });

  it("the STORED name is trimmed too, so ` Existing ` still collides with `existing`", () => {
    sessions = [{ id: "s1", name: " Existing " }];
    name.open({ mode: "create", modalId: 11 });
    const input = el<HTMLInputElement>("name-input");
    input.value = "existing";
    input.dispatchEvent(new Event("input"));
    expect(el<HTMLButtonElement>("name-ok").disabled).toBe(true);
    expect(el("name-error").textContent).toContain("already exists");
  });

  it("a RENAME does not collide with its own name", () => {
    name.open({ mode: "rename", modalId: 12, id: "s1", current: "Existing" });
    expect(el<HTMLButtonElement>("name-ok").disabled).toBe(false);
  });

  it("OK posts the trimmed name under the id, and a second Enter does nothing", () => {
    name.open({ mode: "create", modalId: 11, current: "  Fresh  " });
    el<HTMLButtonElement>("name-ok").click();
    expect(post).toHaveBeenCalledWith({ type: "modalResponse", id: 11, value: "Fresh" });
    expect(name.isOpen()).toBe(false);
    name.submit();
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("Cancel and Escape answer `undefined`: the host's promise still settles", () => {
    name.open({ mode: "create", modalId: 11 });
    el<HTMLButtonElement>("name-cancel").click();
    expect(post).toHaveBeenCalledWith({ type: "modalResponse", id: 11, value: undefined });

    name.open({ mode: "create", modalId: 14 });
    el("name-input").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(post).toHaveBeenLastCalledWith({ type: "modalResponse", id: 14, value: undefined });
  });

  it("Enter on an INVALID name does not bypass the check", () => {
    name.open({ mode: "create", modalId: 11, current: "Existing" });
    el("name-input").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    expect(post).not.toHaveBeenCalled();
    expect(name.isOpen()).toBe(true);
  });

  it("the list is read NOW, not when the dialog was built", () => {
    name.open({ mode: "create", modalId: 11, current: "Later" });
    expect(el<HTMLButtonElement>("name-ok").disabled).toBe(false);
    sessions.push({ id: "s2", name: "Later" });
    el("name-input").dispatchEvent(new Event("input"));
    expect(el<HTMLButtonElement>("name-ok").disabled).toBe(true);
  });

  it("a Cancel before any dialog opened, and a prompt without an id, both answer -1", () => {
    name.cancel();
    expect(post).toHaveBeenLastCalledWith({ type: "modalResponse", id: -1, value: undefined });
    name.open({ mode: "create" });
    name.cancel();
    expect(post).toHaveBeenLastCalledWith({ type: "modalResponse", id: -1, value: undefined });
  });

  it("opening puts the focus in the box and selects the name", () => {
    name.open({ mode: "create", modalId: 11, current: "New Session" });
    const input = el<HTMLInputElement>("name-input");
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe("New Session".length);
  });

  it("a session with NO name is neither a conflict nor a crash", () => {
    sessions.push({ id: "s2" });
    name.open({ mode: "create", modalId: 11, current: "Fresh" });
    expect(el<HTMLButtonElement>("name-ok").disabled).toBe(false);
    const input = el<HTMLInputElement>("name-input");
    input.value = "Stryker was here!";
    input.dispatchEvent(new Event("input"));
    expect(el<HTMLButtonElement>("name-ok").disabled).toBe(false);
  });

  it("a closed dialog still listens without crashing", () => {
    name.open({ mode: "create", modalId: 11, current: "Fresh" });
    name.close();
    // The listener runs on a dialog that is gone: it must return, not throw. A throwing listener is
    // reported as an `error` event on the page, so that is what is watched here.
    const errors: unknown[] = [];
    const record = (event: ErrorEvent): void => {
      errors.push(event.error ?? event.message);
      event.preventDefault();
    };
    window.addEventListener("error", record);
    try {
      el("name-input").dispatchEvent(new Event("input"));
    } finally {
      window.removeEventListener("error", record);
    }
    expect(errors).toEqual([]);
  });

  it("a name emptied behind the button's back cannot be posted", () => {
    name.open({ mode: "create", modalId: 11, current: "Fresh" });
    const input = el<HTMLInputElement>("name-input");
    input.value = "";
    el<HTMLButtonElement>("name-cancel").focus();
    name.submit();
    expect(post).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(input);
    expect(name.isOpen()).toBe(true);
  });

  it("submitting an invalid name puts the focus back in the box", () => {
    name.open({ mode: "create", modalId: 11, current: "Existing" });
    el<HTMLButtonElement>("name-cancel").focus();
    name.submit();
    expect(post).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(el("name-input"));
  });

  it("Enter and Escape consume the keystroke; any other key is left to the browser", () => {
    name.open({ mode: "create", modalId: 11, current: "Fresh" });
    const input = el("name-input");
    const enter = new KeyboardEvent("keydown", { key: "Enter", cancelable: true });
    input.dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(true);
    expect(post).toHaveBeenCalledTimes(1);

    name.open({ mode: "create", modalId: 12, current: "Fresh" });
    const other = new KeyboardEvent("keydown", { key: "a", cancelable: true });
    input.dispatchEvent(other);
    expect(other.defaultPrevented).toBe(false);
    expect(post).toHaveBeenCalledTimes(1);
    expect(name.isOpen()).toBe(true);

    const esc = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
    input.dispatchEvent(esc);
    expect(esc.defaultPrevented).toBe(true);
    expect(post).toHaveBeenLastCalledWith({ type: "modalResponse", id: 12, value: undefined });
  });
});
