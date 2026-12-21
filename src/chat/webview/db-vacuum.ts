/**
 * The sessions database's VACUUM surface: the modal the host opens when the user asks, the
 * reclaimable-pages report it prints before AND after a pass, and the two knobs in "All sessions"
 * that decide when a VACUUM is suggested at all.
 *
 * Split out of the view module for the reason the rest of this folder is: the numbers a user reads
 * about their own database are a CONTRACT (what `vacuumed`/`copied`/`walCheckpointBusy` mean, and
 * what "the plateau" is), and a contract should be testable without mounting a whole panel.
 */
import { createNumberField, type NumberField } from "./num-field";

export interface VacuumStats {
  pageCount: number;
  freePages: number;
  pageSize: number;
  bytesFree: number;
  bytesTotal: number;
  ratio: number;
  /** Real size on disk, when the host knows where the database lives. */
  bytesOnDisk?: number;
  walBytes?: number;
}

/** Human bytes: 1234567 -> "1.2 MB". */
export function fmtBytes(n: number): string {
  if (n >= 1_073_741_824) return (n / 1_073_741_824).toFixed(1) + " GB";
  if (n >= 1_048_576) return (n / 1_048_576).toFixed(1) + " MB";
  if (n >= 1024) return Math.round(n / 1024) + " KB";
  return n + " B";
}

/** The file the user sees in Finder: `sessions.db` plus what no checkpoint has copied back yet. */
export function vacuumFootprint(stats: VacuumStats | undefined): string {
  if (!stats) return "?";
  return fmtBytes((stats.bytesOnDisk ?? stats.bytesTotal) + (stats.walBytes ?? 0));
}

/** The free/total numbers shown in BOTH the footer and the modal. */
export function vacuumStatsHtml(stats: VacuumStats | undefined): string {
  if (!stats || !stats.pageCount) return "<div>Database not available.</div>";
  const pct = Math.round(stats.ratio * 100);
  const cls = pct > 0 ? ' class="warn"' : "";
  // The pages are the LOGICAL size; the file is what the user checks in Finder, and in WAL
  // mode the two diverge until a checkpoint copies the rebuilt pages back into `sessions.db`.
  const disk =
    typeof stats.bytesOnDisk === "number" && stats.bytesOnDisk > 0
      ? `<div>${fmtBytes(stats.bytesOnDisk + (stats.walBytes ?? 0))} on disk` +
        (stats.walBytes ? ` (${fmtBytes(stats.walBytes)} in the WAL)` : "") +
        `</div>`
      : "";
  return (
    `<div><b${cls}>${fmtBytes(stats.bytesFree)}</b> reclaimable of <b>${fmtBytes(stats.bytesTotal)}</b> (${pct}%)</div>` +
    `<div>${stats.freePages} free pages of ${stats.pageCount} total</div>` +
    disk
  );
}

/** What the host answers a `runVacuum` with (`dbVacuumResult`), including the refusal fields. */
export interface DbVacuumResult {
  vacuumed: boolean;
  before: VacuumStats;
  after: VacuumStats;
  durationMs: number;
  error?: string;
  walCheckpointBusy?: boolean;
  pendingMaintenance?: "none" | "compact" | "copy";
  copied?: boolean;
}

export interface DbVacuumOpening {
  modalId?: number;
  stats?: VacuumStats;
  threshold?: number;
  minFreeMB?: number;
}

export interface DbVacuumDeps {
  post(message: unknown): void;
}

export interface DbVacuum {
  open(msg: DbVacuumOpening): void;
  close(): void;
  isOpen(): boolean;
  /** `dbVacuumRunning` — the click was accepted, the chat is not idle yet. */
  running(): void;
  /** `dbVacuumSkipped` — nothing was written and the request is QUEUED, not lost. */
  skipped(): void;
  applySettings(threshold: number, minFreeMB: number): void;
  showResult(r: DbVacuumResult | undefined): void;
  /** The "All sessions" footer: the same stats, plus the two knobs that set the suggestion. */
  renderManage(stats: VacuumStats | undefined, threshold: number, minFreeMB: number): void;
}

