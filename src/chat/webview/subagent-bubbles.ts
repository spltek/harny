/**
 * The SUB-AGENT bubbles: a `Delegate` call is not a tool line, it is a bubble of its own — header
 * with id/role + live status, the goal in clear text, the declared resources/access (what it may
 * touch) in the collapsed details, a live nested log while it works, and the final report.
 *
 * The module OWNS the bubble's DOM and its buffers: the status chip (and the pulse that settles
 * it on a terminal state), the per-bubble markdown coalescers of the nested log, and the nested
 * tool lines. `view.ts` owns the WIRING: it decides WHEN a bubble is born (a replayed tool call, a
 * rebuild, a live `toolCall` message), resolves the bubble a live event names (`pending-tools.ts`
 * holds the in-flight map) and calls `flush` where a terminal event or a visible panel cannot wait
 * a frame.
 */
import { icon, toolIcon } from "../icons";
import { highlightToHtml } from "./highlight";
import { toggleMarkup } from "./fold";
import { isToolName } from "../../core/tools/unknown-tool";
import { SPINNER, asDisclosureButton, escapeHtml, formatArgs, toolLabel, toolTargetArg } from "./bubble-chrome";

/** A small robot glyph for sub-agent bubbles. */
export const SUBAGENT_ICON = icon("subagent", 13, 'class="subagent-icon"');

/** Live nested activity of a running sub-agent (forwarded by the host). */
export interface SubAgentStreamEvent {
  type: "text_delta" | "thinking_delta" | "tool_call" | "tool_result" | "done" | "error";
  content?: string;
  toolCall?: { id?: string; name: string; arguments: unknown };
  toolResult?: { toolCallId: string; output: string; isError: boolean };
  error?: string;
}

/** The five states the chip can announce: queued, working, and the three terminal stops. */
export type SubAgentStatus = "queued" | "running" | "done" | "failed" | "aborted";

/** A live text node carrying its own RAW markdown (never re-read from the DOM). */
type RawEl = HTMLElement & { _raw?: string };

/** The slice of a throttled markdown coalescer (`makeThrottledMd` in `view.ts`) this module drives. */
export interface MdCoalescer {
  push(e: Element, g: () => string): void;
  flush(e: Element | null, g: () => string): void;
  reset(): void;
  flushDeferred(): boolean;
}

export interface SubAgentDeps {
  /** Where a new bubble lands (the transcript). */
  container: HTMLElement;
  /** Post to the host: the per-bubble abort goes out through here. */
  post(message: unknown): void;
  /** Fold a body (goal/resources/stream/report) — the panel's own fold helper, passed in. */
  setBodyFold(body: Element, open: boolean): void;
  /** Beat a bubble in phase with the panel's shared pulse clock. */
  phaseLockPulse(el: HTMLElement): void;
  /** The coalescer factory: the cadence differs per stream, the machinery is the panel's. */
  throttledMd(minIntervalMs?: number): MdCoalescer;
}

export interface SubAgentBubbles {
  /** Build the queued bubble and append it to the transcript. The caller binds its id. */
  add(args: unknown): HTMLDivElement;
  /** Update a bubble's status chip (running pulses it, a terminal state settles it). */
  setStatus(el: HTMLElement, status: SubAgentStatus): void;
  /** Stream one nested event into the bubble it was resolved to. */
  onEvent(el: HTMLElement, event: SubAgentStreamEvent): void;
  /** Paint a sub-agent's buffered text right now. */
  flush(scope: Element): void;
  /** Drop the nested tool lines: the stream state is being torn down. */
  clear(): void;
}

/**
 * Per-NODE coalescer for a SUB-AGENT's live text. Each bubble gets its own
 * (several sub-agents stream in parallel — a shared coalescer would let one
 * overwrite another's pending paint), and the cadence is slower than the main
 * stream: this log is secondary detail that grows into the tens of KB, where a
 * single markdown render already costs a good part of a frame.
 */
const SUBAGENT_MD_INTERVAL_MS = 100;

