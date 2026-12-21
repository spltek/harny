import { attachmentIcon, formatBytes } from "./attach-files";
import { fmtTokens } from "./model-controls";
import { icon } from "../icons";
import type { MessageMeta } from "../../core/history/types";
import type { ViewAttachment } from "./state";
import type { ChatMode } from "./policy";

/**
 * THE BUBBLES: every node the transcript grows that is ONE message — the bubbles themselves (user,
 * assistant, tool, the harness's own nudges), the per-turn metrics badge that closes a turn, the
 * attachment previews inside a user bubble, and the full-size lightbox a thumbnail opens.
 *
 * What lives here is what a message looks like; WHERE it goes and WHEN is the panel's business (the
 * transcript render, `send()`'s optimistic bubble, the host's `status`/`error` handlers all append
 * through `addMessage`), and so is every state the bubble does not own — which is why the box, the
 * mode the run is actually using and the action row arrive as dependencies.
 */
export interface BubblesDeps {
  /** The transcript box every bubble is appended to. */
  messages: HTMLElement;
  /** Markdown → sanitized HTML, for the bubbles that speak it (assistant, tool, harness). */
  renderMarkdown: (text: string) => string;
  /** The panel's one hover-explanation door: the prose lives in the catalog, the node only names it. */
  setTip: (el: HTMLElement, key: string) => void;
  /** The transcript's action row follows whatever just replaced it. */
  afterAppend: () => void;
  /** The mode the run is actually USING — a preview note in Build would name a step already taken. */
  mode: () => ChatMode;
}

