import { describe, expect, it, vi } from "vitest";
import {
  askName,
  askUniqueName,
  NAME_EMPTY,
  NAME_FALLBACK,
  NAME_PLACEHOLDER,
  NAME_PROMPT,
  NAME_TAKEN,
  nameInputError,
  nameModalRequest,
  renameMessage,
  type NamingDeps,
} from "./session-naming";

function makeDeps(over: Partial<NamingDeps> = {}) {
  const deps = {
    hasPanel: vi.fn(() => true),
    currentName: vi.fn((_id: string): string | undefined => undefined),
    panelModal: vi.fn(async (_req: Record<string, unknown>): Promise<unknown> => "Typed"),
    nativeInput: vi.fn(
      async (_opts: {
        prompt: string;
        value: string;
        placeHolder: string;
        validateInput: (value: string) => string | undefined;
      }): Promise<string | undefined> => "From box",
    ),
    taken: vi.fn((_name: string, _excludeId?: string) => false),
    alert: vi.fn(async (_a: unknown) => true),
    ...over,
  };
  return deps;
}

describe("the prompts the native box shows", () => {
  it("names each question after the gesture it asks for", () => {
    expect(NAME_PROMPT.create).toBe("Name for the new session");
    expect(NAME_PROMPT.rename).toBe("Rename session");
    expect(NAME_PROMPT.branch).toBe("Branch session");
    expect(NAME_FALLBACK).toBe("New Session");
    expect(NAME_PLACEHOLDER).toBe("Session name");
    expect(NAME_EMPTY).toBe("Name cannot be empty");
    expect(NAME_TAKEN).toBe("A session with this name already exists in this workspace — pick another name.");
  });
});

describe("nameInputError", () => {
  it("refuses an empty name before asking anybody", () => {
    const taken = vi.fn(() => true);
    expect(nameInputError("", taken)).toBe("Name cannot be empty");
    expect(nameInputError("   ", taken)).toBe("Name cannot be empty");
    expect(taken).not.toHaveBeenCalled();
  });

  it("checks the TRIMMED name, passing the excluded session through", () => {
    const taken = vi.fn(() => false);
    expect(nameInputError("  Refactor  ", taken, "s1")).toBeUndefined();
    expect(taken).toHaveBeenCalledWith("Refactor", "s1");
  });

  it("refuses a name another session already uses", () => {
    const taken = vi.fn(() => true);
    expect(nameInputError("Debug", taken)).toBe(
      "A session with this name already exists in this workspace — pick another name.",
    );
  });
});

describe("the panel's requests", () => {
  it("asks the name modal with the mode, the session and its current name", () => {
    expect(nameModalRequest("rename", "s1", "Old name")).toEqual({
      kind: "name",
      mode: "rename",
      id: "s1",
      current: "Old name",
    });
  });

  it("leaves id and current in place (as undefined) when there is nothing to show", () => {
    const req = nameModalRequest("create", undefined, undefined);
    expect(req).toEqual({ kind: "name", mode: "create", id: undefined, current: undefined });
    expect(Object.keys(req).sort()).toEqual(["current", "id", "kind", "mode"]);
  });

  it("carries BOTH timestamps in the rename post", () => {
    expect(renameMessage("s1", "Refactor auth", { createdAt: 111, updatedAt: 222 })).toEqual({
      type: "renameSession",
      id: "s1",
      name: "Refactor auth",
      createdAt: 111,
      updatedAt: 222,
    });
  });
});

