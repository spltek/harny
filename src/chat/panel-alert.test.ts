import { describe, expect, it, vi, beforeEach } from "vitest";
import { inPanelAlert, type AlertRequest, type PanelAlertDeps } from "./panel-alert";

/**
 * The alert/confirm question has two mouths: the panel's modal queue, and — when there is no panel
 * yet — a native dialog. What matters is the ANSWER: only a literal `true` from the panel, and only
 * the button's own label from the dialog, count as consent.
 */

const native = vi.hoisted(() => ({ showWarningMessage: vi.fn() }));

vi.mock("vscode", () => ({
  window: { showWarningMessage: native.showWarningMessage },
}));

const ASK: AlertRequest = { kind: "confirm", title: "Delete it?", message: "This cannot be undone." };

function panel(answer: unknown, hasPanel = true) {
  const panelModal = vi.fn(async (_req: Record<string, unknown>) => answer);
  const deps: PanelAlertDeps = { hasPanel: () => hasPanel, panelModal };
  return { deps, panelModal };
}

beforeEach(() => {
  native.showWarningMessage.mockReset();
});

describe("inPanelAlert with a panel", () => {
  it("asks the queue with the modal the page expects", async () => {
    const f = panel(true);
    await inPanelAlert(f.deps, ASK);
    expect(f.panelModal).toHaveBeenCalledTimes(1);
    expect(f.panelModal).toHaveBeenCalledWith({
      kind: "alert",
      alertKind: "confirm",
      title: "Delete it?",
      message: "This cannot be undone.",
      confirmText: undefined,
      danger: false,
    });
    expect(native.showWarningMessage).not.toHaveBeenCalled();
  });

  it("forwards the label and the danger flag when they are given", async () => {
    const f = panel(true);
    await inPanelAlert(f.deps, { ...ASK, confirmText: "Delete", danger: true });
    expect(f.panelModal.mock.calls[0][0]).toMatchObject({ confirmText: "Delete", danger: true });
  });

  it("keeps the kind the caller asked for — an error is not a confirm", async () => {
    const f = panel(true);
    await inPanelAlert(f.deps, { kind: "error", title: "Nope", message: "It failed." });
    expect(f.panelModal.mock.calls[0][0]).toMatchObject({ alertKind: "error" });
  });

  it("answers true only for a literal true", async () => {
    expect(await inPanelAlert(panel(true).deps, ASK)).toBe(true);
    expect(await inPanelAlert(panel(false).deps, ASK)).toBe(false);
  });

  it("does not read a truthy answer as consent", async () => {
    expect(await inPanelAlert(panel("yes").deps, ASK)).toBe(false);
    expect(await inPanelAlert(panel(1).deps, ASK)).toBe(false);
    expect(await inPanelAlert(panel(undefined).deps, ASK)).toBe(false);
    expect(await inPanelAlert(panel({ ok: true }).deps, ASK)).toBe(false);
  });
});

describe("inPanelAlert without a panel", () => {
  it("falls back to a modal native dialog for a confirm, labelled OK by default", async () => {
    native.showWarningMessage.mockResolvedValue("OK");
    const f = panel(true, false);
    expect(await inPanelAlert(f.deps, ASK)).toBe(true);
    expect(f.panelModal).not.toHaveBeenCalled();
    expect(native.showWarningMessage).toHaveBeenCalledWith("This cannot be undone.", { modal: true }, "OK");
  });

  it("uses the caller's label and reads consent from THAT label", async () => {
    native.showWarningMessage.mockResolvedValue("Delete");
    const f = panel(true, false);
    expect(await inPanelAlert(f.deps, { ...ASK, confirmText: "Delete" })).toBe(true);
    expect(native.showWarningMessage).toHaveBeenCalledWith("This cannot be undone.", { modal: true }, "Delete");
  });

  it("treats a dismissed dialog as a no", async () => {
    native.showWarningMessage.mockResolvedValue(undefined);
    expect(await inPanelAlert(panel(true, false).deps, ASK)).toBe(false);
  });

  it("treats a different label as a no", async () => {
    native.showWarningMessage.mockResolvedValue("Cancel");
    expect(await inPanelAlert(panel(true, false).deps, ASK)).toBe(false);
  });

  it("shows a plain warning — no modal, no label — for an info or an error", async () => {
    native.showWarningMessage.mockResolvedValue("OK");
    const f = panel(true, false);
    // The plain dialog is answered with a label like the modal one, so the press still reads as
    // the label it was offered — what makes it non-modal is the ARGUMENTS, not the answer.
    expect(await inPanelAlert(f.deps, { kind: "info", title: "Done", message: "All good." })).toBe(true);
    expect(native.showWarningMessage).toHaveBeenCalledWith("All good.");
    native.showWarningMessage.mockClear();
    native.showWarningMessage.mockResolvedValue(undefined);
    expect(await inPanelAlert(f.deps, { kind: "error", title: "Nope", message: "It failed." })).toBe(false);
    expect(native.showWarningMessage).toHaveBeenCalledWith("It failed.");
  });
});
