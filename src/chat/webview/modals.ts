/**
 * THE TWO IN-PANEL MODALS THE HOST ASKS FOR.
 *
 * The extension host used to call native VS Code dialogs; it now posts a `modal` message and waits
 * for a `modalResponse` with the SAME `modalId`. That makes both dialogs a protocol rather than
 * chrome, and the protocol is what lives here:
 *
 * - `alert` — a question with up to three kinds of answer: OK, Cancel, and any number of extra
 *   actions the host names; an OK may itself be destructive and ask a SECOND step in the same
 *   dialog; and a question may carry numeric FIELDS, in which case OK answers with the numbers
 *   instead of `true`. The buttons are BUILT from the host's request, never hard-coded: which
 *   answers exist is the host's decision, and a fixed set would make every new question a new
 *   modal in this file.
 * - `name` — the session name prompt (create / rename / branch), whose only job is to keep a name
 *   from leaving the box while it is empty or already taken in this workspace.
 *
 * Both share one rule: a cancel still answers (with `undefined`), because the host is holding a
 * promise open and a dialog that closes silently is a promise that never settles.
 */
import { createNumberField } from "./num-field";
import { formatContext } from "./model-state";
import { setTip } from "./tips";
import type { Vars } from "../../i18n";

export interface ModalDeps {
  post(message: unknown): void;
}

/** A destructive answer can ask for a SECOND step. The host provides the words (it owns the
 * question), the panel only knows how to show them. */
export interface AlertConfirm {
  title: string;
  message: string;
  confirmText?: string;
}

/** A numeric row the alert can ASK for: a labelled slider plus its live value. */
export interface AlertField {
  /** Key the answer comes back under (e.g. "contextWindow"). */
  key: string;
  label: string;
  min: number;
  max: number;
  step: number;
  value: number;
  /** The explanation, as a CATALOG KEY (never prose): says WHY the scale is what it is (detected
   * vs unknown). `hintArgs` fills its `{placeholders}`. The host is the one that KNOWS the numbers
   * (it is the side that talked to the provider), but a sentence is not data: it belongs to the
   * catalog, like every other explanation in the panel. */
  hintKey?: string;
  hintArgs?: Vars;
}

export interface AlertRequest {
  modalId?: number;
  id?: number;
  kind: string;
  alertKind?: string;
  title: string;
  message: string;
  confirmText?: string;
  danger?: boolean;
  /** A second step for the primary answer (a destructive one). */
  confirm?: AlertConfirm;
  extraActions?: { value: string; text: string; title?: string; disabled?: boolean; confirm?: AlertConfirm }[];
  /** Numbers to ask for (sliders). When present, OK answers with `{ [key]: value }`
   * instead of `true`, so a question can CARRY the answer instead of pointing at
   * another control. */
  fields?: AlertField[];
}

export interface AlertModal {
  open(a: AlertRequest): void;
  /** `value` is the answer itself: `true`/`false` for the plain confirm, or the action's own
   *  string for a question with extra choices. */
  close(value: boolean | string | Record<string, number>): void;
  isOpen(): boolean;
}

