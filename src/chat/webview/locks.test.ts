// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import { createLockTable, type LockControls, type LockSnapshot, type LockTable } from "./locks";

/**
 * THE LOCK TABLE on its own: the two axes (`activeBusy` — what freezes the REQUEST the run already
 * sent; `anyBusy` — what freezes a GEAR, whose edit outlives the turn), the one row that is inert the
 * OTHER way round (the Follow), the compound thinking rule, the cards each lock swaps in, and the
 * padlock face that must be reconciled on every pass.
 *
 * `view.test.ts` drives the table through the real panel; these pin one rule at a time, including
 * the pairs it is easy to make agree by accident: a run on ANOTHER session must not freeze the
 * model dropdown, and the mode pill must be held only while Parallel pins it.
 */

type Control = HTMLButtonElement | HTMLInputElement;

let controls: LockControls;
let tip: ReturnType<typeof vi.fn<(el: HTMLElement, key: string) => void>>;
let pinned: boolean;
let table: LockTable;

function button(id: string): HTMLButtonElement {
  const b = document.createElement("button");
  b.id = id;
  document.body.appendChild(b);
  return b;
}

function input(id: string): HTMLInputElement {
  const i = document.createElement("input");
  i.id = id;
  document.body.appendChild(i);
  return i;
}

beforeEach(() => {
  document.body.innerHTML = "";
  tip = vi.fn<(el: HTMLElement, key: string) => void>();
  pinned = false;
  controls = {
    model: button("model"),
    mode: button("mode"),
    modePadlock: button("mode-padlock"),
    parallel: button("parallel"),
    compact: button("compact"),
    compactSettings: button("compact-settings"),
    envelope: [input("ctx"), input("out"), input("samp")],
    thinkingRadios: [input("think-off"), input("think-high")],
    providers: button("providers"),
    mcpConfigure: button("mcp"),
    sessionsGear: button("sessions-gear"),
    follow: button("follow"),
  };
  table = createLockTable({ controls, tip, pinned: () => pinned });
});

const snap = (over: Partial<LockSnapshot> = {}): LockSnapshot => ({
  activeBusy: false,
  anyBusy: false,
  thinkingCapable: true,
  ...over,
});

const disabled = (c: Control): boolean => c.disabled;

describe("idle: nothing is inert except what the model cannot offer", () => {
  it("leaves every control alone", () => {
    table.apply(snap());
    expect(disabled(controls.model)).toBe(false);
    expect(disabled(controls.mode)).toBe(false);
    expect(disabled(controls.parallel)).toBe(false);
    expect(disabled(controls.compact)).toBe(false);
    expect(disabled(controls.compactSettings)).toBe(false);
    expect(controls.envelope.every((c) => !c.disabled)).toBe(true);
    expect(disabled(controls.providers)).toBe(false);
    expect(disabled(controls.mcpConfigure)).toBe(false);
    expect(disabled(controls.sessionsGear)).toBe(false);
    expect(controls.thinkingRadios.every((c) => !c.disabled)).toBe(true);
  });

  it("keeps the thinking radios inert for a model that cannot think", () => {
    table.apply(snap({ thinkingCapable: false }));
    expect(controls.thinkingRadios.every((c) => c.disabled)).toBe(true);
    // …and only those: no run is on screen.
    expect(disabled(controls.model)).toBe(false);
  });

  it("locks the FOLLOW when there is no live edge to be the light of", () => {
    table.apply(snap());
    expect(disabled(controls.follow)).toBe(true);
    table.apply(snap({ activeBusy: true }));
    expect(disabled(controls.follow)).toBe(false);
  });
});

describe("a run on the session ON SCREEN", () => {
  it("freezes the request it already sent", () => {
    table.apply(snap({ activeBusy: true }));
    expect(disabled(controls.model)).toBe(true);
    expect(disabled(controls.parallel)).toBe(true);
    expect(disabled(controls.compact)).toBe(true);
    expect(controls.envelope.every((c) => c.disabled)).toBe(true);
    expect(controls.thinkingRadios.every((c) => c.disabled)).toBe(true);
  });

  it("freezes the gears too (they move on the machine-wide axis)", () => {
    table.apply(snap({ activeBusy: true, anyBusy: true }));
    expect(disabled(controls.providers)).toBe(true);
    expect(disabled(controls.mcpConfigure)).toBe(true);
    expect(disabled(controls.sessionsGear)).toBe(true);
    expect(disabled(controls.compactSettings)).toBe(true);
  });
});

