import { describe, expect, it, vi } from "vitest";
import {
  changeSessionFolderFlow,
  openSessionAtFlow,
  openSessionFolderFlow,
  type SessionFolderFacts,
  type SessionOpenDeps,
} from "./session-open";

interface Fakes {
  deps: SessionOpenDeps;
  find: ReturnType<typeof vi.fn>;
  isCurrent: ReturnType<typeof vi.fn>;
  open: ReturnType<typeof vi.fn>;
  pick: ReturnType<typeof vi.fn>;
  resume: ReturnType<typeof vi.fn>;
  remember: ReturnType<typeof vi.fn>;
  closeManager: ReturnType<typeof vi.fn>;
  alert: ReturnType<typeof vi.fn>;
  saveFolder: ReturnType<typeof vi.fn>;
  repaint: ReturnType<typeof vi.fn>;
}

function make(
  over: {
    session?: SessionFolderFacts | undefined;
    current?: boolean;
    picked?: string | undefined;
  } = {},
): Fakes {
  const find = vi.fn(() => ("session" in over ? over.session : { folder: "/ws/other" }));
  const isCurrent = vi.fn(async () => over.current ?? false);
  const open = vi.fn(async () => undefined);
  const pick = vi.fn(async () => ("picked" in over ? over.picked : "/ws/picked"));
  const resume = vi.fn(async () => undefined);
  const remember = vi.fn(async () => undefined);
  const closeManager = vi.fn();
  const alert = vi.fn(async () => undefined);
  const saveFolder = vi.fn();
  const repaint = vi.fn();
  const deps: SessionOpenDeps = {
    find,
    workspace: { isCurrent, open, pick },
    resume,
    remember,
    closeManager,
    alert,
    saveFolder,
    repaint,
  };
  return {
    deps,
    find,
    isCurrent,
    open,
    pick,
    resume,
    remember,
    closeManager,
    alert,
    saveFolder,
    repaint,
  };
}

describe("openSessionFolderFlow", () => {
  it("opens the session where it lives, with no picker in the way", async () => {
    const f = make({ session: { folder: "/ws/other" } });
    await openSessionFolderFlow(f.deps, "s1");
    expect(f.pick).not.toHaveBeenCalled();
    expect(f.open).toHaveBeenCalledWith("/ws/other");
    expect(f.remember).toHaveBeenCalledWith("/ws/other", "s1");
    expect(f.find).toHaveBeenCalledWith("s1");
  });

  it("does not ask the window to open the folder it already has — it just resumes the session", async () => {
    const f = make({ session: { folder: "/ws" }, current: true });
    await openSessionFolderFlow(f.deps, "s1");
    expect(f.resume).toHaveBeenCalledWith("s1");
    expect(f.open).not.toHaveBeenCalled();
    expect(f.remember).not.toHaveBeenCalled();
  });

  it("repairs a session whose folder is GONE through the picker instead of trying to open it", async () => {
    const f = make({ session: { folder: "/ws/gone", folderMissing: true }, picked: "/ws/new" });
    await openSessionFolderFlow(f.deps, "s1");
    expect(f.pick).toHaveBeenCalledTimes(1);
    expect(f.open).toHaveBeenCalledWith("/ws/new");
    expect(f.open).not.toHaveBeenCalledWith("/ws/gone");
  });

  it("repairs a session with no folder at all", async () => {
    const f = make({ session: {}, picked: "/ws/new" });
    await openSessionFolderFlow(f.deps, "s1");
    expect(f.pick).toHaveBeenCalledTimes(1);
    expect(f.saveFolder).toHaveBeenCalledWith("s1", "/ws/new");
  });

  it("repairs a session that is not in the list any more", async () => {
    const f = make({ session: undefined, picked: "/ws/new" });
    await openSessionFolderFlow(f.deps, "s1");
    expect(f.pick).toHaveBeenCalledTimes(1);
    expect(f.saveFolder).toHaveBeenCalledWith("s1", "/ws/new");
  });
});

