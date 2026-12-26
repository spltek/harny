import { describe, expect, it, vi } from "vitest";
import type { AttachmentContext } from "./attachment-service";
import type { LoadedSkill } from "../core/skills/types";
import type { SessionRuntime } from "./session-registry";
import { preparePrompt, rejectMissingModel, type SendPromptDeps } from "./send-prompt";

/** A runtime that only records what lands in the history: the rest is the engine's business. */
function runtime() {
  const added: { role: string; content: string }[] = [];
  const rt = {
    sessionId: "s1",
    history: {
      add: (m: { role: string; content: string }) => {
        added.push({ role: m.role, content: m.content });
      },
    },
  } as unknown as SessionRuntime;
  return { rt, added };
}

const skill = (over: Partial<LoadedSkill> = {}): LoadedSkill =>
  ({
    name: "review",
    description: "Reviews a change",
    body: "BODY",
    dir: "/skills/review",
    path: "/skills/review/SKILL.md",
    ...over,
  }) as LoadedSkill;

const ctx = (over: Partial<AttachmentContext> = {}): AttachmentContext => ({
  text: "CTX",
  images: [],
  parts: [],
  ...over,
});

function deps(over: Partial<SendPromptDeps> = {}) {
  const posted: unknown[] = [];
  const local: SessionRuntime[] = [];
  const built: unknown[] = [];
  const registry = { list: () => [skill()], get: (n: string) => (n === "review" ? skill() : undefined) };
  const d: SendPromptDeps = {
    attachments: {
      buildContext: async (attached) => {
        built.push(attached);
        return ctx();
      },
    },
    skills: registry,
    post: (m) => posted.push(m),
    onLocalCommand: (rt) => local.push(rt),
    ...over,
  };
  return { d, posted, local, built };
}

