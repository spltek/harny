/**
 * THE COMPACTION POLICY CARD (the gear next to Compact).
 *
 * Two INDEPENDENT knobs — when to compact (`threshold`, 1..100) and where to land (`target`, 0..100) —
 * plus the transcript switch, edited as DRAFTS: nothing is stored until Save, and Cancel is only
 * "drop the drafts" because nothing was written.
 *
 * Three rules this module exists to keep straight, each of them a bug once:
 *
 * - The landing point does NOT follow the trigger except in AUTO (an eighth of it). The old code
 *   derived the landing slider's range from the trigger, so the BROWSER clamped the widget while the
 *   draft kept the old number and the two disagreed for good (see `showDraftTarget`).
 * - The drafts are the truth, never the widgets: Save reads the draft, so an auto value can never be
 *   stored as an explicit choice.
 * - Save writes the DIFFERENCES. Opening the card and pressing Save used to store an explicit "80"
 *   on a session that had no override at all.
 *
 * The preview is the host's own plan (`previewCompaction` → `compactionPreview`): this module draws
 * counts and tokens, it never predicts them.
 */
import { createNumberField, type NumberField } from "./num-field";
import { rafThrottle } from "./raf-throttle";
import {
  autoTargetFor,
  clampAutoTarget,
  clampCompactionTarget,
  clampCompactionThreshold,
  type CompactionPolicyState,
} from "./compaction-state";

/** What the host answers with: its OWN plan for the drafts on screen. */
export interface CompactionPreview {
  thresholdPercent?: number;
  targetPercent?: number;
  minTargetPercent?: number;
  autoTargetPercent?: number;
  usableTokens?: number;
  targetTokens?: number;
  fillTokens?: number;
  fillPercent?: number;
  aboveThreshold?: boolean;
  summarizeCount?: number;
  summarizeTokens?: number;
  keepCount?: number;
  keepTokens?: number;
  summaryBudgetTokens?: number;
  unreadableCount?: number;
}

export interface CompactionPolicyDeps {
  post(message: unknown): void;
  /** The label under the Compact button (view.ts owns the button and its wording). */
  setLabel(text: string): void;
}

export interface CompactionPolicy {
  /** The host's confirmed policy (config / init): the live values, never the drafts. */
  applyPolicy(policy: CompactionPolicyState): void;
  /** Draw the plan the host computed for the drafts on screen. */
  renderPreview(p: CompactionPreview): void;
  open(): void;
  close(): void;
  isOpen(): boolean;
}

