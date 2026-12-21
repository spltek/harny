// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createBubbles, type BubblesDeps } from "./bubbles";
import type { ViewAttachment } from "./state";
import type { ChatMode } from "./policy";

/**
 * A BUBBLE IS ONE MESSAGE: which shape the transcript gives it (user, assistant, tool, the
 * harness's nudge), the attachment previews inside a user's, the metrics badge that closes a turn,
 * and the lightbox a thumbnail opens. What the panel owns — where the box is, which mode the run
 * used, when the action row refreshes — arrives as dependencies, so the shapes are tested here and
 * the wiring stays where it can be seen.
 */

let messages: HTMLElement;
let setTip: ReturnType<typeof vi.fn<(el: HTMLElement, key: string) => void>>;
let afterAppend: ReturnType<typeof vi.fn<() => void>>;
let mode: ReturnType<typeof vi.fn<() => ChatMode>>;
let bubbles: ReturnType<typeof createBubbles>;

function file(name: string, size = 0): ViewAttachment {
  return { name, size };
}

function image(name: string, dataUri?: string): ViewAttachment {
  return { name, size: 0, isImage: true, ...(dataUri ? { dataUri } : {}) };
}

beforeEach(() => {
  document.body.innerHTML = "";
  messages = document.createElement("div");
  document.body.appendChild(messages);
  setTip = vi.fn<(el: HTMLElement, key: string) => void>();
  afterAppend = vi.fn<() => void>();
  mode = vi.fn<() => ChatMode>(() => "analyze");
  const deps: BubblesDeps = {
    messages,
    renderMarkdown: (t) => `<p>${t}</p>`,
    setTip,
    afterAppend,
    mode,
  };
  bubbles = createBubbles(deps);
});

afterEach(() => {
  document.body.innerHTML = "";
});

describe("addMessage", () => {
  it("renders an assistant bubble through markdown", () => {
    const el = bubbles.addMessage("assistant", "**hi**");
    expect(el.className).toBe("msg assistant");
    expect(el.innerHTML).toBe("<p>**hi**</p>");
    expect(messages.lastElementChild).toBe(el);
  });

  it("treats a tool message like an assistant one", () => {
    const el = bubbles.addMessage("tool", "out");
    expect(el.className).toBe("msg tool");
    expect(el.innerHTML).toBe("<p>out</p>");
  });

  it("gives the user's text its own span and signs the bubble with the brand mark", () => {
    const el = bubbles.addMessage("user", "hello");
    const text = el.querySelector(".user-text") as HTMLSpanElement;
    expect(text.textContent).toBe("hello");
    expect(el.classList.contains("has-avatar")).toBe(true);
    const avatar = el.querySelector(".user-avatar") as HTMLSpanElement;
    expect(avatar.getAttribute("aria-hidden")).toBe("true");
    expect(avatar.querySelector("svg")).not.toBeNull();
    // The text stays TEXT: a user's prompt is never handed to the markdown renderer.
    expect(el.querySelector("p")).toBeNull();
  });

  it("falls back to plain text for any other role, with no avatar", () => {
    const el = bubbles.addMessage("system", "note");
    expect(el.textContent).toBe("note");
    expect(el.classList.contains("has-avatar")).toBe(false);
    expect(el.querySelector("svg")).toBeNull();
  });

  it("hangs the attachment row inside the user bubble and marks it wide", () => {
    const el = bubbles.addMessage("user", "look", [file("a.ts", 2048)]);
    expect(el.classList.contains("has-attachments")).toBe(true);
    const row = el.querySelector(".msg-attachments") as HTMLDivElement;
    expect(row).not.toBeNull();
    expect(row.querySelector(".msg-attach-file-name")?.textContent).toBe("a.ts");
  });

  it("does not mark the bubble wide when the attachment list is empty", () => {
    const el = bubbles.addMessage("user", "look", []);
    expect(el.classList.contains("has-attachments")).toBe(false);
    expect(el.querySelector(".msg-attachments")).toBeNull();
  });

  it("keeps the empty content a bubble rather than a crash", () => {
    expect(bubbles.addMessage("assistant", "")!.innerHTML).toBe("<p></p>");
    expect(bubbles.addMessage("user", "")!.textContent).toBe("");
  });
});

