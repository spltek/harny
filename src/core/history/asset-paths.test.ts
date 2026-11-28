import { describe, it, expect } from "vitest";
import type { ChatMessage } from "./types";
import { assetPaths } from "./asset-paths";

/** A user message that attached something. */
function user(extra: Partial<ChatMessage> = {}): ChatMessage {
  return { role: "user", content: "look", timestamp: 1, ...extra };
}

const IMG_URI = "data:image/png;base64,AAAA";

describe("assetPaths — where a message's attachments live", () => {
  it("hands over a PICKED file's own path: the original is the address", () => {
    const m = user({ attachments: [{ name: "shot.png", path: "/home/u/shot.png", size: 10, isImage: true }] });
    expect(assetPaths(m)).toEqual(["/home/u/shot.png"]);
  });

  it("prefers the images among the attachments, and says nothing about the documents", () => {
    const m = user({
      attachments: [
        { name: "notes.txt", path: "/n/notes.txt", size: 3 },
        { name: "shot.png", path: "/n/shot.png", size: 10, isImage: true },
      ],
    });
    expect(assetPaths(m)).toEqual(["/n/shot.png"]);
  });

  it("uses EVERY attachment when none is flagged: a missing flag is not a missing file", () => {
    // A message written before `isImage` existed must not lose its provenance over a field that
    // did not exist yet.
    const m = user({
      attachments: [
        { name: "a.pdf", path: "/n/a.pdf", size: 3 },
        { name: "b.pdf", path: "/n/b.pdf", size: 4 },
      ],
    });
    expect(assetPaths(m)).toEqual(["/n/a.pdf", "/n/b.pdf"]);
  });

  it("ignores an attachment with an EMPTY or missing path", () => {
    // An empty string is a path in the type and not on the disk: printing it would hand the model
    // an address that resolves to nothing.
    const m = user({
      attachments: [
        { name: "gone", path: "", size: 1, isImage: true },
        { name: "broken", path: undefined as unknown as string, size: 1, isImage: true },
        { name: "real.png", path: "/n/real.png", size: 9, isImage: true },
      ],
    });
    expect(assetPaths(m)).toEqual(["/n/real.png"]);
  });

  it("asks the resolver for a PASTE, which has no path at all", () => {
    const m = user({ images: [IMG_URI] });
    expect(assetPaths(m, () => "/tmp/pasted-1.png")).toEqual(["/tmp/pasted-1.png"]);
  });

  it("derives nothing without a resolver: a paste's address is not this module's business", () => {
    // The derivation lives where the bytes can be written (or checked). Guessing here would mean
    // two modules computing two different answers for the same image.
    expect(assetPaths(user({ images: [IMG_URI] }))).toEqual([]);
  });

  it("keeps the pastes it CAN address when the resolver fails on one", () => {
    const m = user({ images: [IMG_URI, "data:image/png;base64,BBBB"] });
    const out = assetPaths(m, (uri) => (uri === IMG_URI ? "/tmp/pasted-1.png" : undefined));
    expect(out).toEqual(["/tmp/pasted-1.png"]);
  });

  it("drops a resolver answer that is not a usable path", () => {
    const m = user({ images: [IMG_URI] });
    expect(assetPaths(m, () => "")).toEqual([]);
    expect(assetPaths(m, () => undefined)).toEqual([]);
  });

  it("prefers the recorded paths over the derived ones: a paste in a message that has files", () => {
    // The bytes on disk that the user PICKED are the ones the work refers to; a pasted copy is a
    // fallback, not an addition.
    const m = user({
      images: [IMG_URI],
      attachments: [{ name: "shot.png", path: "/n/shot.png", size: 10, isImage: true }],
    });
    expect(assetPaths(m, () => "/tmp/pasted-1.png")).toEqual(["/n/shot.png"]);
  });

  it("says nothing for a message that attached nothing", () => {
    expect(assetPaths(user())).toEqual([]);
    expect(assetPaths(user({ images: [] }), () => "/tmp/never.png")).toEqual([]);
    // No `images` field at all is not an empty list with a phantom entry in it.
    expect(assetPaths(user(), () => "/tmp/never.png")).toEqual([]);
  });
});