export function createSubAgentBubbles(deps: SubAgentDeps): SubAgentBubbles {
  const { container, post, setBodyFold, phaseLockPulse, throttledMd } = deps;
  /** The nested tool lines, keyed by the bubble that owns them and the nested call's id. */
  let toolEls = new WeakMap<HTMLElement, Map<string, HTMLElement>>();

  /** The nested tool lines of ONE bubble, created on first use. */
  function linesOf(el: HTMLElement): Map<string, HTMLElement> {
    let lines = toolEls.get(el);
    if (!lines) {
      lines = new Map();
      toolEls.set(el, lines);
    }
    return lines;
  }
  const coalescers = new WeakMap<Element, MdCoalescer>();

  function coalescerFor(node: Element): MdCoalescer {
    let md = coalescers.get(node);
    if (!md) {
      md = throttledMd(SUBAGENT_MD_INTERVAL_MS);
      coalescers.set(node, md);
    }
    return md;
  }

  /** Ensure the nested live-log container exists inside a sub-agent bubble. */
  function logFor(el: HTMLElement): HTMLElement {
    let log = el.querySelector(".sa-log") as HTMLElement | null;
    if (!log) {
      log = document.createElement("div");
      log.className = "sa-log";
      // Always INSIDE the collapsible body (never leak outside when collapsed).
      const body = el.querySelector(".subagent-body");
      const goal = el.querySelector(".subagent-goal");
      if (goal) goal.insertAdjacentElement("afterend", log);
      else if (body) body.insertBefore(log, body.firstChild);
      else el.appendChild(log);
    }
    return log;
  }

  function setStatus(el: HTMLElement, status: SubAgentStatus): void {
    const chip = el.querySelector(".subagent-status");
    if (!chip) return;
    chip.className = "subagent-status " + status;
    chip.textContent = status === "running" ? "running…" : status === "queued" ? "queued…" : status;
    const terminal = status === "done" || status === "failed" || status === "aborted";
    // Pulse the BUBBLE (not the chip) while this sub-agent works, phase-locked to
    // the shared clock so it beats in sync with the thinking/answer bubbles; on a
    // terminal state, settle the border back to its resting violet edge.
    if (status === "running") {
      el.classList.remove("subagent-settling");
      el.classList.add("subagent-running");
      phaseLockPulse(el);
    } else if (terminal) {
      el.classList.remove("subagent-running");
      el.classList.add("subagent-settling");
      el.style.animationDelay = "";
      el.style.removeProperty("--pulse-delay");
      window.setTimeout(() => el.classList.remove("subagent-settling"), 700);
    }
    // The per-sub-agent abort button is only actionable while queued/running (a
    // queued one is aborted by skipping it when its turn comes). Hidden once the
    // sub-agent reaches a terminal state.
    const abort = el.querySelector(".subagent-abort") as HTMLButtonElement | null;
    if (abort) {
      abort.hidden = terminal;
      abort.disabled = terminal || el.dataset.aborting === "1";
    }
  }

  /** Paint a sub-agent's buffered text right now: a TERMINAL event (done, error,
   * the final report) must never leave the last chunk invisible. */
  function flush(scope: Element): void {
    for (const node of Array.from(scope.querySelectorAll<RawEl>(".sa-thinking, .sa-answer"))) {
      const md = coalescers.get(node);
      const raw = node._raw;
      if (md && typeof raw === "string") md.flush(node, () => raw);
    }
  }

  function add(args: unknown): HTMLDivElement {
    const a = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
    const id = typeof a.id === "string" ? a.id : "";
    const role = typeof a.role === "string" ? a.role : "";
    const access = typeof a.access === "string" ? a.access : "";
    const goal = typeof a.goal === "string" ? a.goal : "";
    const parallel = a.parallel === "yes" || a.parallel === true;
    const after = Array.isArray(a.after) ? a.after.filter((x): x is string => typeof x === "string" && !!x) : [];
    const resources = Array.isArray(a.resources)
      ? a.resources.filter((x): x is string => typeof x === "string" && !!x)
      : [];

    const div = document.createElement("div");
    div.className = "msg tool subagent tool-call-pending";
    // The bubble header must SAY WHAT the sub-agent does: use a descriptive id
    // when the model gave one, otherwise a short snippet of the goal, and always
    // keep the full goal one hover away.
    // The Task IS the arguments object (`formatArgs` stringifies it), so it is coloured exactly like
    // a tool's Input: same JSON, same door, same budget. A sub-agent card that printed its own
    // request in flat grey was the one place in the panel where the code-looking thing had no code
    // colours.
    const taskText = formatArgs(args);
    const taskHtml = highlightToHtml(taskText, "json") ?? escapeHtml(taskText);
    const label = subAgentLabel(id, goal);
    // The goal preview is NOT pre-truncated here: how much of it fits depends on
    // the panel width, so the CSS does it (ellipsis on `.subagent-name`), which
    // also means the "…" travels left as the header narrows instead of sitting at a
    // fixed cut. The full text stays in the tooltip.
    const goalPreview = goal;
    // The bubble is COLLAPSED by default (like thinking blocks): only the header
    // with the live status is visible; expanding reveals goal, resources, the
    // nested live stream and the final report.
    div.innerHTML =
      '<div class="tool-header subagent-header">' +
      toggleMarkup("tool-toggle") +
      '<span class="tool-name">' +
      SUBAGENT_ICON +
      " Sub-agent" +
      (label ? ' "' + escapeHtml(label) + '"' : "") +
      "</span>" +
      (goal
        ? '<span class="subagent-name" title="' + escapeHtml(goal) + '">' + escapeHtml(goalPreview) + "</span>"
        : "") +
      (role ? '<span class="subagent-role">' + escapeHtml(role) + "</span>" : "") +
      '<span class="subagent-status queued">queued…</span>' +
      '<button class="subagent-abort" type="button" data-tip="subagent.abort" aria-label="Abort this sub-agent">' +
      icon("stop", 10) +
      "</button>" +
      "</div>" +
      '<div class="subagent-body collapsed">' +
      (goal ? '<div class="subagent-goal">' + escapeHtml(goal) + "</div>" : "") +
      '<div class="subagent-meta">' +
      (access
        ? '<span class="subagent-chip access-' +
          escapeHtml(access) +
          '" title="' +
          escapeHtml(subAgentAccessTitle(access)) +
          '">' +
          escapeHtml(subAgentModeLabel(access)) +
          "</span>"
        : "") +
      (parallel ? '<span class="subagent-chip parallel" data-tip="subagent.parallel">⫽ parallel</span>' : "") +
      (after.length > 0
        ? '<span class="subagent-chip" data-tip="subagent.after" data-tip-args="names=' +
          escapeHtml(encodeURIComponent(after.join(", "))) +
          '">after: ' +
          escapeHtml(after.join(", ")) +
          "</span>"
        : "") +
      resources
        .map((r) => '<span class="subagent-chip res" title="' + escapeHtml(r) + '">' + escapeHtml(r) + "</span>")
        .join("") +
      "</div>" +
      '<div class="tool-input"><span class="tool-label">Task</span><pre class="tool-args">' +
      taskHtml +
      "</pre></div>" +
      '<div class="tool-output"><span class="tool-label">Report</span><div class="tool-result subagent-report">' +
      SPINNER +
      " working…</div></div>" +
      "</div>";
    // Header toggles the WHOLE body (goal + nested stream + report).
    const subHeader = div.querySelector(".subagent-header");
    asDisclosureButton(subHeader);
    subHeader?.addEventListener("click", () => {
      const body = div.querySelector(".subagent-body");
      if (!body) return;
      setBodyFold(body, body.classList.contains("collapsed"));
    });
    // Per-sub-agent abort: stop ONLY this sub-agent. The host forwards it to the
    // runner; the orchestrator still receives this Delegate's tool result
    // ("aborted") and keeps going with the remaining work.
    const abortBtn = div.querySelector(".subagent-abort") as HTMLButtonElement | null;
    abortBtn?.addEventListener("click", (e) => {
      e.stopPropagation(); // never toggle the body
      const tcId = div.dataset.toolCallId;
      if (!tcId || abortBtn.disabled) return;
      div.dataset.aborting = "1";
      abortBtn.disabled = true;
      abortBtn.classList.add("pending");
      post({ type: "abortSubAgent", toolCallId: tcId });
    });
    container.appendChild(div);
    return div;
  }

  /** Stream one sub-agent event into its bubble (thinking, answer text, tools). */
  function onEvent(el: HTMLElement, event: SubAgentStreamEvent): void {
    const log = logFor(el);
    if (event.type === "thinking_delta" && typeof event.content === "string") {
      let t = log.querySelector(".sa-thinking") as RawEl | null;
      if (!t) {
        t = document.createElement("div");
        t.className = "sa-thinking";
        log.appendChild(t);
      }
      // Markdown, like the thinking blocks: keep the FULL text (raw on the
      // element) and let the container scroll — never trim from the top.
      // The RENDER is coalesced (a sub-agent can emit hundreds of deltas per
      // second, each re-parsing its whole log): accumulate on the node, paint on
      // the frame. `paint` scrolls, so nothing is lost visually.
      t._raw = (t._raw ?? "") + event.content;
      const node = t;
      coalescerFor(node).push(node, () => node._raw ?? "");
    } else if (event.type === "text_delta" && typeof event.content === "string") {
      let a = log.querySelector(".sa-answer") as RawEl | null;
      if (!a) {
        a = document.createElement("div");
        a.className = "sa-answer";
        log.appendChild(a);
      }
      a._raw = (a._raw ?? "") + event.content;
      const node = a;
      coalescerFor(node).push(node, () => node._raw ?? "");
    } else if (event.type === "tool_call" && event.toolCall) {
      const line = document.createElement("div");
      line.className = "sa-tool pending";
      const id = event.toolCall.id ?? event.toolCall.name;
      line.dataset.id = id;
      // Same rule as the tool bubble: a name no tool could have is marked, not painted as a tool.
      if (!isToolName(event.toolCall.name)) line.dataset.toolInvalid = "1";
      const target = toolTargetArg(event.toolCall.arguments);
      line.innerHTML =
        toolIcon(event.toolCall.name) +
        escapeHtml(toolLabel(event.toolCall.name)) +
        (target ? " " + escapeHtml(target) : "");
      log.appendChild(line);
      linesOf(el).set(id, line);
    } else if (event.type === "tool_result" && event.toolResult) {
      const line = linesOf(el).get(event.toolResult.toolCallId);
      if (line) {
        line.classList.remove("pending");
        line.classList.add(event.toolResult.isError ? "err" : "ok");
      }
    } else if (event.type === "done") {
      // The log is complete: paint whatever the coalescer still holds.
      flush(el);
      // Only a queued/running sub-agent can become done — never override a
      // terminal status (done/failed/aborted).
      const chip = el.querySelector(".subagent-status");
      if (chip && (chip.classList.contains("queued") || chip.classList.contains("running"))) {
        setStatus(el, "done");
      }
    } else if (event.type === "error") {
      // Nothing may stay buffered behind a terminal event.
      flush(el);
      // A fatal sub-agent error (e.g. loop/API): mark failed unless it already
      // reported done.
      if (!el.querySelector(".subagent-status.done")) setStatus(el, "failed");
    }
  }

  return {
    add,
    setStatus,
    onEvent,
    flush,
    // The nested tool lines go with the bubbles they lived in: keeping the entries would only
    // grow a map of detached nodes across every rebuild (a replay re-registers the ones that
    // still matter).
    clear: () => {
      toolEls = new WeakMap();
    },
  };
}

