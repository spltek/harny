import { describe, expect, it, vi } from "vitest";
import { workspaceFacts, workspaceFolderCount, workspaceReady, workspaceTrusted } from "./workspace-facts";

describe("workspaceReady", () => {
  it("asks the reporter when there is one", () => {
    expect(workspaceReady({ workspaceReady: () => false })).toBe(false);
    expect(workspaceReady({ workspaceReady: () => true })).toBe(true);
  });

  it("assumes a folder is open when nobody reports", () => {
    // No verdict is not a bad verdict: tests and other embedders hand no reporter at all.
    expect(workspaceReady({})).toBe(true);
  });
});

describe("workspaceTrusted", () => {
  it("asks the reporter when there is one", () => {
    expect(workspaceTrusted({ workspaceTrusted: () => false })).toBe(false);
    expect(workspaceTrusted({ workspaceTrusted: () => true })).toBe(true);
  });

  it("assumes the folder is trusted when nobody reports", () => {
    expect(workspaceTrusted({})).toBe(true);
  });
});

describe("workspaceFolderCount", () => {
  it("asks the reporter when there is one, even when the verdict disagrees", () => {
    // "three folders" and "no folder" are the same refusal but a different sentence.
    expect(workspaceFolderCount({ workspaceFolderCount: () => 3, workspaceReady: () => false })).toBe(3);
    expect(workspaceFolderCount({ workspaceFolderCount: () => 0, workspaceReady: () => true })).toBe(0);
  });

  it("derives the count from the verdict when nobody reports", () => {
    expect(workspaceFolderCount({ workspaceReady: () => true })).toBe(1);
    expect(workspaceFolderCount({ workspaceReady: () => false })).toBe(0);
  });
});

describe("workspaceFacts", () => {
  it("carries the verdict, the count and the trust with the payload", () => {
    const facts = workspaceFacts({
      reporters: { workspaceReady: () => false, workspaceTrusted: () => false, workspaceFolderCount: () => 2 },
      interactiveHelp: true,
      configHome: "/data",
    });
    expect(facts.workspaceReady).toBe(false);
    expect(facts.workspaceFolderCount).toBe(2);
    expect(facts.workspaceTrusted).toBe(false);
    expect(facts.interactiveHelp).toBe(true);
    expect(facts.configHome).toBe("/data");
  });

  it("names the folder even when it is only reported by the host", () => {
    const currentFolder = vi.fn(() => "/gone");
    const facts = workspaceFacts({ reporters: { currentFolder }, interactiveHelp: false });
    expect(currentFolder).toHaveBeenCalled();
    expect(facts.workspaceFolder).toBe("/gone");
  });

  it("leaves the folder key OUT when there is no folder", () => {
    // Absent = "no folder"; an empty string would read as a folder with an empty path.
    const facts = workspaceFacts({ reporters: { currentFolder: () => undefined }, interactiveHelp: false });
    expect("workspaceFolder" in facts).toBe(false);
    expect(workspaceFacts({ reporters: {}, interactiveHelp: false })).not.toHaveProperty("workspaceFolder");
  });

  it("reports an empty config home when there is none", () => {
    expect(workspaceFacts({ reporters: {}, interactiveHelp: false }).configHome).toBe("");
  });

  it("falls back to one trusted folder when the host reports nothing", () => {
    const facts = workspaceFacts({ reporters: {}, interactiveHelp: false });
    expect(facts.workspaceReady).toBe(true);
    expect(facts.workspaceFolderCount).toBe(1);
    expect(facts.workspaceTrusted).toBe(true);
  });
});
