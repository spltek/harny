// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from "vitest";
import { vi } from "vitest";
import { posted, loadView, hostMessage, setupFixture } from "../../../tests/helpers/view-harness.test-utils";
import { tipTextOf } from "./tips";

// ONE fixture for the whole panel: every test starts from the same clean DOM, empty outbox and
// fresh module (see setupFixture in the harness).
beforeEach(() => {
  setupFixture();
});

describe("the lock table (what is inert while a session works)", () => {
  type Cell = "enabled" | "disabled";
  interface Row {
    /** A stable name, used in the failure message. */
    what: string;
    /** The id of the control (or the selector for the ones rendered per row). */
    id: string;
    idle: Cell;
    thisBusy: Cell;
    otherBusy: Cell;
    /** Why the cell is what it is — the part that stops the next regression. */
    why: string;
  }

  const ROWS: Row[] = [
    // ── the three gears: two axes, decided once, and the bug that started this table ──
    {
      what: "models gear",
      id: "gear-btn",
      idle: "enabled",
      thisBusy: "disabled",
      otherBusy: "disabled",
      why: "its save rewrites the endpoint and key EVERY open run resolves on its next request — the host already refuses that save while anything works",
    },
    {
      what: "MCP gear",
      id: "mcp-configure",
      idle: "enabled",
      thisBusy: "disabled",
      otherBusy: "disabled",
      why: "a save reconnects the server and swaps the tool list under EVERY run that has it in scope (the host refuses the dangerous removals finely; the door is coarser on purpose)",
    },
    {
      what: "sessions gear",
      id: "sessions-gear-btn",
      idle: "enabled",
      thisBusy: "disabled",
      otherBusy: "disabled",
      why: "its rows open folders, and opening a folder reloads the window and every live run with it — the one lock on the machine-wide axis (the card in the panel already covers this folder)",
    },
    // ── per-run policy: Parallel is born with the run, so switching promises nothing; the MODE is
    //    pinned only when the run can be BROKEN by a switch (it orchestrates), and free otherwise ──
    {
      what: "model dropdown",
      id: "model-btn",
      idle: "enabled",
      thisBusy: "disabled",
      otherBusy: "enabled",
      why: "the run keeps the model it started with",
    },
    {
      what: "mode pill",
      id: "mode-btn",
      idle: "enabled",
      thisBusy: "enabled",
      otherBusy: "enabled",
      why: "with Parallel OFF the run re-reads the mode at every turn boundary: the click lands on the NEXT turn (see Agent.turnMode), so it is not a promise it cannot keep",
    },
    {
      what: "parallel pill",
      id: "parallel-btn",
      idle: "enabled",
      thisBusy: "disabled",
      otherBusy: "enabled",
      why: "same: the run keeps its setting to the last tool result",
    },
    // ── compaction ──
    {
      what: "compact button",
      id: "compact-btn",
      idle: "enabled",
      thisBusy: "disabled",
      otherBusy: "enabled",
      why: "compacting under a live turn is what mid-run compaction avoids",
    },
    {
      what: "compaction settings",
      id: "compact-settings-btn",
      idle: "enabled",
      thisBusy: "disabled",
      otherBusy: "disabled",
      why: "a GEAR: the policy is per session, but it is read at every turn boundary of a run in flight — the family moves together, on the axis of what outlives the turn",
    },
    // ── request parameters ──
    {
      what: "context window",
      id: "ctx-range",
      idle: "enabled",
      thisBusy: "disabled",
      otherBusy: "enabled",
      why: "the request envelope is fixed for the run",
    },
    {
      what: "output tokens",
      id: "out-range",
      idle: "enabled",
      thisBusy: "disabled",
      otherBusy: "enabled",
      why: "same",
    },
    {
      what: "sampler range",
      id: "samp-range",
      idle: "enabled",
      thisBusy: "disabled",
      otherBusy: "enabled",
      why: "same",
    },
    {
      what: "temperature",
      id: "sampler-temp",
      idle: "enabled",
      thisBusy: "disabled",
      otherBusy: "enabled",
      why: "same",
    },
    { what: "top-p", id: "sampler-topp", idle: "enabled", thisBusy: "disabled", otherBusy: "enabled", why: "same" },
    {
      what: "presence penalty",
      id: "presence-range",
      idle: "enabled",
      thisBusy: "disabled",
      otherBusy: "enabled",
      why: "same",
    },
    {
      what: "frequency penalty",
      id: "freq-range",
      idle: "enabled",
      thisBusy: "disabled",
      otherBusy: "enabled",
      why: "same",
    },
    { what: "parallel cap", id: "par-range", idle: "enabled", thisBusy: "disabled", otherBusy: "enabled", why: "same" },
    // ── the prompt is NEVER locked per session: Enter queues, Ctrl/Cmd steers ──
    {
      what: "prompt",
      id: "user-input",
      idle: "enabled",
      thisBusy: "enabled",
      otherBusy: "enabled",
      why: "queueing and steering are the point of a live run",
    },
    // ── the controls that only need a session ──
    {
      what: "send/play",
      id: "send-btn",
      idle: "enabled",
      thisBusy: "enabled",
      otherBusy: "enabled",
      why: "queues or steers",
    },
    {
      what: "stop",
      id: "abort-btn",
      idle: "disabled",
      thisBusy: "enabled",
      otherBusy: "disabled",
      why: "only a run can be stopped",
    },
  ];

  const cellOf = (id: string): Cell => {
    const el = document.getElementById(id) as HTMLButtonElement | HTMLInputElement | HTMLTextAreaElement | null;
    expect(el, `#${id} missing from the fixture`).not.toBeNull();
    return el!.disabled ? "disabled" : "enabled";
  };

  for (const [scenario, apply] of [
    ["idle", (): void => hostMessage({ type: "status", active: false, workingIds: [] })],
    ["thisBusy", (): void => hostMessage({ type: "status", active: true, workingIds: ["a"] })], // "a" is the fixture's active session
    ["otherBusy", (): void => hostMessage({ type: "status", active: false, workingIds: ["other"] })],
  ] as const) {
    it(`matches the table when ${scenario}`, async () => {
      await loadView();
      apply();
      const wrong = ROWS.filter((r) => cellOf(r.id) !== r[scenario]).map(
        (r) => `${r.what} (#${r.id}): expected ${r[scenario]}, got ${cellOf(r.id)} — ${r.why}`,
      );
      expect(wrong).toEqual([]);
    });
  }

  it("ALSO holds for a run started from the panel (no status message at all)", async () => {
    // The path that produced two of the four reports: typing + Play never sends `status`, so a lock
    // living only in that handler never ran.
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    const wrong = ROWS.filter((r) => cellOf(r.id) !== r.thisBusy && r.id !== "abort-btn").map(
      (r) => `${r.what} (#${r.id}): expected ${r.thisBusy} while THIS session runs — ${r.why}`,
    );
    expect(wrong).toEqual([]);
  });

  it("one row bends with Parallel: the mode pill is pinned only while the run ORCHESTRATES", async () => {
    // The mode row is the exception the table cannot express in three fixed cells, and it is the
    // whole rule in one place: a switch to Build reaches the next TURN of a run that does not
    // delegate — so with Parallel OFF the pill stays usable (the row above) — while a run WITH
    // sub-agents keeps its mode to its last tool result, and offering the switch would promise
    // something that does not happen (see Agent's pinned run delegation).
    await loadView();
    const modeBtn = document.getElementById("mode-btn") as HTMLButtonElement;
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        parallel: true,
        models: [],
        providerModels: [],
        contextWindow: 128000,
      },
    });
    expect(cellOf("mode-btn")).toBe("enabled"); // idle: the choice for the next run
    hostMessage({ type: "status", active: true, workingIds: ["a"] });
    expect(cellOf("mode-btn")).toBe("disabled");
    // …and it is never locked in silence: the pill says it is this run's, and how to stop now.
    expect(tipTextOf(modeBtn)).toContain("locked to this run");
    // Stopping the Parallel switch hands the mode back at the NEXT turn: the lock is a consequence
    // of orchestration, not a rule of its own.
    hostMessage({ type: "status", active: false, workingIds: [] });
    expect(cellOf("mode-btn")).toBe("enabled");
  });

  it("wears the PADLOCK on the mode pill, and on nothing else, while Parallel holds it", async () => {
    // The pill being grey is not enough of a sentence: its cause (the Parallel switch next door)
    // is not on this pill, and at 45 % the mode reads as "off" or as broken — which is how it was
    // reported. So the tail's chevron (a menu that opens) becomes a padlock (a menu that will
    // not) exactly while the run holds the mode, and only there: the padlock belongs on what is
    // HELD, not on the switch that holds it, and not on the controls a run merely freezes.
    await loadView();
    const modeBtn = document.getElementById("mode-btn") as HTMLButtonElement;
    const padlock = () => !document.getElementById("mode-btn-lock")!.classList.contains("hidden");
    const parallel = (on: boolean) =>
      hostMessage({
        type: "config",
        config: {
          provider: "openai",
          model: "gpt-4o",
          hasKey: true,
          parallel: on,
          models: [],
          providerModels: [],
          contextWindow: 128000,
        },
      });

    parallel(true);
    expect(padlock()).toBe(false); // idle: the choice is yours, and the chevron says so
    expect(modeBtn.classList.contains("is-locked")).toBe(false);
    hostMessage({ type: "status", active: true, workingIds: ["a"] });
    expect(padlock()).toBe(true);
    expect(modeBtn.classList.contains("is-locked")).toBe(true);
    // The pill and its face are ONE fact, not two: `applyLocks` is the only writer of `disabled`,
    // and the padlock is read from the same row's rule, so the two cannot drift apart here either.
    expect(modeBtn.disabled).toBe(true);
    // Both faces live in ONE 10 px slot: showing one hides the other, so the pill cannot grow (or
    // shrink) at the start and at the end of a run and take the pills beside it with it.
    expect(modeBtn.querySelector(".mode-btn-tail")).not.toBeNull();
    // …and a policy that changed UNDER the run (a config push from another window) is a DIFFERENT
    // sentence: the dashed pending border says "your choice lands next run" and rides ALONGSIDE the
    // padlock instead of replacing it — the pill is held AND pending, and both are true of the same
    // run on the same pill, so neither mark may swallow the other.
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        parallel: true,
        mode: "agent",
        models: [],
        providerModels: [],
        contextWindow: 128000,
      },
    });
    expect(modeBtn.classList.contains("is-pending")).toBe(true);
    expect(padlock()).toBe(true);
    expect(modeBtn.classList.contains("is-locked")).toBe(true);
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        parallel: true,
        mode: "analyze",
        models: [],
        providerModels: [],
        contextWindow: 128000,
      },
    });
    hostMessage({ type: "status", active: false, workingIds: [] });
    expect(padlock()).toBe(false); // the run ends, the chevron comes back
    expect(modeBtn.classList.contains("is-pending")).toBe(false);

    // Parallel OFF: the mode is NOT held (a switch lands on the next turn), so no padlock — the
    // grey is enough there, and the card already says which turn the click reaches.
    parallel(false);
    hostMessage({ type: "status", active: true, workingIds: ["a"] });
    expect(cellOf("mode-btn")).toBe("enabled");
    expect(padlock()).toBe(false);
    expect(modeBtn.classList.contains("is-locked")).toBe(false);

    // The RUN's own setting outranks the switch beside it: a window that turns Parallel ON while a run
    // is in flight does not retroactively pin the mode that run was born with. The pill stays a free
    // choice even though the switch now says ON, so the padlock — which says HELD — must not appear.
    hostMessage({ type: "status", active: false, workingIds: [] });
    parallel(true);
    hostMessage({ type: "status", active: true, workingIds: ["a"] });
    expect(padlock()).toBe(true); // born with the switch ON: pinned
    hostMessage({ type: "runPolicy", mode: "analyze", parallel: false });
    expect(padlock()).toBe(false);
    expect(modeBtn.disabled).toBe(false);
  });
});

