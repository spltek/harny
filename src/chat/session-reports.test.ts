import { describe, expect, it, vi } from "vitest";
import { SessionConflictError } from "../core/sessions/session-conflict";
import { reportRecovery, reportWriteConflict, type SessionReportDeps } from "./session-reports";

/**
 * Two reports that must never go quiet: a transcript that came back SHORT, and a write the store
 * refused because another window got there first. The words are asserted verbatim — a report that
 * says the wrong thing is worse than a silent one, because it sounds authoritative.
 */

function withAlert() {
  const alert = vi.fn(async (_opts: unknown) => true);
  const deps: SessionReportDeps = { alert };
  return { deps, alert };
}

const CONFLICT = new SessionConflictError("s1", 7);

describe("reportWriteConflict", () => {
  it("names the session, the revision on disk, and says nothing was damaged", async () => {
    const f = withAlert();
    await reportWriteConflict(f.deps, "Refactor the parser", CONFLICT);
    expect(f.alert).toHaveBeenCalledTimes(1);
    const opts = f.alert.mock.calls[0][0] as { kind: string; title: string; message: string };
    expect(opts.kind).toBe("error");
    expect(opts.title).toBe("Session changed in another window");
    expect(opts.message).toBe(
      "Refactor the parser was saved by another window while this one was open, so this window's " +
        "last messages were NOT written: saving them would have overwritten the other window's " +
        "turns.\n\nNothing on disk was damaged (it holds revision 7, the other window's version), " +
        "and what is on this screen is still here. Copy anything you need from this tab, then close " +
        "it and reopen the session from the list to keep working on the stored version.",
    );
  });

  it("falls back to 'This session' when the row is already gone", async () => {
    const f = withAlert();
    await reportWriteConflict(f.deps, undefined, CONFLICT);
    const opts = f.alert.mock.calls[0][0] as { message: string };
    expect(opts.message.startsWith("This session was saved by another window")).toBe(true);
  });

  it("never closes anything: the report is the only thing it does", async () => {
    const f = withAlert();
    await reportWriteConflict(f.deps, "Named", CONFLICT);
    expect(f.alert).toHaveBeenCalledTimes(1);
    expect(Object.keys(f.alert.mock.calls[0][0] as object).sort()).toEqual(["kind", "message", "title"]);
  });
});

describe("reportRecovery", () => {
  it("says nothing for a session that was not salvaged", async () => {
    const f = withAlert();
    const rt: { recovered?: { dropped: number; reason: "unreadable" | "invalid_tail" } } = {};
    await reportRecovery(f.deps, rt);
    expect(f.alert).not.toHaveBeenCalled();
    expect("recovered" in rt).toBe(false);
  });

  it("explains an unreadable transcript and CONSUMES the flag", async () => {
    const f = withAlert();
    const rt = { recovered: { dropped: 3, reason: "unreadable" as const } };
    await reportRecovery(f.deps, rt);
    expect(rt.recovered).toBeUndefined();
    const opts = f.alert.mock.calls[0][0] as { kind: string; title: string; message: string };
    expect(opts.kind).toBe("info");
    expect(opts.title).toBe("Session recovered");
    expect(opts.message).toBe(
      "This session was damaged: part of the stored transcript was unreadable.\n\n3 message(s) at " +
        "the end of it could not be used and were left out. Everything before them is intact and " +
        "you can keep working; the trimmed version replaces the stored one on the next message you send.",
    );
  });

  it("explains an incomplete tail differently from an unreadable one", async () => {
    const f = withAlert();
    await reportRecovery(f.deps, { recovered: { dropped: 1, reason: "invalid_tail" } });
    const opts = f.alert.mock.calls[0][0] as { message: string };
    expect(opts.message.startsWith("This session was damaged: the end of the transcript was incomplete")).toBe(true);
    expect(opts.message).not.toContain("unreadable");
  });

  it("says it once: the second call is silent", async () => {
    const f = withAlert();
    const rt = { recovered: { dropped: 2, reason: "invalid_tail" as const } };
    await reportRecovery(f.deps, rt);
    await reportRecovery(f.deps, rt);
    expect(f.alert).toHaveBeenCalledTimes(1);
  });
});
