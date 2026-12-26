import { describe, expect, it, vi } from "vitest";
import { PanelRefresh, type PanelRefreshDeps } from "./panel-refresh";

interface Fakes {
  page: PanelRefresh;
  hasView: ReturnType<typeof vi.fn>;
  hasShown: ReturnType<typeof vi.fn>;
  pageReplaced: ReturnType<typeof vi.fn>;
  arm: ReturnType<typeof vi.fn>;
  disarm: ReturnType<typeof vi.fn>;
  buildHtml: ReturnType<typeof vi.fn>;
  install: ReturnType<typeof vi.fn>;
  drained: ReturnType<typeof vi.fn>;
  log: ReturnType<typeof vi.fn>;
}

function make(over: { view?: boolean; shown?: boolean } = {}): Fakes {
  const hasView = vi.fn(() => over.view ?? true);
  const hasShown = vi.fn(() => over.shown ?? false);
  const pageReplaced = vi.fn();
  const arm = vi.fn();
  const disarm = vi.fn();
  const buildHtml = vi.fn(async () => "<html>");
  const install = vi.fn();
  const drained = vi.fn();
  const log = vi.fn();
  const deps: PanelRefreshDeps = {
    hasView,
    modals: { hasShown, pageReplaced },
    guard: { arm, disarm },
    buildHtml,
    install,
    drained,
    log,
  };
  return {
    page: new PanelRefresh(deps),
    hasView,
    hasShown,
    pageReplaced,
    arm,
    disarm,
    buildHtml,
    install,
    drained,
    log,
  };
}

describe("PanelRefresh.refresh", () => {
  it("does nothing at all without a view to install into", async () => {
    const f = make({ view: false });
    await f.page.refresh();
    expect(f.hasView).toHaveBeenCalledTimes(1);
    expect(f.buildHtml).not.toHaveBeenCalled();
    expect(f.install).not.toHaveBeenCalled();
  });

  it("defers the rebuild behind a dialog, on the stall guard's clock", async () => {
    const f = make({ shown: true });
    await f.page.refresh();
    expect(f.buildHtml).not.toHaveBeenCalled();
    expect(f.arm).toHaveBeenCalledTimes(1);
    expect(f.page.isDeferred).toBe(true);
  });

  it("installs the page and hands the baton on: disarm, pageReplaced, install, drain", async () => {
    const f = make();
    await f.page.refresh();
    expect(f.install).toHaveBeenCalledWith("<html>");
    expect(f.drained).toHaveBeenCalledTimes(1);
    expect(f.pageReplaced).toHaveBeenCalledTimes(1);
    expect(f.disarm).toHaveBeenCalledTimes(1);
    expect(f.disarm.mock.invocationCallOrder[0]).toBeLessThan(f.pageReplaced.mock.invocationCallOrder[0]);
    expect(f.pageReplaced.mock.invocationCallOrder[0]).toBeLessThan(f.install.mock.invocationCallOrder[0]);
    expect(f.install.mock.invocationCallOrder[0]).toBeLessThan(f.drained.mock.invocationCallOrder[0]);
    expect(f.page.isDeferred).toBe(false);
  });

  it("draws the FIRST page as the skeleton and every later one in full", async () => {
    const f = make();
    await f.page.refresh();
    await f.page.refresh();
    expect(f.buildHtml.mock.calls).toStrictEqual([[{ firstPaint: true }], [{ firstPaint: false }]]);
  });

  it("never installs an OLDER build over a newer one", async () => {
    let resolve: Array<(html: string) => void> = [];
    const f = make();
    f.buildHtml.mockImplementation(() => new Promise<string>((r) => resolve.push(r)));
    const first = f.page.refresh();
    const second = f.page.refresh();
    resolve[0]("old");
    await first;
    expect(f.install).not.toHaveBeenCalled();
    resolve[1]("new");
    await second;
    expect(f.install).toHaveBeenCalledTimes(1);
    expect(f.install).toHaveBeenCalledWith("new");
    expect(f.drained).toHaveBeenCalledTimes(1);
  });

  it("installs nothing when the panel went away while the page was building", async () => {
    const f = make();
    f.buildHtml.mockImplementation(async () => {
      f.hasView.mockReturnValue(false);
      return "<html>";
    });
    await f.page.refresh();
    expect(f.install).not.toHaveBeenCalled();
    expect(f.pageReplaced).not.toHaveBeenCalled();
    expect(f.drained).not.toHaveBeenCalled();
  });

  it("defers again when a dialog opens WHILE the page was building", async () => {
    const f = make();
    f.buildHtml.mockImplementation(async () => {
      f.hasShown.mockReturnValue(true);
      return "<html>";
    });
    await f.page.refresh();
    expect(f.install).not.toHaveBeenCalled();
    expect(f.drained).not.toHaveBeenCalled();
    expect(f.arm).toHaveBeenCalledTimes(1);
    expect(f.disarm).not.toHaveBeenCalled();
    expect(f.page.isDeferred).toBe(true);
  });

  it("logs a build that throws and installs nothing", async () => {
    const f = make({ shown: false });
    const boom = new Error("no skills");
    f.buildHtml.mockRejectedValue(boom);
    await f.page.refresh();
    expect(f.log).toHaveBeenCalledWith("panel refresh failed", boom);
    expect(f.install).not.toHaveBeenCalled();
    expect(f.drained).not.toHaveBeenCalled();
  });
});

describe("PanelRefresh.resume", () => {
  it("runs the rebuild that was waiting behind a dialog, once the dialog is gone", async () => {
    const f = make({ shown: true });
    await f.page.refresh();
    expect(f.page.isDeferred).toBe(true);
    f.hasShown.mockReturnValue(false);
    f.page.resume();
    await Promise.resolve();
    expect(f.install).toHaveBeenCalledWith("<html>");
    expect(f.page.isDeferred).toBe(false);
  });

  it("stays quiet while a dialog is STILL on screen", async () => {
    const f = make({ shown: true });
    await f.page.refresh();
    f.page.resume();
    expect(f.buildHtml).not.toHaveBeenCalled();
    expect(f.page.isDeferred).toBe(true);
  });

  it("stays quiet when nothing was deferred", async () => {
    const f = make();
    expect(f.page.isDeferred).toBe(false);
    f.page.resume();
    await Promise.resolve();
    expect(f.buildHtml).not.toHaveBeenCalled();
  });

  it("clears the deferral even when the view went away and there is nothing to rebuild", async () => {
    const f = make({ shown: true });
    await f.page.refresh();
    f.hasShown.mockReturnValue(false);
    f.hasView.mockReturnValue(false);
    f.page.resume();
    await Promise.resolve();
    expect(f.buildHtml).not.toHaveBeenCalled();
    expect(f.page.isDeferred).toBe(false);
  });
});