export function createAlertModal(deps: ModalDeps): AlertModal {
  const alertModal = document.getElementById("alert-modal") as HTMLDivElement;
  const alertTitle = document.getElementById("alert-title") as HTMLElement;
  const alertMessage = document.getElementById("alert-message") as HTMLDivElement;
  const alertOk = document.getElementById("alert-ok") as HTMLButtonElement;
  const alertCancel = document.getElementById("alert-cancel") as HTMLButtonElement;
  const alertActions = alertOk.parentElement as HTMLElement;
  /** The numeric rows the alert ASKS for (model limits), built by the host. */
  const alertFields = document.getElementById("alert-fields") as HTMLDivElement;
  /** The open alert's sliders, by field key (empty = a plain text alert). */
  const alertFieldStates = new Map<string, { value: number }>();
  let alertId = -1;
  /** Set while the modal is showing the SECOND step: the answer it will post. */
  let alertPendingValue: string | true | null = null;
  /** The confirm for the PRIMARY answer (OK), when the host declared one. */
  let alertPrimaryConfirm: AlertConfirm | null = null;
  /** The confirms for the extra answers, by value. */
  const alertExtraConfirms = new Map<string, AlertConfirm>();

  /**
   * Build the alert's numeric rows. Same markup family as the Window / Output card
   * (`.num-row` + `.num-range` + `.num-input`), so the two never drift apart: the
   * number is the control, the slider is the fast way to its neighbourhood.
   *
   * The box starts from the EXACT value the host sent and is what the answer carries: the range
   * snaps its thumb to the nearest step, so reading the input alone would silently rewrite a
   * detected 32 768 into 33 000 for someone who never touched the control. Typing it is the whole
   * reason this row exists.
   */
  function renderAlertFields(fields: AlertField[] | undefined): void {
    alertFieldStates.clear();
    alertFields.innerHTML = "";
    for (const f of fields ?? []) {
      const row = document.createElement("div");
      row.className = "alert-field";
      const label = document.createElement("label");
      label.className = "alert-field-label";
      const name = document.createElement("span");
      name.textContent = f.label;
      const scale = document.createElement("span");
      scale.className = "range-label";
      scale.textContent = `(${formatContext(f.min)} → ${formatContext(f.max)})`;
      label.append(name, scale);
      const numRow = document.createElement("div");
      numRow.className = "num-row";
      const input = document.createElement("input");
      input.type = "range";
      input.className = "num-range";
      input.min = String(f.min);
      input.max = String(Math.max(f.min, f.max));
      input.step = String(f.step > 0 ? f.step : 1);
      input.value = String(f.value);
      input.setAttribute("aria-label", f.label);
      if (f.hintKey) setTip(input, f.hintKey, f.hintArgs);
      const shown = document.createElement("input");
      shown.type = "text";
      const whole = Number.isInteger(f.step);
      shown.inputMode = whole ? "numeric" : "decimal";
      shown.className = "num-input";
      shown.setAttribute("aria-label", f.label);
      if (f.hintKey) setTip(shown, f.hintKey, f.hintArgs);
      // The answer is LOCAL (nothing is posted until the user confirms), so the commit writes the
      // draft the confirm reads back — and the box is the truth, exactly as the label was.
      const field = { value: f.value };
      const bounds = { min: f.min, max: Math.max(f.min, f.max), step: f.step > 0 ? f.step : 1, integer: whole };
      const numberField = createNumberField({
        input: shown,
        range: input,
        bounds,
        // The answer is the BOX, so the draft follows every legal keystroke; the commit only makes
        // it final (a click on OK blurs the field first, so the value is already the typed one).
        onDraft: (v) => {
          if (v === undefined || v < bounds.min || v > bounds.max) return;
          field.value = whole ? Math.round(v) : v;
        },
        commit: (v) => {
          if (v === null) return;
          field.value = v;
          numberField.render(v);
        },
      });
      input.addEventListener("input", () => {
        field.value = Number(input.value);
        numberField.render(field.value);
      });
      numberField.render(f.value);
      numRow.append(input, shown);
      row.append(label, numRow);
      alertFields.append(row);
      alertFieldStates.set(f.key, field);
    }
    alertFields.classList.toggle("hidden", alertFieldStates.size === 0);
  }

  /** The numbers the form is showing, keyed as the host asked them. `null` when
   * the alert has no fields, so a plain OK still answers `true`. */
  function alertFieldValues(): Record<string, number> | null {
    if (alertFieldStates.size === 0) return null;
    const out: Record<string, number> = {};
    for (const [key, field] of alertFieldStates) out[key] = field.value;
    return out;
  }

  function open(a: AlertRequest): void {
    alertId = typeof a.modalId === "number" ? a.modalId : typeof a.id === "number" ? a.id : -1;
    alertPendingValue = null;
    alertPrimaryConfirm = a.confirm ?? null;
    alertExtraConfirms.clear();
    alertTitle.textContent = a.title;
    alertMessage.textContent = a.message;
    renderAlertFields(a.fields);
    const confirm = (a.alertKind ?? a.kind) === "confirm";
    alertCancel.style.display = confirm ? "" : "none";
    alertOk.textContent = a.confirmText ?? "OK";
    alertOk.classList.toggle("danger", !!a.danger);
    // A question can have MORE than two answers: the trash asks delete / rewind /
    // empty in ONE dialog. The buttons are built here and never in the HTML —
    // WHICH answers exist is the host's decision, and a hard-coded set would make
    // every new question a new modal.
    alertActions.querySelectorAll(".alert-extra").forEach((b) => b.remove());
    for (const extra of a.extraActions ?? []) {
      const b = document.createElement("button");
      b.className = "secondary alert-extra";
      b.textContent = extra.text;
      if (extra.title) b.title = extra.title;
      // A choice that cannot apply ("rewind" on a session with no summary) is
      // shown DISABLED, not hidden: the row of buttons stays a fixed answer set
      // and nothing jumps around between one session and the next.
      b.disabled = extra.disabled === true;
      if (extra.confirm) alertExtraConfirms.set(extra.value, extra.confirm);
      b.addEventListener("click", () => {
        // A DESTRUCTIVE answer does not execute: it asks once more, in the same dialog. The extra
        // buttons disappear (the question is now a different one) and the safe choice takes the
        // focus, so a second Enter on the keyboard does not confirm by accident.
        const again = alertExtraConfirms.get(extra.value);
        if (again) askAlertConfirm(again, extra.value);
        else close(extra.value);
      });
      alertActions.insertBefore(b, alertOk);
    }
    alertModal.classList.remove("hidden");
    alertOk.focus();
  }

  /**
   * The SECOND step: the same dialog, asking the one question that matters ("are you sure?").
   *
   * It keeps the modal's id, so the host gets the answer it was waiting for, and it remembers WHICH
   * answer is being confirmed: the OK button posts that value, not `true`.
   */
  function askAlertConfirm(c: AlertConfirm, value: string | true): void {
    alertPendingValue = value;
    alertTitle.textContent = c.title;
    alertMessage.textContent = c.message;
    alertCancel.style.display = "";
    alertOk.textContent = c.confirmText ?? "Yes, do it";
    alertOk.classList.add("danger");
    alertActions.querySelectorAll(".alert-extra").forEach((b) => b.remove());
    alertModal.classList.remove("hidden");
    // Focus the SAFE choice: a doubled Enter must not be a confirmation.
    alertCancel.focus();
  }

  /** Answer the open modal. */
  function close(value: boolean | string | Record<string, number>): void {
    if (alertId < 0) return;
    const id = alertId;
    alertId = -1;
    alertPendingValue = null;
    alertPrimaryConfirm = null;
    alertExtraConfirms.clear();
    alertFields.innerHTML = "";
    alertFieldStates.clear();
    alertFields.classList.add("hidden");
    alertModal.classList.add("hidden");
    deps.post({ type: "modalResponse", id, value });
  }

  alertOk.addEventListener("click", () => {
    // Already in the second step: post the answer being confirmed.
    if (alertPendingValue !== null) {
      close(alertPendingValue);
      return;
    }
    // A destructive primary answer asks once more before anything happens.
    if (alertPrimaryConfirm) {
      askAlertConfirm(alertPrimaryConfirm, true);
      return;
    }
    // A form answers with its numbers; a plain alert with `true`.
    close(alertFieldValues() ?? true);
  });
  alertCancel.addEventListener("click", () => close(false));
  alertModal.querySelector(".alert-backdrop")?.addEventListener("click", () => close(false));

  return { open, close, isOpen: () => !alertModal.classList.contains("hidden") };
}

