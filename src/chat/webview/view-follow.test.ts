// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from "vitest";
import { vi } from "vitest";
import { posted, loadView, hostMessage, nextFrame, setupFixture } from "../../../tests/helpers/view-harness.test-utils";

// ONE fixture for the whole panel: every test starts from the same clean DOM, empty outbox and
// fresh module (see setupFixture in the harness).
beforeEach(() => {
  setupFixture();
});

describe("view webview client — the focus prompt, the chips and the follow at the end", () => {
  it("returns focus to the prompt when the agent finishes (done)", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).not.toBe(input);

    hostMessage({ type: "done" });

    expect(document.activeElement).toBe(input);
  });

  it("also returns focus after an in-run error", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    (document.activeElement as HTMLElement | null)?.blur();

    hostMessage({ type: "error", error: "boom" });

    expect(document.activeElement).toBe(input);
  });

  it("returns focus to the prompt after a Stop (interrupted)", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    (document.activeElement as HTMLElement | null)?.blur();

    hostMessage({ type: "interrupted" });

    expect(document.activeElement).toBe(input);
  });

  it("focuses the prompt when opening/switching a session (switchView)", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).not.toBe(input);

    hostMessage({
      type: "switchView",
      activeId: "b",
      openIds: ["a", "b"],
      sessions: [],
      messages: [],
      config: {},
      workingIds: [],
    });

    expect(document.activeElement).toBe(input);
  });

  it("focuses the prompt on initial load when a session is active", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    expect(document.activeElement).toBe(input);
  });

  it("returns focus to the prompt after mode / parallel / model / attach flows", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    const blur = () => (document.activeElement as HTMLElement | null)?.blur();

    // Analyze/Build change
    blur();
    (document.querySelector('.mode-item[data-mode="agent"]') as HTMLElement).click();
    expect(document.activeElement).toBe(input);

    // Parallel toggle
    blur();
    (document.getElementById("parallel-btn") as HTMLButtonElement).click();
    expect(document.activeElement).toBe(input);

    // Model selection (modal): picking a model returns focus to the prompt.
    blur();
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "m1",
        hasKey: true,
        models: ["m1"],
        providerModels: [{ provider: "openai", model: "m1" }],
      },
    });
    (document.getElementById("model-btn") as HTMLButtonElement).click();
    (document.querySelector("#model-list .mm-model") as HTMLButtonElement).click();
    expect(document.activeElement).toBe(input);

    // Attach flow finished (picker closed / cancelled)
    blur();
    hostMessage({ type: "attachments", files: [] });
    expect(document.activeElement).toBe(input);
  });

  it("Esc closes the model modal and returns focus to the prompt", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    const modal = document.getElementById("model-modal") as HTMLElement;
    (document.activeElement as HTMLElement | null)?.blur();
    (document.getElementById("model-btn") as HTMLButtonElement).click();
    expect(modal.classList.contains("hidden")).toBe(false);

    document
      .getElementById("model-search")!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(modal.classList.contains("hidden")).toBe(true);
    expect(document.activeElement).toBe(input);
  });

  it("the ✕ closes the model modal", async () => {
    await loadView();
    const modal = document.getElementById("model-modal") as HTMLElement;
    (document.getElementById("model-btn") as HTMLButtonElement).click();
    expect(modal.classList.contains("hidden")).toBe(false);
    (document.getElementById("model-close") as HTMLButtonElement).click();
    expect(modal.classList.contains("hidden")).toBe(true);
  });

  it("closing the mode menu (Esc / outside click) returns focus to the prompt", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    const btn = document.getElementById("mode-btn") as HTMLButtonElement;
    const menu = document.getElementById("mode-menu") as HTMLElement;

    (document.activeElement as HTMLElement | null)?.blur();
    btn.click();
    expect(menu.classList.contains("hidden")).toBe(false);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(menu.classList.contains("hidden")).toBe(true);
    expect(document.activeElement).toBe(input);

    (document.activeElement as HTMLElement | null)?.blur();
    btn.click();
    document.body.click();
    expect(menu.classList.contains("hidden")).toBe(true);
    expect(document.activeElement).toBe(input);
  });

  it("attachment chips under the prompt show the SMALL per-type icon", async () => {
    await loadView();
    hostMessage({ type: "attachments", files: [{ name: "a.pdf", path: "/a.pdf", size: 10, isImage: false }] });
    const chip = document.querySelector(".attach-chip") as HTMLElement;
    expect(chip.querySelector(".attach-icon svg")).toBeTruthy();
    expect(chip.querySelector(".attach-name")?.textContent).toBe("a.pdf");
  });

  it("two picked files with the SAME path are one chip", async () => {
    // The host may repeat a file in one answer; the de-duplication has to hold INSIDE the
    // batch too, not only against the chips already shown.
    await loadView();
    hostMessage({
      type: "attachments",
      files: [
        { name: "a.txt", path: "/d/a.txt", size: 3 },
        { name: "a.txt", path: "/d/a.txt", size: 3 },
      ],
    });
    expect(document.querySelectorAll(".attach-chip")).toHaveLength(1); // chips mirror the list sent
  });

  it("the picker's response puts the caret back in the prompt", async () => {
    // The host answers `pickFiles` with `attachments`: the user has just chosen the files and
    // expects to keep typing, not to click the box again.
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.blur();
    expect(document.activeElement).not.toBe(input);
    hostMessage({ type: "attachments", files: [{ name: "a.txt", path: "/a.txt", size: 3 }] });
    expect(document.activeElement).toBe(input);
  });

  it("removing an attachment returns focus to the prompt", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    hostMessage({ type: "attachments", files: [{ name: "a.txt", path: "/a.txt", size: 3 }] });
    const remove = document.querySelector(".attach-remove") as HTMLButtonElement;
    expect(remove).toBeTruthy();
    (document.activeElement as HTMLElement | null)?.blur();
    remove.click();
    expect(document.activeElement).toBe(input);
  });

  it("attached images render large (half the chat), stacked, with a resize handle", async () => {
    await loadView();
    hostMessage({
      type: "refresh",
      messages: [
        {
          role: "user",
          content: "look",
          timestamp: 1,
          attachments: [
            { name: "a.png", size: 1, dataUri: "data:image/png;base64,AAAA" },
            { name: "b.png", size: 1, dataUri: "data:image/png;base64,BBBB" },
          ],
        },
      ],
    });
    const boxes = document.querySelectorAll(".msg-attach-img");
    expect(boxes.length).toBe(2);
    expect((boxes[0] as HTMLElement).querySelector("img")).toBeTruthy();
    // Sized in px (half the chat) so it can be resized; the container stacks them.
    expect((boxes[0] as HTMLElement).style.width).toMatch(/^\d+px$/);
    expect(document.querySelector(".msg-attachments") as HTMLElement).toBeTruthy();
  });

  it("the LIVE user bubble also gets the ✂ cut key (not only after a refresh)", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: { provider: "openai", model: "gpt-4o", hasKey: true, contextWindow: 128000 },
    });
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "hi";
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    const bubble = document.querySelector(".msg.user") as HTMLElement;
    expect(bubble).toBeTruthy();
    expect(bubble.querySelector(".truncate-at")).toBeTruthy();
  });

  it("attached images PERSIST across a refresh (rendered from the message images)", async () => {
    await loadView();
    hostMessage({
      type: "refresh",
      messages: [
        {
          role: "user",
          content: "look",
          timestamp: 1,
          attachments: [{ name: "a.png", path: "", size: 1, isImage: true }],
          images: ["data:image/png;base64,AAAA"],
        },
      ],
    });
    const boxes = document.querySelectorAll(".msg-attach-img");
    expect(boxes.length).toBe(1);
    expect((boxes[0] as HTMLElement).querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,AAAA");
    // The image attachment is NOT also rendered as a file card.
    expect(document.querySelectorAll(".msg-attach-file").length).toBe(0);
    // The ✂ cut tab must be present on the user bubble.
    expect(document.querySelector(".msg.user .truncate-at")).toBeTruthy();
  });

  it("synthetic compacted messages keep their ✂ cut / ⎇ branch key", async () => {
    await loadView();
    hostMessage({
      type: "refresh",
      messages: [
        { role: "user", content: "Summary of past interactions", timestamp: 1, synthetic: true },
        { role: "assistant", content: "## Goal\nDid X", timestamp: 2, synthetic: true },
      ],
    });
    const userBubble = document.querySelector(".msg.user") as HTMLElement;
    expect(userBubble.textContent).toContain("Summary of past interactions");
    // A recognizable icon precedes the synthetic marker.
    expect(userBubble.querySelector(".synthetic-icon")).toBeTruthy();
    // The bubbles behave like normal ones: ✂ cut and ⎇ branch are present.
    expect(userBubble.querySelector(".truncate-at")).toBeTruthy();
    const assistantBubble = document.querySelector(".msg.assistant") as HTMLElement;
    expect(assistantBubble.querySelector(".branch-at")).toBeTruthy();
  });

  it("Esc closes the slash menu without posting abort", async () => {
    await loadView();
    hostMessage({
      type: "config",
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        contextWindow: 128000,
        skills: [{ name: "pptx", description: "d" }],
      },
    });
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "/";
    input.dispatchEvent(new Event("input"));
    const menu = document.getElementById("slash-menu") as HTMLElement;
    expect(menu.classList.contains("hidden")).toBe(false);
    posted.length = 0;
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(menu.classList.contains("hidden")).toBe(true);
    expect(posted.some((m) => (m as { type?: string }).type === "abort")).toBe(false);
  });

  it("returns focus to the prompt after a transcript refresh (e.g. a cut)", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).not.toBe(input);

    hostMessage({ type: "refresh", messages: [{ role: "user", content: "hi", timestamp: 1 }] });

    expect(document.activeElement).toBe(input);
  });

  it("creates a NEW blue bubble per emission segment, in chronological order (never moves)", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "go";
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    const order = () => [...document.querySelectorAll("#messages > *")].map((el) => el.className);

    hostMessage({ type: "thinkingDelta", content: "think" });
    hostMessage({ type: "textDelta", content: "answer one" }); // segment after thinking
    hostMessage({ type: "textDelta", content: " more" }); // contiguous → SAME bubble
    hostMessage({ type: "toolCall", id: "c1", name: "Edit", arguments: {} }); // closes the segment
    hostMessage({ type: "textDelta", content: "answer two" }); // NEW bubble after tools

    // let the throttled (trailing) render of the second segment fire
    await vi.waitFor(
      () => {
        const a = [...document.querySelectorAll("#messages .msg.assistant")];
        expect(a.length).toBe(2);
        expect(a[1].textContent).toContain("answer two");
      },
      { timeout: 2000 },
    );

    const assistants = [...document.querySelectorAll("#messages .msg.assistant")];
    expect(assistants[0].textContent).toContain("answer one more");

    // Pure chronology: thought, answer1, tool, answer2 — nothing moved.
    const cls = order();
    expect(cls[cls.length - 1].includes("msg assistant")).toBe(true);
    const toolIdx = cls.findIndex((c) => c.includes("msg tool"));
    expect(toolIdx).toBeGreaterThan(cls.findIndex((c) => c.includes("thinking")));
    expect(toolIdx).toBeGreaterThan(cls.findIndex((c) => c.includes("msg assistant")));
  });

  it("pins the transcript to the bottom with auto-scroll when switching sessions", async () => {
    await loadView();
    const msgs = document.getElementById("messages") as HTMLElement;
    Object.defineProperty(msgs, "scrollHeight", { configurable: true, value: 500 });
    Object.defineProperty(msgs, "scrollTop", { configurable: true, value: 10, writable: true });
    (document.getElementById("autoscroll") as HTMLButtonElement).click(); // the reader parks: no gesture is read any more
    const initTop = msgs.scrollTop;
    expect(initTop).toBeLessThan(500); // simulated scroll-up state

    hostMessage({
      type: "switchView",
      sessions: [{ id: "a", name: "A", createdAt: 1, updatedAt: 2, messageCount: 1 }],
      openIds: ["a"],
      activeId: "a",
      messages: [{ role: "user", content: "go", timestamp: 1 }],
      config: {
        provider: "openai",
        model: "gpt-4o",
        hasKey: true,
        models: [],
        providerModels: [],
        contextWindow: 128000,
      },
      streaming: false,
    });
    nextFrame(); // the rebuilt bubbles report their size: the end is taken
    // The selected session starts pinned at the bottom.
    expect(msgs.scrollTop).toBe(500);
    // A subsequent delta stays at the bottom (auto-scroll was re-enabled).
    hostMessage({ type: "thinkingDelta", content: "thinking" });
    nextFrame();
    expect(msgs.scrollTop).toBe(500);
  });

  it("opens a session at its END, even if you left it halfway down", async () => {
    await loadView(); // activeId "a"
    const msgs = document.getElementById("messages") as HTMLElement;
    Object.defineProperty(msgs, "scrollHeight", { configurable: true, value: 900 });
    Object.defineProperty(msgs, "clientHeight", { configurable: true, value: 300 });
    Object.defineProperty(msgs, "scrollTop", { configurable: true, writable: true, value: 120 });
    (document.getElementById("autoscroll") as HTMLButtonElement).click(); // the reader parks here

    const A = { id: "a", name: "A", createdAt: 1, updatedAt: 2, messageCount: 1 };
    const B = { id: "b", name: "B", createdAt: 1, updatedAt: 2, messageCount: 1 };
    const go = (id: string, seq: number) =>
      hostMessage({
        type: "switchView",
        switchSeq: seq,
        sessions: [A, B],
        openIds: ["a", "b"],
        activeId: id,
        messages: [{ role: "user", content: "go", timestamp: 1 }],
        config: {},
        workingIds: [],
        streaming: false,
      });

    go("b", 1); // leave A…
    nextFrame();
    expect(msgs.scrollTop).toBe(600); // B opens at its end (900 - 300)
    go("a", 2); // …and come back
    nextFrame();

    // The END, not the offset A was left at: a saved offset describes a transcript that may have
    // grown since (a run went on, a compaction rewrote the head), so it would drop the reader into
    // the middle of a history they have never seen. The last message is the place that always means
    // the same thing, and parking is a position to defend INSIDE a session, not across an open.
    expect(msgs.scrollTop).toBe(600);
  });

  it("opens a session that is WORKING at its end too — and keeps following from there", async () => {
    await loadView(); // activeId "a"
    const auto = () => document.getElementById("autoscroll") as HTMLButtonElement;
    const msgs = document.getElementById("messages") as HTMLElement;
    let height = 900; // the live turn grows: the getter is what makes the second half mean something
    Object.defineProperty(msgs, "scrollHeight", { configurable: true, get: () => height });
    Object.defineProperty(msgs, "clientHeight", { configurable: true, value: 300 });
    Object.defineProperty(msgs, "scrollTop", { configurable: true, writable: true, value: 120 });
    auto().click(); // the reader parks HERE, in a session that goes on working without them

    const A = { id: "a", name: "A", createdAt: 1, updatedAt: 2, messageCount: 1 };
    const B = { id: "b", name: "B", createdAt: 1, updatedAt: 2, messageCount: 1 };
    const go = (id: string, seq: number) =>
      hostMessage({
        type: "switchView",
        switchSeq: seq,
        sessions: [A, B],
        openIds: ["a", "b"],
        activeId: id,
        messages: [{ role: "user", content: "go", timestamp: 1 }],
        config: {},
        workingIds: ["a"],
        streaming: true,
      });

    go("b", 1); // away while A keeps working…
    nextFrame();
    go("a", 2); // …and back
    nextFrame();

    // The park does NOT come with it — and this is the case that used to be worst: the old rule put
    // the reader back on the saved pixel AND forced the Follow off, so it restored a position that
    // had stopped being the end under a run that was writing BELOW it. The answer grew off-screen
    // and nothing said so. Opening is opening, working or not.
    expect(msgs.scrollTop).toBe(600);
    expect(auto().getAttribute("aria-pressed")).toBe("true"); // …and the Follow came back with it

    // The end is then RE-TAKEN as the turn grows, not merely reached once: the net pins on geometry,
    // and the guard inside it asks the switch — which is lit.
    height = 1200;
    hostMessage({ type: "thinkingDelta", content: "more thinking" });
    nextFrame();
    expect(msgs.scrollTop).toBe(900);
    expect(auto().getAttribute("aria-pressed")).toBe("true");
  });

  it("keeps following the stream when the session was PINNED when you left it", async () => {
    await loadView();
    const msgs = document.getElementById("messages") as HTMLElement;
    Object.defineProperty(msgs, "scrollHeight", { configurable: true, value: 900 });
    Object.defineProperty(msgs, "clientHeight", { configurable: true, value: 300 });
    Object.defineProperty(msgs, "scrollTop", { configurable: true, writable: true, value: 900 });
    msgs.dispatchEvent(new Event("scroll")); // at the bottom → following ON

    const A = { id: "a", name: "A", createdAt: 1, updatedAt: 2, messageCount: 1 };
    const B = { id: "b", name: "B", createdAt: 1, updatedAt: 2, messageCount: 1 };
    const go = (id: string, seq: number) =>
      hostMessage({
        type: "switchView",
        switchSeq: seq,
        sessions: [A, B],
        openIds: ["a", "b"],
        activeId: id,
        messages: [{ role: "user", content: "go", timestamp: 1 }],
        config: {},
        workingIds: [],
        streaming: true,
      });

    go("b", 1);
    go("a", 2);
    nextFrame();
    expect(msgs.scrollTop).toBe(600); // still pinned: the live turn keeps growing
  });

  it("a position is not an intent: a SWITCH lands on the end and leaves the Follow alone", async () => {
    await loadView(); // activeId "a"
    const auto = () => document.getElementById("autoscroll") as HTMLButtonElement;
    const msgs = document.getElementById("messages") as HTMLElement;
    Object.defineProperty(msgs, "scrollHeight", { configurable: true, value: 900 });
    Object.defineProperty(msgs, "clientHeight", { configurable: true, value: 300 });
    Object.defineProperty(msgs, "scrollTop", { configurable: true, writable: true, value: 120 });

    const A = { id: "a", name: "A", createdAt: 1, updatedAt: 2, messageCount: 1 };
    const B = { id: "b", name: "B", createdAt: 1, updatedAt: 2, messageCount: 1 };
    const go = (id: string, seq: number) =>
      hostMessage({
        type: "switchView",
        switchSeq: seq,
        sessions: [A, B],
        openIds: ["a", "b"],
        activeId: id,
        messages: [{ role: "user", content: "go", timestamp: 1 }],
        config: {},
        workingIds: [],
        streaming: false,
      });

    auto().click(); // the reader parks: no gesture is read any more
    msgs.dispatchEvent(new Event("scroll"));
    expect(auto().getAttribute("aria-pressed")).toBe("false");

    // Thirty pixels of transcript near the end, then a tab round trip: the box comes back ON the end
    // because that is what opening a session means — but the switch STAYS off, because nothing is
    // working here and a position is not an intent. The old rule armed the Follow from exactly here,
    // which is the reported "it came back on by itself while I was reading".
    msgs.scrollTop = 570;
    go("b", 1);
    nextFrame();
    go("a", 2);
    nextFrame();
    expect(msgs.scrollTop).toBe(600);
    msgs.dispatchEvent(new Event("scroll")); // the delivery of the opening paint
    expect(auto().getAttribute("aria-pressed")).toBe("false");
    expect(msgs.scrollTop).toBe(600); // and nothing drags it back off the end either

    // Mid-transcript is no different: every open lands on the end, and the pill stays dark.
    msgs.scrollTop = 300;
    go("b", 3);
    nextFrame();
    go("a", 4);
    nextFrame();
    expect(msgs.scrollTop).toBe(600);
    msgs.dispatchEvent(new Event("scroll"));
    expect(msgs.scrollTop).toBe(600);
    expect(auto().getAttribute("aria-pressed")).toBe("false");
  });

  // ── The box you did NOT bring with you ──
  // Reported defect: switching tabs between two sessions that are both STOPPED, the box came up at
  // the pixel the session you left was parked at — mid-chat, with the last message below the fold —
  // and going back and forth made it look as though the two shared a scrollbar.
  //
  // They do: `#messages` is ONE element for every session, and the offset in it survives a
  // wipe-and-re-render, because the wipe and the rebuild are the same task. The panel's answer was
  // the opening allowance (`paintPin`) plus the geometry net — and off the clock that is the ONLY
  // way back: `pinToBottom` refuses a stopped session by design, and the Follow pill is DISABLED
  // there. So every way that allowance can be spent before it is used, or used before the
  // transcript has finished painting, is a session that opens wherever the last one happened to be.
});
