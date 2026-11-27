import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatMessage } from "../history/types";
import { conversationFaults } from "../history/conversation-validity";
import { imageFilePixels, imageFileType, withToolImagePixels } from "./tool-images";

/** The smallest possible PNG signature, enough for `classifyContent` to say "image/png". */
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

function user(content: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  return { role: "user", content, timestamp: 1, ...extra };
}

function call(id: string, name: string, args: Record<string, unknown>): ChatMessage {
  return { role: "assistant", content: "", timestamp: 2, toolCalls: [{ id, name, arguments: args }] };
}

function result(id: string, content = "ok"): ChatMessage {
  return { role: "tool", content, toolCallId: id, timestamp: 3 };
}

/** Every Read of a path under `/img/` is an image: the resolver and the sniffer are not under test. */
const opts = {
  capability: "yes" as const,
  resolve: (p: string) => p,
  type: (p: string) => (p.startsWith("/img/") ? "image/png" : undefined),
  pixels: (p: string) => (p.startsWith("/img/") ? `data:image/png;base64,${p}` : undefined),
};

describe("withToolImagePixels (the picture behind the address)", () => {
  it("adds ONE user message with the pixels right after the Read's result", () => {
    const messages = [user("what is in this screenshot?"), call("c1", "Read", { path: "/img/a.png" }), result("c1")];

    const { messages: out, injected } = withToolImagePixels(messages, opts);

    expect(injected).toBe(1);
    expect(out).toHaveLength(4);
    expect(out[3]).toMatchObject({
      role: "user",
      images: ["data:image/png;base64,/img/a.png"],
      content: expect.stringContaining("/img/a.png"),
    });
    // The wire accepts it: no fault, and the injected message is not the opening turn.
    expect(conversationFaults(out)).toEqual([]);
  });

  it("waits for the WHOLE run of tool results: never a message between a call and its answers", () => {
    // Two calls in one turn (Read + Shell): the injected user message must come after BOTH.
    const messages = [
      user("look"),
      {
        role: "assistant",
        content: "",
        timestamp: 2,
        toolCalls: [
          { id: "c1", name: "Read", arguments: { path: "/img/a.png" } },
          { id: "c2", name: "Shell", arguments: { command: "ls" } },
        ],
      },
      result("c1"),
      result("c2"),
    ];

    const { messages: out } = withToolImagePixels(messages, opts);

    expect(out.map((m) => m.role)).toEqual(["user", "assistant", "tool", "tool", "user"]);
    // The proof that the position was right: the rules that refuse a non-contiguous run pass.
    expect(conversationFaults(out)).toEqual([]);
  });

  it("carries one image per DISTINCT path, however many times the same file was read", () => {
    const messages = [
      user("look"),
      call("c1", "Read", { path: "/img/a.png" }),
      result("c1"),
      call("c2", "Read", { path: "/img/a.png" }),
      result("c2"),
    ];

    const { messages: out, injected } = withToolImagePixels(messages, opts);

    expect(injected).toBe(1);
    expect(out.filter((m) => (m.images?.length ?? 0) > 0)).toHaveLength(1);
  });

  it("ignores everything a PREVIOUS turn read: those pixels were already reasoned about", () => {
    const messages = [
      user("old turn"),
      call("c1", "Read", { path: "/img/old.png" }),
      result("c1"),
      user("new turn"),
      call("c2", "Read", { path: "/img/new.png" }),
      result("c2"),
    ];

    const { messages: out } = withToolImagePixels(messages, opts);

    const carried = out.filter((m) => (m.images?.length ?? 0) > 0);
    expect(carried).toHaveLength(1);
    expect(carried[0].images).toEqual(["data:image/png;base64,/img/new.png"]);
  });

  it("sends NOTHING to a model declared text-only, and the result says WHY instead of going quiet", () => {
    const messages = [user("look"), call("c1", "Read", { path: "/img/a.png" }), result("c1")];

    const {
      messages: out,
      injected,
      withheld,
    } = withToolImagePixels(messages, {
      ...opts,
      capability: "no",
      model: "gpt-4o-mini",
    });

    expect(injected).toBe(0);
    expect(withheld).toBe(1);
    expect(out.some((m) => (m.images?.length ?? 0) > 0)).toBe(false);
    // The model is told it will never see the picture, and which file it was: without this it
    // reasons around a hole it cannot name.
    expect(out[2].content).toContain("NOT sent");
    expect(out[2].content).toContain("gpt-4o-mini");
    expect(out[2].content).toContain("/img/a.png");
  });

  it("does not explain a file that was never an image: nothing was promised", () => {
    const messages = [user("look"), call("c1", "Read", { path: "/docs/notes.md" }), result("c1")];

    const { messages: out } = withToolImagePixels(messages, { ...opts, capability: "no" });

    expect(out).toBe(messages);
    expect(out[2].content).toBe("ok");
  });

  it("sends them to a model that DECLARED nothing: silence is not blindness", () => {
    const messages = [user("look"), call("c1", "Read", { path: "/img/a.png" }), result("c1")];

    expect(withToolImagePixels(messages, { ...opts, capability: "unknown" }).injected).toBe(1);
  });

  it("stays out of the way when the pixels cannot be had (not an image, gone, too big)", () => {
    const messages = [user("look"), call("c1", "Read", { path: "/docs/notes.md" }), result("c1")];

    expect(withToolImagePixels(messages, opts).messages).toBe(messages);
  });

  it("says nothing while the call is still running (no result yet to annotate)", () => {
    const messages = [user("look"), call("c1", "Read", { path: "/img/a.png" })];

    expect(withToolImagePixels(messages, opts).messages).toBe(messages);
  });

  it("marks the message as injected by the SYSTEM, so it can never open a turn of its own", () => {
    const messages = [user("look"), call("c1", "Read", { path: "/img/a.png" }), result("c1")];

    const { messages: out } = withToolImagePixels(messages, opts);

    expect(out[3].harness).toBe(true);
  });

  it("caps a batch: a gallery is not worth the window", () => {
    const calls = Array.from({ length: 6 }, (_, i) => ({
      id: `c${i}`,
      name: "Read",
      arguments: { path: `/img/${i}.png` },
    }));
    const messages = [
      user("look"),
      { role: "assistant", content: "", timestamp: 2, toolCalls: calls },
      ...calls.map((c) => result(c.id)),
    ];

    const { messages: out } = withToolImagePixels(messages, opts);

    expect(out[out.length - 1].images).toHaveLength(4);
  });
});