export interface NamePrompt {
  mode: string;
  id?: string;
  current?: string;
  modalId?: number;
}

export interface NameModalDeps extends ModalDeps {
  /** The session list as it stands NOW: a name is taken by the workspace, not by a snapshot. */
  sessions(): { id: string; name?: string }[];
}

export interface NameModal {
  open(p: NamePrompt): void;
  close(): void;
  /** Cancel (Esc / Cancel): resolves the host's modal promise with `undefined`. */
  cancel(): void;
  /** OK (click / Enter): posts the name, once the check the button enforces says yes. */
  submit(): void;
  isOpen(): boolean;
}

export function createNameModal(deps: NameModalDeps): NameModal {
  const nameModal = document.getElementById("name-modal") as HTMLDivElement;
  const nameTitle = document.getElementById("name-modal-title") as HTMLElement;
  const nameInput = document.getElementById("name-input") as HTMLInputElement;
  const nameOk = document.getElementById("name-ok") as HTMLButtonElement;
  const nameCancel = document.getElementById("name-cancel") as HTMLButtonElement;
  const nameError = document.getElementById("name-error") as HTMLDivElement;
  let namePrompt: { mode: string; id?: string } | undefined;
  let nameModalId = -1;

  /**
   * Name conflict for the dialog: empty or a name already used by ANOTHER
   * session of this workspace (the renamed session itself is excluded).
   * Case-insensitive, trimmed.
   */
  function nameConflict(excludedId?: string): string | undefined {
    const raw = nameInput.value.trim();
    if (!raw) return "Name cannot be empty";
    const lower = raw.toLowerCase();
    const taken = deps.sessions().some((s) => s.id !== excludedId && (s.name || "").trim().toLowerCase() === lower);
    return taken ? "A session with this name already exists in this workspace — pick another name." : undefined;
  }

  function validateNameInput(): void {
    const excluded = namePrompt?.mode === "rename" ? namePrompt.id : undefined;
    const conflict = nameConflict(excluded);
    nameError.textContent = conflict ?? "";
    nameOk.disabled = !!conflict;
  }

  function open(p: NamePrompt): void {
    namePrompt = { mode: p.mode, id: p.id };
    nameModalId = typeof p.modalId === "number" ? p.modalId : -1;
    const branch = p.mode === "branch";
    nameTitle.textContent = branch ? "Branch session" : p.mode === "rename" ? "Rename session" : "Name the new session";
    nameOk.textContent = branch ? "Branch" : p.mode === "rename" ? "Rename" : "Create";
    nameInput.value = p.current ?? "New Session";
    nameModal.classList.remove("hidden");
    nameInput.focus();
    nameInput.select();
    validateNameInput();
  }

  function close(): void {
    namePrompt = undefined;
    nameModal.classList.add("hidden");
  }

  function cancel(): void {
    const modalId = nameModalId;
    close();
    deps.post({ type: "modalResponse", id: modalId, value: undefined });
  }

  function submit(): void {
    if (!namePrompt) return;
    // The OK key is disabled while invalid; Enter must not bypass the check.
    if (nameOk.disabled) {
      nameInput.focus();
      return;
    }
    const name = nameInput.value.trim();
    if (!name) {
      nameInput.focus();
      return;
    }
    const modalId = nameModalId;
    close();
    deps.post({ type: "modalResponse", id: modalId, value: name });
  }

  nameOk.addEventListener("click", submit);
  nameCancel.addEventListener("click", cancel);
  nameInput.addEventListener("input", validateNameInput);
  nameInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      submit();
    } else if (e.key === "Escape") {
      e.preventDefault();
      cancel();
    }
  });

  return { open, close, cancel, submit, isOpen: () => !nameModal.classList.contains("hidden") };
}