describe("addHarnessMessage", () => {
  it("labels the nudge and renders its content as markdown", () => {
    const el = bubbles.addHarnessMessage("**stop** looping");
    expect(el.className).toBe("msg user harness");
    expect(el.querySelector(".harness-label")?.textContent).toBe("Nudge");
    expect(el.querySelector(".harness-md")?.innerHTML).toBe("<p>**stop** looping</p>");
    expect(setTip).toHaveBeenCalledWith(el, "marker.system");
  });
});

describe("addCompactedHint", () => {
  it("adds the pointer, names its tip and refreshes the action row", () => {
    bubbles.addCompactedHint();
    const wrap = messages.querySelector(".compacted-hint") as HTMLDivElement;
    const btn = wrap.querySelector("button") as HTMLButtonElement;
    expect(btn.type).toBe("button");
    expect(btn.textContent).toContain("Context compacted");
    expect(setTip).toHaveBeenCalledWith(btn, "marker.summary");
    expect(afterAppend).toHaveBeenCalledTimes(1);
  });

  it("scrolls to the summary card on click, and the click stops there", () => {
    const card = document.createElement("div");
    card.className = "msg user synthetic-summary";
    const scrollIntoView = vi.fn();
    card.scrollIntoView = scrollIntoView;
    messages.appendChild(card);
    bubbles.addCompactedHint();
    const btn = messages.querySelector(".compacted-hint button") as HTMLButtonElement;
    const parent = vi.fn();
    messages.addEventListener("click", parent);
    btn.click();
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "start" });
    expect(parent).not.toHaveBeenCalled();
  });

  it("survives a transcript with no summary card (fields are optional)", () => {
    bubbles.addCompactedHint();
    const btn = messages.querySelector(".compacted-hint button") as HTMLButtonElement;
    expect(() => btn.click()).not.toThrow();
  });
});

describe("fmtDuration", () => {
  it("rounds under a second to whole milliseconds", () => {
    expect(bubbles.fmtDuration(0)).toBe("0ms");
    expect(bubbles.fmtDuration(820)).toBe("820ms");
    expect(bubbles.fmtDuration(999)).toBe("999ms");
  });

  it("shows a second-scale duration with one decimal", () => {
    expect(bubbles.fmtDuration(1000)).toBe("1.0s");
    expect(bubbles.fmtDuration(3400)).toBe("3.4s");
    expect(bubbles.fmtDuration(59949)).toBe("59.9s");
  });

  it("switches to minutes with a padded second count", () => {
    expect(bubbles.fmtDuration(60000)).toBe("1m00s");
    expect(bubbles.fmtDuration(65000)).toBe("1m05s");
    expect(bubbles.fmtDuration(125400)).toBe("2m05s");
  });
});

