import { describe, it, expect } from "vitest";
import type { ChatMessage } from "../history/types";
import { turnStartIndex, visionCapability, withImageEligibility } from "./image-eligibility";

const IMG = "data:image/png;base64,AAAA";

function user(content: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  return { role: "user", content, timestamp: 1, ...extra };
}

function assistant(content: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  return { role: "assistant", content, timestamp: 2, ...extra };
}

function tool(content: string): ChatMessage {
  return { role: "tool", content, toolCallId: "c1", timestamp: 3 };
}

describe("visionCapability (what the DECLARED modalities say)", () => {
  it("reads an entry that lists image", () => {
    expect(visionCapability({ m: ["text", "image"] }, "m")).toBe("yes");
  });

  it("reads a declared entry WITHOUT image as text-only, not as missing information", () => {
    expect(visionCapability({ m: ["text"] }, "m")).toBe("no");
  });

  it("stays unknown on silence: no declaration, an empty one, or no model", () => {
    expect(visionCapability(undefined, "m")).toBe("unknown");
    expect(visionCapability({}, "m")).toBe("unknown");
    expect(visionCapability({ other: ["text"] }, "m")).toBe("unknown");
    expect(visionCapability({ m: [] }, "m")).toBe("unknown");
    expect(visionCapability({ m: ["text", "image"] }, undefined)).toBe("unknown");
  });
});

describe("turnStartIndex (the message that OPENED the current turn)", () => {
  it("is the last message the user typed", () => {
    expect(turnStartIndex([user("a"), assistant("ok"), user("b")])).toBe(2);
  });

  it("ignores a STEER: a mid-run correction does not open a new turn", () => {
    // The image the model is working on must not vanish because the user typed "no, the other file".
    expect(turnStartIndex([user("look"), assistant("ok"), user("no", { steer: true })])).toBe(0);
  });

  it("ignores harness and synthetic prompts: the system injected them, the user did not", () => {
    expect(turnStartIndex([user("look"), user("nudge", { harness: true })])).toBe(0);
    expect(turnStartIndex([user("look"), user("summary of the compacted span", { synthetic: true })])).toBe(0);
  });

  it("is 0 when nothing was ever typed: with no boundary, withholding cannot fire on a guess", () => {
    expect(turnStartIndex([])).toBe(0);
    expect(turnStartIndex([assistant("hello")])).toBe(0);
  });
});

