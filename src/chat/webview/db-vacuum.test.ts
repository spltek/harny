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
    // Exactly one KB is a KB, not 1024 B: the boundary belongs to the unit above.
    expect(fmtBytes(1024)).toBe("1 KB");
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

  it("prints the whole report verbatim, warn mark and on-disk line included", () => {
    const base: VacuumStats = {
      pageCount: 4,
      freePages: 2,
      pageSize: 1024,
      bytesFree: 2048,
      bytesTotal: 4096,
      ratio: 0.5,
    };
    const head =
      '<div><b class="warn">2 KB</b> reclaimable of <b>4 KB</b> (50%)</div>' + "<div>2 free pages of 4 total</div>";
    expect(vacuumStatsHtml(base)).toBe(head);
    // The file on disk is a SUM of the database and its WAL, never a difference.
    expect(vacuumStatsHtml({ ...base, bytesOnDisk: 3072, walBytes: 1024 })).toBe(
      head + "<div>4 KB on disk (1 KB in the WAL)</div>",
    );
    // No WAL to mention: no empty parenthesis either.
    expect(vacuumStatsHtml({ ...base, bytesOnDisk: 3072 })).toBe(head + "<div>3 KB on disk</div>");
    // 0 is not a size the host knows: the logical numbers stand alone.
    expect(vacuumStatsHtml({ ...base, bytesOnDisk: 0 })).toBe(head);
    // Neither is a stringified size: `"2048" > 0` is true, and trusting it would print a file
    // size the host never sent.
    expect(vacuumStatsHtml({ ...base, bytesOnDisk: "2048" as unknown as number })).toBe(head);
  });

  it("drops the warning mark when there is nothing to reclaim", () => {
    const html = vacuumStatsHtml({
      pageCount: 4,
      freePages: 0,
      pageSize: 1024,
      bytesFree: 0,
      bytesTotal: 4096,
      ratio: 0,
    });
    expect(html).toContain("<b>0 B</b> reclaimable of <b>4 KB</b> (0%)</div>");
    expect(html).not.toContain("warn");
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

  it("opens with the button saying what it does, focused, ready for Enter", () => {
    ui.open({ modalId: 7, stats: STATS });
    const run = el<HTMLButtonElement>("db-vacuum-run");
    expect(run.textContent).toBe("VACUUM & optimize indexes");
    expect(document.activeElement).toBe(run);
  });

  it("prints the suggestion it was GIVEN, and takes 0 MB as a knob, not as a missing one", () => {
    ui.open({ modalId: 7, stats: STATS, threshold: 30, minFreeMB: 0 });
    const info = el("db-vacuum-info").textContent ?? "";
    expect(info).toContain("30%");
    expect(info).toContain("0 MB");
  });

  it("answers for modal 0 — a falsy id is still an id — and answers only once", () => {
    ui.open({ modalId: 0, stats: STATS });
    el<HTMLButtonElement>("db-vacuum-close").click();
    el<HTMLButtonElement>("db-vacuum-close").click();
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith({ type: "modalResponse", id: 0, value: true });
  });

  it("says nothing on close when no modal was ever opened", () => {
    ui.close();
    expect(post).not.toHaveBeenCalled();
  });

  it("survives a modal that has no backdrop to click", () => {
    document.body.innerHTML = html.replace('<div class="dv-backdrop"></div>', "");
    expect(() => createDbVacuum({ post })).not.toThrow();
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
    expect(el("db-vacuum-run").textContent).toBe("Compacting & optimizing…");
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
    expect(el("db-vacuum-msg").textContent).toBe("Vacuumed & optimized in 0.9s.");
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
    // Nothing was written and there is nothing left: the run that emptied the list WAS the last.
    expect(el<HTMLButtonElement>("db-vacuum-run").disabled).toBe(true);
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
    // No debt behind it means no queue — and the empty free list IS the plateau.
    expect(el<HTMLButtonElement>("db-vacuum-run").disabled).toBe(true);
  });

  it("(busy checkpoint, no free page left) is QUEUED, not the plateau: the button stays live", () => {
    ui.open({ modalId: 7, stats: STATS });
    const empty = { ...STATS, freePages: 0, bytesFree: 0, ratio: 0 };
    ui.showResult({
      vacuumed: false,
      walCheckpointBusy: true,
      pendingMaintenance: "compact",
      before: empty,
      after: empty,
      durationMs: 3,
    });
    expect(el("db-vacuum-msg").textContent).toContain("QUEUED");
    expect(el<HTMLButtonElement>("db-vacuum-run").disabled).toBe(false);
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
    expect(msg).toContain("already rebuilt");
    expect(msg).toContain("no second VACUUM");
    expect(msg).toContain("repeating it is what used to grow the file");
    // A copy is owed, so this is NOT the plateau and the button must stay live.
    expect(el<HTMLButtonElement>("db-vacuum-run").disabled).toBe(false);
  });

  it("(vacuumed, busy, no pending field) still owes the copy: the busy flag is enough", () => {
    ui.open({ modalId: 7, stats: STATS });
    ui.showResult({
      vacuumed: true,
      walCheckpointBusy: true,
      before: STATS,
      after: { ...STATS, freePages: 0, bytesFree: 0, ratio: 0 },
      durationMs: 1000,
    });
    const msg = el("db-vacuum-msg").textContent ?? "";
    expect(msg).toContain("Vacuumed & optimized in 1.0s.");
    expect(msg).toContain("COPIED into the file");
    expect(msg).not.toContain("plateau");
    expect(el<HTMLButtonElement>("db-vacuum-run").disabled).toBe(false);
  });

  it("(vacuumed into an empty database) is not the plateau: there are no pages to compare", () => {
    ui.open({ modalId: 7, stats: STATS });
    ui.showResult({
      vacuumed: true,
      before: STATS,
      after: { ...STATS, pageCount: 0, freePages: 0, bytesFree: 0, ratio: 0 },
      durationMs: 100,
    });
    const msg = el("db-vacuum-msg").textContent ?? "";
    expect(msg).toBe("Vacuumed & optimized in 0.1s.");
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

  it("(error) never claims the plateau, whatever the numbers say", () => {
    ui.open({ modalId: 7, stats: STATS });
    const empty = { ...STATS, freePages: 0, bytesFree: 0, ratio: 0 };
    ui.showResult({ vacuumed: false, before: empty, after: empty, durationMs: 2, error: "SQLITE_BUSY" });
    expect(el("db-vacuum-msg").textContent).toContain("Compaction FAILED");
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

  it("takes 0 MB as a setting, not as a missing one", () => {
    ui.renderManage(STATS, 20, 10);
    ui.renderManage(STATS, 20, 0);
    expect(el<HTMLInputElement>("sm-vacuum-min").value).toBe("0");
    expect(el<HTMLInputElement>("sm-vacuum-min-val").value).toBe("0");
  });

  it("rounds a typed fraction to a whole number and shows the number that was sent", () => {
    ui.renderManage(STATS, 20, 10);
    const thresholdBox = el<HTMLInputElement>("sm-vacuum-threshold-val");
    thresholdBox.value = "3.6";
    thresholdBox.dispatchEvent(new Event("blur"));
    expect(post).toHaveBeenCalledWith({ type: "setVacuumThreshold", percent: 4 });
    expect(el<HTMLInputElement>("sm-vacuum-threshold").value).toBe("4");
    expect(thresholdBox.value).toBe("4");

    const minBox = el<HTMLInputElement>("sm-vacuum-min-val");
    minBox.value = "2.4";
    minBox.dispatchEvent(new Event("blur"));
    expect(post).toHaveBeenCalledWith({ type: "setVacuumMinFreeMB", mb: 2 });
    expect(el<HTMLInputElement>("sm-vacuum-min").value).toBe("2");
    expect(minBox.value).toBe("2");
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
