// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from "vitest";
import { createLiveTurn, type LiveTurnDeps } from "./live-turn";
import { escapeHtml, toolLabel } from "./bubble-chrome";

/**
 * THE LIVE TURN on its own: the segment the panel paints while a run streams — the answer bubble,
 * the reasoning block (before, during and after the answer), the Working bar, the "Compacting…"
 * placeholder, and the bookkeeping the host's messages drive (history index, pending set,
 * optimistic bubble, abort/terminal flags).
 *
 * Every rule here exists because of a defect the transcript showed (a stray "." opening a
 * reasoning section, reasoning mid-answer cutting the sentence in two, an empty blue bubble left
 * behind, a run end one chunk short): each one has a test that fails when the rule is undone.
 */

interface FakeThinking {
  el: HTMLDivElement;
  body: HTMLDivElement;
}

/** Minimal stand-in for the panel's `addThinking`: a pulsing block with a `.thinking-body`, hung
 *  in the transcript (before `beforeEl` when the "Thought during this answer" case asks for it). */
function addThinkingFake(messages: HTMLElement, text: string, beforeEl?: Element | null, opts?: unknown): FakeThinking {
  void text;
  void opts;
  const el = document.createElement("div");
  el.className = "msg thinking streaming";
  const body = document.createElement("div");
  body.className = "thinking-body";
  el.appendChild(body);
  if (beforeEl) messages.insertBefore(el, beforeEl);
  else messages.appendChild(el);
  return { el, body };
}

/** A selection living inside `node`: a paint aimed at it is DEFERRED, not lost (see
 *  `stream-md`). Collapse it and fire `selectionchange` to let the held paint land. */
function selectInside(node: Node): { collapsed: boolean } {
  const range = document.createRange();
  range.selectNodeContents(node);
  const sel = {
    collapsed: false,
    get isCollapsed() {
      return sel.collapsed;
    },
    get rangeCount() {
      return sel.collapsed ? 0 : 1;
    },
    getRangeAt: () => range,
    removeAllRanges: vi.fn(() => {
      sel.collapsed = true;
    }),
  };
  vi.spyOn(window, "getSelection").mockReturnValue(sel as unknown as Selection);
  return sel;
}