describe("withImageEligibility", () => {
  it("returns the SAME array when no message carries an image", () => {
    const messages = [user("a"), assistant("ok")];
    const out = withImageEligibility(messages, { capability: "yes" });
    expect(out.messages).toBe(messages);
    expect(out.withheld).toEqual({ earlierTurn: 0, textOnly: 0 });
  });

  it("keeps the current turn's pixels for a vision model", () => {
    const messages = [user("earlier"), assistant("ok"), user("look", { images: [IMG] })];
    const out = withImageEligibility(messages, { capability: "yes" });
    expect(out.messages).toBe(messages);
    expect(out.messages[2].images).toEqual([IMG]);
  });

  it("keeps the pixels when the model declares nothing (silence is not a refusal)", () => {
    const messages = [user("earlier"), assistant("ok"), user("look", { images: [IMG] })];
    const out = withImageEligibility(messages, { capability: "unknown" });
    expect(out.messages[2].images).toEqual([IMG]);
    expect(out.withheld).toEqual({ earlierTurn: 0, textOnly: 0 });
  });

  it("keeps them across the WHOLE tool loop: a run has many turns, one opening", () => {
    // The model looked at the image, called a tool, read the result, calls another: no new user
    // input arrived, so the turn never closed and the pixels must not disappear mid-work.
    const messages = [
      user("look", { images: [IMG] }),
      assistant("", { toolCalls: [{ id: "c1", name: "Read", arguments: {} }] }),
      tool("result"),
      assistant("", { toolCalls: [{ id: "c2", name: "Read", arguments: {} }] }),
    ];
    const out = withImageEligibility(messages, { capability: "yes" });
    expect(out.messages[0].images).toEqual([IMG]);
    expect(out.withheld).toEqual({ earlierTurn: 0, textOnly: 0 });
  });

  it("withholds an EARLIER turn's pixels, and leaves the address behind", () => {
    const path = "/home/me/Pictures/shot.png";
    const messages = [
      user("look", { images: [IMG], attachments: [{ name: "shot.png", path, size: 10, isImage: true }] }),
      assistant("ok"),
      user("and now?"),
    ];

    const out = withImageEligibility(messages, { capability: "yes" });

    expect(out.withheld).toEqual({ earlierTurn: 1, textOnly: 0 });
    const old = out.messages[0];
    expect(old.images).toBeUndefined();
    expect(old.content).toContain("EARLIER turn");
    expect(old.content).toContain(`\`${path}\``);
    // The text the user typed is still there: the note is ADDED, never substituted.
    expect(old.content.startsWith("look")).toBe(true);
    // …and the stored history was not touched: the bubble keeps its image.
    expect(messages[0].images).toEqual([IMG]);
    // The current turn is untouched.
    expect(out.messages[2].images).toBeUndefined();
  });

  it("withholds NOTHING for a steer inside the turn", () => {
    const messages = [user("look", { images: [IMG] }), assistant("ok"), user("no, the other one", { steer: true })];
    const out = withImageEligibility(messages, { capability: "yes" });
    expect(out.messages).toBe(messages);
    expect(out.messages[0].images).toEqual([IMG]);
  });

  it("gives a text-only model NO pixels at all — even the current turn's", () => {
    const messages = [user("look", { images: [IMG] })];

    const out = withImageEligibility(messages, { capability: "no", model: "qwen2.5:7b" });

    expect(out.withheld).toEqual({ earlierTurn: 0, textOnly: 1 });
    expect(out.messages[0].images).toBeUndefined();
    expect(out.messages[0].content).toContain(`"qwen2.5:7b" declares no image input`);
    expect(out.messages[0].content).toContain("Switch to a vision model");
  });

  it("says so when no file path was recorded, instead of pretending there is one", () => {
    const messages = [user("look", { images: [IMG] }), assistant("ok"), user("next")];
    const out = withImageEligibility(messages, { capability: "yes" });
    expect(out.messages[0].content).toContain("no file path was recorded");
  });

  it("hands back an ADDRESS for a paste, so it never has to ask the user again", () => {
    const messages = [user("look", { images: [IMG] }), assistant("ok"), user("next")];

    const out = withImageEligibility(messages, {
      capability: "yes",
      materialize: () => "/tmp/harny-501/pasted-0123456789abcdef.png",
    });

    expect(out.messages[0].content).toContain("`/tmp/harny-501/pasted-0123456789abcdef.png`");
    expect(out.messages[0].content).not.toContain("no file path was recorded");
    // Telling a model that can Read the file to give up on it is the bug this removes.
    expect(out.messages[0].content).not.toContain("re-attach");
  });

  it("still asks the user when the paste could not be materialised", () => {
    const messages = [user("look", { images: [IMG] }), assistant("ok"), user("next")];

    const out = withImageEligibility(messages, { capability: "yes", materialize: () => undefined });

    expect(out.messages[0].content).toContain("no file path was recorded");
    expect(out.messages[0].content).toContain("re-attach");
  });

  it("lists at most three paths: the note is a signpost, not an inventory", () => {
    const paths = ["/a.png", "/b.png", "/c.png", "/d.png", "/e.png"];
    const attachments = paths.map((path) => ({ name: path, path, size: 1, isImage: true }));
    const images = [IMG, IMG, IMG, IMG, IMG];
    const messages = [user("look", { images, attachments }), assistant("ok"), user("next")];

    const out = withImageEligibility(messages, { capability: "yes" });

    expect(out.messages[0].content).toContain("`/a.png`");
    expect(out.messages[0].content).toContain("`/c.png`");
    expect(out.messages[0].content).not.toContain("`/d.png`");
    expect(out.messages[0].content).toContain("and 2 more");
  });

  it("lists the image attachments, not the documents sent with them", () => {
    const messages = [
      user("look", {
        images: [IMG],
        attachments: [
          { name: "notes.txt", path: "/notes.txt", size: 3 },
          { name: "shot.png", path: "/shot.png", size: 10, isImage: true },
        ],
      }),
      assistant("ok"),
      user("next"),
    ];

    const out = withImageEligibility(messages, { capability: "yes" });

    expect(out.messages[0].content).toContain("/shot.png");
    expect(out.messages[0].content).not.toContain("/notes.txt");
  });

  it("withholds EVERY image from a text-only model, whatever turn it came from", () => {
    const messages = [user("look", { images: [IMG] }), assistant("ok"), user("more", { images: [IMG] })];

    const out = withImageEligibility(messages, { capability: "no", model: "text-only" });

    expect(out.withheld).toEqual({ earlierTurn: 0, textOnly: 2 });
    expect(out.messages.every((m) => m.images === undefined)).toBe(true);
  });

  it("never touches a non-user message: that is corruption, not a turn to withhold", () => {
    const messages = [user("look"), assistant("seen", { images: [IMG] }), user("next")];

    const out = withImageEligibility(messages, { capability: "no", model: "text-only" });

    // The wire rules must still SEE it and refuse the request, saying it is a Harny bug: deleting
    // the pixels here would hide the corruption, and "attached in an earlier turn" would be a lie.
    expect(out.messages).toBe(messages);
    expect(out.messages[1].images).toEqual([IMG]);
    expect(out.withheld).toEqual({ earlierTurn: 0, textOnly: 0 });
  });

  it("leaves messages without images untouched — same object, not a copy", () => {
    const plain = assistant("ok");
    const messages = [user("look", { images: [IMG] }), plain, user("next")];
    const out = withImageEligibility(messages, { capability: "yes" });
    expect(out.messages[1]).toBe(plain);
  });
});