/** What the sub-agent's chip SAYS: the MODE it runs in, in the same words as the chat's own mode
 * button. `read` IS the analyze mode (the host maps it that way — file tools run as previews and
 * Shell is not available), and both writing accesses run in Build. This is the fix for a chip that
 * used to print the raw `read`/`write`/`create` of the tool arguments: the panel spent two
 * vocabularies on one concept, and `write` vs `create` — the same mode, the same colour — read as
 * two different kinds of sub-agent. The precise access is NOT lost: it is the chip's tooltip, and
 * the full arguments stay in the bubble's "Task" block. */
function subAgentModeLabel(access: string): string {
  if (access === "read") return "Analyze";
  if (access === "write" || access === "create") return "Build";
  return access; // an access we do not know: show it, never swallow it
}

/** The chip's tooltip: the exact permission behind the mode name. */
function subAgentAccessTitle(access: string): string {
  if (access === "read") return "read-only: the file tools run as PREVIEWS and no Shell";
  if (access === "write") return "may MODIFY the resources it was given (and nothing else)";
  if (access === "create") return "may CREATE files in the resources it was given (and nothing else)";
  return access;
}

/** A short, readable label for a sub-agent bubble: its id when that id is
 * descriptive, otherwise the first words of its goal — never a bare "A"/"1". */
function subAgentLabel(id: string, goal: string): string {
  const cleanId = (id || "").trim();
  // Placeholder-ish ids: "A", "1", "a1", "task1", "sub-task"…
  const placeholder = /^([a-z]?\d+|\d+[a-z]?|sub-?task|task\d*)$/i.test(cleanId);
  if (cleanId.length > 2 && /[a-z]/i.test(cleanId) && !placeholder) return cleanId;
  const g = (goal || "").trim().replace(/\s+/g, " ");
  if (!g) return cleanId || "sub-task";
  return g.length > 44 ? g.slice(0, 44).replace(/\s+\S*$/, "") + "…" : g;
}