export function createCompactionPolicy(deps: CompactionPolicyDeps): CompactionPolicy {
  const compactSettingsBtn = document.getElementById("compact-settings-btn") as HTMLButtonElement;
  const compactSettingsModal = document.getElementById("compact-settings-modal") as HTMLDivElement;
  const compactThresholdInput = document.getElementById("compact-threshold-input") as HTMLInputElement;
  const compactSettingsCancel = document.getElementById("compact-settings-cancel") as HTMLButtonElement;
  const compactSettingsSave = document.getElementById("compact-settings-save") as HTMLButtonElement;
  const compactTargetInput = document.getElementById("compact-target-input") as HTMLInputElement;
  const compactTargetAuto = document.getElementById("compact-target-auto") as HTMLButtonElement;
  const compactPreview = document.getElementById("compact-preview") as HTMLPreElement;
  const compactNote = document.getElementById("compact-note") as HTMLParagraphElement;
  const compactThresholdValue = document.getElementById("compact-threshold-value") as HTMLInputElement;
  const compactTargetValue = document.getElementById("compact-target-value") as HTMLInputElement;
  const compactKeepTranscript = document.getElementById("compact-keep-transcript") as HTMLInputElement;

  /** The LIVE policy: what the host confirmed. */
  let compactionThresholdPct = 80;
  let compactionTargetPct = autoTargetFor(80);
  let compactionTargetIsAuto = true;
  let compactionKeepsTranscript = false;
  /** The floor the host derives from this session's own work: the smallest explicit landing. */
  let compactionTargetFloorPct = 1;
  /** The DRAFTS: what the form is showing, and what Save reads. */
  let draftThresholdPct = compactionThresholdPct;
  let draftTargetPct = compactionTargetPct;
  let draftTargetIsAuto = compactionTargetIsAuto;

  function renderThresholdLabel(): void {
    deps.setLabel("Auto " + compactionThresholdPct + "% ctx · keep " + compactionTargetPct + "%");
  }

  /** Ask the host for the plan its OWN functions produce (the preview must not guess). */
  const sendCompactionPreview = rafThrottle(() => {
    const threshold = clampCompactionThreshold(compactThresholdInput.value);
    deps.post({
      type: "previewCompaction",
      thresholdPercent: threshold,
      targetPercent: draftTargetIsAuto ? clampAutoTarget(threshold) : effectiveDraftTarget(),
    });
  });

  /**
   * Push the DRAFT onto the landing slider.
   *
   * The landing slider no longer derives anything from the trigger: two INDEPENDENT knobs (1..100
   * and 0..100). That dependency was the bug — shrinking `max` made the browser clamp the WIDGET
   * while the draft kept the old number, so the label and the knob disagreed, and every later write
   * put the knob where the stale draft pointed (clamped again). A value the user can see, a widget
   * that lies.
   */
  function showDraftTarget(): void {
    const threshold = clampCompactionThreshold(compactThresholdInput.value);
    compactTargetInput.value = String(draftTargetIsAuto ? clampAutoTarget(threshold) : draftTargetPct);
  }

  /** The landing point that will actually be SAVED: the ONE place that knows the rule. */
  function effectiveDraftTarget(): number {
    const threshold = clampCompactionThreshold(compactThresholdInput.value);
    return draftTargetIsAuto
      ? clampAutoTarget(threshold)
      : clampCompactionTarget(draftTargetPct, threshold, compactionTargetFloorPct);
  }

  /**
   * The line under the knobs: what the PAIR you picked actually does.
   *
   * The sliders are free (nothing constrains them while you drag), so the consequences live here,
   * and they follow the drafts in real time — including the two limits: landing at or above the
   * trigger frees nothing, and landing below the floor (what the summary plus the last turn already
   * occupy) frees nothing either. Both are still SAVED as their effective value; this line is where
   * you find that out, before pressing Save rather than after.
   */
  function renderNote(): void {
    const threshold = clampCompactionThreshold(compactThresholdInput.value);
    const effective = effectiveDraftTarget();
    const atOrAbove = !draftTargetIsAuto && draftTargetPct >= threshold;
    const belowFloor = !draftTargetIsAuto && draftTargetPct < compactionTargetFloorPct && draftTargetPct > 0;
    if (!atOrAbove && !belowFloor) {
      compactNote.textContent = "";
      return;
    }
    compactNote.textContent = atOrAbove
      ? `Landing at ${draftTargetPct}% with the trigger at ${threshold}% would free nothing: it is saved as ` +
        `${effective}%, the highest value below the trigger.`
      : `Below ${compactionTargetFloorPct}% there is nothing left to free — the summary and the last turn ` +
        `already occupy that much. It is saved as ${effective}% (only the summary remains).`;
  }

  /** Keep the number boxes in sync with the drafts (a slider carries no text of its own).
   *
   * Just the NUMBER: the unit is markup inside the number's area (`media/view.css`, `.num-slot`), so
   * "10" and "10%" are the same value written once, and the consequence of a pair that disagrees is
   * the note under the knobs — `renderNote` — not an annotation crowding the field. */
  function renderCompactionValues(): void {
    compactThresholdField.render(draftThresholdPct);
    renderNote();
    // In AUTO the box shows the number that will be stored (an eighth of the trigger): the Default
    // key carries the mode, the box carries the value.
    compactTargetField.render(draftTargetIsAuto ? clampAutoTarget(draftThresholdPct) : draftTargetPct);
  }

  /** The trigger box: a number 1..100, the same draft the slider moves. An emptied box is not an
   *  answer (there is no "trigger at nothing"), so committing one puts the current value back. */
  const compactThresholdField: NumberField = createNumberField({
    input: compactThresholdValue,
    range: compactThresholdInput,
    bounds: { min: 1, max: 100, step: 1, integer: true },
    commit: (value) => {
      if (value === null) return;
      draftThresholdPct = clampCompactionThreshold(String(value));
      // AUTO is the one case where the landing point DOES follow the trigger — that is what the
      // mode means (an eighth of it). An EXPLICIT value never moves.
      if (draftTargetIsAuto) showDraftTarget();
      renderCompactionValues();
      sendCompactionPreview();
    },
  });

  /** The landing box: 0..100, holding the number that will be saved — an eighth of the trigger while
   *  the Default key is on, an explicit choice otherwise. An emptied box is not an answer, so
   *  committing one puts the current value back: the mode belongs to the Default key. */
  const compactTargetField: NumberField = createNumberField({
    input: compactTargetValue,
    range: compactTargetInput,
    bounds: { min: 0, max: 100, step: 1, integer: true },
    commit: (value) => {
      if (value === null) return;
      draftTargetIsAuto = false;
      draftTargetPct = Math.max(0, Math.min(100, Math.round(value)));
      compactTargetAuto.classList.remove("is-on");
      showDraftTarget();
      renderCompactionValues();
      sendCompactionPreview();
    },
  });

  /** Draw the plan the host computed: counts and tokens, never a promise it cannot keep. */
  function renderPreview(p: CompactionPreview): void {
    // The DERIVED floor travels with every answer: it is what the form must mark as the
    // smallest explicit value, and it moves with the session's own work.
    if (typeof p?.minTargetPercent === "number") {
      compactionTargetFloorPct = Math.max(1, p.minTargetPercent);
      // No bounds to re-derive here: the knobs are independent, and a host preview must never move
      // the widget the user is holding.
      renderCompactionValues();
    }
    const fmt = (n?: number): string => {
      const v = typeof n === "number" ? n : 0;
      return v >= 1000 ? Math.round(v / 1000) + "k" : String(v);
    };
    if (!p?.aboveThreshold) {
      compactPreview.textContent =
        "Nothing to compact yet: " +
        (p?.fillPercent ?? 0) +
        "% of " +
        fmt(p?.usableTokens) +
        " usable (trigger " +
        (p?.thresholdPercent ?? 0) +
        "%).";
      return;
    }
    const lines = [
      "Next compaction · now " + (p.fillPercent ?? 0) + "% (" + fmt(p.fillTokens) + " of " + fmt(p.usableTokens) + ")",
      (p.summarizeCount ?? 0) +
        " message(s) → summary (reads " +
        fmt(p.summarizeTokens) +
        ", writes ≤" +
        fmt(p.summaryBudgetTokens) +
        ")",
      (p.keepCount ?? 0) + " kept verbatim (~" + fmt(p.keepTokens) + ")",
      "Lands at ~" + fmt(p.targetTokens) + " (" + (p.targetPercent ?? 0) + "% of the usable context)",
    ];
    if ((p.unreadableCount ?? 0) > 0) {
      lines.push(
        (p.unreadableCount ?? 0) +
          " message(s) exceed what this model can read in one request: the compaction will be REFUSED — use a bigger model or context, compact, then reduce",
      );
    }
    lines.push(
      "Auto = " +
        (p.autoTargetPercent ?? autoTargetFor(p.thresholdPercent ?? compactionThresholdPct)) +
        "% · smallest explicit = " +
        (p.minTargetPercent ?? compactionTargetFloorPct) +
        "%",
    );
    compactPreview.textContent = lines.join("\n");
  }

  function open(): void {
    // A FRESH draft from what the host confirmed: the modal always opens on the STORED policy,
    // never on the leftovers of a Cancel.
    draftThresholdPct = compactionThresholdPct;
    draftTargetPct = compactionTargetPct;
    draftTargetIsAuto = compactionTargetIsAuto;
    compactThresholdInput.value = String(draftThresholdPct);
    // The switch is not a DRAFT: it is a boolean with no derived value and no rule to apply, and
    // the modal already keeps every other change pending until Save — so the box simply shows what
    // the session stores, and Save sends it only if it moved.
    compactKeepTranscript.checked = compactionKeepsTranscript;
    showDraftTarget();
    renderCompactionValues();
    compactTargetAuto.classList.toggle("is-on", draftTargetIsAuto);
    compactPreview.textContent = "";
    compactSettingsModal.classList.remove("hidden");
    // The preview is the HOST's plan — and it carries the derived floor with it.
    sendCompactionPreview();
    compactThresholdInput.focus();
  }

  /** Hide the modal. This is ALL Cancel does: nothing was written, so nothing has to be undone —
   *  the draft is simply dropped and the next open takes a fresh copy of the stored policy. */
  function close(): void {
    compactSettingsModal.classList.add("hidden");
  }

  compactSettingsBtn.addEventListener("click", open);
  compactSettingsCancel.addEventListener("click", close);
  compactSettingsModal.querySelector(".cs-backdrop")?.addEventListener("click", close);
  // Moving the trigger changes the TRIGGER and nothing else: the landing knob is independent, and
  // the one rule between the two (landing < trigger) is applied when you save and SAID in the label.
  // Everything here mutates the DRAFT: the stored policy does not move until Save.
  compactThresholdInput.addEventListener("input", () => {
    draftThresholdPct = clampCompactionThreshold(compactThresholdInput.value);
    // AUTO is the one case where the landing point DOES follow the trigger — that is what the mode
    // means (an eighth of it), and the label says "(default)". An EXPLICIT value never moves.
    if (draftTargetIsAuto) showDraftTarget();
    renderCompactionValues();
    sendCompactionPreview();
  });
  // The landing slider: every position is a decision, and 0 IS a position (the minimum).
  compactTargetInput.addEventListener("input", () => {
    draftTargetIsAuto = false;
    draftTargetPct = Math.max(0, Math.min(100, Number(compactTargetInput.value) || 0));
    compactTargetAuto.classList.remove("is-on");
    renderCompactionValues();
    sendCompactionPreview();
  });
  compactTargetAuto.addEventListener("click", () => {
    draftTargetIsAuto = true;
    draftTargetPct = clampAutoTarget(clampCompactionThreshold(compactThresholdInput.value));
    compactTargetAuto.classList.add("is-on");
    showDraftTarget();
    renderCompactionValues();
    sendCompactionPreview();
  });
  compactSettingsSave.addEventListener("click", () => {
    const threshold = clampCompactionThreshold(compactThresholdInput.value);
    // From the DRAFT, never from the widget: reading the widget is how an auto value got stored as
    // an explicit choice once the old code had rewritten the slider behind the draft.
    const target = effectiveDraftTarget();
    // What actually MOVED, decided before the drafts overwrite the live policy. Save writes the
    // differences and nothing else: opening the card and pressing Save used to store an explicit
    // "80" (and a landing point) on a session that had no override at all — the same promise the
    // transcript switch already keeps.
    const movedTrigger = threshold !== compactionThresholdPct;
    const movedLanding =
      draftTargetIsAuto !== compactionTargetIsAuto || (!draftTargetIsAuto && target !== compactionTargetPct);
    // THE COMMIT: the draft becomes the live policy — the footer label, the next open and the
    // payload the host stores all read these three from here on.
    compactionThresholdPct = threshold;
    compactionTargetPct = target;
    compactionTargetIsAuto = draftTargetIsAuto;
    renderThresholdLabel();
    if (movedTrigger) deps.post({ type: "setCompactionThreshold", value: threshold });
    // A MISSING value is what CLEARS the override (Auto); 0 is an explicit "only the summary".
    // A trigger that moved DOWN already carries the landing point down with it on the host
    // (`clampTargetPercent` against the new trigger), so nothing needs to be sent for it here.
    if (movedLanding) deps.post({ type: "setCompactionTarget", value: compactionTargetIsAuto ? undefined : target });
    if (compactKeepTranscript.checked !== compactionKeepsTranscript) {
      compactionKeepsTranscript = compactKeepTranscript.checked;
      deps.post({ type: "setKeepTranscript", value: compactionKeepsTranscript });
    }
    close();
  });

  return {
    applyPolicy(policy) {
      compactionThresholdPct = policy.threshold;
      compactionTargetIsAuto = policy.targetAuto;
      compactionTargetPct = policy.target;
      compactionKeepsTranscript = policy.keepTranscript;
      renderThresholdLabel();
      renderCompactionValues();
    },
    renderPreview,
    open,
    close,
    isOpen: () => !compactSettingsModal.classList.contains("hidden"),
  };
}