describe("a run somewhere ELSE: the gears and nothing else", () => {
  it("locks every gear and leaves the request envelope of this session usable", () => {
    table.apply(snap({ activeBusy: false, anyBusy: true }));
    expect(disabled(controls.providers)).toBe(true);
    expect(disabled(controls.mcpConfigure)).toBe(true);
    expect(disabled(controls.sessionsGear)).toBe(true);
    expect(disabled(controls.compactSettings)).toBe(true);
    expect(disabled(controls.model)).toBe(false);
    expect(disabled(controls.parallel)).toBe(false);
    expect(controls.envelope.every((c) => !c.disabled)).toBe(true);
    // No live edge here either.
    expect(disabled(controls.follow)).toBe(true);
  });
});

describe("the MODE pill and its padlock", () => {
  it("is held only while a run is live AND Parallel pins it", () => {
    pinned = true;
    table.apply(snap({ activeBusy: true }));
    expect(disabled(controls.mode)).toBe(true);
    expect(controls.mode.classList.contains("is-locked")).toBe(true);
    expect(controls.modePadlock.classList.contains("hidden")).toBe(false);
  });

  it("stays usable when the run does not pin it (Parallel off re-reads the mode)", () => {
    pinned = false;
    table.apply(snap({ activeBusy: true }));
    expect(disabled(controls.mode)).toBe(false);
    expect(controls.mode.classList.contains("is-locked")).toBe(false);
    expect(controls.modePadlock.classList.contains("hidden")).toBe(true);
  });

  it("stays usable and unmarked while idle, even with Parallel pinned", () => {
    pinned = true;
    table.apply(snap());
    expect(disabled(controls.mode)).toBe(false);
    expect(controls.mode.classList.contains("is-locked")).toBe(false);
    expect(controls.modePadlock.classList.contains("hidden")).toBe(true);
  });

  it("clears the face on the pass that finds no run (it never freezes on the last run)", () => {
    pinned = true;
    table.apply(snap({ activeBusy: true }));
    expect(controls.modePadlock.classList.contains("hidden")).toBe(false);
    table.apply(snap({ activeBusy: false }));
    expect(controls.modePadlock.classList.contains("hidden")).toBe(true);
    expect(controls.mode.classList.contains("is-locked")).toBe(false);
  });
});

describe("the cards", () => {
  it("a locked gear swaps in the key that says WHY, and an open one keeps its own", () => {
    table.apply(snap({ anyBusy: true }));
    expect(tip).toHaveBeenCalledWith(controls.providers, "locked.gear");
    expect(tip).toHaveBeenCalledWith(controls.mcpConfigure, "locked.mcp");
    expect(tip).toHaveBeenCalledWith(controls.compactSettings, "locked.compact");
    expect(tip).toHaveBeenCalledWith(controls.sessionsGear, "sessions.manageBusy");
    tip.mockClear();
    table.apply(snap());
    expect(tip).toHaveBeenCalledWith(controls.providers, "providers.configure");
    expect(tip).toHaveBeenCalledWith(controls.mcpConfigure, "mcp.configure");
    expect(tip).toHaveBeenCalledWith(controls.compactSettings, "compact.policy");
    expect(tip).toHaveBeenCalledWith(controls.sessionsGear, "sessions.manage");
  });

  it("the Follow says why it is grey, and names itself when it is not", () => {
    table.apply(snap());
    expect(tip).toHaveBeenCalledWith(controls.follow, "transcript.follow.idle");
    tip.mockClear();
    table.apply(snap({ activeBusy: true }));
    expect(tip).toHaveBeenCalledWith(controls.follow, "transcript.follow");
  });

  it("a row with no rule keeps the card the markup carries (no tip written)", () => {
    table.apply(snap({ activeBusy: true, anyBusy: true }));
    const touched = tip.mock.calls.map((c) => c[0]);
    expect(touched).not.toContain(controls.model);
    expect(touched).not.toContain(controls.mode);
    expect(touched).not.toContain(controls.parallel);
    expect(touched).not.toContain(controls.compact);
    for (const c of controls.envelope) expect(touched).not.toContain(c);
  });

  it("writes ONE card per rule row per pass, never a stale verdict", () => {
    table.apply(snap({ anyBusy: true }));
    table.apply(snap({ anyBusy: true }));
    const providers = tip.mock.calls.filter((c) => c[0] === controls.providers);
    expect(providers).toHaveLength(2);
    expect(providers.every((c) => c[1] === "locked.gear")).toBe(true);
  });
});

describe("the two axes do not bleed", () => {
  it("a run elsewhere does not hold the mode pill even with Parallel pinned", () => {
    pinned = true;
    table.apply(snap({ activeBusy: false, anyBusy: true }));
    expect(disabled(controls.mode)).toBe(false);
    expect(disabled(controls.model)).toBe(false);
  });

  it("anyBusy alone never touches the request envelope", () => {
    table.apply(snap({ anyBusy: true }));
    for (const c of controls.envelope) expect(c.disabled).toBe(false);
    for (const c of controls.thinkingRadios) expect(c.disabled).toBe(false);
  });
});