describe("askName", () => {
  it("asks through the panel's modal and returns what it typed", async () => {
    const deps = makeDeps();
    expect(await askName(deps, "rename", "s1")).toBe("Typed");
    expect(deps.panelModal).toHaveBeenCalledWith({ kind: "name", mode: "rename", id: "s1", current: undefined });
    expect(deps.nativeInput).not.toHaveBeenCalled();
  });

  it("hands the modal the session's CURRENT name", async () => {
    const deps = makeDeps({ currentName: vi.fn(() => "Old name") });
    await askName(deps, "rename", "s1");
    expect(deps.currentName).toHaveBeenCalledWith("s1");
    expect(deps.panelModal).toHaveBeenCalledWith({ kind: "name", mode: "rename", id: "s1", current: "Old name" });
  });

  it("does not ask for a current name when no session is named", async () => {
    const deps = makeDeps();
    await askName(deps, "create");
    expect(deps.currentName).not.toHaveBeenCalled();
    expect(deps.panelModal).toHaveBeenCalledWith({
      kind: "name",
      mode: "create",
      id: undefined,
      current: undefined,
    });
  });

  it("reads a dismissal (a non-string answer) as no name at all", async () => {
    const deps = makeDeps({ panelModal: vi.fn(async () => undefined) });
    expect(await askName(deps, "create")).toBeUndefined();
    const falsy = makeDeps({ panelModal: vi.fn(async () => null) });
    expect(await askName(falsy, "create")).toBeUndefined();
  });

  it("falls back to the native box when there is no panel, one prompt per mode", async () => {
    for (const mode of ["create", "rename", "branch"] as const) {
      const deps = makeDeps({ hasPanel: vi.fn(() => false) });
      expect(await askName(deps, mode)).toBe("From box");
      expect(deps.nativeInput).toHaveBeenCalledWith({
        prompt: NAME_PROMPT[mode],
        value: NAME_FALLBACK,
        placeHolder: NAME_PLACEHOLDER,
        validateInput: expect.any(Function),
      });
      expect(deps.panelModal).not.toHaveBeenCalled();
    }
  });

  it("opens the native box with the session's current name, and validates as it types", async () => {
    const taken = vi.fn(() => true);
    const nativeInput = vi.fn(
      async (_opts: {
        prompt: string;
        value: string;
        placeHolder: string;
        validateInput: (value: string) => string | undefined;
      }): Promise<string | undefined> => "From box",
    );
    const deps = makeDeps({
      hasPanel: vi.fn(() => false),
      currentName: vi.fn(() => "Old name"),
      nativeInput,
      taken,
    });
    await askName(deps, "rename", "s1");
    const opts = nativeInput.mock.calls[0]![0];
    expect(opts.value).toBe("Old name");
    expect(deps.currentName).toHaveBeenCalledWith("s1");
    expect(opts.validateInput("Debug")).toBe(
      "A session with this name already exists in this workspace — pick another name.",
    );
    expect(taken).toHaveBeenCalledWith("Debug", "s1");
    expect(opts.validateInput("  ")).toBe("Name cannot be empty");
  });
});

describe("askUniqueName", () => {
  it("accepts a free name", async () => {
    const deps = makeDeps({ panelModal: vi.fn(async () => "Refactor auth") });
    expect(await askUniqueName(deps, "create")).toEqual({ kind: "accepted", name: "Refactor auth" });
    expect(deps.taken).toHaveBeenCalledWith("Refactor auth", undefined);
    expect(deps.alert).not.toHaveBeenCalled();
  });

  it("reports a dismissal without asking anybody about the name", async () => {
    const deps = makeDeps({ panelModal: vi.fn(async () => undefined) });
    expect(await askUniqueName(deps, "create")).toEqual({ kind: "dismissed" });
    expect(deps.taken).not.toHaveBeenCalled();
    expect(deps.alert).not.toHaveBeenCalled();
  });

  it("fills the box from the session the gesture is about, but excludes nobody on its own", async () => {
    const deps = makeDeps({ panelModal: vi.fn(async () => "Copy") });
    await askUniqueName(deps, "branch", "s1");
    expect(deps.currentName).toHaveBeenCalledWith("s1");
    expect(deps.taken).toHaveBeenCalledWith("Copy", undefined);
  });

  it("refuses a name in use and says why", async () => {
    const deps = makeDeps({ panelModal: vi.fn(async () => "Debug"), taken: vi.fn(() => true) });
    expect(await askUniqueName(deps, "rename", "s1", "s1")).toEqual({ kind: "taken" });
    expect(deps.taken).toHaveBeenCalledWith("Debug", "s1");
    expect(deps.alert).toHaveBeenCalledWith({
      kind: "error",
      title: "Name already in use",
      message: 'A session named "Debug" already exists in this workspace. Pick another name.',
    });
  });
});
