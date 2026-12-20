import { describe, expect, it } from "vitest";
import { workspaceGoneRunNote, workspaceGoneSendNote } from "./workspace-gone-notes";

describe("workspace-gone panel notes", () => {
  it("names the folder that disappeared in both user-facing voices", () => {
    for (const text of [workspaceGoneRunNote("/p/gone"), workspaceGoneSendNote("/p/gone")]) {
      expect(text).toContain("/p/gone");
      expect(text).toContain("no longer exists");
      expect(text).toContain("never recreates one");
    }
  });

  it("does NOT blame a deletion when there never was a single folder", () => {
    for (const text of [workspaceGoneRunNote(""), workspaceGoneSendNote("")]) {
      expect(text).toContain("no single workspace folder is open");
      expect(text).not.toContain("no longer exists");
    }
  });

  it("tells the user where the way out is", () => {
    expect(workspaceGoneRunNote("/p/gone")).toContain("Change folder…");
    expect(workspaceGoneSendNote("/p/gone")).toContain("Change folder…");
  });
});
