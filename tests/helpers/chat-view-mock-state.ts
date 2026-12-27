import { vi } from "vitest";

/**
 * The mock state every `chat-view` suite shares.
 *
 * It is a module of its own — and the ONLY import in it is `vitest` — because the `vscode` mock of
 * each suite must be able to read it from its factory: `vi.mock` is hoisted per file, so a factory
 * that awaited anything with a real dependency graph (the provider, the harness) would re-enter the
 * very mock it is building. A leaf module has nothing to re-enter, so every suite can do
 *
 *     vi.mock("vscode", async () => (await import("../../tests/helpers/chat-view-mock-state")))
 *
 * and share ONE `state` object: the suite that sets `state.autoName` and the harness that builds a
 * provider on top of the mock see the same `vi.fn()`s.
 */
export const state = {
  showInputBox: vi.fn(),
  showWarningMessage: vi.fn(),
  showErrorMessage: vi.fn(),
  showInformationMessage: vi.fn(),
  // In-panel name modal: auto-reply switch (tests that focus on the prompt
  // set noAutoName and reply manually via the handler).
  noAutoName: false,
  autoName: "New Session" as string | undefined,
  // In-panel alert/confirm: auto-reply switch (default = confirm OK).
  noAutoAlert: false,
  alertOk: true as boolean | undefined,
  // VS Code dialogs exercised by the manage-sessions form.
  showOpenDialog: vi.fn(),
  showSaveDialog: vi.fn(),
  // Built-in commands (e.g. vscode.openFolder) fired by the manage form.
  executeCommand: vi.fn(),
  // VS Code filesystem used by provider export/import.
  fsWriteFile: vi.fn(async () => {}),
  fsReadFile: vi.fn(async () => new Uint8Array()),
  // VS Code settings write + the vacuum threshold (undefined = default 20).
  updateConfiguration: vi.fn(async () => {}),
  // The extension host's config-change listener (captured for tests).
  configListener: undefined as ((e: { affectsConfiguration: (s: string) => boolean }) => void) | undefined,
  dbVacuumThreshold: undefined as number | undefined,
};

/**
 * The `vscode` module a \`chat-view\` suite runs against, wired to {@link state}: every dialog the
 * panel opens is a spy the suite can answer, and the settings read is the one the vacuum threshold
 * comes from.
 *
 * It is a FUNCTION and not a plain object because \`vi.mock\` wants a factory, and it lives here —
 * in the leaf module — so a suite needs no import graph to build its mock:
 *
 *     vi.mock("vscode", async () => (await import("../../tests/helpers/chat-view-mock-state")).vscodeModule());
 */
export function vscodeModule() {
  return {
    window: {
      showInputBox: state.showInputBox,
      showWarningMessage: state.showWarningMessage,
      showErrorMessage: state.showErrorMessage,
      showInformationMessage: state.showInformationMessage,
      showOpenDialog: state.showOpenDialog,
      showSaveDialog: state.showSaveDialog,
    },
    commands: { executeCommand: state.executeCommand },
    workspace: {
      getConfiguration: () => ({
        get: (key: string) =>
          key === "fontSize" ? 14 : key === "dbVacuumThresholdPercent" ? state.dbVacuumThreshold : undefined,
        update: state.updateConfiguration,
      }),
      onDidChangeConfiguration: (cb: (e: { affectsConfiguration: (s: string) => boolean }) => void) => {
        state.configListener = cb;
        return { dispose: () => {} };
      },
      fs: { writeFile: state.fsWriteFile, readFile: state.fsReadFile },
    },
    Uri: { joinPath: () => ({}), file: (p: string) => ({ fsPath: p }) },
  };
}
