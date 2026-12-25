/**
 * The transcript's RENDERERS — the parts a rebuild is made of, lifted out of `view.ts` whole.
 *
 * DECLARED FACADE: it owns no panel state. It is the pair of hands, not the memory: which sections
 * were open is `view-memory`'s, which turn is live is `live-turn`'s, where the window starts is
 * `checkpointStart`'s. What it does own is the SHAPE of the transcript — the chronological order a
 * rebuild must reproduce (answer, then its tool/sub-agent bubbles), the marker that says where the
 * context window opens, and the collapse of the checkpoints folded into the newest summary.
 *
 * The LIVE thinking block is NOT here: it pulses, it belongs to Focus, and it is the streaming
 * surface `live-turn` paints into. History replays through `makeThinkingBlock` alone, quiet.
 */
import type { ChatMsg, ViewAttachment } from "./state";
import type { MessageMeta } from "../../core/history/types";
import { renderMarkdown } from "./markdown";
import { icon, toolIcon } from "../icons";
import { setBodyFold, toggleMarkup } from "./fold";
import { highlightToHtml } from "./highlight";
import { isToolName } from "../../core/tools/unknown-tool";
import { checkpointStart } from "../../core/history/conversation-validity";
import {
  SPINNER,
  asDisclosureButton,
  escapeHtml,
  formatArgs,
  toolLabel,
  toolTargetArg,
  wireCollapsible,
} from "./bubble-chrome";
import type { BubbleActions } from "./bubble-actions";
import type { SubAgentBubbles } from "./subagent-bubbles";

/** The default label of a thinking block — the load-bearing words a historical block also wears. */
export const THINKING_LABEL = icon("thinking", 13) + "Thinking...";

/** Recognizable "history/clock" glyph shown before the synthetic
 * "Summary of past interactions" prompt that replaces a compacted span. */
const SYNTHETIC_SUMMARY_ICON = icon("history", 13, 'class="synthetic-icon"');

export interface TranscriptRenderDeps {
  /** The box every bubble lands in: the transcript itself. */
  messages: HTMLDivElement;
  /** The open sections' memory: a transcript that SHRANK invalidates it. */
  viewMemory: { noteSize(sessionId: string | undefined, size: number): void };
  /** The live turn: it has to know the history moved, or it re-prints what is already there. */
  turn: { noteHistory(size: number): void };
  /** Which session the transcript on screen belongs to (the memory is keyed by it). */
  clock: { activeId(): string | undefined };
  /** The bubbles: the only thing that knows how a message LOOKS. */
  bubbles: {
    addMessage(role: string, content: string, attachments?: ViewAttachment[], images?: string[]): HTMLDivElement;
    addSwitchToBuildBanner(reason: "preview" | "blocked"): void;
    addHarnessMessage(content: string): HTMLDivElement;
    metaBadge(meta: MessageMeta): HTMLElement | undefined;
  };
  /** The pill on a bubble (copy + branch/cut): the transcript's own action keys. */
  bubbleActions: Pick<BubbleActions, "attach">;
  /** Sub-agent bubbles: a \`Delegate\` call is a bubble of its own, not a tool line. */
  subAgents: Pick<SubAgentBubbles, "add" | "setStatus">;
  /** The tool bubble's Output section: a re-rendered result may be a diff, or a coloured \`<pre>\`. */
  toolOutput: { renderToolOutput(out: HTMLPreElement, text: string): void };
}

export interface TranscriptRender {
  /** A thinking-style block for the HISTORY: no pulse, no Focus — a re-render is not the agent working. */
  thinking(label: string, bodyText: string, host?: HTMLElement | null, beforeEl?: HTMLElement | null): HTMLDivElement;
  /** A tool bubble in its pending state (spinner in the Output slot). */
  toolCall(name: string, args: unknown, beforeEl?: HTMLElement | null): HTMLDivElement;
  /** Rebuild the whole transcript from \`msgs\`: true when anything is visible at all. */
  render(msgs: ChatMsg[]): boolean;
}

