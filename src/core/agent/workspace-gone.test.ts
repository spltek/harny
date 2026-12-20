import { describe, it, expect } from "vitest";
import { workspaceGoneToolRefusal } from "./workspace-gone";

/**
 * The model-facing refusal. What is pinned here is not the prose but the two things it can get
 * WRONG: blaming a deletion that did not happen, and failing to state what the model cannot infer.
 */

describe("workspace-gone messages", () => {
  it("names the folder that disappeared", () => {
    const text = workspaceGoneToolRefusal("/p/gone", "Read");
    expect(text).toContain("/p/gone");
    expect(text).toContain("no longer exists");
    expect(text).toContain("never recreates one");
  });

  it("does NOT blame a deletion when there never was a single folder", () => {
    // A window with 0 or 2+ folders: the refusal is the same, the CAUSE is not. Saying "the
    // folder no longer exists" there reads like a bug (there was no folder to lose).
    const text = workspaceGoneToolRefusal("", "Read");
    expect(text).toContain("no single workspace folder is open");
    expect(text).not.toContain("no longer exists");
  });

  it("tells the model the three things it cannot infer", () => {
    const text = workspaceGoneToolRefusal("/p/gone", "Write");
    expect(text).toContain("Write"); // which tool refused
    expect(text).toContain("NOT an empty project"); // the reflex this stops
    expect(text).toContain("never recreates a workspace folder"); // what it must not try
    expect(text).toContain("Do not scaffold"); // and what to do instead
  });
});