describe("metaBadge", () => {
  it("is nothing at all when the turn recorded nothing", () => {
    expect(bubbles.metaBadge({})).toBeUndefined();
  });

  it("lists the model, the token counts and both timings", () => {
    const badge = bubbles.metaBadge({
      model: "qwen3",
      inputTokens: 1200,
      outputTokens: 340,
      durationMs: 3400,
      ttftMs: 820,
    }) as HTMLDivElement;
    expect(badge.className).toBe("msg-meta");
    expect(badge.textContent).toBe("qwen3 · 1.2k in · 340 out · elapsed 3.4s · first token 820ms");
  });

  it("shows the cached count only when there is one", () => {
    expect(bubbles.metaBadge({ cachedTokens: 0 })).toBeUndefined();
    expect((bubbles.metaBadge({ cachedTokens: 900 }) as HTMLDivElement).textContent).toBe("⚡ 900");
  });

  it("leads with the mode chip, and the rest of the line follows it", () => {
    const badge = bubbles.metaBadge({ mode: "agent", model: "m" }) as HTMLDivElement;
    const chip = badge.querySelector(".meta-mode") as HTMLSpanElement;
    expect(chip.className).toBe("meta-mode build");
    expect(chip.textContent).toBe("Build");
    expect(setTip).toHaveBeenCalledWith(chip, "marker.mode.build");
    expect(badge.textContent).toBe("Build · m");
  });

  it("calls an analyze turn Analyze, without the accent class", () => {
    const badge = bubbles.metaBadge({ mode: "analyze" }) as HTMLDivElement;
    const chip = badge.querySelector(".meta-mode") as HTMLSpanElement;
    expect(chip.className).toBe("meta-mode analyze");
    expect(chip.textContent).toBe("Analyze");
    expect(setTip).toHaveBeenCalledWith(chip, "marker.mode.analyze");
    // Nothing else to list: the chip stands alone.
    expect(badge.textContent).toBe("Analyze");
  });

  it("keeps the whole record in the tooltip", () => {
    const badge = bubbles.metaBadge({
      mode: "agent",
      model: "m",
      provider: "openrouter",
      contextWindow: 200000,
      maxTokens: 8192,
      inputTokens: 10,
      outputTokens: 20,
      totalTokens: 30,
      cachedTokens: 5,
      cachedWriteTokens: 7,
      ttftMs: 100,
      durationMs: 200,
    }) as HTMLDivElement;
    const lines = badge.title.split("\n");
    expect(lines[0]).toBe("mode: Build");
    expect(lines[1]).toBe("model: m");
    expect(lines[2]).toBe("provider: openrouter");
    expect(lines[3]).toBe("context window: 200000 tokens");
    expect(lines[4]).toBe("output budget: 8192 tokens");
    expect(lines[5]).toBe("input: 10 tokens");
    expect(lines[6]).toBe("output: 20 tokens");
    expect(lines[7]).toBe("total: 30 tokens");
    expect(lines[8]).toBe("cached input: 5 tokens");
    expect(lines[9]).toBe("cache write: 7 tokens");
    expect(lines[10]).toBe("time to first token: 100 ms");
    expect(lines[11]).toBe("duration: 200 ms");
  });

  it("leaves out the fields a turn did not record", () => {
    const badge = bubbles.metaBadge({ model: "m" }) as HTMLDivElement;
    expect(badge.title).toBe("model: m");
    // A provider alone names nothing the row could paint, so there is no badge at all.
    expect(bubbles.metaBadge({ provider: "p" })).toBeUndefined();
  });
});

describe("appendTurnBadge", () => {
  it("appends the badge at the end of the transcript", () => {
    bubbles.appendTurnBadge({ model: "m" });
    expect(messages.lastElementChild?.className).toBe("msg-meta");
  });

  it("appends nothing when there is no meta to show", () => {
    bubbles.appendTurnBadge(undefined);
    bubbles.appendTurnBadge({});
    expect(messages.children.length).toBe(0);
  });
});

describe("addSwitchToBuildBanner", () => {
  it("says the work is waiting as a preview", () => {
    bubbles.addSwitchToBuildBanner("preview");
    const el = messages.querySelector(".build-cta-static") as HTMLDivElement;
    expect(el.querySelector(".build-cta-text")?.textContent).toContain("Prepared as previews");
  });

  it("says the step could not run at all when it was blocked", () => {
    bubbles.addSwitchToBuildBanner("blocked");
    expect(messages.querySelector(".build-cta-text")?.textContent).toContain("needs Build");
  });

  it("stays silent in Build: the step is already taken", () => {
    mode.mockReturnValue("agent");
    bubbles.addSwitchToBuildBanner("preview");
    bubbles.addSwitchToBuildBanner("blocked");
    expect(messages.children.length).toBe(0);
  });
});

