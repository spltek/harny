/**
 * The VS Code webview API is a one-shot capability: acquiring it anywhere except this bootstrap
 * module can fail and also hides the host boundary inside feature controllers.
 */
export interface VsCodeWebviewApi {
  postMessage(message: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
}

declare function acquireVsCodeApi(): VsCodeWebviewApi;

/** The single host bridge shared by the panel controllers. */
export const vscode: VsCodeWebviewApi = acquireVsCodeApi();
