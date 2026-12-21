// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import { createHomeShell, type HomeShellDeps } from "./home-shell";

/**
 * THE HERO SCREENS on their own: what the panel says when there is nothing to stream. The point of
 * pinning them here is that the three HOME sentences are chosen by WHY it is home — a workspace
 * folder that was DELETED must not read like "no folder is open" — and that each shell offers the
 * one action that fixes it.
 */

let deps: {
  messages: HTMLElement;
  init: { version?: string; logoUri?: string; brand?: { name: string; url?: string } };
  workspace: ReturnType<typeof vi.fn<() => { folder?: string; count: number }>>;
  post: ReturnType<typeof vi.fn<(msg: { type: string }) => void>>;
  afterPaint: ReturnType<typeof vi.fn<() => void>>;
  expandSessions: ReturnType<typeof vi.fn<() => void>>;
};
let shell: ReturnType<typeof createHomeShell>;
/** The init payload the shell is built with: each test that needs a different one sets it first. */
let initData: { version?: string; logoUri?: string; brand?: { name: string; url?: string } };

function build(): void {
  deps = {
    messages: document.createElement("div"),
    init: initData,
    workspace: vi.fn<() => { folder?: string; count: number }>(() => ({ count: 0 })),
    post: vi.fn<(msg: { type: string }) => void>(),
    afterPaint: vi.fn<() => void>(),
    expandSessions: vi.fn<() => void>(),
  };
  shell = createHomeShell(deps as HomeShellDeps);
}

beforeEach(() => {
  document.body.className = "";
  initData = {
    version: "0.2.1",
    logoUri: "vscode-webview://logo.svg",
    brand: { name: "SPLTek", url: "https://spltek.dev" },
  };
  build();
});

describe("the HOME sentences", () => {
  it("no folder at all says so, and offers to open one", () => {
    const copy = shell.homeCopy();
    expect(copy.reason).toBe("No folder is open.");
    expect(copy.cta).toBe("Open folder…");
  });

  it("several folders names the count: Harny needs exactly one", () => {
    deps.workspace.mockReturnValue({ count: 3 });
    const copy = shell.homeCopy();
    expect(copy.reason).toBe("3 folders are open — Harny needs exactly one.");
    expect(copy.cta).toBe("Open folder…");
  });

  it("ONE folder that is gone is a DELETED folder, with its path, and a different action", () => {
    deps.workspace.mockReturnValue({ count: 1, folder: "/gone/folder" });
    const copy = shell.homeCopy();
    expect(copy.reason).toContain("/gone/folder");
    expect(copy.reason).toContain("no longer exists");
    expect(copy.cta).toBe("Open another folder…");
  });

  it("one folder NAMED is the deleted case too — the host only sends a path it still shows", () => {
    deps.workspace.mockReturnValue({ count: 1 });
    expect(shell.homeCopy().reason).toBe("No folder is open.");
  });

  it("the folder state is read on EVERY call, not captured once", () => {
    expect(shell.homeCopy().reason).toBe("No folder is open.");
    deps.workspace.mockReturnValue({ count: 2 });
    expect(shell.homeCopy().reason).toBe("2 folders are open — Harny needs exactly one.");
  });
});

describe("the meta line", () => {
  it("version and credit share one muted line, the credit a plain link", () => {
    const line = shell.heroMetaLine();
    expect(line).toContain("v0.2.1");
    expect(line).toContain('<a class="brand-link" href="https://spltek.dev">by SPLTek</a>');
    expect(line).toContain(" · ");
  });

  it("no url: the credit is plain text, not a dead link", () => {
    initData = { brand: { name: "SPLTek" } };
    build();
    expect(shell.heroMetaLine()).toContain("by SPLTek");
    expect(shell.heroMetaLine()).not.toContain("<a");
  });

  it("nothing to say (no version, no brand) → no line at all", () => {
    initData = {};
    build();
    expect(shell.heroMetaLine()).toBe("");
  });

  it("a version alone still gets its line", () => {
    initData = { version: "1.0.0" };
    build();
    expect(shell.heroMetaLine()).toBe('<div class="empty-version">v1.0.0</div>');
  });
});

describe("the workspace shell", () => {
  it("marks the body, writes the hero and keeps the sessions list open", () => {
    document.body.classList.add("no-session");
    shell.renderWorkspaceShell();
    expect(document.body.classList.contains("no-workspace")).toBe(true);
    expect(document.body.classList.contains("no-session")).toBe(false);
    expect(deps.messages.querySelector(".empty-hero")).not.toBeNull();
    expect(deps.afterPaint).toHaveBeenCalled();
    expect(deps.expandSessions).toHaveBeenCalled();
  });

  it("the CTA posts openWorkspace: the one action that fixes home", () => {
    shell.renderWorkspaceShell();
    (deps.messages.querySelector("#home-open-folder") as HTMLButtonElement).click();
    expect(deps.post).toHaveBeenCalledWith({ type: "openWorkspace" });
  });

  it("the hero carries the brand mark and the meta line", () => {
    shell.renderWorkspaceShell();
    expect(deps.messages.querySelector("img")!.getAttribute("src")).toBe("vscode-webview://logo.svg");
    expect(deps.messages.querySelector(".empty-version")).not.toBeNull();
  });

  it("no logoUri: the hero is still whole, no broken image", () => {
    initData.logoUri = undefined;
    build();
    shell.renderWorkspaceShell();
    expect(deps.messages.querySelector("img")).toBeNull();
    expect(deps.messages.querySelector("h2")!.textContent).toBe("Harny");
  });

  it("a second paint replaces the hero instead of stacking one", () => {
    shell.renderWorkspaceShell();
    shell.renderWorkspaceShell();
    expect(deps.messages.querySelectorAll(".empty-hero").length).toBe(1);
  });
});

describe("the empty shell", () => {
  it("no session: the body says so and the CTA starts one", () => {
    shell.renderEmptyShell();
    expect(document.body.classList.contains("no-session")).toBe(true);
    (deps.messages.querySelector("#empty-new-session") as HTMLButtonElement).click();
    expect(deps.post).toHaveBeenCalledWith({ type: "newSession" });
    expect(deps.expandSessions).toHaveBeenCalled();
    expect(deps.afterPaint).toHaveBeenCalled();
  });
});

describe("the greeting", () => {
  it("names the brand and says how to send, with the real logo", () => {
    const div = shell.addWelcome();
    expect(div.className).toBe("msg welcome");
    expect(div.innerHTML).toContain("Harny");
    expect(div.innerHTML).toContain("press Enter");
    expect(div.querySelector("img")!.getAttribute("src")).toBe("vscode-webview://logo.svg");
    expect(deps.messages.contains(div)).toBe(true);
  });

  it("no logo: the greeting keeps its name and drops the mark", () => {
    initData.logoUri = undefined;
    build();
    expect(shell.addWelcome().querySelector("img")).toBeNull();
  });
});

describe("workspaceLocked", () => {
  it("only an explicit `false` locks the transcript", () => {
    expect(shell.workspaceLocked({ workspaceReady: false })).toBe(true);
    expect(shell.workspaceLocked({ workspaceReady: true })).toBe(false);
    expect(shell.workspaceLocked({})).toBe(false);
  });
});