describe("typed numbers: the box beside a slider is the same decision, written", () => {
  /** Type into a box the way a person does: text first, then the key that means "done". */
  const type = (box: HTMLInputElement, text: string): void => {
    box.value = text;
    box.dispatchEvent(new Event("input"));
  };
  const enter = (box: HTMLInputElement): void => {
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", cancelable: true }));
  };

  it("Window takes 128k, sends nothing while typing, and the track follows", async () => {
    await loadView();
    const range = document.getElementById("ctx-range") as HTMLInputElement;
    const box = document.getElementById("ctx-value") as HTMLInputElement;

    type(box, "128k");
    // A DRAFT moves the slider (the panel never contradicts itself) but decides nothing.
    expect(range.value).toBe("128000");
    expect(posted.some((m) => (m as { type?: string }).type === "setContextWindow")).toBe(false);

    enter(box);
    expect(posted).toContainEqual({ type: "setContextWindow", value: 128_000 });
    expect(box.value).toBe("128000"); // the mask's suffix is a way IN, not the stored form
    expect(range.value).toBe("128000");
  });

  it("Window clamps what the mask cannot refuse: the cap the model has, not the typed number", async () => {
    await loadView();
    const range = document.getElementById("ctx-range") as HTMLInputElement;
    const box = document.getElementById("ctx-value") as HTMLInputElement;
    const cap = Number(range.max);
    type(box, String(cap * 3));
    enter(box);
    expect(posted).toContainEqual({ type: "setContextWindow", value: cap });
    expect(box.value).toBe(String(cap));
  });

  it("Output tokens types a count and Escape puts the held value back", async () => {
    await loadView();
    const range = document.getElementById("out-range") as HTMLInputElement;
    const box = document.getElementById("out-value") as HTMLInputElement;
    type(box, "16k");
    enter(box);
    expect(posted).toContainEqual({ type: "setOutputTokens", value: 16_000 });

    type(box, "999");
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    expect(box.value).toBe("16000");
    // Nothing was decided by the abandoned draft.
    expect(posted.filter((m) => (m as { type?: string }).type === "setOutputTokens")).toHaveLength(1);
    expect(range.value).toBe("16000");
  });

  it("Parallel: blank means no cap, a typed 0 lands on 1, and above 99 comes back as 99", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: { provider: "openai", model: "gpt-4o", hasKey: true, contextWindow: 128000, maxParallelSubAgents: 4 },
    });
    const range = document.getElementById("par-range") as HTMLInputElement;
    const box = document.getElementById("par-value") as HTMLInputElement;
    expect(box.value).toBe("4");

    posted.length = 0;
    // A typed 0 is a NUMBER, not the absence of one: it lands on the first stop (the most
    // restrictive cap). "No cap" has two doors of its own — the blank box and the last stop.
    type(box, "0");
    enter(box);
    expect(posted).toContainEqual({ type: "setMaxParallelSubAgents", value: 1 });
    expect(box.value).toBe("1");
    expect(range.value).toBe("1");

    posted.length = 0;
    type(box, "");
    enter(box);
    expect(posted).toContainEqual({ type: "setMaxParallelSubAgents", value: 0 });
    // 0 is the ABSENCE of a cap: the box goes blank, the placeholder says it with one symbol, and
    // the thumb parks on the sentinel — the only position that can show it.
    expect(box.value).toBe("");
    expect(box.placeholder).toBe("∞");
    expect(range.value).toBe("100");

    posted.length = 0;
    type(box, "250");
    enter(box);
    expect(posted).toContainEqual({ type: "setMaxParallelSubAgents", value: 99 });
    expect(box.value).toBe("99");
  });

  it("Parallel: an emptied box means Off, because blank is what Off looks like", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: { provider: "openai", model: "gpt-4o", hasKey: true, contextWindow: 128000, maxParallelSubAgents: 4 },
    });
    const box = document.getElementById("par-value") as HTMLInputElement;
    posted.length = 0;
    type(box, "");
    box.dispatchEvent(new Event("blur"));
    expect(posted).toContainEqual({ type: "setMaxParallelSubAgents", value: 0 });
    expect(box.value).toBe("");
  });

  it("Loop Guard fields take a typed number and post it as an override", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        contextWindow: 128000,
        loopGuard: "medium",
        loopGuardRanges: [
          { key: "maxNudges", min: 1, max: 10, step: 1, integer: true },
          { key: "reasoningThreshold", min: 0.05, max: 1, step: 0.05, integer: false },
        ],
        loopGuardPresets: { medium: { maxNudges: 2, reasoningThreshold: 0.5 } },
      },
    });
    const range = document.getElementById("lgr-maxNudges") as HTMLInputElement;
    const box = document.getElementById("lgv-maxNudges") as HTMLInputElement;
    expect(box.value).toBe("2");

    posted.length = 0;
    type(box, "9");
    expect(posted.some((m) => (m as { type?: string }).type === "setLoopGuardOverrides")).toBe(false);
    enter(box);
    expect(range.value).toBe("9");
    const msg = posted.at(-1) as { type: string; overrides: Record<string, number> };
    expect(msg.type).toBe("setLoopGuardOverrides");
    expect(msg.overrides.maxNudges).toBe(9);
    expect(msg.overrides.reasoningThreshold).toBe(0.5); // the sibling keeps its own value
  });

  it("the compaction boxes take a number and keep the '%' out of the value", async () => {
    await loadView();
    (document.getElementById("compact-settings-btn") as HTMLButtonElement).click();
    const thresholdRange = document.getElementById("compact-threshold-input") as HTMLInputElement;
    const thresholdBox = document.getElementById("compact-threshold-value") as HTMLInputElement;
    const targetRange = document.getElementById("compact-target-input") as HTMLInputElement;
    const targetBox = document.getElementById("compact-target-value") as HTMLInputElement;

    // The unit is MARKUP inside the number's area, never part of `.value`: what you type is what
    // the host parses, and both ways in write the same draft.
    type(thresholdBox, "90");
    expect(thresholdRange.value).toBe("90"); // the draft already moves the track
    enter(thresholdBox);
    expect(thresholdBox.value).toBe("90"); // the '90%' the row reads is 90 plus the unit
    // Auto follows the trigger: an eighth of 90.
    expect(targetRange.value).toBe("11");

    // Typing a landing point LEAVES Auto, exactly like dragging its slider does.
    type(targetBox, "40");
    enter(targetBox);
    expect(targetRange.value).toBe("40");
    expect(document.getElementById("compact-target-auto")?.classList.contains("is-on")).toBe(false);

    // An emptied box is not an answer: the Default KEY owns the mode, so the number comes back.
    type(targetBox, "");
    enter(targetBox);
    expect(targetBox.value).toBe("40");
    expect(targetRange.value).toBe("40");
    // Nothing was posted: this dialog writes on Save, not on a keypress.
    expect(posted.filter((m) => (m as { type: string }).type === "setCompactionTarget")).toEqual([]);
  });

  it("the two VACUUM boxes commit the same message their sliders do", async () => {
    await loadView();
    hostMessage({ type: "dbVacuumSettings", threshold: 10, minFreeMB: 0 });
    const thBox = document.getElementById("sm-vacuum-threshold-val") as HTMLInputElement;
    const minBox = document.getElementById("sm-vacuum-min-val") as HTMLInputElement;
    expect(thBox.value).toBe("10");
    expect(minBox.value).toBe("0");

    posted.length = 0;
    type(thBox, "42");
    expect(posted.length).toBe(0); // a draft is not a decision
    enter(thBox);
    expect(posted).toContainEqual({ type: "setVacuumThreshold", percent: 42 });
    expect((document.getElementById("sm-vacuum-threshold") as HTMLInputElement).value).toBe("42");

    posted.length = 0;
    type(minBox, "33");
    enter(minBox);
    expect(posted).toContainEqual({ type: "setVacuumMinFreeMB", mb: 33 });

    // The doors to the same value cannot disagree, so the box is bounded like the track: a draft
    // too big for the domain is legal SHAPE (you may be about to type "1024") and is clamped when
    // it commits, which is also when it is posted.
    posted.length = 0;
    type(minBox, "99999");
    expect((document.getElementById("sm-vacuum-min") as HTMLInputElement).value).toBe("33"); // draft, not value
    enter(minBox);
    expect(minBox.value).toBe("10240");
    expect(posted).toContainEqual({ type: "setVacuumMinFreeMB", mb: 10240 });
    type(thBox, "0");
    expect(thBox.value).toBe("0"); //…0 is writable, and the COMMIT is what lifts it to the domain
    enter(thBox);
    expect(posted).toContainEqual({ type: "setVacuumThreshold", percent: 1 });
  });

  it("Loop Guard fields refuse what the host's domain refuses", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        contextWindow: 128000,
        loopGuard: "medium",
        loopGuardRanges: [
          { key: "maxNudges", min: 1, max: 10, step: 1, integer: true },
          { key: "reasoningThreshold", min: 0.05, max: 1, step: 0.05, integer: false },
        ],
        loopGuardPresets: { medium: { maxNudges: 2, reasoningThreshold: 0.5 } },
      },
    });
    const box = document.getElementById("lgv-reasoningThreshold") as HTMLInputElement;
    type(box, "1.7"); // the threshold stops at 1
    enter(box);
    expect(box.value).toBe("1");
  });

  it("an alert's numbers can be TYPED, and the answer carries what the box shows", async () => {
    await loadView();
    hostMessage({
      type: "modal",
      kind: "alert",
      modalId: 31,
      alertKind: "info",
      title: "Model limits unknown",
      message: "set the two values",
      confirmText: "Apply",
      fields: [
        { key: "contextWindow", label: "Context window", min: 1000, max: 2_048_000, step: 1000, value: 128_000 },
        { key: "outputTokens", label: "Max output tokens", min: 256, max: 512_000, step: 256, value: 16_384 },
      ],
    });
    const boxes = [...document.querySelectorAll<HTMLInputElement>("#alert-fields .num-input")];
    expect(boxes).toHaveLength(2);
    expect(boxes.map((b) => b.value)).toEqual(["128000", "16384"]);

    posted.length = 0;
    // No `k` suffix here: an alert's field carries no unit of its own (a step of 1000 is as likely
    // to be a percentage), so the mask takes digits and the host's domain, nothing more.
    type(boxes[0], "200000");
    enter(boxes[0]);
    expect(boxes[0].value).toBe("200000");
    // Still LOCAL: the answer is only posted when the user says so.
    expect(posted).toEqual([]);

    boxes[1].value = "8192";
    boxes[1].dispatchEvent(new Event("input"));
    (document.getElementById("alert-ok") as HTMLButtonElement).click();
    expect(posted).toContainEqual({
      type: "modalResponse",
      id: 31,
      value: { contextWindow: 200_000, outputTokens: 8192 },
    });
  });
});
describe("a repaint the panel refused cannot come back and blank a section", () => {
  // Three mechanics that had to hold together, each one found by reading the streaming path:
  //  1. a selection INSIDE a body is a copy in progress and defers the paint (by design) — but
  //     folding that body hides the text, so the range has to be released or the deferral is
  //     permanent (no highlight, no `selectionchange`, no paint: ever);
  //  2. the render in flight is committed when the segment CLOSES (`clearStreamingBubble`,
  //     `settleThinkingBlock`) — not merely at the next `flush`, whose target may already be gone;
  //  3. a bubble that never said anything is not a message (the thinking side has had that rule
  //     from the start; the answer side did not).
  const frame = (): Promise<void> => new Promise((r) => setTimeout(r, 40));
  const run = (text: string): void => hostMessage({ type: "textDelta", content: text });
  const stripes = (n: number): string => "parola ".repeat(Math.ceil(n / 7)).slice(0, n);

  async function startWorking(): Promise<void> {
    await loadView();
    (document.getElementById("user-input") as HTMLTextAreaElement).value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();
  }
  const thinkingBody = (): HTMLElement => document.querySelector(".thinking-block .thinking-body") as HTMLElement;
  const headerOf = (body: HTMLElement): HTMLElement => body.previousElementSibling as HTMLElement;
  const selectAllOf = (node: Element): Selection => {
    const sel = window.getSelection()!;
    const range = document.createRange();
    range.selectNodeContents(node);
    sel.removeAllRanges();
    sel.addRange(range);
    return sel;
  };

  it("folding a body RELEASES the selection it hides, and commits what was waiting", async () => {
    await startWorking();
    hostMessage({ type: "thinkingDelta", content: "ragionamento " + stripes(120) });
    await frame();
    const body = thinkingBody();
    if (body.classList.contains("collapsed")) headerOf(body).click(); // Focus may have left it shut
    expect(body.classList.contains("collapsed")).toBe(false);

    const sel = selectAllOf(body);
    expect(sel.isCollapsed).toBe(false);
    // A chunk arrives while the reader is copying: deferred, by design.
    hostMessage({ type: "thinkingDelta", content: "MENTRE-SELEZIONATO" });
    await frame();
    expect(body.textContent).not.toContain("MENTRE-SELEZIONATO");

    // The reader folds the block: its text is `display: none` from now on, so it cannot be copied
    // any more — and keeping the range armed would defer every repaint of it for ever.
    headerOf(body).click();
    expect(body.classList.contains("collapsed")).toBe(true);
    expect(sel.isCollapsed).toBe(true);
    // …and the paint that was waiting lands with the fold, not on some later selection change.
    expect(body.textContent).toContain("MENTRE-SELEZIONATO");
  });

  it("a fold leaves a selection made ELSEWHERE alone (no silent loss of a copy)", async () => {
    await startWorking();
    hostMessage({ type: "thinkingDelta", content: "ragionamento " + stripes(120) });
    run("risposta in corso");
    await frame();
    const answer = document.querySelector(".msg.assistant.streaming") as HTMLElement;
    const sel = selectAllOf(answer);
    const body = thinkingBody();
    headerOf(body).click(); // fold the reasoning, far from the selection
    expect(sel.isCollapsed).toBe(false);
    expect(sel.toString()).toContain("risposta in corso");
  });

  it("the reasoning keeps the render in flight when the answer settles it", async () => {
    // Above FAST_PAINT_CHARS the coalescer paces the render: the last chunk sits in `getText`
    // while the segment moves on. `toolCall` then flushes with NO `currentThinkingBlock` (the
    // answer settled it) and drops the pending paint — the block kept only its first frame.
    await startWorking();
    hostMessage({ type: "thinkingDelta", content: stripes(5000) });
    hostMessage({ type: "thinkingDelta", content: "-CODA-PENDENTE" });
    run("Ecco la risposta.");
    hostMessage({ type: "toolCall", id: "c1", name: "Shell", arguments: { command: "ls" } });
    await frame();

    const body = thinkingBody();
    expect(body.textContent).toContain("parola");
    expect(body.textContent).toContain("-CODA-PENDENTE");
  });

  it("a SHORT render that MEASURED slow loses the fast path", async () => {
    // Rule 1 used to be decided by length alone: under `FAST_PAINT_CHARS` every delta repainted, so
    // 4 KB of log or a Prism-highlighted block cost a render per chunk on a slow engine — the very
    // freeze rule 2 exists to prevent, excused by a proxy metric. The decision follows the
    // measurement now: one expensively rendered frame and the next chunk is coalesced.
    await startWorking();

    let clock = 1000;
    let step = 40; // every read of the clock advances it: one paint then costs 40ms
    const now = vi.spyOn(performance, "now").mockImplementation(() => {
      const v = clock;
      clock += step;
      return v;
    });
    try {
      step = 0;
      hostMessage({ type: "thinkingDelta", content: "first" }); // cheap: fast path, painted now
      const body = thinkingBody();
      expect(body.textContent).toContain("first");

      step = 40; // the next render is measured as SLOW
      hostMessage({ type: "thinkingDelta", content: " expensive" });
      expect(body.textContent).toContain("expensive");

      step = 0; // the clock now stands still, as it does within one frame
      clock -= 40; // …and the next chunk arrives 0ms later (the last read is one step behind)
      hostMessage({ type: "thinkingDelta", content: " later" });
      expect(body.textContent).not.toContain("later"); // paced: the fast path is gone

      clock += 100; // the pace is satisfiable again
      await new Promise<void>((r) => requestAnimationFrame(() => r()));
      await new Promise<void>((r) => requestAnimationFrame(() => r()));
      expect(body.textContent).toContain(" later");
    } finally {
      now.mockRestore();
    }
  });

  it("a selection that paints NOTHING (hidden text) does not hold the paint back", async () => {
    // The bug behind the frozen panel: Chromium keeps the Range of a selection made inside a body
    // that a fold hid — no highlight, no `selectionchange`, ever again. jsdom cannot lay out, so
    // the API is stubbed to answer what Chromium answers for such a range: no client rects.
    const key = "getClientRects" as keyof Range;
    const had = Object.getOwnPropertyDescriptor(Range.prototype, key);
    (Range.prototype as unknown as Record<string, unknown>)[key] = () => Object.assign([], { item: () => null });
    try {
      await startWorking();
      hostMessage({ type: "thinkingDelta", content: "ragionamento " + stripes(120) });
      await frame();
      const body = thinkingBody();
      if (body.classList.contains("collapsed")) headerOf(body).click();
      const sel = selectAllOf(body);
      expect(sel.isCollapsed).toBe(false);

      // Nothing of that range is on screen, so it is NOT a copy in progress: the stream keeps
      // painting. (The repaint drops the range with the nodes it pointed into — which is the whole
      // point: nothing of it was on screen, nothing of it can be copied.)
      hostMessage({ type: "thinkingDelta", content: "-ARRIVA-LO-STESSO" });
      await frame();
      expect(body.textContent).toContain("-ARRIVA-LO-STESSO");

      // An engine that REFUSES to measure (our stub throws, jsdom itself has no such API): there is
      // no way to tell whether the reader is copying, and the conservative answer is "maybe" — the
      // paint waits for the selection instead of guessing.
      (Range.prototype as unknown as Record<string, unknown>)[key] = () => {
        throw new Error("no layout information");
      };
      const kept = selectAllOf(body);
      hostMessage({ type: "thinkingDelta", content: "-NON-ANCORA" });
      await frame();
      expect(body.textContent).not.toContain("-NON-ANCORA");
      expect(kept.isCollapsed).toBe(false); // the reader's range survived the whole chunk
    } finally {
      if (had) Object.defineProperty(Range.prototype, key, had);
      else delete (Range.prototype as unknown as Record<string, unknown>)[key];
    }
  });

  it("a rebuild never paints an EMPTY answer bubble", async () => {
    await startWorking();
    hostMessage({
      type: "refresh",
      messages: [{ role: "user", content: "guarda il readme", timestamp: 1 }],
      streaming: true,
      liveThinking: "",
      liveAnswer: "   \n ",
    });
    await frame();
    expect(document.querySelectorAll(".msg.assistant")).toHaveLength(0);
  });
});