export function createTranscriptRender(deps: TranscriptRenderDeps): TranscriptRender {
  /** Builds a collapsible "thinking-style" block (shared by thinking + compaction notes). */
  function makeThinkingBlock(
    label: string,
    bodyText: string,
    host?: HTMLElement | null,
    beforeEl?: HTMLElement | null,
  ): HTMLDivElement {
    const block = (host ?? document.createElement("div")) as HTMLDivElement;
    block.className = "thinking-block";
    // Thinking areas start COLLAPSED (the chevron pointing right): expand on click. The streaming
    // body keeps accumulating text while hidden, so it is never lost.
    const header = document.createElement("div");
    header.className = "thinking-header";
    header.innerHTML = toggleMarkup("toggle") + label;
    const body = document.createElement("div");
    body.className = "thinking-body collapsed";
    body.innerHTML = renderMarkdown(bodyText);
    // Built as two ELEMENTS instead of one markup string: the click handler then holds the two
    // pieces it folds, and never re-queries what it just built.
    block.replaceChildren(header, body);
    asDisclosureButton(header);
    header.addEventListener("click", () => {
      // Through `setBodyFold` (not a bare class toggle): closing must release the selection it
      // hides, or the hidden text blocks every later paint of this block.
      setBodyFold(body, body.classList.contains("collapsed"));
    });
    if (!host) {
      if (beforeEl && beforeEl.parentNode) beforeEl.parentNode.insertBefore(block, beforeEl);
      else deps.messages.appendChild(block);
    }
    return block;
  }

  function toolCall(name: string, args: unknown, beforeEl?: HTMLElement | null): HTMLDivElement {
    const div = document.createElement("div");
    div.className = "msg tool tool-call-pending";
    // The NAME travels with the bubble: the result handler has to know WHICH tool it
    // is describing (a diff renders as a diff, every other tool a <pre>).
    div.dataset.tool = name;
    // A name no tool could have was never a tool: marked here so the stylesheet can say so
    // instead of painting it like every other tool (it also wears the wrench, for the same
    // reason — see toolIcon).
    if (!isToolName(name)) div.dataset.toolInvalid = "1";
    const label = toolLabel(name);
    const target = toolTargetArg(args);
    // The Input is ALWAYS JSON (`formatArgs` stringifies), so its language is never a guess: every
    // tool bubble gets the same colouring without asking WHICH tool it is. Over the budget
    // (`HIGHLIGHT_MAX_CHARS`: a Write carrying a whole file) the escaped text is the answer, and it
    // is still the same text — `extractPath` parses this back, so the bytes cannot move.
    const argsText = formatArgs(args);
    const argsHtml = highlightToHtml(argsText, "json") ?? escapeHtml(argsText);
    div.innerHTML =
      '<div class="tool-header">' +
      toggleMarkup("tool-toggle") +
      '<span class="tool-name"' +
      (label === name ? "" : ' title="' + escapeHtml(name) + '"') +
      ">" +
      toolIcon(name) +
      escapeHtml(label) +
      "</span>" +
      (target ? '<span class="tool-path" title="' + escapeHtml(target) + '">' + escapeHtml(target) + "</span>" : "") +
      "</div>" +
      '<div class="tool-details collapsed">' +
      '<div class="tool-input"><span class="tool-label">Input</span><pre class="tool-args">' +
      argsHtml +
      "</pre></div>" +
      '<div class="tool-output"><span class="tool-label">Output</span><pre class="tool-result">' +
      SPINNER +
      " running…</pre></div>" +
      "</div>";
    wireCollapsible(div, setBodyFold);
    if (beforeEl && beforeEl.parentNode) beforeEl.parentNode.insertBefore(div, beforeEl);
    else deps.messages.appendChild(div);
    return div;
  }

  /**
   * The rule that marks where the CONTEXT WINDOW starts.
   *
   * Everything ABOVE it is still in the session — in the transcript, readable,
   * searchable — but is no longer sent to the model; everything from the summary
   * below it is. It exists because a long session otherwise looks like it is
   * growing without bound while the context bar stays put, with nothing on screen
   * explaining why.
   */
  function addWindowDivider(outOfWindow: number): HTMLDivElement {
    const div = document.createElement("div");
    div.className = "ctx-divider";
    div.textContent =
      outOfWindow > 0
        ? `${outOfWindow} message${outOfWindow === 1 ? "" : "s"} above · kept in the session, out of the context window`
        : "out of the context window";
    deps.messages.appendChild(div);
    return div;
  }

  /**
   * One row for the checkpoints that are NO LONGER the boundary.
   *
   * Their content is already inside the newest summary — a compaction folds the previous
   * one in, a trim carries it verbatim — so re-rendering their bodies says nothing new and
   * is pure noise in a long transcript. Their existence is still worth a line, because it
   * is how you know the window has moved more than once.
   */
  function addOldSummariesLine(count: number): HTMLDivElement {
    const div = document.createElement("div");
    div.className = "old-summaries";
    div.textContent = `${count} earlier summar${count === 1 ? "y" : "ies"}, folded into the one below`;
    deps.messages.appendChild(div);
    return div;
  }

  function render(msgs: ChatMsg[]): boolean {
    // A transcript that SHRANK was rewritten in the middle (a compaction, a ✂ cut, a
    // branch): the positionally-keyed open sections no longer point at what they did.
    deps.viewMemory.noteSize(deps.clock.activeId(), msgs.length);
    deps.turn.noteHistory(msgs.length);
    const outputs = new Map<string, string>();
    for (const m of msgs) {
      // Only a RESULT message feeds the map: a prompt that happens to carry the same id is not one.
      if (m.role !== "tool" || !m.toolCallId) continue;
      outputs.set(m.toolCallId, m.content);
    }
    // Where the window begins (see checkpointStart). The summary BODY is the pair's
    // second half, so it can be styled as the card the label opens instead of as a
    // normal answer — one implementation, shared with the request itself.
    const boundary = checkpointStart(msgs);
    const summaryBody = msgs[boundary]?.synthetic ? boundary + 1 : -1;
    const outOfWindow = msgs.slice(0, boundary).filter((m) => !m.synthetic).length;
    // The checkpoints ABOVE the boundary are history (see addOldSummariesLine).
    const oldPairs = new Set<number>();
    for (let i = 0; i < boundary; i++) if (msgs[i].synthetic) oldPairs.add(i);
    let oldLineDrawn = false;
    let hasVisible = false;
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (m.role === "system" || m.role === "tool") continue;
      if (oldPairs.has(i)) {
        // ONE line for all of them, drawn where the first one sat.
        if (!oldLineDrawn) {
          addOldSummariesLine(oldPairs.size / 2);
          oldLineDrawn = true;
        }
        continue;
      }
      hasVisible = true;
      // The marker sits just above the checkpoint, where the window opens.
      if (i === boundary && boundary > 0) addWindowDivider(outOfWindow);
      if (m.role === "assistant") {
        // Historical thinking blocks are NOT live: no streaming pulse.
        if (m.thinking) makeThinkingBlock(THINKING_LABEL, m.thinking);
        // Chronology MUST match the live stream: the turn's answer bubble comes
        // BEFORE its tool/sub-agent bubbles (the model emits text, then calls;
        // the live path appends the result bubble on the first text delta and
        // the tool bubbles afterwards). Rendering tools first made a preamble
        // like "I'll split this into 4 sub-tasks" jump BELOW the sub-agent
        // bubbles after the completion `refresh` re-rendered the transcript.
        const content = m.content || "";
        if (content.trim() && !content.startsWith("🔧 ")) {
          const bubble = deps.bubbles.addMessage("assistant", content);
          // The summary that OPENS the window: the body of the checkpoint card, not
          // an answer — it must not read as something the model just said.
          if (i === summaryBody) bubble.classList.add("synthetic-body");
          if (content.startsWith("❌")) bubble.classList.add("error");
          else if (content.startsWith("🔁")) bubble.classList.add("loop");
          // Loop notices are system annotations, not branchable messages.
          if (!content.startsWith("🔁")) deps.bubbleActions.attach(bubble, i, content, "branch");
          // Prepared-but-not-applied changes: re-render the static note from the
          // message FLAG (reliable on reload). The ACTION is the one-shot host
          // modal; the transcript keeps only the informational note.
          if (m.previewPrepared) deps.bubbles.addSwitchToBuildBanner("preview");
          // Blocked by the mode instead: nothing was prepared because nothing COULD be, so the
          // note names the step, not a file.
          if (m.buildRequired) deps.bubbles.addSwitchToBuildBanner("blocked");
        }
        for (const tc of m.toolCalls ?? []) {
          const id = tc.id ?? tc.name;
          const el = tc.name === "Delegate" ? deps.subAgents.add(tc.arguments) : toolCall(tc.name, tc.arguments);
          el.classList.remove("tool-call-pending");
          el.dataset.toolCallId = id;
          const out = el.querySelector(".tool-result");
          if (out) {
            const text = outputs.get(id);
            if (tc.name === "Delegate") out.innerHTML = renderMarkdown((text ?? "").slice(0, 12000));
            else
              deps.toolOutput.renderToolOutput(out as HTMLPreElement, text !== undefined ? text.slice(0, 12000) : "");
          }
          if (tc.name === "Delegate") {
            const report = outputs.get(id) ?? "";
            deps.subAgents.setStatus(
              el,
              // Legacy transcripts may say "interrupted": sub-agents have ONE
              // terminal stop state, so both map to "aborted".
              /aborted/i.test(report) || /interrupted/i.test(report)
                ? "aborted"
                : report.includes(" failed:")
                  ? "failed"
                  : "done",
            );
          }
        }
        // Badge at the END of the turn (after the text bubble AND its tool
        // bubbles), matching the live `turnMeta` injection.
        if (m.meta) {
          const badge = deps.bubbles.metaBadge(m.meta);
          if (badge) deps.messages.appendChild(badge);
        }
      } else if (m.harness) {
        // Harness-injected prompt: robot icon + markdown, no ✂ cut key.
        deps.bubbles.addHarnessMessage(m.displayText ?? (m.content || ""));
      } else {
        // Everything left is a USER prompt: the prompt the reader typed, the harness wrote, or the
        // compaction produced (see below).
        const text = m.displayText ?? (m.content || "");
        const el = deps.bubbles.addMessage(m.role, text, m.attachments, m.images);
        // A mid-run soft-steer user message: a thin accent bar marks it.
        if (m.steer) el.classList.add("steer-msg");
        // The synthetic compacted prompt gets a recognizable "history" icon.
        if (m.synthetic) {
          el.classList.add("synthetic-summary");
          el.insertAdjacentHTML("afterbegin", SYNTHETIC_SUMMARY_ICON);
          // …and it wears NO sign-off: the checkpoint is written by the compaction, not by
          // the user, and the history mark already says where it came from. The marker class
          // goes with it — a full-width card with the bubble's reserved margin would sit off
          // the panel's right edge for no reason.
          el.querySelector(":scope > .user-avatar")?.remove();
          el.classList.remove("has-avatar");
        }
        // The ✂ cut-from-here lives on the USER prompt bubbles: cutting removes
        // the prompt and everything after it, so you can retype a cleaner one.
        // (`text` — what the bubble shows — is what its copy key puts on the clipboard.)
        deps.bubbleActions.attach(el, i, text, "cut");
      }
    }
    // A rebuild always starts from collapsed sections, so nothing is left to
    // collapse (or nothing is there at all after a switch/clear). The lock that follows it is the
    // CALLER's step: this module builds the transcript, it does not judge what is inert in it.
    return hasVisible;
  }

  return { thinking: makeThinkingBlock, toolCall, render };
}
