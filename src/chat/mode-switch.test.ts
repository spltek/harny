import { describe, expect, it, vi } from "vitest";
import { promptSwitchToBuild, switchPromptMessage, type ModeSwitchDeps } from "./mode-switch";
import type { SessionRuntime } from "./session-registry";

interface Fakes {
  deps: ModeSwitchDeps;
  session: ReturnType<typeof vi.fn>;
  trusted: ReturnType<typeof vi.fn>;
  untrustedNote: ReturnType<typeof vi.fn>;
  post: ReturnType<typeof vi.fn>;
  confirm: ReturnType<typeof vi.fn>;
  apply: ReturnType<typeof vi.fn>;
  rt: SessionRuntime;
}

/**
 * `runtimes` is the list of sessions the registry hands out, in the order it is asked: the first
 * call answers with the first entry, the second call with the second. That is how "the session was
 * closed / switched while the modal was open" is staged.
 */
function make(over: { trusted?: boolean; ok?: boolean; runtimes?: (SessionRuntime | undefined)[] } = {}): Fakes {
  const rt = { sessionId: "s1", mode: "analyze" } as unknown as SessionRuntime;
  const runtimes = over.runtimes ?? [rt, rt];
  let asked = 0;
  const session = vi.fn((): SessionRuntime | undefined => runtimes[Math.min(asked++, runtimes.length - 1)]);
  const trusted = vi.fn(() => over.trusted ?? true);
  const untrustedNote = vi.fn(() => "the folder is not trusted");
  const post = vi.fn();
  const confirm = vi.fn(async () => over.ok ?? true);
  const apply = vi.fn();
  const deps: ModeSwitchDeps = { session, trusted, untrustedNote, post, confirm, apply };
  return { deps, session, trusted, untrustedNote, post, confirm, apply, rt };
}

describe("promptSwitchToBuild", () => {
  it("asks nothing for a session that is gone", async () => {
    const f = make({ runtimes: [undefined] });
    await promptSwitchToBuild(f.deps, "s1");
    expect(f.session).toHaveBeenCalledWith("s1");
    expect(f.post).not.toHaveBeenCalled();
    expect(f.confirm).not.toHaveBeenCalled();
    expect(f.apply).not.toHaveBeenCalled();
  });

  it("asks nothing for a session already in Build", async () => {
    const build = { sessionId: "s1", mode: "agent" } as unknown as SessionRuntime;
    const f = make({ runtimes: [build, build] });
    await promptSwitchToBuild(f.deps, "s1");
    expect(f.post).not.toHaveBeenCalled();
    expect(f.confirm).not.toHaveBeenCalled();
    expect(f.apply).not.toHaveBeenCalled();
  });

  it("says WHY when the folder is not trusted, and does not ask", async () => {
    const f = make({ trusted: false });
    await promptSwitchToBuild(f.deps, "s1");
    expect(f.post).toHaveBeenCalledTimes(1);
    expect(f.post).toHaveBeenCalledWith({
      type: "denied",
      action: "setMode",
      reason: "the folder is not trusted",
    });
    expect(f.untrustedNote).toHaveBeenCalledTimes(1);
    expect(f.confirm).not.toHaveBeenCalled();
    expect(f.apply).not.toHaveBeenCalled();
  });

  it("offers the switch with the panel's words for the preview reason", async () => {
    const f = make();
    await promptSwitchToBuild(f.deps, "s1");
    expect(f.confirm).toHaveBeenCalledTimes(1);
    expect(f.confirm).toHaveBeenCalledWith({
      title: "Switch to Build?",
      message: switchPromptMessage("preview"),
      confirmText: "Switch to Build",
    });
    expect(f.apply).toHaveBeenCalledTimes(1);
    expect(f.apply).toHaveBeenCalledWith(f.rt);
  });

  it("defaults to the preview reason when none is given", async () => {
    const f = make();
    await promptSwitchToBuild(f.deps, "s1");
    const opts = f.confirm.mock.calls[0][0] as { message: string };
    expect(opts.message).toBe(switchPromptMessage("preview"));
  });

  it("offers the blocked words when the mode blocked the work", async () => {
    const f = make();
    await promptSwitchToBuild(f.deps, "s1", "blocked");
    const opts = f.confirm.mock.calls[0][0] as { message: string };
    expect(opts.message).toBe(switchPromptMessage("blocked"));
    expect(f.apply).toHaveBeenCalledTimes(1);
  });

  it("applies nothing when the reader declines", async () => {
    const f = make({ ok: false });
    await promptSwitchToBuild(f.deps, "s1");
    expect(f.confirm).toHaveBeenCalledTimes(1);
    expect(f.apply).not.toHaveBeenCalled();
    expect(f.post).not.toHaveBeenCalled();
  });

  it("applies nothing when the session is closed while the modal is open", async () => {
    const rt = { sessionId: "s1", mode: "analyze" } as unknown as SessionRuntime;
    const f = make({ runtimes: [rt, undefined] });
    await promptSwitchToBuild(f.deps, "s1");
    expect(f.session).toHaveBeenCalledTimes(2);
    expect(f.apply).not.toHaveBeenCalled();
  });

  it("applies nothing when the session switched to Build while the modal is open", async () => {
    const analyze = { sessionId: "s1", mode: "analyze" } as unknown as SessionRuntime;
    const build = { sessionId: "s1", mode: "agent" } as unknown as SessionRuntime;
    const f = make({ runtimes: [analyze, build] });
    await promptSwitchToBuild(f.deps, "s1");
    expect(f.session).toHaveBeenCalledTimes(2);
    expect(f.apply).not.toHaveBeenCalled();
  });

  it("applies to the session as it is AFTER the modal, not as it was before", async () => {
    const before = { sessionId: "s1", mode: "analyze", tag: "before" } as unknown as SessionRuntime;
    const after = { sessionId: "s1", mode: "analyze", tag: "after" } as unknown as SessionRuntime;
    const f = make({ runtimes: [before, after] });
    await promptSwitchToBuild(f.deps, "s1");
    expect(f.apply).toHaveBeenCalledWith(after);
  });
});

describe("switchPromptMessage", () => {
  const PREVIEW =
    "Changes were prepared as previews — nothing has been written to disk yet, and the " +
    "run stopped here: in Analyze there is nothing further to reach.\n\n" +
    "Switch to Build to apply them.\n\n" +
    "Tip: restart the chat — start a NEW session and repeat your request. Applying the " +
    "changes from a clean Build context is more reliable than continuing this Analyze " +
    "transcript, where the previews can make the model think the work is already done.";
  const BLOCKED =
    "This step needs Build: Analyze can only read, so it could not run it.\n\n" +
    "Switching now keeps this conversation — no file was changed and nothing was " +
    "prepared as a preview, so there is nothing to lose by continuing here.\n\n" +
    "Send the request again once you are in Build.";

  it("speaks of prepared previews for the preview reason, word for word", () => {
    expect(switchPromptMessage("preview")).toBe(PREVIEW);
  });

  it("speaks of the blocked step for the blocked reason, word for word", () => {
    expect(switchPromptMessage("blocked")).toBe(BLOCKED);
  });

  it("falls back to the preview words when no reason is given at all", () => {
    expect(switchPromptMessage()).toBe(PREVIEW);
  });

  it("never mixes the two reasons up", () => {
    expect(switchPromptMessage("blocked")).not.toBe(switchPromptMessage("preview"));
  });
});