describe("the note, word for word", () => {
  // Pinned exactly, not by `toContain`: this is the only sentence a model reads about pixels it no
  // longer has, and every clause in it is a decision (why, where, and what to do next). A test
  // that matches a fragment survives the sentence losing the part that mattered.
  it("an earlier turn with no address admits it, and asks the user as the last resort", () => {
    const messages = [user("look", { images: [IMG] }), assistant("ok"), user("next")];
    const out = withImageEligibility(messages, { capability: "yes" });
    expect(out.messages[0].content).toBe(
      "look\n\n[1 image NOT sent — attached in an EARLIER turn, and only the current turn's images travel; " +
        "the transcript keeps them, but no file path was recorded. Read one if that context still matters, " +
        "or ask the user to re-attach it]",
    );
  });

  it("an earlier turn with ONE address quotes it, in backticks, and stops asking", () => {
    const messages = [
      user("look", { images: [IMG], attachments: [{ name: "p.png", path: "/p.png", size: 1, isImage: true }] }),
      assistant("ok"),
      user("next"),
    ];
    const out = withImageEligibility(messages, { capability: "yes" });
    expect(out.messages[0].content).toBe(
      "look\n\n[1 image NOT sent — attached in an EARLIER turn, and only the current turn's images travel; " +
        "the transcript keeps the file `/p.png`. Read one if that context still matters]",
    );
  });

  it("says `files` in the plural, and names each one", () => {
    const messages = [
      user("look", {
        images: [IMG, IMG],
        attachments: [
          { name: "a.png", path: "/a.png", size: 1, isImage: true },
          { name: "b.png", path: "/b.png", size: 1, isImage: true },
        ],
      }),
      assistant("ok"),
      user("next"),
    ];
    const out = withImageEligibility(messages, { capability: "yes" });
    expect(out.messages[0].content).toContain("the transcript keeps the files `/a.png`, `/b.png`.");
    expect(out.messages[0].content).toContain("[2 images NOT sent");
  });

  it("stops at three paths and COUNTS the rest, instead of listing them all", () => {
    const attachments = ["/a.png", "/b.png", "/c.png", "/d.png"].map((path) => ({
      name: path,
      path,
      size: 1,
      isImage: true,
    }));
    const messages = [user("look", { images: [IMG, IMG, IMG, IMG], attachments }), assistant("ok"), user("next")];
    const out = withImageEligibility(messages, { capability: "yes" });
    expect(out.messages[0].content).toContain("`/a.png`, `/b.png`, `/c.png` and 1 more.");
  });

  it("a text-only model gets the reason, the address rule, and a way out", () => {
    const messages = [user("look", { images: [IMG] })];
    const out = withImageEligibility(messages, { capability: "no" });
    // The model is not configured, so naming it would be a guess: "unknown" says that much.
    expect(out.messages[0].content).toBe(
      'look\n\n[1 image NOT sent — model "unknown" declares no image input (text-only); the transcript ' +
        "keeps them, but no file path was recorded. Switch to a vision model to have them seen, or read " +
        "the file if it is a document]",
    );
  });

  it("a text-only model is quoted BY NAME, and a single image still reads `image`", () => {
    const messages = [user("look", { images: [IMG] }), user("again", { images: [IMG] })];
    const out = withImageEligibility(messages, { capability: "no", model: "qwen2.5:7b" });
    expect(out.messages[0].content).toContain('model "qwen2.5:7b" declares no image input');
    expect(out.messages[1].content).toContain("[1 image NOT sent");
  });
});
