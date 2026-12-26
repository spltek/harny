import { describe, it, expect, vi, beforeEach } from "vitest";
import type { LockControls, LockSnapshot } from "./locks";

/**
 * THE LOCK PASS: the two ways "this session is running" is read (`activeBusy` for the session on
 * screen, `anyBusy` for the machine-wide doors — the optimistic half of a send counts for both),
 * and the Follow pill, which rides the snapshot instead of keeping a copy of the condition.
 */
const applied: LockSnapshot[] = [];

vi.mock("./locks", () => ({
  createLockTable: () => ({
    apply: (snap: LockSnapshot) => {
      applied.push(snap);
    },
  }),
}));

const { createLockWiring } = await import("./lock-wiring");

interface Case {
  activeId: string | undefined;
  working: string[];
  active: boolean;
  thinking?: boolean;
}

/** A working-set double that remembers what it was asked (a lookup for an empty id is a bug). */
function harness(c: Case) {
  const asked: Array<string | undefined> = [];
  const followSyncs: boolean[] = [];
  const wiring = createLockWiring({
    controls: {} as unknown as LockControls,
    tip: vi.fn(),
    pinned: () => false,
    session: {
      activeId: () => c.activeId,
      workingIds: () => ({
        has: (id: string) => {
          asked.push(id);
          return c.working.includes(id);
        },
        get size() {
          return c.working.length;
        },
      }),
      isActive: () => c.active,
      thinkingCapable: () => c.thinking ?? false,
    },
    syncFollowToWork: (busy) => followSyncs.push(busy),
  });
  return { wiring, asked, followSyncs };
}

beforeEach(() => {
  applied.length = 0;
});

describe("sessionBusy — the session ON SCREEN", () => {
  it("is busy while the run in flight streams, whatever the working list says", () => {
    const { wiring } = harness({ activeId: "s1", working: [], active: true });
    expect(wiring.sessionBusy()).toBe(true);
  });

  it("is busy when the host lists the session on screen as working", () => {
    const { wiring, asked } = harness({ activeId: "s1", working: ["s1"], active: false });
    expect(wiring.sessionBusy()).toBe(true);
    expect(asked).toEqual(["s1"]);
  });

  it("is idle when ANOTHER session is the one working", () => {
    const { wiring } = harness({ activeId: "s1", working: ["s2"], active: false });
    expect(wiring.sessionBusy()).toBe(false);
  });

  it("is idle with no session on screen, and never looks a missing id up in the list", () => {
    const { wiring, asked } = harness({ activeId: undefined, working: ["s1"], active: false });
    expect(wiring.sessionBusy()).toBe(false);
    expect(asked).toEqual([]);
  });
});

describe("applyLocks — one snapshot, one pass", () => {
  it("hands the table the three readings, once per pass", () => {
    const { wiring } = harness({
      activeId: "s1",
      working: ["s1"],
      active: false,
      thinking: true,
    });
    wiring.applyLocks();
    wiring.applyLocks();
    expect(applied).toEqual([
      { activeBusy: true, anyBusy: true, thinkingCapable: true },
      { activeBusy: true, anyBusy: true, thinkingCapable: true },
    ]);
  });

  it("counts the optimistic half of a send for the machine-wide doors: the active run alone", () => {
    const { wiring } = harness({ activeId: undefined, working: [], active: true });
    wiring.applyLocks();
    expect(applied[0]).toEqual({ activeBusy: true, anyBusy: true, thinkingCapable: false });
  });

  it("counts a background session for the machine-wide doors and NOT for the session on screen", () => {
    const { wiring } = harness({ activeId: "s1", working: ["s2"], active: false });
    wiring.applyLocks();
    expect(applied[0]).toEqual({ activeBusy: false, anyBusy: true, thinkingCapable: false });
  });

  it("is idle on both axes with nothing running anywhere", () => {
    const { wiring } = harness({ activeId: "s1", working: [], active: false });
    wiring.applyLocks();
    expect(applied[0]).toEqual({ activeBusy: false, anyBusy: false, thinkingCapable: false });
  });
});

describe("the Follow pill rides the SAME snapshot", () => {
  it("syncs on every pass, and with the session on screen's own state — never the machine's", () => {
    const busy = harness({ activeId: "s1", working: ["s1"], active: false });
    busy.wiring.applyLocks();
    const parked = harness({ activeId: "s1", working: ["s2"], active: false });
    parked.wiring.applyLocks();
    expect(busy.followSyncs).toEqual([true]);
    // another session working does NOT light the Follow of the one on screen
    expect(parked.followSyncs).toEqual([false]);
  });
});