export function createBubbles(deps: BubblesDeps) {
  const { messages, renderMarkdown, setTip, afterAppend, mode } = deps;

  /**
   * A pointer to the summary card, left where the reader ACTUALLY is.
   *
   * After a compaction the transcript reads [past][divider][CARD][kept]: the card opens the
   * context window, which puts it at the HEAD — several screens above the bottom. That is
   * structurally right and practically invisible: you are following the stream at the end,
   * so the compaction would have no visible effect where you are looking. The card cannot
   * move (it IS the boundary), so the EVENT gets a line — and the line takes you there.
   */
  function addCompactedHint(): void {
    const wrap = document.createElement("div");
    wrap.className = "compacted-hint";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = "🧹 Context compacted · the summary is above ↑";
    setTip(btn, "marker.summary");
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      // Exactly ONE card is rendered (older checkpoints are folded into a single row).
      messages.querySelector(".msg.user.synthetic-summary")?.scrollIntoView?.({ block: "start" });
    });
    wrap.appendChild(btn);
    messages.appendChild(wrap);
    afterAppend();
  }

  /** Label shown on HARNESS-injected prompts (loop guard / delegation / budget),
   * so they read as SYSTEM messages rather than something the user typed. */
  const HARNESS_LABEL = "Nudge";

  /** A HARNESS-injected prompt (loop guard / delegation / budget): a light-blue
   * bubble with a label and Markdown content (unlike normal user bubbles), so it
   * reads as a SYSTEM message and can't be confused with the user's own. */
  function addHarnessMessage(content: string): HTMLDivElement {
    const div = document.createElement("div");
    div.className = "msg user harness";
    setTip(div, "marker.system");
    div.innerHTML =
      '<div class="harness-label">' +
      HARNESS_LABEL +
      "</div>" +
      '<div class="harness-md">' +
      renderMarkdown(content || "") +
      "</div>";
    messages.appendChild(div);
    return div;
  }

  /** The brand mark (see `media/icons/harny.svg`) that CLOSES a prompt the user typed (see
   * `.msg.user > .user-avatar`): the bubble is the message, the mark beside it is WHO
   * sent it. It replaced a person in a round frame — the person said "a human typed this",
   * which the orange bubble already says; the brand says the same and says WHOSE.
   * Decoration, so it carries no text and takes no clicks — the same mark on
   * every prompt would be read out by a screen reader once per bubble, and it names
   * nothing the orange bubble does not already say. Its MEASURE is the CSS's business: as tall as
   * the STRAIGHT part of the bubble's edge — one line box, starting under the corner radius, so it
   * runs from the end of the top rounding to the start of the bottom one — and 15/11 as wide, which
   * is the artwork's own canvas (the whole logo: the bubble AND the answering caret beside it). The
   * size handed to `icon()` is therefore only the pre-CSS fallback: the stylesheet fills the box it
   * measured (`width: 100%`), so the pin here cannot drift from the layout.
   * Its weight is nobody's: the silhouette is the
   * one FILLED piece of artwork in the panel (media/icons/harny.svg), because a hairline logo
   * beside a solid bubble reads as a smaller thing than the bubble it comments on — reported, and
   * true. The paint is the brand's OWN tan — a literal #d08856, the midpoint of the gradient the
   * logo has always been drawn with, flattened to one value — carried IN the file, so this mark
   * cannot drift from the icon in the activity bar (media/icons/harny-app.svg, same drawing). It is
   * deliberately NOT the bubble's burnt orange (--user-msg): the bubble is the accent, the mark is
   * the brand. A literal and not a var(): the file also shows up where it is opened on its own —
   * the contact sheet loads it as an <img> — and there an unresolved var() paints it black. */
  function userAvatar(): HTMLSpanElement {
    const wrap = document.createElement("span");
    wrap.className = "user-avatar";
    wrap.setAttribute("aria-hidden", "true");
    // 18px is a fallback for the frame before the stylesheet lands: the CSS sizes the box
    // (`height: 1.4em`, `width: calc(1.4em * 15 / 11)`) and the svg fills it.
    wrap.innerHTML = icon("harny", 18);
    return wrap;
  }

  function addMessage(
    role: string,
    content: string,
    attachments?: ViewAttachment[],
    images?: string[],
  ): HTMLDivElement {
    const div = document.createElement("div");
    div.className = "msg " + role;
    if (role === "assistant" || role === "tool") {
      div.innerHTML = renderMarkdown(content || "");
    } else {
      if (role === "user") {
        // Left-aligned, shrink-to-fit text INSIDE a centered bubble: a single
        // character sits in the middle of the min-width bubble, and longer text
        // grows to the bubble edges but stays left-aligned.
        const text = document.createElement("span");
        text.className = "user-text";
        text.textContent = content || "";
        div.appendChild(text);
        // The sign-off (see userAvatar): the marker class is what lets the CSS buy the
        // column it sits in — a mark hanging OUTSIDE the bubble would otherwise be clipped
        // by the panel edge, since the bubble already runs to it. The bubble's own SHAPE is
        // untouched: all four corners stay the base 8px, no tail pointing at the mark.
        div.classList.add("has-avatar");
        div.appendChild(userAvatar());
      } else {
        div.textContent = content || "";
      }
      if (role === "user" && attachments && attachments.length > 0) {
        // The bubble is now wide for a reason of its OWN: an attachment is usually wider
        // than the text, and a shrink-to-fit text block would float in the middle of it,
        // reading as if the message were centred. The marker is what lets the CSS give the
        // text the full width (see `.msg.user.has-attachments > .user-text`), so it starts
        // where the previews do.
        div.classList.add("has-attachments");
        div.appendChild(messageAttachmentRow(attachments, images));
      }
    }
    messages.appendChild(div);
    return div;
  }

  /** Compact duration: 820ms / 3.4s / 1m05s. */
  function fmtDuration(ms: number): string {
    if (ms < 1000) return `${Math.round(ms)}ms`;
    const s = ms / 1000;
    if (s < 60) return `${s.toFixed(1)}s`;
    const m = Math.floor(s / 60);
    return `${m}m${String(Math.round(s % 60)).padStart(2, "0")}s`;
  }

  /** Compact per-turn metrics badge (REAL usage + timings) shown under a bubble. */
  function metaBadge(meta: MessageMeta): HTMLElement | undefined {
    const parts: string[] = [];
    // The MODEL alone. The provider is one hover away (`provider:` in the tooltip) and lives in
    // the selector; this row repeats under EVERY turn, already carries mode + tokens + timings,
    // and is nowrap + ellipsized — the gateway would cost width and say nothing new.
    if (meta.model) parts.push(meta.model);
    if (typeof meta.inputTokens === "number") parts.push(`${fmtTokens(meta.inputTokens)} in`);
    if (typeof meta.outputTokens === "number") parts.push(`${fmtTokens(meta.outputTokens)} out`);
    if (typeof meta.cachedTokens === "number" && meta.cachedTokens > 0)
      parts.push(`⚡ ${fmtTokens(meta.cachedTokens)}`);
    if (typeof meta.durationMs === "number") parts.push(`elapsed ${fmtDuration(meta.durationMs)}`);
    if (typeof meta.ttftMs === "number") parts.push(`first token ${fmtDuration(meta.ttftMs)}`);
    if (parts.length === 0 && !meta.mode) return undefined;
    const el = document.createElement("div");
    // Only the WORD "Build" takes the accent (.msg-meta .meta-mode.build): the rest of
    // the line stays the quiet gray of the model and the counts, so the chip reads as a
    // marker and not as a loud row repeated under half the transcript.
    el.className = "msg-meta";
    if (meta.mode) {
      // The mode leads, as a chip: it is what you SCAN a long transcript for (which turns
      // wrote and which only prepared previews). Older turns have no mode recorded — the
      // chip simply is not there, no placeholder and no "unknown".
      const build = meta.mode === "agent";
      const chip = document.createElement("span");
      chip.className = `meta-mode ${build ? "build" : "analyze"}`;
      chip.textContent = build ? "Build" : "Analyze";
      setTip(chip, build ? "marker.mode.build" : "marker.mode.analyze");
      el.appendChild(chip);
      if (parts.length > 0) el.appendChild(document.createTextNode(" · " + parts.join(" · ")));
    } else {
      el.textContent = parts.join(" · ");
    }
    el.title = [
      meta.mode ? `mode: ${meta.mode === "agent" ? "Build" : "Analyze"}` : "",
      meta.model ? `model: ${meta.model}` : "",
      meta.provider ? `provider: ${meta.provider}` : "",
      meta.contextWindow !== undefined ? `context window: ${meta.contextWindow} tokens` : "",
      meta.maxTokens !== undefined ? `output budget: ${meta.maxTokens} tokens` : "",
      meta.inputTokens !== undefined ? `input: ${meta.inputTokens} tokens` : "",
      meta.outputTokens !== undefined ? `output: ${meta.outputTokens} tokens` : "",
      meta.totalTokens !== undefined ? `total: ${meta.totalTokens} tokens` : "",
      meta.cachedTokens !== undefined ? `cached input: ${meta.cachedTokens} tokens` : "",
      meta.cachedWriteTokens !== undefined ? `cache write: ${meta.cachedWriteTokens} tokens` : "",
      meta.ttftMs !== undefined ? `time to first token: ${meta.ttftMs} ms` : "",
      meta.durationMs !== undefined ? `duration: ${meta.durationMs} ms` : "",
    ]
      .filter(Boolean)
      .join("\n");
    return el;
  }

  /**
   * Append a per-turn metrics badge at the END of the transcript. Used by the
   * live `turnMeta` event: the turn just ended, so the badge is known and can be
   * shown immediately with NO full re-render (no flicker).
   */
  function appendTurnBadge(meta: MessageMeta | undefined): void {
    if (!meta) return;
    const badge = metaBadge(meta);
    if (!badge) return;
    messages.appendChild(badge);
  }

  /**
   * Static note shown when Analyze prepared changes that are NOT applied. It is
   * purely informational: the ACTION (switch to Build) is asked ONCE through the
   * in-panel modal when the previews are created (host side), so no stale button
   * lingers in the transcript or can be clicked on an old turn.
   */
  function addSwitchToBuildBanner(reason: "preview" | "blocked"): void {
    // The user may have switched to Build WHILE this run worked: the switch is PENDING (it
    // lands on the next run), so the previews are still not on disk — but "switch to Build"
    // would name a step they have already taken, and the pill already says Build.
    if (mode() === "agent") return;
    const el = document.createElement("div");
    el.className = "build-cta build-cta-static";
    const text = document.createElement("span");
    text.className = "build-cta-text";
    // Two situations, one note. A preview says "apply these"; a BLOCKED step says "Analyze
    // could not run this at all", which is the opposite of a file waiting on disk — and naming
    // the wrong one would send the reader looking for a change that does not exist.
    text.textContent =
      reason === "blocked"
        ? "This step needs Build — Analyze can only read. Switch to Build and send the request again."
        : "Prepared as previews in Analyze — switch to Build to apply.";
    el.appendChild(text);
    messages.appendChild(el);
  }

  function messageAttachmentRow(attachments: ViewAttachment[], images?: string[]): HTMLDivElement {
    const row = document.createElement("div");
    row.className = "msg-attachments";

    const files = attachments.filter((f) => !f.isImage && typeof f.dataUri !== "string");
    if (files.length > 0) {
      const cards = document.createElement("div");
      cards.className = "msg-attach-files";
      for (const file of files) {
        const card = document.createElement("div");
        card.className = "msg-attach-file";
        card.title = file.size > 0 ? `${file.name} · ${formatBytes(file.size)}` : file.name;
        const badge = document.createElement("div");
        badge.className = "msg-attach-file-icon";
        badge.innerHTML = attachmentIcon(file.name);
        const name = document.createElement("div");
        name.className = "msg-attach-file-name";
        name.textContent = file.name;
        card.append(badge, name);
        if (file.size > 0) {
          const sizeEl = document.createElement("div");
          sizeEl.className = "msg-attach-file-size";
          sizeEl.textContent = formatBytes(file.size);
          card.appendChild(sizeEl);
        }
        cards.appendChild(card);
      }
      row.appendChild(cards);
    }

    let imgIndex = 0;
    for (const file of attachments) {
      const isImg = file.isImage === true || typeof file.dataUri === "string";
      if (!isImg) continue;
      // Live send: the attachment carries its data URI. Re-render: the message's
      // persisted `images` hold the data URIs, in order.
      const dataUri = file.dataUri ?? images?.[imgIndex];
      imgIndex++;
      if (!dataUri) continue;
      const box = document.createElement("div");
      box.className = "msg-attach-img";
      // A THIRD of the CHAT width (not the bubble); drag the handle to resize.
      const width = Math.max(120, Math.round(messages.clientWidth / 3));
      box.style.width = width + "px";
      const img = document.createElement("img");
      img.src = dataUri;
      img.alt = file.name;
      setTip(img, "attach.enlarge");
      img.addEventListener("click", (e) => {
        e.stopPropagation();
        openImageLightbox(dataUri, file.name);
      });
      const cap = document.createElement("div");
      cap.className = "msg-attach-cap";
      cap.textContent = file.name;
      box.append(img, cap);
      row.appendChild(box);
    }
    return row;
  }

  // ── Full-size image lightbox: click a thumbnail to view it large. ──
  let lightboxEl: HTMLDivElement | null = null;

  function ensureLightbox(): HTMLDivElement {
    if (lightboxEl) return lightboxEl;
    const overlay = document.createElement("div");
    overlay.className = "img-lightbox hidden";
    const img = document.createElement("img");
    img.className = "img-lightbox-img";
    overlay.appendChild(img);
    overlay.addEventListener("click", () => closeImageLightbox());
    document.body.appendChild(overlay);
    lightboxEl = overlay;
    return overlay;
  }

  function openImageLightbox(src: string, alt: string): void {
    const overlay = ensureLightbox();
    const img = overlay.querySelector("img") as HTMLImageElement;
    img.src = src;
    img.alt = alt;
    overlay.classList.remove("hidden");
  }

  function closeImageLightbox(): void {
    lightboxEl?.classList.add("hidden");
  }

  /** Is the full-size image on screen? (The Esc ladder closes the top-most overlay: this one.) */
  function isLightboxOpen(): boolean {
    return lightboxEl !== null && !lightboxEl.classList.contains("hidden");
  }

  return {
    addCompactedHint,
    addHarnessMessage,
    addMessage,
    fmtDuration,
    metaBadge,
    appendTurnBadge,
    addSwitchToBuildBanner,
    messageAttachmentRow,
    openImageLightbox,
    closeImageLightbox,
    isLightboxOpen,
  };
}
