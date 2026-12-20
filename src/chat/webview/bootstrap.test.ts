import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("webview bootstrap", () => {
  it("acquires the one-shot VS Code bridge once and delegates all three operations", async () => {
    const api = { postMessage: vi.fn(), getState: vi.fn(() => ({ draft: "x" })), setState: vi.fn() };
    const acquire = vi.fn(() => api);
    vi.stubGlobal("acquireVsCodeApi", acquire);
    vi.resetModules();
    const { vscode } = await import("./bootstrap");
    vscode.postMessage({ type: "ready" });
    expect(vscode.getState()).toEqual({ draft: "x" });
    vscode.setState({ draft: "y" });
    expect(acquire).toHaveBeenCalledOnce();
    expect(api.postMessage).toHaveBeenCalledWith({ type: "ready" });
    expect(api.setState).toHaveBeenCalledWith({ draft: "y" });
  });
});