export function createDbVacuum(deps: DbVacuumDeps): DbVacuum {
  const smVacuumThreshold = document.getElementById("sm-vacuum-threshold") as HTMLInputElement;
  const smVacuumMin = document.getElementById("sm-vacuum-min") as HTMLInputElement;
  const smVacuumThresholdVal = document.getElementById("sm-vacuum-threshold-val") as HTMLInputElement;
  const smVacuumMinVal = document.getElementById("sm-vacuum-min-val") as HTMLInputElement;
  const smVacuumBtn = document.getElementById("sm-vacuum-btn") as HTMLButtonElement;
  const smVacuumStats = document.getElementById("sm-vacuum-stats") as HTMLDivElement;
  const dbVacuumModal = document.getElementById("db-vacuum-modal") as HTMLDivElement;
  const dbVacuumMsg = document.getElementById("db-vacuum-msg") as HTMLParagraphElement;
  const dbVacuumStatsEl = document.getElementById("db-vacuum-stats") as HTMLDivElement;
  const dbVacuumInfo = document.getElementById("db-vacuum-info") as HTMLDivElement;
  const dbVacuumClose = document.getElementById("db-vacuum-close") as HTMLButtonElement;
  const dbVacuumRun = document.getElementById("db-vacuum-run") as HTMLButtonElement;

  let modalId = -1;

  function renderManage(stats: VacuumStats | undefined, threshold: number, minFreeMB: number): void {
    if (threshold > 0) {
      smVacuumThreshold.value = String(threshold);
      smVacuumThresholdField.render(threshold);
    }
    if (minFreeMB >= 0) {
      smVacuumMin.value = String(minFreeMB);
      smVacuumMinField.render(minFreeMB);
    }
    smVacuumStats.innerHTML = vacuumStatsHtml(stats);
  }

  function open(msg: DbVacuumOpening): void {
    modalId = typeof msg.modalId === "number" ? msg.modalId : -1;
    dbVacuumMsg.textContent =
      "The VACUUM rewrites the database to reclaim the free pages left by deleted sessions and cut conversations, and OPTIMIZES the indexes (query-planner stats + full-text segments). It runs when the chat is idle.";
    dbVacuumStatsEl.innerHTML = vacuumStatsHtml(msg.stats);
    dbVacuumInfo.innerHTML =
      `Suggests a VACUUM above <b>${msg.threshold ?? 20}%</b> when at least <b>${msg.minFreeMB ?? 128} MB</b> are reclaimable ` +
      "(change them in All sessions).";
    dbVacuumRun.disabled = false;
    dbVacuumRun.textContent = "VACUUM & optimize indexes";
    dbVacuumModal.classList.remove("hidden");
    dbVacuumRun.focus();
  }

  function close(): void {
    dbVacuumModal.classList.add("hidden");
    if (modalId < 0) return;
    const id = modalId;
    modalId = -1;
    deps.post({ type: "modalResponse", id, value: true });
  }

  dbVacuumRun.addEventListener("click", () => {
    dbVacuumRun.disabled = true;
    dbVacuumRun.textContent = "Compacting & optimizing…";
    dbVacuumMsg.textContent = "Compacting & optimizing…";
    deps.post({ type: "runVacuum" });
  });
  dbVacuumClose.addEventListener("click", () => close());
  dbVacuumModal.querySelector(".dv-backdrop")?.addEventListener("click", () => close());
  smVacuumBtn.addEventListener("click", () => deps.post({ type: "openVacuumModal" }));

  /** The two VACUUM knobs apply IMMEDIATELY (the panel says so): the slider posts on release, and the
   *  number box posts on `Enter`/leaving it — the same message, so the two ways in cannot drift. */
  const smVacuumThresholdField: NumberField = createNumberField({
    input: smVacuumThresholdVal,
    range: smVacuumThreshold,
    bounds: { min: 1, max: 100, step: 1, integer: true },
    commit: (value) => {
      if (value === null) return;
      // The commit arrives already clamped by the field's domain: draw THAT, not the draft, so the
      // box cannot sit on a number the slider and the host would refuse (the echo from the host
      // confirms the same value).
      smVacuumThreshold.value = String(value);
      smVacuumThresholdField.render(value);
      deps.post({ type: "setVacuumThreshold", percent: value });
    },
  });
  const smVacuumMinField: NumberField = createNumberField({
    input: smVacuumMinVal,
    range: smVacuumMin,
    bounds: { min: 0, max: 10240, step: 1, integer: true },
    commit: (value) => {
      if (value === null) return;
      smVacuumMin.value = String(value);
      smVacuumMinField.render(value);
      deps.post({ type: "setVacuumMinFreeMB", mb: value });
    },
  });
  smVacuumThreshold.addEventListener("input", () => {
    smVacuumThresholdField.render(Number(smVacuumThreshold.value));
  });
  smVacuumThreshold.addEventListener("change", () =>
    deps.post({ type: "setVacuumThreshold", percent: Number(smVacuumThreshold.value) }),
  );
  smVacuumMin.addEventListener("input", () => {
    smVacuumMinField.render(Number(smVacuumMin.value));
  });
  smVacuumMin.addEventListener("change", () =>
    deps.post({ type: "setVacuumMinFreeMB", mb: Number(smVacuumMin.value) }),
  );

  function running(): void {
    dbVacuumMsg.textContent = "Waiting for the chat to be idle…";
  }

  function skipped(): void {
    // The host refused to run the synchronous VACUUM over a live session — and QUEUED it: the
    // answer says so, or the user reads "not run" and clicks again for the same answer.
    dbVacuumMsg.textContent =
      "Still working: the VACUUM is queued, and runs by itself at the next quiet moment (a save, a cut, or reopening the panel).";
    dbVacuumRun.disabled = false;
    dbVacuumRun.textContent = "VACUUM & optimize indexes";
  }

  function applySettings(threshold: number, minFreeMB: number): void {
    smVacuumThreshold.value = String(threshold);
    smVacuumThresholdField.render(threshold);
    smVacuumMin.value = String(minFreeMB);
    smVacuumMinField.render(minFreeMB);
  }

  function showResult(r: DbVacuumResult | undefined): void {
    if (!r) {
      dbVacuumRun.disabled = false;
      dbVacuumRun.textContent = "VACUUM & optimize again";
      return;
    }
    // A pass that wrote NOTHING has no "after" to show: printing the same numbers twice under
    // "↓ after the VACUUM" invented a second stage that never happened — and it made the click
    // that had already reached the plateau look like the FIRST HALF of a two-click job.
    const wrote = r.vacuumed || r.copied === true;
    dbVacuumStatsEl.innerHTML = wrote
      ? vacuumStatsHtml(r.before) + "<div>↓ after the VACUUM</div>" + vacuumStatsHtml(r.after)
      : vacuumStatsHtml(r.after);
    // A `busy` checkpoint owes something only when a VACUUM actually rebuilt pages; a pass that
    // wrote nothing owes nothing, whatever the other connection is doing.
    const queued = !!r.walCheckpointBusy && !r.vacuumed && (r.pendingMaintenance ?? "compact") !== "none";
    const copyOwed = r.vacuumed && (r.pendingMaintenance ?? (r.walCheckpointBusy ? "copy" : "none")) === "copy";
    // 0 free pages IS the plateau, and no pass can go below it: the run that empties the free
    // list is the LAST one, so the button must say so instead of asking for a second click that
    // can only write nothing. (Reported from the field: "always two VACUUM & optimize to reach
    // the plateau" — the second click was the panel admitting what the first had already done.)
    const atPlateau = !r.error && !queued && !copyOwed && r.after.pageCount > 0 && r.after.freePages === 0;
    // Say what HAPPENED, not what we hoped: a failed VACUUM used to be reported as
    // "nothing to reclaim", which sent the user to click again on a database that had not
    // been touched — and made the click that finally worked look like the only one that did.
    dbVacuumMsg.textContent = r.error
      ? `Compaction FAILED: ${r.error} — the database was left as it was.`
      : r.walCheckpointBusy &&
          !r.vacuumed &&
          // Only a pass that owes something is queued: a busy checkpoint on a pass that wrote
          // nothing (no free page to reclaim) has no debt behind it.
          (r.pendingMaintenance ?? "compact") !== "none"
        ? // Nothing was written on purpose: with another connection reading the file, a VACUUM
          // only piles rebuilt pages into a `-wal` nobody can truncate (it GROWS the file).
          // The request is not lost, though: the store keeps it queued and pays it at the next
          // quiet moment, so there is nothing to click again.
          "Another connection is reading sessions.db, so nothing was written back to the file." +
          " The compaction is QUEUED: it runs by itself as soon as that reader is done — no" +
          " need to click again (and clicking again would only queue it once more)."
        : r.vacuumed
          ? `Vacuumed & optimized in ${(r.durationMs / 1000).toFixed(1)}s.` +
            // A stale webview can outlive the host that sent `pendingMaintenance`: `busy` after a
            // VACUUM always means the copy is owed, so the field is a refinement, not a need.
            (copyOwed
              ? " The pages are compacted, but sessions.db keeps its old size until the other" +
                " connection stops reading it: the compacted pages are already rebuilt, and they" +
                " are COPIED into the file as soon as it is free (no second VACUUM is needed or" +
                " wanted — repeating it is what used to grow the file)."
              : atPlateau
                ? " And this is the plateau: 0 free pages left, so there is nothing more to reclaim" +
                  " and no second pass to run."
                : "")
          : r.copied
            ? `Finished: the pages compacted earlier were copied into sessions.db — the file went` +
              ` from ${vacuumFootprint(r.before)} to ${vacuumFootprint(r.after)}.`
            : // A forced click on a database with nothing free used to rewrite the whole file and
              // report "Vacuumed & optimized", which read as "it worked" on numbers that could not
              // move (they were already 0). Say the state instead of the verb, with the numbers
              // that prove it: no page is free, so nothing was written.
              `Nothing to reclaim: ${r.after.freePages} free of ${r.after.pageCount} pages and the` +
              ` indexes already optimal — the file is ${vacuumFootprint(r.after)}, nothing was written.`;
    smVacuumStats.innerHTML = vacuumStatsHtml(r.after);
    dbVacuumRun.disabled = atPlateau;
    dbVacuumRun.textContent = atPlateau ? "Nothing left to reclaim" : "VACUUM & optimize again";
  }

  return {
    open,
    close,
    isOpen: () => !dbVacuumModal.classList.contains("hidden"),
    running,
    skipped,
    applySettings,
    showResult,
    renderManage,
  };
}
