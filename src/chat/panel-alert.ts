/**
 * Asking the user something that needs an ANSWER, not a keystroke.
 *
 * The panel is where the question belongs (same design family as the name modal): it sits in the
 * Harny area, it is a queue of one-visible-at-a-time modals, and it does not steal focus from the
 * editor. The NATIVE dialog is the fallback for when there is no panel to ask in yet — a command
 * fired before the view is resolved still has to be answered by someone.
 *
 * Declared FACADE: it owns no state. The queue is `panel-modal-queue`, the words of each message
 * belong to whoever needs the answer.
 */

/** What the panel's alert/confirm modal is asked to show. */
export interface AlertRequest {
  kind: "info" | "error" | "confirm";
  title: string;
  message: string;
  confirmText?: string;
  danger?: boolean;
}

export interface PanelAlertDeps {
  /** Is there a panel to ask in? No panel = the question falls back to a native dialog. */
  hasPanel: () => boolean;
  /** Hand the question to the modal queue, and answer with whatever the page sends back. */
  panelModal: (req: Record<string, unknown>) => Promise<unknown>;
}

/**
 * Ask, and answer `true` only when the user CONFIRMED.
 *
 * The native fallback compares the answer to the button label the dialog was given, because
 * `showWarningMessage` resolves to the pressed label (or to `undefined` when dismissed) and a
 * dismiss is not consent. The panel answers with a value that must be literally `true`: anything
 * else — a missing answer, a stale id, a string — is a `false`.
 */
export async function inPanelAlert(deps: PanelAlertDeps, opts: AlertRequest): Promise<boolean> {
  if (!deps.hasPanel()) {
    const { window } = await import("vscode");
    const okText = opts.confirmText ?? "OK";
    const r =
      opts.kind === "confirm"
        ? await window.showWarningMessage(opts.message, { modal: true }, okText)
        : await window.showWarningMessage(opts.message);
    return r === okText;
  }
  const v = await deps.panelModal({
    kind: "alert",
    alertKind: opts.kind,
    title: opts.title,
    message: opts.message,
    confirmText: opts.confirmText,
    danger: opts.danger ?? false,
  });
  return v === true;
}