describe("messageAttachmentRow", () => {
  it("cards a file with its name, its icon and its size", () => {
    const row = bubbles.messageAttachmentRow([file("src/a.ts", 2048)]);
    const card = row.querySelector(".msg-attach-file") as HTMLDivElement;
    expect(card.title).toBe("src/a.ts · 2.0 KB");
    expect(card.querySelector(".msg-attach-file-icon svg")).not.toBeNull();
    expect(card.querySelector(".msg-attach-file-name")?.textContent).toBe("src/a.ts");
    expect(card.querySelector(".msg-attach-file-size")?.textContent).toBe("2.0 KB");
  });

  it("omits the size line and the title tail when the size is unknown", () => {
    const row = bubbles.messageAttachmentRow([file("a.ts", 0)]);
    expect(row.querySelector(".msg-attach-file")?.getAttribute("title")).toBe("a.ts");
    expect(row.querySelector(".msg-attach-file-size")).toBeNull();
  });

  it("draws an image at a third of the chat, never under 120px", () => {
    const row = bubbles.messageAttachmentRow([image("p.png", "data:image/png;base64,AAA")]);
    const box = row.querySelector(".msg-attach-img") as HTMLDivElement;
    // jsdom lays nothing out, so the floor is what shows.
    expect(box.style.width).toBe("120px");
    expect(box.querySelector("img")?.getAttribute("alt")).toBe("p.png");
    expect(box.querySelector(".msg-attach-cap")?.textContent).toBe("p.png");
  });

  it("takes the data URI from the message's own images when the attachment has none", () => {
    const row = bubbles.messageAttachmentRow([image("p.png"), image("q.png")], ["data:1", "data:2"]);
    const imgs = [...row.querySelectorAll("img")].map((i) => i.src);
    expect(imgs).toEqual(["data:1", "data:2"]);
  });

  it("skips an image with neither a data URI nor a matching one", () => {
    expect(bubbles.messageAttachmentRow([image("p.png")]).children.length).toBe(0);
    expect(bubbles.messageAttachmentRow([image("p.png")], []).children.length).toBe(0);
  });

  it("opens the lightbox on a thumbnail click, and the click goes no further", () => {
    const row = bubbles.messageAttachmentRow([image("p.png", "data:1")]);
    const parent = vi.fn();
    row.addEventListener("click", parent);
    const img = row.querySelector("img") as HTMLImageElement;
    img.click();
    expect(parent).not.toHaveBeenCalled();
    const overlay = document.querySelector(".img-lightbox") as HTMLDivElement;
    expect(overlay.classList.contains("hidden")).toBe(false);
    const big = overlay.querySelector("img") as HTMLImageElement;
    expect(big.src).toBe("data:1");
    expect(big.alt).toBe("p.png");
    expect(bubbles.isLightboxOpen()).toBe(true);
  });

  it("gives the thumbnail its enlarge tip", () => {
    const row = bubbles.messageAttachmentRow([image("p.png", "data:1")]);
    expect(setTip).toHaveBeenCalledWith(row.querySelector("img"), "attach.enlarge");
  });
});

describe("lightbox", () => {
  it("is closed until something is opened, and closed again on close", () => {
    expect(bubbles.isLightboxOpen()).toBe(false);
    bubbles.openImageLightbox("data:1", "p.png");
    expect(bubbles.isLightboxOpen()).toBe(true);
    bubbles.closeImageLightbox();
    expect(bubbles.isLightboxOpen()).toBe(false);
  });

  it("reuses ONE overlay: the second image replaces the first", () => {
    bubbles.openImageLightbox("data:1", "a.png");
    bubbles.openImageLightbox("data:2", "b.png");
    const overlays = document.querySelectorAll(".img-lightbox");
    expect(overlays.length).toBe(1);
    expect((overlays[0].querySelector("img") as HTMLImageElement).alt).toBe("b.png");
  });

  it("closes on a click anywhere on the overlay", () => {
    bubbles.openImageLightbox("data:1", "a.png");
    (document.querySelector(".img-lightbox") as HTMLDivElement).click();
    expect(bubbles.isLightboxOpen()).toBe(false);
  });

  it("survives a close before anything was ever opened", () => {
    expect(() => bubbles.closeImageLightbox()).not.toThrow();
    expect(document.querySelector(".img-lightbox")).toBeNull();
  });
});