function harness() {
  document.body.innerHTML = "";
  const messages = document.createElement("div");
  const workingBar = document.createElement("div");
  workingBar.className = "working hidden";
  document.body.append(messages, workingBar);

  const calls = {
    addThinking: [] as { text: string; before: Element | null; opts: Record<string, string> | null }[],
    focus: [] as HTMLElement[],
    clearTools: 0,
    render: [] as string[],
  };

  const deps: LiveTurnDeps = {
    messages,
    workingBar,
    render: (t) => {
      calls.render.push(t);
      return `<p>${t}</p>`;
    },
    addThinking: (text, beforeEl, opts) => {
      calls.addThinking.push({ text, before: beforeEl ?? null, opts: (opts as Record<string, string>) ?? null });
      return addThinkingFake(messages, text, beforeEl, opts).el;
    },
    focus: (el) => {
      calls.focus.push(el);
    },
    clearTools: () => {
      calls.clearTools++;
    },
  };

  const turn = createLiveTurn(deps);
  return { turn, messages, workingBar, calls };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("text: the answer bubble", () => {
  it("keeps a whitespace-only chunk out of the transcript and leaves the reasoning pulsing", () => {
    const { turn, messages } = harness();
    turn.showWorking();
    turn.thinkingDelta("Let me look at the file.");
    const think = turn.thinking()!;
    expect(think.classList.contains("streaming")).toBe(true);

    turn.text("\n");

    expect(turn.answer()).toBeNull();
    expect(messages.querySelectorAll(".msg").length).toBe(1);
    expect(think.classList.contains("streaming")).toBe(true);
    expect(think.classList.contains("settling")).toBe(false);
  });

  it("opens ONE bubble that accumulates every chunk, and settles the reasoning at the first real one", () => {
    const { turn, messages } = harness();
    turn.showWorking();
    turn.thinkingDelta("Reasoning first.");
    const think = turn.thinking()!;
    // The pulse it was born with: a phase offset the settling has to take back with it.
    think.style.animationDelay = "-120ms";
    think.style.setProperty("--pulse-delay", "-120ms");

    turn.text("Hello");
    const bubble = turn.answer()!;
    expect(bubble.className).toBe("msg assistant streaming");
    expect(messages.lastElementChild).toBe(bubble);
    expect(bubble.innerHTML).toContain("Hello");
    // The reasoning stops pulsing the moment the answer is real: it settles instead.
    expect(think.classList.contains("streaming")).toBe(false);
    expect(think.classList.contains("settling")).toBe(true);
    // …and the pulse offset it was born with is cleared, so the next surface cannot inherit it.
    expect(think.style.animationDelay).toBe("");
    expect(think.style.getPropertyValue("--pulse-delay")).toBe("");

    turn.text(" world");
    expect(turn.answer()).toBe(bubble);
    expect(messages.querySelectorAll(".msg.assistant").length).toBe(1);
    expect(bubble.innerHTML).toContain("Hello world");
  });

  it("buffers the text until a run holds the Working bar, then paints what was buffered", () => {
    const { turn, messages } = harness();
    turn.text("early ");
    expect(turn.answer()).toBeNull();
    expect(messages.children.length).toBe(0);

    turn.showWorking();
    turn.text("words");
    const bubble = turn.answer()!;
    expect(bubble.innerHTML).toContain("early words");
  });

  it("lets a settled pulse fade out, dropping the class once the fade is over", () => {
    vi.useFakeTimers();
    const { turn } = harness();
    turn.showWorking();
    turn.text("hello");
    const bubble = turn.answer()!;

    turn.clearAnswer();

    expect(bubble.classList.contains("streaming")).toBe(false);
    expect(bubble.classList.contains("settling")).toBe(true);
    expect(bubble.style.animationDelay).toBe("");
    vi.advanceTimersByTime(699);
    expect(bubble.classList.contains("settling")).toBe(true);
    vi.advanceTimersByTime(1);
    expect(bubble.classList.contains("settling")).toBe(false);
  });

  it("drops a bubble that never said anything, keeps the one that did, and closes the text with it", () => {
    const { turn } = harness();
    turn.showWorking();
    turn.text("---"); // a markdown rule: a bubble that paints no text at all
    const empty = turn.answer()!;
    expect(empty.textContent!.trim()).toBe("");
    turn.clearAnswer();
    expect(empty.isConnected).toBe(false);
    expect(turn.answer()).toBeNull();

    turn.text("b");
    const kept = turn.answer()!;
    turn.clearAnswer();
    expect(kept.isConnected).toBe(true);
    expect(kept.textContent!.trim()).toBe("b");

    // The next segment starts from a clean buffer: the closed answer is not repainted into it.
    turn.text("c");
    const next = turn.answer()!;
    expect(next).not.toBe(kept);
    expect(next.innerHTML).toContain("c");
    expect(next.innerHTML).not.toContain("b");
  });

  it("commits the render still in flight instead of closing an empty bubble", () => {
    const { turn } = harness();
    turn.showWorking();
    turn.text("x".repeat(5000));
    turn.text(" TAIL"); // long text: the coalescer holds this paint
    const bubble = turn.answer()!;

    turn.clearAnswer();

    expect(bubble.innerHTML).toContain("TAIL");
    expect(bubble.isConnected).toBe(true);
  });
});

describe("flush", () => {
  it("does nothing at all when the segment holds no surface", () => {
    const { turn } = harness();
    expect(() => turn.flush()).not.toThrow();
  });

  it("paints the answer and the reasoning the coalescers are holding", () => {
    const { turn } = harness();
    turn.showWorking();
    turn.thinkingDelta("y".repeat(5000));
    const body = turn.thinking()!.querySelector(".thinking-body")!;
    turn.text("z".repeat(5000));
    const bubble = turn.answer()!;
    turn.thinkingDelta(" THOUGHT TAIL");
    turn.text(" ANSWER TAIL");

    turn.flush();

    expect(body.innerHTML).toContain("THOUGHT TAIL");
    expect(bubble.innerHTML).toContain("ANSWER TAIL");
  });

  it("commits the live reasoning the coalescer is holding, and repaints its body afterwards", () => {
    const { turn } = harness();
    turn.showWorking();
    turn.thinkingDelta("y".repeat(5000));
    const body = turn.thinking()!.querySelector(".thinking-body")!;

    turn.thinkingDelta(" TAIL"); // long text: the coalescer holds this paint
    expect(body.innerHTML).not.toContain("TAIL");

    turn.flush();
    expect(body.innerHTML).toContain("TAIL");

    // Its pending target is gone now: the live body is still the surface `flush` commits.
    body.innerHTML = "";
    turn.flush();
    expect(body.innerHTML).toContain("TAIL");
  });
});

describe("a paint a selection is holding", () => {
  it("lands with the text of the block it belongs to — nothing, once that block is closed", () => {
    const { turn } = harness();
    turn.showWorking();
    turn.thinkingDelta("y".repeat(5000));
    const body = turn.thinking()!.querySelector(".thinking-body")!;
    const sel = selectInside(body);

    turn.flush(); // the paint is held by the selection
    turn.clearThinking(); // the block is closed: its text leaves with it
    sel.collapsed = true;
    document.dispatchEvent(new Event("selectionchange"));

    expect(body.innerHTML).toBe("");
  });

  it("is dropped with the answer coalescer on a reset: nothing repaints the closed bubble", () => {
    const { turn } = harness();
    turn.showWorking();
    turn.text("x".repeat(5000));
    const bubble = turn.answer()!;
    const sel = selectInside(bubble);

    turn.flush();
    turn.reset();
    sel.collapsed = true;
    document.dispatchEvent(new Event("selectionchange"));

    expect(bubble.innerHTML).toContain("xxxx");
  });

  it("is dropped with the reasoning coalescer on a reset: nothing repaints the closed block", () => {
    const { turn } = harness();
    turn.showWorking();
    turn.thinkingDelta("y".repeat(5000));
    const body = turn.thinking()!.querySelector(".thinking-body")!;
    const sel = selectInside(body);

    turn.flush();
    turn.reset();
    sel.collapsed = true;
    document.dispatchEvent(new Event("selectionchange"));

    expect(body.innerHTML).toContain("yyyy");
  });
});

describe("thinkingDelta: the reasoning block", () => {
  it("waits for reasoning that says something before opening a block", () => {
    const { turn, messages, calls } = harness();
    turn.thinkingDelta(".");
    expect(turn.thinking()).toBeNull();
    expect(calls.addThinking).toHaveLength(0);
    expect(messages.children.length).toBe(0);

    turn.thinkingDelta(" Hmm");
    expect(calls.addThinking).toHaveLength(1);
    expect(calls.addThinking[0].text).toBe(". Hmm");
    expect(calls.addThinking[0].before).toBeNull();
    expect(calls.addThinking[0].opts).toBeNull();
    const body = turn.thinking()!.querySelector(".thinking-body")!;
    expect(body.innerHTML).toContain("Hmm");
  });

  it("drops punctuation, whitespace and symbols but accepts a letter or a digit", () => {
    const { turn } = harness();
    turn.thinkingDelta(" \n .,;:!?…— ");
    expect(turn.thinking()).toBeNull();
    turn.thinkingDelta("42");
    expect(turn.thinking()).not.toBeNull();
  });

  it("extends the open block with every further chunk", () => {
    const { turn, calls } = harness();
    turn.thinkingDelta("Hmm");
    const block = turn.thinking()!;
    turn.thinkingDelta(" more");
    turn.thinkingDelta(" and more");
    expect(calls.addThinking).toHaveLength(1);
    expect(turn.thinking()).toBe(block);
    const body = block.querySelector(".thinking-body")!;
    expect(body.innerHTML).toContain("Hmm more and more");
  });

  it("commits the reasoning still in flight when the answer starts", () => {
    const { turn } = harness();
    turn.showWorking();
    turn.thinkingDelta("w".repeat(5000));
    turn.thinkingDelta(" TAIL-OF-THOUGHT");
    const body = turn.thinking()!.querySelector(".thinking-body")!;

    turn.text("Answer");

    expect(body.innerHTML).toContain("TAIL-OF-THOUGHT");
  });

  it("opens a fresh block when a transcript entry landed after the open one", () => {
    const { turn, messages, calls } = harness();
    turn.thinkingDelta("First thought");
    const first = turn.thinking()!;
    const badge = document.createElement("div");
    badge.className = "msg metrics";
    messages.appendChild(badge);

    turn.thinkingDelta("Second thought");

    const second = turn.thinking()!;
    expect(second).not.toBe(first);
    expect(calls.addThinking).toHaveLength(2);
    expect(calls.addThinking[1].text).toBe("Second thought");
    expect(first.classList.contains("streaming")).toBe(false);
    expect(second.classList.contains("streaming")).toBe(true);
    const body = second.querySelector(".thinking-body")!;
    expect(body.innerHTML).toContain("Second thought");
    expect(body.innerHTML).not.toContain("First thought");
  });

  it("extends the segment's settled block when reasoning resumes during the answer", () => {
    const { turn, messages, calls } = harness();
    turn.showWorking();
    turn.thinkingDelta("First");
    turn.text("Answer");
    const block = messages.querySelector<HTMLDivElement>(".msg.thinking")!;
    expect(block.classList.contains("settling")).toBe(true);
    expect(calls.focus).toHaveLength(0);

    turn.thinkingDelta(" again");

    // Same node, re-pulsing: no second block the next repaint would fold away.
    expect(turn.thinking()).toBe(block);
    expect(calls.addThinking).toHaveLength(1);
    expect(block.classList.contains("settling")).toBe(false);
    expect(block.classList.contains("streaming")).toBe(true);
    expect(block.style.animationDelay).toMatch(/^-\d/);
    expect(block.style.getPropertyValue("--pulse-delay")).not.toBe("");
    // Focus re-opens what it had folded: this is the live section again.
    expect(calls.focus).toEqual([block]);
    const body = block.querySelector(".thinking-body")!;
    expect(body.innerHTML).toContain("First again");

    // The resumed chunk is consumed once: it is not prepended a second time.
    turn.thinkingDelta("!");
    expect(body.innerHTML).toContain("First again!");

    // …and nothing of it is left in the buffer once the segment moves on.
    turn.clearThinking();
    turn.thinkingDelta("Next");
    expect(calls.addThinking).toHaveLength(2);
    expect(calls.addThinking[1].text).toBe("Next");
  });

  it("streams the reasoning even when its block has no body to paint into", () => {
    const { turn } = harness();
    turn.thinkingDelta("Hmm");
    const block = turn.thinking()!;
    block.querySelector(".thinking-body")!.remove();

    expect(() => turn.thinkingDelta(" more")).not.toThrow();
    expect(block.textContent).toBe("");
  });

  it("commits the answer still in flight before it hangs the reasoning above it", () => {
    const { turn } = harness();
    turn.showWorking();
    turn.text("z".repeat(5000));
    turn.text(" TAIL"); // long text: the coalescer holds this paint
    const bubble = turn.answer()!;
    expect(bubble.innerHTML).not.toContain("TAIL");

    turn.thinkingDelta("Wait.");

    expect(bubble.innerHTML).toContain("TAIL");
  });

  it("does not re-pulse the settled block for a stray punctuation chunk", () => {
    const { turn, messages, calls } = harness();
    turn.showWorking();
    turn.thinkingDelta("First");
    turn.text("Answer");
    const block = messages.querySelector<HTMLDivElement>(".msg.thinking")!;

    turn.thinkingDelta(".");

    expect(turn.thinking()).toBeNull();
    expect(calls.focus).toHaveLength(0);
    expect(calls.addThinking).toHaveLength(1);
    expect(block.classList.contains("settling")).toBe(true);
    expect(block.classList.contains("streaming")).toBe(false);

    // …and the punctuation is still buffered for the reasoning that follows.
    turn.thinkingDelta("more");
    expect(turn.thinking()).toBe(block);
    expect(block.querySelector(".thinking-body")!.innerHTML).toContain("First.more");
  });

  it("opens a new block when the settled one was removed from the transcript", () => {
    const { turn, messages, calls } = harness();
    turn.showWorking();
    turn.thinkingDelta("First");
    turn.text("Answer");
    const block = messages.querySelector<HTMLDivElement>(".msg.thinking")!;
    block.remove();

    turn.thinkingDelta("Second");

    expect(calls.addThinking).toHaveLength(2);
    expect(turn.thinking()).not.toBe(block);
    expect(messages.querySelectorAll(".msg.thinking").length).toBe(1);
  });

  it("opens a new block and closes the answer when a boundary landed below the bubble too", () => {
    const { turn, messages, calls } = harness();
    turn.showWorking();
    turn.thinkingDelta("First");
    turn.text("Answer");
    const bubble = turn.answer()!;
    const badge = document.createElement("div");
    badge.className = "msg metrics";
    messages.appendChild(badge);

    turn.thinkingDelta("Second");

    expect(calls.addThinking).toHaveLength(2);
    expect(calls.addThinking[1].text).toBe("Second");
    expect(calls.addThinking[1].opts).toBeNull();
    expect(turn.answer()).toBeNull();
    expect(bubble.classList.contains("streaming")).toBe(false);
  });

  it("puts reasoning that arrives mid-answer ABOVE the bubble instead of splitting the answer", () => {
    const { turn, messages, calls } = harness();
    turn.showWorking();
    turn.text("Half a sentence");
    const bubble = turn.answer()!;

    turn.thinkingDelta("Wait.");

    expect(calls.addThinking).toHaveLength(1);
    const { text, before, opts } = calls.addThinking[0];
    expect(text).toBe("Wait.");
    expect(before).toBe(bubble);
    expect(opts?.label).toContain("Thought during this answer");
    const block = turn.thinking()!;
    expect(messages.children[0]).toBe(block);
    expect(messages.children[1]).toBe(bubble);
    // The bubble is NOT closed and its text is NOT reset: the next delta repaints the same one.
    expect(turn.answer()).toBe(bubble);
    turn.text(" More.");
    expect(turn.answer()).toBe(bubble);
    expect(messages.querySelectorAll(".msg.assistant").length).toBe(1);
    expect(bubble.innerHTML).toContain("Half a sentence More.");

    // The interrupted bubble is still the live edge for a block that sits above it.
    turn.thinkingDelta(" Again");
    expect(turn.thinking()).toBe(block);
    expect(calls.addThinking).toHaveLength(1);
    expect(block.querySelector(".thinking-body")!.innerHTML).toContain("Wait. Again");
  });

  it("starts the next mid-answer block fresh (the previous buffer was consumed)", () => {
    const { turn, messages, calls } = harness();
    turn.showWorking();
    turn.text("Half");
    turn.thinkingDelta("Wait.");
    turn.text(" More.");

    turn.clearThinking();
    turn.thinkingDelta("Fresh");

    expect(calls.addThinking).toHaveLength(2);
    expect(calls.addThinking[1].text).toBe("Fresh");
    expect(calls.addThinking[1].before).toBe(turn.answer());
    expect(messages.querySelectorAll(".msg.thinking").length).toBe(2);
  });
});

describe("clearThinking and the segment boundary", () => {
  it("closes the open block for good: a later reasoning phase opens one of its own", () => {
    const { turn, calls } = harness();
    turn.thinkingDelta("First");
    const first = turn.thinking()!;

    turn.clearThinking();

    expect(turn.thinking()).toBeNull();
    expect(first.classList.contains("settling")).toBe(true);

    turn.thinkingDelta("Second");
    const second = turn.thinking()!;
    expect(second).not.toBe(first);
    expect(calls.addThinking).toHaveLength(2);
    expect(calls.addThinking[1].text).toBe("Second");
    expect(second.querySelector(".thinking-body")!.innerHTML).not.toContain("First");
  });

  it("keeps the block of reasoning that DID say something, settled rather than pulsing", () => {
    const { turn, messages } = harness();
    turn.thinkingDelta("Hmm");
    const block = turn.thinking()!;

    turn.clearThinking();

    expect(messages.querySelectorAll(".msg.thinking").length).toBe(1);
    expect(block.isConnected).toBe(true);
    expect(block.classList.contains("streaming")).toBe(false);
    expect(block.classList.contains("settling")).toBe(true);
  });

  it("does nothing when no block is open", () => {
    const { turn } = harness();
    expect(() => turn.clearThinking()).not.toThrow();
    expect(turn.thinking()).toBeNull();
  });
});

describe("atLiveEdge", () => {
  it("rejects no node", () => {
    const { turn } = harness();
    expect(turn.atLiveEdge(null)).toBe(false);
  });

  it("accepts notes after the block and rejects anything else", () => {
    const { turn, messages } = harness();
    turn.thinkingDelta("Thought");
    const block = turn.thinking()!;
    expect(turn.atLiveEdge(block)).toBe(true);

    const note = document.createElement("div");
    note.className = "build-cta-static";
    messages.appendChild(note);
    expect(turn.atLiveEdge(block)).toBe(true);

    const entry = document.createElement("div");
    entry.className = "msg assistant";
    messages.appendChild(entry);
    expect(turn.atLiveEdge(block)).toBe(false);
  });
});

describe("the Working bar", () => {
  it("shows itself, joins the beat, and names the tool that is running", () => {
    const { turn, workingBar } = harness();
    expect(workingBar.classList.contains("hidden")).toBe(true);

    turn.showWorking();

    expect(workingBar.classList.contains("hidden")).toBe(false);
    expect(workingBar.textContent).toBe("● Working...");
    expect(workingBar.style.animationDelay).toMatch(/^-\d/);
    expect(workingBar.style.getPropertyValue("--pulse-delay")).not.toBe("");

    turn.setPhase("Read");
    expect(workingBar.innerHTML).toMatch(/^● Working\.\.\. /);
    expect(workingBar.innerHTML).toContain(escapeHtml(toolLabel("Read")));
    expect(workingBar.innerHTML).not.toContain("sub-agent");

    turn.setPhase("Delegate");
    expect(workingBar.textContent).toMatch(/^● Working\.\.\. .*sub-agent$/);

    // No tool right now: back to the plain phase.
    turn.setPhase();
    expect(workingBar.textContent).toBe("● Working...");
  });

  it("writes nothing into a bar a run does not hold", () => {
    const { turn, workingBar } = harness();
    expect(() => turn.setPhase("Read")).not.toThrow();
    expect(workingBar.innerHTML).toBe("");
    expect(workingBar.classList.contains("hidden")).toBe(true);
  });

  it("ensureWorking claims the bar once and never resets a named phase", () => {
    const { turn, workingBar } = harness();
    turn.ensureWorking();
    expect(workingBar.classList.contains("hidden")).toBe(false);
    turn.setPhase("Read");
    const named = workingBar.innerHTML;

    turn.ensureWorking();

    expect(workingBar.innerHTML).toBe(named);
  });

  it("hideWorking hides the bar and releases it, so a later phase has nothing to write on", () => {
    const { turn, workingBar } = harness();
    turn.showWorking();
    turn.setPhase("Read");
    const named = workingBar.innerHTML;

    turn.hideWorking();

    expect(workingBar.classList.contains("hidden")).toBe(true);
    turn.setPhase("Delegate");
    expect(workingBar.innerHTML).toBe(named);

    // A released bar is claimed again by the next run.
    turn.ensureWorking();
    expect(workingBar.classList.contains("hidden")).toBe(false);
    expect(workingBar.textContent).toBe("● Working...");
  });
});

describe("the Compacting… placeholder", () => {
  it("paints it once, joins the beat, and hands it over a single time", () => {
    const { turn, messages } = harness();
    turn.ensureCompaction();
    turn.ensureCompaction();

    const bubbles = messages.querySelectorAll<HTMLDivElement>(".working");
    expect(bubbles).toHaveLength(1);
    expect(bubbles[0].textContent).toBe("● Compacting…");
    expect(bubbles[0].style.animationDelay).toMatch(/^-\d/);

    expect(turn.endCompaction()).toBe(bubbles[0]);
    expect(turn.endCompaction()).toBeNull();

    turn.ensureCompaction();
    expect(messages.querySelectorAll(".working")).toHaveLength(2);
  });
});

describe("the optimistic bubble", () => {
  it("takes back the painted bubble once, then has nothing left to give", () => {
    const { turn } = harness();
    const el = document.createElement("div");
    expect(turn.takeOptimistic()).toBeNull();
    turn.markOptimistic(el);
    expect(turn.takeOptimistic()).toBe(el);
    expect(turn.takeOptimistic()).toBeNull();
  });
});

describe("the history index", () => {
  it("hands out the live bubble's index and follows a re-render", () => {
    const { turn } = harness();
    expect(turn.takeHistoryIndex()).toBe(0);
    expect(turn.takeHistoryIndex()).toBe(1);
    turn.noteHistory(10);
    expect(turn.takeHistoryIndex()).toBe(10);
    expect(turn.takeHistoryIndex()).toBe(11);
  });
});

describe("the pending snapshot", () => {
  it("reports a change only when the host pushes a different set", () => {
    const { turn } = harness();
    expect(turn.pendingChanged("a")).toBe(false); // nothing to compare yet
    expect(turn.pendingChanged("a")).toBe(false);
    expect(turn.pendingChanged("b")).toBe(true);
    expect(turn.pendingChanged("b")).toBe(false);
    expect(turn.pendingChanged("a")).toBe(true);
    expect(turn.pendingChanged("")).toBe(true);
    expect(turn.pendingChanged("")).toBe(false);
  });
});

describe("appendLive: a rebuild, not a delta", () => {
  it("repaints the in-flight turn with the same rules as the deltas", () => {
    const { turn, messages, calls } = harness();
    turn.appendLive(".", "   ");
    expect(messages.children.length).toBe(0);
    expect(calls.addThinking).toHaveLength(0);

    turn.appendLive("Thinking it", "The answer");

    expect(calls.addThinking).toHaveLength(1);
    expect(calls.addThinking[0].text).toBe("Thinking it");
    const bubble = turn.answer()!;
    expect(bubble.className).toBe("msg assistant streaming");
    expect(bubble.innerHTML).toBe("<p>The answer</p>");
    expect(bubble.style.animationDelay).toMatch(/^-\d/);
    expect(messages.children[0]).toBe(turn.thinking());
    expect(messages.children[1]).toBe(bubble);

    // The repainted bubble is the live one: the next delta lands in it.
    turn.text(" again");
    expect(turn.answer()).toBe(bubble);
    expect(bubble.innerHTML).toContain("The answer again");
  });

  it("does not resurrect a reasoning block for a stray punctuation string", () => {
    const { turn, messages } = harness();
    turn.appendLive(".", "");
    expect(turn.thinking()).toBeNull();
    expect(messages.children.length).toBe(0);
  });
});

describe("begin: what the previous turn left behind", () => {
  it("closes the answer and the reasoning, forgets the buffer and the tools", () => {
    const { turn, calls } = harness();
    turn.showWorking();
    turn.thinkingDelta("First");
    const block = turn.thinking()!;
    turn.text("Answer");
    const bubble = turn.answer()!;

    turn.begin();

    expect(turn.answer()).toBeNull();
    expect(turn.thinking()).toBeNull();
    expect(bubble.classList.contains("streaming")).toBe(false);
    expect(bubble.isConnected).toBe(true);
    expect(block.classList.contains("streaming")).toBe(false);
    expect(calls.clearTools).toBe(1);

    // The settled block is forgotten too: the next reasoning opens a block of its own.
    turn.thinkingDelta("Second");
    expect(turn.thinking()).not.toBe(block);
    expect(calls.addThinking).toHaveLength(2);
    expect(calls.addThinking[1].text).toBe("Second");
  });

  it("closes a reasoning block that is still streaming", () => {
    const { turn } = harness();
    turn.thinkingDelta("Still thinking");
    const block = turn.thinking()!;
    expect(block.classList.contains("streaming")).toBe(true);

    turn.begin();

    expect(turn.thinking()).toBeNull();
    expect(block.classList.contains("streaming")).toBe(false);
    expect(block.classList.contains("settling")).toBe(true);
  });

  it("drops the punctuation a previous turn had buffered", () => {
    const { turn, calls } = harness();
    turn.thinkingDelta(".");
    turn.begin();
    turn.thinkingDelta("Hmm");
    expect(calls.addThinking).toHaveLength(1);
    expect(calls.addThinking[0].text).toBe("Hmm");
  });

  it("clears the abort and terminal flags, so the next turn may still claim its fallback", () => {
    const abortedTurn = harness();
    abortedTurn.turn.abort();
    abortedTurn.turn.begin();
    abortedTurn.turn.finish();
    expect(abortedTurn.messages.querySelectorAll(".msg").length).toBe(1);

    const terminalTurn = harness();
    terminalTurn.turn.terminal();
    terminalTurn.turn.begin();
    terminalTurn.turn.finish();
    expect(terminalTurn.messages.querySelectorAll(".msg").length).toBe(1);
  });
});

describe("finish: the end of a run", () => {
  it("hides the bar, keeps a real answer and starts over", () => {
    const { turn, messages, workingBar } = harness();
    turn.showWorking();
    turn.text("The answer");

    turn.finish();

    expect(workingBar.classList.contains("hidden")).toBe(true);
    expect(messages.querySelectorAll(".msg.assistant").length).toBe(1);
    expect(messages.querySelector(".msg.assistant")!.innerHTML).toContain("The answer");
    expect(turn.answer()).toBeNull();
  });

  it("commits the last chunk it was holding before it lets go of the bubble", () => {
    const { turn } = harness();
    turn.showWorking();
    turn.text("x".repeat(5000));
    turn.text(" LAST");
    const bubble = turn.answer()!;

    turn.finish();

    expect(bubble.innerHTML).toContain("LAST");
  });

  it("says (empty response) when the turn really said nothing at all", () => {
    const { turn, messages } = harness();
    turn.showWorking();

    turn.finish();

    const el = messages.querySelector(".msg.assistant")!;
    expect(el.textContent).toBe("(empty response)");
    expect(el.innerHTML).toBe("<em>(empty response)</em>");
    expect(turn.answer()).toBeNull();
  });

  it("adds no fallback after an abort", () => {
    const { turn, messages, workingBar } = harness();
    turn.showWorking();

    turn.abort();

    expect(workingBar.classList.contains("hidden")).toBe(true);
    turn.finish();
    expect(messages.querySelectorAll(".msg").length).toBe(0);
  });

  it("adds no fallback after a terminal bubble was shown", () => {
    const { turn, messages } = harness();
    turn.showWorking();
    turn.terminal();
    turn.finish();
    expect(messages.querySelectorAll(".msg").length).toBe(0);
  });
});

describe("reset: back to a blank turn", () => {
  it("closes the surfaces, releases the bar and the compaction bubble, and forgets the flags", () => {
    const { turn, messages, workingBar, calls } = harness();
    turn.showWorking();
    turn.thinkingDelta("Thought");
    turn.text("Answer");
    turn.ensureCompaction();

    turn.reset();

    expect(workingBar.classList.contains("hidden")).toBe(true);
    expect(turn.answer()).toBeNull();
    expect(turn.thinking()).toBeNull();
    expect(calls.clearTools).toBe(1);
    // The compaction bubble is forgotten with the DOM it pointed at: a new run re-creates it.
    turn.ensureCompaction();
    expect(messages.querySelectorAll(".working").length).toBe(2);
  });

  it("commits the renders in flight before the coalescers are reset", () => {
    const { turn } = harness();
    turn.showWorking();
    turn.text("x".repeat(5000));
    turn.text(" TAIL");
    turn.thinkingDelta("y".repeat(5000));
    turn.thinkingDelta(" TAIL");
    const bubble = turn.answer()!;
    const body = turn.thinking()!.querySelector(".thinking-body")!;

    turn.reset();

    expect(bubble.innerHTML).toContain("TAIL");
    expect(body.innerHTML).toContain("TAIL");
  });

  it("drops the buffered punctuation and the abort/terminal flags", () => {
    const { turn, calls } = harness();
    turn.thinkingDelta(".");
    turn.abort();

    turn.reset();

    turn.thinkingDelta("Hmm");
    expect(calls.addThinking).toHaveLength(1);
    expect(calls.addThinking[0].text).toBe("Hmm");
    turn.finish();
    expect(document.querySelectorAll(".msg.assistant").length).toBe(1);
  });
});
