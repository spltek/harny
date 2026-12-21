// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import { createAlertModal, createNameModal, type AlertModal, type NameModal } from "./modals";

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
    expect(el("alert-fields").classList.contains("hidden")).toBe(true);

    ask({ alertKind: "confirm" });
    el<HTMLButtonElement>("alert-ok").click();
    expect(post).toHaveBeenLastCalledWith({ type: "modalResponse", id: 7, value: true });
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
});
