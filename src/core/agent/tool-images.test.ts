import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatMessage } from "../history/types";
import { conversationFaults } from "../history/conversation-validity";
import { imageFileFacts, imageFilePixels, imagesAllowed, withToolImagePixels } from "./tool-images";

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

/** `n` images read in ONE run of tool calls, all answered contiguously. */
function batch(n: number, from = 0): ChatMessage[] {
  const calls = Array.from({ length: n }, (_, i) => ({
    id: `c${from + i}`,
    name: "Read",
    arguments: { path: `/img/${from + i}.png` },
  }));
  return [{ role: "assistant", content: "", timestamp: 2, toolCalls: calls }, ...calls.map((c) => result(c.id))];
}

/** Every Read of a path under `/img/` is an image: the resolver and the sniffer are not under test. */
const opts = {
  capability: "yes" as const,
  resolve: (p: string) => p,
  facts: (p: string) => (p.startsWith("/img/") ? { mime: "image/png", bytes: 1024 } : undefined),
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
    const messages: ChatMessage[] = [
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

  it("stays out of the way when there is no image at all (not a picture, gone)", () => {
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

  it("caps the DEFAULT when nobody knows the window: four, and the rest are told why", () => {
    const messages = [user("look"), ...batch(6)];

    const { messages: out, injected, withheld } = withToolImagePixels(messages, opts);

    expect(injected).toBe(4);
    expect(withheld).toBe(2);
    expect(out[out.length - 1].images).toHaveLength(4);
    expect(out.filter((m) => m.role === "tool" && m.content.includes("NOT sent"))).toHaveLength(2);
  });

  it("caps ONE REQUEST, not one batch: two runs of four are not eight pictures", () => {
    // The counter used to live inside the walk of a single run, so a turn with two tool loops
    // shipped 4 + 4. The request is the unit that has a budget.
    const messages = [user("look"), ...batch(4), ...batch(4, 10)];

    const { messages: out, injected, withheld } = withToolImagePixels(messages, opts);

    expect(injected).toBe(4);
    expect(withheld).toBe(4);
    expect(out.filter((m) => (m.images?.length ?? 0) > 0)).toHaveLength(1);
    expect(out.filter((m) => m.role === "tool" && m.content.includes("NOT sent"))).toHaveLength(4);
    // Still a conversation the wire accepts: two runs, each answered before the next call.
    expect(conversationFaults(out)).toEqual([]);
  });

  it("lets the WINDOW decide the number: 100k tokens afford five, and the sixth is told why", () => {
    const messages = [user("look"), ...batch(6)];

    const { messages: out, injected, withheld } = withToolImagePixels(messages, { ...opts, budget: 100_000 });

    expect(injected).toBe(5);
    expect(withheld).toBe(1);
    expect(out.filter((m) => m.role === "tool" && m.content.includes("NOT sent"))[0].content).toContain(
      "limit for this model's window",
    );
  });

  it("keeps three 12MB screenshots from leaving together: the byte limit is the REQUEST's", () => {
    const messages = [user("look"), ...batch(3)];
    const heavy = {
      ...opts,
      facts: (p: string) => (p.startsWith("/img/") ? { mime: "image/png", bytes: 12 * 1024 * 1024 } : undefined),
    };

    const { messages: out, injected, withheld } = withToolImagePixels(messages, heavy);

    expect(injected).toBe(1); // 12MB goes; a second would cross the 20MB one request may hold
    expect(withheld).toBe(2);
    expect(out.filter((m) => m.role === "tool" && m.content.includes("NOT sent"))[0].content).toContain("20.0MB");
  });

  it("explains a picture too big for a whole request, and never asks for its bytes", () => {
    const messages = [user("look"), call("c1", "Read", { path: "/img/huge.png" }), result("c1")];

    const {
      messages: out,
      injected,
      withheld,
    } = withToolImagePixels(messages, {
      ...opts,
      facts: () => ({ mime: "image/png", bytes: 40 * 1024 * 1024 }),
      pixels: () => expect.unreachable("no bytes for a picture that cannot fit in any request"),
    });

    expect(injected).toBe(0);
    expect(withheld).toBe(1);
    expect(out[2].content).toContain("40.0MB");
    expect(out[2].content).toContain("/img/huge.png");
    expect(out[2].content).toContain("downscale");
  });

  it("says so when a real image can no longer be read: it WAS promised", () => {
    const messages = [user("look"), call("c1", "Read", { path: "/img/a.png" }), result("c1")];

    const { messages: out, injected, withheld } = withToolImagePixels(messages, { ...opts, pixels: () => undefined });

    expect(injected).toBe(0);
    expect(withheld).toBe(1);
    expect(out[2].content).toContain("could not be read");
    expect(out[2].content).toContain("/img/a.png");
  });
});

describe("imagesAllowed (the window decides, not a constant)", () => {
  it("scales with the window, never below one and never above the ceiling", () => {
    expect(imagesAllowed(undefined)).toBe(4); // unknown window: the old flat cap, not infinity
    expect(imagesAllowed(0)).toBe(4);
    expect(imagesAllowed(8_000)).toBe(1); // 400 tokens of window: one picture, floored
    expect(imagesAllowed(32_000)).toBe(1);
    expect(imagesAllowed(64_000)).toBe(3);
    expect(imagesAllowed(100_000)).toBe(5);
    expect(imagesAllowed(200_000)).toBe(10);
    expect(imagesAllowed(2_000_000)).toBe(10); // the ceiling is about practicality, not budget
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

  it("imageFileFacts answers type AND size, without loading the file", () => {
    const png = join(dir, "shot.png");
    writeFileSync(png, PNG);
    const text = join(dir, "notes.png");
    writeFileSync(text, "plain text, mislabelled");

    expect(imageFileFacts(png)).toEqual({ mime: "image/png", bytes: PNG.length });
    expect(imageFileFacts(text)).toBeUndefined();
    expect(imageFileFacts(join(dir, "missing.png"))).toBeUndefined();
  });
});
