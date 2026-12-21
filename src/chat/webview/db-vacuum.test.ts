// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  createDbVacuum,
  fmtBytes,
  vacuumFootprint,
  vacuumStatsHtml,
  type DbVacuum,
  type VacuumStats,
} from "./db-vacuum";

/**
 * The VACUUM surface on its own: the report the numbers are printed in, the modal's open/close,
 * and what a pass SAYS it did.
 *
 * The panel's own tests still walk the whole webview; these pin what THIS module owns. The one
 * thing they exist for is the report: `vacuumed` / `copied` / `walCheckpointBusy` are three
 * different outcomes and the sentence the user reads must match the one that actually happened —
 * and the button must stop asking for a second click once the free list is empty.
 */

const STATS: VacuumStats = {
  pageCount: 100,
  freePages: 50,
  pageSize: 4096,
  bytesFree: 204_800,
  bytesTotal: 409_600,
  ratio: 0.5,
};

let post: ReturnType<typeof vi.fn<(message: unknown) => void>>;
let ui: DbVacuum;

const html = `
  <div id="sessions-modal"><div id="sessions-manager-list"></div>
    <div id="sm-vacuum">
      <input id="sm-vacuum-threshold" type="range" min="1" max="100" />
      <input class="num-input" id="sm-vacuum-threshold-val" type="text" />
      <input id="sm-vacuum-min" type="range" min="0" max="10240" />
      <input class="num-input" id="sm-vacuum-min-val" type="text" />
      <button id="sm-vacuum-btn">Compact now…</button>
      <div id="sm-vacuum-stats"></div>
    </div>
  </div>
  <div id="db-vacuum-modal" class="hidden">
    <div class="dv-backdrop"></div>
    <p id="db-vacuum-msg"></p>
    <div id="db-vacuum-stats"></div>
    <div id="db-vacuum-info"></div>
    <button id="db-vacuum-close">Close</button>
    <button id="db-vacuum-run">Compact now</button>
  </div>`;

const el = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

beforeEach(() => {
  document.body.innerHTML = html;
  post = vi.fn<(message: unknown) => void>();
  ui = createDbVacuum({ post });
});

describe("the report's own numbers", () => {
  it("formats human bytes", () => {
    expect(fmtBytes(0)).toBe("0 B");
    expect(fmtBytes(1023)).toBe("1023 B");
    expect(fmtBytes(2048)).toBe("2 KB");
    expect(fmtBytes(1_048_576)).toBe("1.0 MB");
    expect(fmtBytes(1_073_741_824)).toBe("1.0 GB");
  });

  it("names the footprint on disk, WAL included, and never guesses without one", () => {
    expect(vacuumFootprint(undefined)).toBe("?");
    expect(vacuumFootprint(STATS)).toBe("400 KB");
    // The on-disk numbers WIN over the logical ones when the host knows them.
    expect(vacuumFootprint({ ...STATS, bytesOnDisk: 8_800_000, walBytes: 65_536 })).toBe("8.5 MB");
  });

  it("says so when the database is not there, instead of printing zeros", () => {
    expect(vacuumStatsHtml(undefined)).toContain("Database not available.");
    expect(vacuumStatsHtml({ ...STATS, pageCount: 0 })).toContain("Database not available.");
  });

  it("prints the reclaimable percentage, the pages, and the file the user checks in Finder", () => {
    expect(vacuumStatsHtml(STATS)).toContain("50%");
    expect(vacuumStatsHtml(STATS)).toContain("50 free pages of 100 total");
    expect(vacuumStatsHtml(STATS)).not.toContain("on disk");
    const withDisk = vacuumStatsHtml({ ...STATS, bytesOnDisk: 8_800_000, walBytes: 65_536 });
    expect(withDisk).toContain("on disk");
    expect(withDisk).toContain("64 KB in the WAL");
  });
});

describe("the VACUUM modal", () => {
  it("opens on the host's request with the stats, the suggestion and a live button", () => {
    ui.open({ modalId: 7, stats: STATS, threshold: 20, minFreeMB: 10 });
    expect(el("db-vacuum-modal").classList.contains("hidden")).toBe(false);
    expect(ui.isOpen()).toBe(true);
    expect(el("db-vacuum-stats").textContent).toContain("50%");
    expect(el("db-vacuum-info").textContent).toContain("20%");
    expect(el("db-vacuum-info").textContent).toContain("10 MB");
    expect(el<HTMLButtonElement>("db-vacuum-run").disabled).toBe(false);
  });

  it("shows the footprint BEFORE any click, not only in the report", () => {
    ui.open({ modalId: 7, stats: { ...STATS, bytesOnDisk: 8_800_000, walBytes: 65_536 } });
    const shown = el("db-vacuum-stats").textContent ?? "";
    expect(shown).toContain("on disk");
    expect(shown).toContain("in the WAL");
  });

  it("closes and answers the host for the modal it was opened with", () => {
    ui.open({ modalId: 7, stats: STATS });
    el<HTMLButtonElement>("db-vacuum-close").click();
    expect(el("db-vacuum-modal").classList.contains("hidden")).toBe(true);
    expect(post).toHaveBeenCalledWith({ type: "modalResponse", id: 7, value: true });
  });

  it("closes from the backdrop too, and stays quiet when it had no id to answer", () => {
    ui.open({ stats: STATS });
    (el("db-vacuum-modal").querySelector(".dv-backdrop") as HTMLElement).click();
    expect(ui.isOpen()).toBe(false);
    expect(post).not.toHaveBeenCalled();
  });

  it("says the pass is queued when the chat is busy, and arms the button again", () => {
    ui.open({ modalId: 7, stats: STATS });
    ui.running();
    expect(el("db-vacuum-msg").textContent).toBe("Waiting for the chat to be idle…");
    ui.skipped();
    // "not run" would send the user to click again for the same answer.
    expect(el("db-vacuum-msg").textContent).toContain("queued");
    expect(el<HTMLButtonElement>("db-vacuum-run").disabled).toBe(false);
    expect(el("db-vacuum-run").textContent).toBe("VACUUM & optimize indexes");
  });
});