describe("openSessionAtFlow", () => {
  it("remembers WHY before the window reloads, and only then moves it", async () => {
    const f = make();
    await openSessionAtFlow(f.deps, "s1", "/ws/other");
    expect(f.remember).toHaveBeenCalledWith("/ws/other", "s1");
    expect(f.open).toHaveBeenCalledWith("/ws/other");
    expect(f.remember.mock.invocationCallOrder[0]).toBeLessThan(f.open.mock.invocationCallOrder[0]);
    expect(f.resume).not.toHaveBeenCalled();
  });

  it("puts the All-sessions form away FIRST, whichever way the open goes", async () => {
    const away = make({ current: true });
    await openSessionAtFlow(away.deps, "s1", "/ws");
    expect(away.closeManager).toHaveBeenCalledTimes(1);
    expect(away.closeManager.mock.invocationCallOrder[0]).toBeLessThan(away.isCurrent.mock.invocationCallOrder[0]);

    const reload = make();
    await openSessionAtFlow(reload.deps, "s1", "/ws/other");
    expect(reload.closeManager).toHaveBeenCalledTimes(1);
  });

  it("leaves no marker behind when no reload has to be survived", async () => {
    const f = make({ current: true });
    await openSessionAtFlow(f.deps, "s1", "/ws");
    expect(f.remember).not.toHaveBeenCalled();
    expect(f.open).not.toHaveBeenCalled();
  });
});

describe("changeSessionFolderFlow", () => {
  it("warns about a folder that is gone, before it opens the picker", async () => {
    const f = make({ session: { folder: "/ws/gone", folderMissing: true } });
    await changeSessionFolderFlow(f.deps, "s1");
    expect(f.alert).toHaveBeenCalledWith({
      kind: "info",
      title: "Folder no longer available",
      message:
        "The folder this session points to (/ws/gone) no longer exists. Pick a new one. The session opens there.",
    });
    expect(f.alert.mock.invocationCallOrder[0]).toBeLessThan(f.pick.mock.invocationCallOrder[0]);
  });

  it("says nothing about a folder that is still there", async () => {
    const f = make({ session: { folder: "/ws/other" } });
    await changeSessionFolderFlow(f.deps, "s1");
    expect(f.alert).not.toHaveBeenCalled();
  });

  it("offers the session's own folder as the starting point when it is available", async () => {
    const f = make({ session: { folder: "/ws/other" } });
    await changeSessionFolderFlow(f.deps, "s1");
    expect(f.pick).toHaveBeenCalledWith({
      title: "Choose the folder for this session",
      openLabel: "Select folder",
      defaultFolder: "/ws/other",
    });
  });

  it("offers no starting point for a folder that is gone, or for a session with none", async () => {
    const gone = make({ session: { folder: "/ws/gone", folderMissing: true } });
    await changeSessionFolderFlow(gone.deps, "s1");
    expect(gone.pick).toHaveBeenCalledWith({
      title: "Choose the folder for this session",
      openLabel: "Select folder",
    });

    const none = make({ session: undefined });
    await changeSessionFolderFlow(none.deps, "s1");
    expect(none.pick).toHaveBeenCalledWith({
      title: "Choose the folder for this session",
      openLabel: "Select folder",
    });
  });

  it("changes NOTHING when the picker is cancelled", async () => {
    const f = make({ picked: undefined });
    await changeSessionFolderFlow(f.deps, "s1");
    expect(f.saveFolder).not.toHaveBeenCalled();
    expect(f.repaint).not.toHaveBeenCalled();
    expect(f.closeManager).not.toHaveBeenCalled();
    expect(f.open).not.toHaveBeenCalled();
    expect(f.resume).not.toHaveBeenCalled();
  });

  it("moves the pointer, refreshes both lists, and only then opens the session THERE", async () => {
    const f = make({ session: { folder: "/ws/other" }, picked: "/ws/new" });
    await changeSessionFolderFlow(f.deps, "s1");
    expect(f.saveFolder).toHaveBeenCalledWith("s1", "/ws/new");
    expect(f.repaint).toHaveBeenCalledTimes(1);
    expect(f.saveFolder.mock.invocationCallOrder[0]).toBeLessThan(f.repaint.mock.invocationCallOrder[0]);
    expect(f.repaint.mock.invocationCallOrder[0]).toBeLessThan(f.open.mock.invocationCallOrder[0]);
    // The picked path, not the one the row carried before the picker: no re-read of the list.
    expect(f.open).toHaveBeenCalledWith("/ws/new");
    expect(f.find).toHaveBeenCalledTimes(1);
  });
});