describe("preparePrompt", () => {
  it("passes a plain prompt through untouched", async () => {
    const { rt } = runtime();
    const { d, local } = deps();
    const out = await preparePrompt(rt, { text: "hello" }, d);
    expect(out).toEqual({
      text: "hello",
      images: undefined,
      attachments: undefined,
      displayText: undefined,
      attachmentParts: undefined,
    });
    expect(local).toHaveLength(0);
  });

  it("reads a missing text as an empty prompt", async () => {
    const { rt } = runtime();
    const { d } = deps();
    const out = await preparePrompt(rt, {}, d);
    expect(out?.text).toBe("");
  });

  it("inlines the attachment context in front of the typed text", async () => {
    const { rt } = runtime();
    const { d, built } = deps();
    const attached = [{ name: "a.txt", path: "/a.txt", size: 3, isImage: false }];
    const out = await preparePrompt(rt, { text: "look", attachments: attached }, d);
    expect(built[0]).toEqual(attached);
    expect(out?.text).toBe("CTX\n\nlook");
  });

  it("shows the typed text in the bubble, not the inlined contents", async () => {
    const { rt } = runtime();
    const { d } = deps();
    const out = await preparePrompt(
      rt,
      { text: "look", attachments: [{ name: "a.txt", path: "/a.txt", size: 3, isImage: false }] },
      d,
    );
    expect(out?.displayText).toBe("look");
    expect(out?.attachments).toEqual([{ name: "a.txt", path: "/a.txt", size: 3, isImage: false }]);
  });

  it("keeps the attachment's parts", async () => {
    const { rt } = runtime();
    const parts = [{ type: "text", text: "CTX" }] as never;
    const { d } = deps({
      attachments: { buildContext: async () => ctx({ parts }) },
    });
    const out = await preparePrompt(
      rt,
      { text: "look", attachments: [{ name: "a.txt", path: "/a.txt", size: 3, isImage: false }] },
      d,
    );
    expect(out?.attachmentParts).toBe(parts);
  });

  it("carries the images only when there are any", async () => {
    const { rt } = runtime();
    const attached = [{ name: "a.png", path: "/a.png", size: 3, isImage: true }];
    const withImages = deps({
      attachments: { buildContext: async () => ctx({ images: ["data:image/png;base64,AA"] }) },
    });
    expect((await preparePrompt(rt, { text: "", attachments: attached }, withImages.d))?.images).toEqual([
      "data:image/png;base64,AA",
    ]);
    const without = deps({ attachments: { buildContext: async () => ctx({ images: [] }) } });
    expect((await preparePrompt(rt, { text: "", attachments: attached }, without.d))?.images).toBeUndefined();
  });

  it("answers /skills in the transcript and sends nothing", async () => {
    const { rt, added } = runtime();
    const { d, local } = deps();
    const out = await preparePrompt(rt, { text: "/skills" }, d);
    expect(out).toBeUndefined();
    expect(added[0]).toMatchObject({ role: "user", content: "/skills" });
    expect(added[1].content).toContain("review");
    expect(added[1]).toMatchObject({ role: "assistant" });
    expect(local).toEqual([rt]);
  });

  it("answers an unknown skill with the list of the installed ones", async () => {
    const { rt, added } = runtime();
    const { d, local } = deps();
    const out = await preparePrompt(rt, { text: "/skill nope do it" }, d);
    expect(out).toBeUndefined();
    expect(added[1].content).toContain("Unknown skill `nope`");
    expect(local).toHaveLength(1);
  });

  it("answers the catalog when no registry is wired at all", async () => {
    const { rt, added } = runtime();
    const { d, local } = deps({ skills: undefined });
    const out = await preparePrompt(rt, { text: "/skill review do it" }, d);
    expect(out).toBeUndefined();
    expect(added[1].content).toBe("❌ Unknown skill `review`. Installed: (none).");
    expect(local).toHaveLength(1);
  });

  it("lists the empty catalog when no registry is wired at all", async () => {
    const { rt, added } = runtime();
    const { d } = deps({ skills: undefined });
    const out = await preparePrompt(rt, { text: "/skills" }, d);
    expect(out).toBeUndefined();
    expect(added[1].content).toBe(
      "🧩 **Skills**\nNo skills installed. Install one with `npx skills add <repo> --skill <name> -a universal`.",
    );
  });

  it("lists even when the registry would hand out a skill for any name", async () => {
    const { rt, added } = runtime();
    const always = { list: () => [skill()], get: () => skill() };
    const { d } = deps({ skills: always });
    const out = await preparePrompt(rt, { text: "/skills" }, d);
    expect(out).toBeUndefined();
    expect(added[1].content).toContain("🧩 **Skills**");
  });

  it("records the command as typed, trimmed, in the history", async () => {
    const { rt, added } = runtime();
    const { d } = deps();
    await preparePrompt(rt, { text: "  /skills  " }, d);
    expect(added[0].content).toBe("/skills");
  });

  it("shows the command trimmed in the bubble of an applied skill", async () => {
    const { rt } = runtime();
    const { d } = deps();
    const out = await preparePrompt(rt, { text: "  /skill review   do it  " }, d);
    expect(out?.displayText).toBe("/skill review   do it");
  });

  it("injects a known skill as the leading task", async () => {
    const { rt, added } = runtime();
    const { d, local } = deps();
    const out = await preparePrompt(rt, { text: "/skill review check this" }, d);
    expect(local).toHaveLength(0);
    expect(added).toHaveLength(0);
    expect(out?.text).toContain('<skill name="review"');
    expect(out?.text.endsWith("check this")).toBe(true);
    expect(out?.displayText).toBe("/skill review check this");
  });

  it("keeps the attachment context BELOW the injection", async () => {
    const { rt } = runtime();
    const { d } = deps();
    const out = await preparePrompt(
      rt,
      { text: "/skill review check this", attachments: [{ name: "a.txt", path: "/a.txt", size: 3, isImage: false }] },
      d,
    );
    const text = out?.text ?? "";
    expect(text.indexOf("<skill")).toBeGreaterThan(-1);
    expect(text.indexOf("CTX")).toBeGreaterThan(text.indexOf("</skill>"));
    expect(text.endsWith("check this")).toBe(true);
  });
});

describe("rejectMissingModel", () => {
  it("keeps what the user typed and the error in the history, and posts the error", () => {
    const { rt, added } = runtime();
    const { d, posted } = deps();
    rejectMissingModel(rt, { text: "do it" }, d);
    expect(added[0]).toMatchObject({ role: "user", content: "do it" });
    expect(added[1]).toMatchObject({ role: "assistant" });
    expect(added[1].content).toContain("Select a model");
    expect(posted[0]).toEqual({
      type: "error",
      error: "Select a model for this session first (dropdown in the header).",
      sessionId: "s1",
    });
  });

  it("names the attachments when the user typed nothing", () => {
    const { rt, added } = runtime();
    const { d } = deps();
    rejectMissingModel(
      rt,
      {
        text: "   ",
        attachments: [
          { name: "a.txt", path: "/a.txt", size: 3, isImage: false },
          { name: "b.txt", path: "/b.txt", size: 3, isImage: false },
        ],
      },
      d,
    );
    expect(added[0].content).toBe("📎 a.txt, b.txt");
  });

  it("handles an intent with no text and no attachments", () => {
    const { rt, added } = runtime();
    const { d } = deps();
    rejectMissingModel(rt, {}, d);
    expect(added[0].content).toBe("📎 ");
  });

  it("posts nothing when the view is closed but still records the turn", () => {
    const { rt, added } = runtime();
    const post = vi.fn();
    rejectMissingModel(rt, { text: "x" }, { post });
    expect(post).toHaveBeenCalledTimes(1);
    expect(added).toHaveLength(2);
  });
});