describe("imageFilePixels (the bytes decide, not the name)", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "harny-pixels-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("turns a real PNG into a data URI with the MIME the bytes name", () => {
    const path = join(dir, "shot.png");
    writeFileSync(path, PNG);

    expect(imageFilePixels(path)).toBe(`data:image/png;base64,${PNG.toString("base64")}`);
  });

  it("finds an image with NO extension: the name is not the type", () => {
    const path = join(dir, "Screenshot 2024-03-01 at 10.12.44");
    writeFileSync(path, PNG);

    expect(imageFilePixels(path)).toMatch(/^data:image\/png;base64,/);
  });

  it("refuses a `.png` that is really an HTML error page: that would break the whole request", () => {
    const path = join(dir, "shot.png");
    writeFileSync(path, "<!doctype html><title>Just a moment…</title>");

    expect(imageFilePixels(path)).toBeUndefined();
  });

  it("refuses what is not there, what is empty, and what is a directory", () => {
    expect(imageFilePixels(join(dir, "nope.png"))).toBeUndefined();
    writeFileSync(join(dir, "empty.png"), "");
    expect(imageFilePixels(join(dir, "empty.png"))).toBeUndefined();
    expect(imageFilePixels(dir)).toBeUndefined();
  });

  it("imageFileType answers the cheap question without loading the file", () => {
    const png = join(dir, "shot.png");
    writeFileSync(png, PNG);
    const text = join(dir, "notes.png");
    writeFileSync(text, "plain text, mislabelled");

    expect(imageFileType(png)).toBe("image/png");
    expect(imageFileType(text)).toBeUndefined();
    expect(imageFileType(join(dir, "missing.png"))).toBeUndefined();
  });
});