describe("what the click reports", () => {
  it("(click) posts runVacuum and says it is working before the host answers", () => {
    ui.open({ modalId: 7, stats: STATS });
    el<HTMLButtonElement>("db-vacuum-run").click();
    expect(post).toHaveBeenCalledWith({ type: "runVacuum" });
    expect(el<HTMLButtonElement>("db-vacuum-run").disabled).toBe(true);
    expect(el("db-vacuum-msg").textContent).toContain("Compacting");
  });

  it("(vacuumed) shows before ↓ after, and STOPS at the plateau", () => {
    ui.open({ modalId: 7, stats: STATS });
    ui.showResult({
      vacuumed: true,
      before: STATS,
      after: { ...STATS, freePages: 0, bytesFree: 0, ratio: 0 },
      durationMs: 1200,
    });
    const msg = el("db-vacuum-msg").textContent ?? "";
    expect(msg).toContain("1.2s");
    expect(msg).toContain("plateau");
    expect(msg).toContain("no second pass");
    expect(el("db-vacuum-stats").textContent).toContain("↓ after the VACUUM");
    const run = el<HTMLButtonElement>("db-vacuum-run");
    expect(run.disabled).toBe(true);
    expect(run.textContent).toBe("Nothing left to reclaim");
  });

  it("(vacuumed, pages left) says what is left and invites the next pass", () => {
    ui.open({ modalId: 7, stats: STATS });
    ui.showResult({
      vacuumed: true,
      before: STATS,
      after: { ...STATS, freePages: 10, ratio: 0.1 },
      durationMs: 900,
    });
    expect(el("db-vacuum-msg").textContent).not.toContain("plateau");
    const run = el<HTMLButtonElement>("db-vacuum-run");
    expect(run.disabled).toBe(false);
    expect(run.textContent).toBe("VACUUM & optimize again");
  });

  it("(copied) reports the file it shrank, without claiming a VACUUM ran now", () => {
    ui.open({ modalId: 7, stats: STATS });
    ui.showResult({
      vacuumed: false,
      copied: true,
      before: { ...STATS, bytesOnDisk: 8_800_000 },
      after: { ...STATS, bytesOnDisk: 400_000 },
      durationMs: 5,
    });
    const msg = el("db-vacuum-msg").textContent ?? "";
    expect(msg).toContain("copied into sessions.db");
    expect(msg).toContain("8.4 MB");
    expect(msg).toContain("391 KB");
    // The copy DID write, so the two sizes are shown side by side; what must not appear is the
    // verb of a VACUUM that never ran.
    expect(msg).not.toContain("Vacuumed");
    expect(el("db-vacuum-stats").textContent).toContain("↓ after the VACUUM");
  });

  it("(nothing to reclaim) says the state, not 'vacuumed', when no page was free", () => {
    ui.open({ modalId: 7, stats: STATS });
    const empty = { ...STATS, freePages: 0, bytesFree: 0, ratio: 0 };
    ui.showResult({ vacuumed: false, before: empty, after: empty, durationMs: 3 });
    const msg = el("db-vacuum-msg").textContent ?? "";
    expect(msg).toContain("Nothing to reclaim");
    expect(msg).toContain("0 free of 100 pages");
  });

  it("(busy checkpoint) says the compaction is QUEUED and warns against repeating it", () => {
    ui.open({ modalId: 7, stats: STATS });
    ui.showResult({
      vacuumed: false,
      walCheckpointBusy: true,
      pendingMaintenance: "compact",
      before: { ...STATS, bytesOnDisk: 8_800_000 },
      after: { ...STATS, bytesOnDisk: 8_800_000 },
      durationMs: 8,
    });
    const msg = el("db-vacuum-msg").textContent ?? "";
    expect(msg).toContain("QUEUED");
    expect(msg).toContain("no need to click again");
  });

  it("(busy checkpoint on a pass that wrote nothing) is NOT a debt: no queue sentence", () => {
    ui.open({ modalId: 7, stats: STATS });
    const empty = { ...STATS, freePages: 0, bytesFree: 0, ratio: 0 };
    ui.showResult({
      vacuumed: false,
      walCheckpointBusy: true,
      pendingMaintenance: "none",
      before: empty,
      after: empty,
      durationMs: 3,
    });
    expect(el("db-vacuum-msg").textContent).not.toContain("QUEUED");
  });

  it("(vacuumed, copy owed) says the pages are rebuilt and the file is copied when free", () => {
    ui.open({ modalId: 7, stats: STATS });
    ui.showResult({
      vacuumed: true,
      walCheckpointBusy: true,
      pendingMaintenance: "copy",
      before: { ...STATS, bytesOnDisk: 8_800_000 },
      after: { ...STATS, freePages: 0, bytesFree: 0, ratio: 0, bytesOnDisk: 8_800_000 },
      durationMs: 1000,
    });
    const msg = el("db-vacuum-msg").textContent ?? "";
    expect(msg).toContain("COPIED into the file");
    expect(msg).toContain("no second VACUUM");
    // A copy is owed, so this is NOT the plateau and the button must stay live.
    expect(el<HTMLButtonElement>("db-vacuum-run").disabled).toBe(false);
  });

  it("(error) reports the failure and leaves the database as it was", () => {
    ui.open({ modalId: 7, stats: STATS });
    ui.showResult({ vacuumed: false, before: STATS, after: STATS, durationMs: 2, error: "SQLITE_BUSY" });
    const msg = el("db-vacuum-msg").textContent ?? "";
    expect(msg).toContain("Compaction FAILED: SQLITE_BUSY");
    expect(msg).toContain("left as it was");
    expect(el<HTMLButtonElement>("db-vacuum-run").disabled).toBe(false);
  });

  it("(no result at all) just re-arms the button", () => {
    ui.open({ modalId: 7, stats: STATS });
    ui.showResult(undefined);
    expect(el<HTMLButtonElement>("db-vacuum-run").disabled).toBe(false);
    expect(el("db-vacuum-run").textContent).toBe("VACUUM & optimize again");
  });
});

