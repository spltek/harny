import { describe, expect, it } from "vitest";
import type { SessionRuntime } from "./session-registry";
import type { NamingDeps } from "./session-naming";
import { createSession, type NewSessionDeps } from "./new-session";

const NEW_NAME = "Nuova sessione";

/** One recorder for the whole gesture: what was asked AND in which order shows the rules. */
const panel = (name: unknown = NEW_NAME, takenName = false) => {
  const calls: string[] = [];
  const named: string[] = [];
  const naming: NamingDeps = {
    hasPanel: () => true,
    currentName: () => undefined,
    panelModal: async (request) => {
      calls.push(`modal:${String(request.mode)}`);
      return name;
    },
    nativeInput: async () => undefined,
    taken: () => takenName,
    alert: async () => {
      calls.push("alert");
      return true;
    },
  };
  const deps: NewSessionDeps = {
    workspaceReady: () => true,
    chooseFolder: async () => calls.push("chooseFolder"),
    naming,
    create: (name) => {
      calls.push(`create:${name}`);
      named.push(name);
      return {
        sessionId: "s1",
        agent: {
          setDelegation: (on: boolean) => calls.push(`delegation:${String(on)}`),
        },
      } as unknown as SessionRuntime;
    },
    activate: async (id) => {
      calls.push(`activate:${id}`);
    },
  };
  return { deps, calls, named };
};

describe("createSession", () => {
  it("asks for the folder instead of refusing when there is no single workspace", async () => {
    const p = panel();
    await createSession({ ...p.deps, workspaceReady: () => false });
    expect(p.calls).toEqual(["chooseFolder"]);
    expect(p.named).toEqual([]);
  });

  it("creates the accepted name with delegation OFF, then puts it on screen", async () => {
    const p = panel();
    await createSession(p.deps);
    expect(p.calls).toEqual(["modal:create", `create:${NEW_NAME}`, "delegation:false", "activate:s1"]);
  });

  it("creates nothing when the naming modal is dismissed", async () => {
    const p = panel(null);
    await createSession(p.deps);
    expect(p.calls).toEqual(["modal:create"]);
    expect(p.named).toEqual([]);
  });

  it("reports the collision and creates nothing when the name is taken", async () => {
    const p = panel(NEW_NAME, true);
    await createSession(p.deps);
    expect(p.calls).toEqual(["modal:create", "alert"]);
    expect(p.named).toEqual([]);
  });
});
