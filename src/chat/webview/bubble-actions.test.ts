// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { createBubbleActions } from "./bubble-actions";

function setup(ok = true) {
  const copied: string[] = [];
  const posted: unknown[] = [];
  const actions = createBubbleActions({
    clipboard: {
      copyBubbleText: (text: string) => {
        copied.push(text);
        return Promise.resolve(ok);
      },
    },
    post: (message) => posted.push(message),
  });
  return { actions, copied, posted };
}

const bubble = (): HTMLElement => {
  const el = document.createElement("div");
  el.className = "msg";
  document.body.appendChild(el);
  return el;
};

afterEach(() => {
  document.body.innerHTML = "";
  vi.useRealTimers();
});

describe("the bubble action pill", () => {
  it("puts a copy key and the bubble's own action key in ONE pill, with a hairline between", () => {
    const { actions } = setup();
    const el = bubble();
    actions.attach(el, 3, "**ciao**", "branch");
    const pill = el.querySelector(".msg-actions") as HTMLElement;
    expect(pill).not.toBeNull();
    expect(pill.children.length).toBe(3);
    expect(pill.children[0].className).toBe("msg-copy");
    expect(pill.children[1].className).toBe("msg-actions-sep");
    expect(pill.children[2].className).toBe("branch-at");
  });

  it("a cut pill wears the truncate key with its own tip and glyph", () => {
    const { actions } = setup();
    const el = bubble();
    actions.attach(el, 0, "ciao", "cut");
    const key = el.querySelector(".truncate-at") as HTMLButtonElement;
    expect(key).not.toBeNull();
    expect(el.querySelector(".branch-at")).toBeNull();
    expect(key.getAttribute("data-tip")).toBe("message.cut");
  });

  it("branch asks the HOST to branch at its index, and stops the click there", () => {
    const { actions, posted } = setup();
    const el = bubble();
    let reached = 0;
    el.addEventListener("click", () => (reached += 1));
    actions.attach(el, 7, "ciao", "branch");
    (el.querySelector(".branch-at") as HTMLButtonElement).click();
    expect(posted).toEqual([{ type: "branchAt", index: 7 }]);
    expect(reached).toBe(0);
  });

  it("cut asks the HOST to cut at its index", () => {
    const { actions, posted } = setup();
    const el = bubble();
    actions.attach(el, 2, "ciao", "cut");
    (el.querySelector(".truncate-at") as HTMLButtonElement).click();
    expect(posted).toEqual([{ type: "truncateAt", index: 2 }]);
  });

  it("the copy key copies the SOURCE text the caller captured, not what the DOM shows", () => {
    const { actions, copied } = setup();
    const el = bubble();
    actions.attach(el, 1, "**ciao** mondo", "branch");
    (el.querySelector(".msg-copy") as HTMLButtonElement).click();
    expect(copied).toEqual(["**ciao** mondo"]);
  });

  it("the copy key answers with a tick in the SAME slot, then goes back after COPIED_MS", async () => {
    vi.useFakeTimers();
    const { actions } = setup();
    const el = bubble();
    actions.attach(el, 0, "ciao", "branch");
    const key = el.querySelector(".msg-copy") as HTMLButtonElement;
    const before = key.innerHTML;
    expect(key.getAttribute("data-tip")).toBe("message.copy");

    key.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(key.innerHTML).not.toBe(before);
    expect(key.getAttribute("data-tip")).toBe("message.copied");

    await vi.advanceTimersByTimeAsync(1199);
    expect(key.getAttribute("data-tip")).toBe("message.copied");
    await vi.advanceTimersByTimeAsync(1);
    expect(key.innerHTML).toBe(before);
    expect(key.getAttribute("data-tip")).toBe("message.copy");
  });

  it("a second click inside the tick starts the countdown again, it does not stack", async () => {
    vi.useFakeTimers();
    const { actions } = setup();
    const el = bubble();
    actions.attach(el, 0, "ciao", "branch");
    const key = el.querySelector(".msg-copy") as HTMLButtonElement;
    key.click();
    await vi.advanceTimersByTimeAsync(0);
    // half-way through the first tick the user asks again
    await vi.advanceTimersByTimeAsync(800);
    key.click();
    await vi.advanceTimersByTimeAsync(0);
    // …and the FIRST timer does not put the copy key back under the new tick
    await vi.advanceTimersByTimeAsync(500);
    expect(key.getAttribute("data-tip")).toBe("message.copied");
    await vi.advanceTimersByTimeAsync(700);
    expect(key.getAttribute("data-tip")).toBe("message.copy");
  });

  it("the two action keys wear DIFFERENT glyphs (branch and scissors)", () => {
    const { actions } = setup();
    const branched = bubble();
    const cut = bubble();
    actions.attach(branched, 0, "a", "branch");
    actions.attach(cut, 0, "b", "cut");
    const a = (branched.querySelector(".branch-at") as HTMLButtonElement).innerHTML;
    const b = (cut.querySelector(".truncate-at") as HTMLButtonElement).innerHTML;
    expect(a).not.toBe("");
    expect(b).not.toBe("");
    expect(a).not.toBe(b);
  });

  it("a copy that did NOT land says nothing: no tick, no tip change", async () => {
    vi.useFakeTimers();
    const { actions } = setup(false);
    const el = bubble();
    actions.attach(el, 0, "ciao", "branch");
    const key = el.querySelector(".msg-copy") as HTMLButtonElement;
    const before = key.innerHTML;
    key.click();
    await vi.advanceTimersByTimeAsync(5000);
    expect(key.innerHTML).toBe(before);
    expect(key.getAttribute("data-tip")).toBe("message.copy");
  });
});