describe("the All-sessions footer", () => {
  it("renders the same stats and the two knobs that set the suggestion", () => {
    ui.renderManage(STATS, 20, 10);
    expect(el("sm-vacuum-stats").textContent).toContain("50%");
    expect(el<HTMLInputElement>("sm-vacuum-threshold").value).toBe("20");
    expect(el<HTMLInputElement>("sm-vacuum-min").value).toBe("10");
    expect(el<HTMLInputElement>("sm-vacuum-threshold-val").value).toBe("20");
    expect(el<HTMLInputElement>("sm-vacuum-min-val").value).toBe("10");
  });

  it("leaves a knob alone when the host did not send one", () => {
    ui.renderManage(STATS, 20, 10);
    ui.renderManage(STATS, 0, -1);
    expect(el<HTMLInputElement>("sm-vacuum-threshold").value).toBe("20");
    expect(el<HTMLInputElement>("sm-vacuum-min").value).toBe("10");
  });

  it("the sliders post on release, and apply on input without posting", () => {
    ui.renderManage(STATS, 20, 10);
    const threshold = el<HTMLInputElement>("sm-vacuum-threshold");
    threshold.value = "35";
    threshold.dispatchEvent(new Event("input"));
    expect(post).not.toHaveBeenCalled();
    expect(el<HTMLInputElement>("sm-vacuum-threshold-val").value).toBe("35");
    threshold.dispatchEvent(new Event("change"));
    expect(post).toHaveBeenCalledWith({ type: "setVacuumThreshold", percent: 35 });

    const min = el<HTMLInputElement>("sm-vacuum-min");
    min.value = "256";
    min.dispatchEvent(new Event("change"));
    expect(post).toHaveBeenCalledWith({ type: "setVacuumMinFreeMB", mb: 256 });
  });

  it("the number box commits on leaving it, clamped to the slider's domain", () => {
    ui.renderManage(STATS, 20, 10);
    const box = el<HTMLInputElement>("sm-vacuum-threshold-val");
    box.value = "0";
    box.dispatchEvent(new Event("blur"));
    // 0 is below the domain (1..100): the field clamps to 1 and the slider draws THAT.
    expect(post).toHaveBeenCalledWith({ type: "setVacuumThreshold", percent: 1 });
    expect(el<HTMLInputElement>("sm-vacuum-threshold").value).toBe("1");
  });

  it("the host's settings echo moves both knobs", () => {
    ui.renderManage(STATS, 20, 10);
    ui.applySettings(45, 2048);
    expect(el<HTMLInputElement>("sm-vacuum-threshold").value).toBe("45");
    expect(el<HTMLInputElement>("sm-vacuum-min").value).toBe("2048");
    expect(el<HTMLInputElement>("sm-vacuum-min-val").value).toBe("2048");
  });

  it("Compact now asks the host for the modal instead of opening a local one", () => {
    el<HTMLButtonElement>("sm-vacuum-btn").click();
    expect(post).toHaveBeenCalledWith({ type: "openVacuumModal" });
  });
});
