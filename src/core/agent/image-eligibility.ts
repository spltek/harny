import { assetPaths } from "../history/asset-paths";
import type { ChatMessage } from "../history/types";

/**
 * What the model can ACTUALLY see, collapsed from the declared modalities.
 *
 * `"unknown"` is a first-class answer, not a hole. A provider that declares nothing — every
 * OpenAI-compatible endpoint whose `models` entries never filled `input` — is not a provider
 * that refuses images: treating silence as blindness would stop sending pixels to setups that
 * work today. Only a DECLARED list without `"image"` withholds.
 */
export type VisionCapability = "yes" | "no" | "unknown";

/** Fold `config.json`'s per-model input modalities into the one question we ask. An entry
 * without `"image"` is a DECLARATION of text-only, not an absence of information. */
export function visionCapability(
  modalities: Record<string, string[]> | undefined,
  model: string | undefined,
): VisionCapability {
  if (!model) return "unknown";
  const declared = modalities?.[model];
  if (!declared || declared.length === 0) return "unknown";
  return declared.includes("image") ? "yes" : "no";
}

/** Why a message's pixels were withheld. */
export type ImageWithheldReason = "earlier-turn" | "text-only";

/** How many messages lost their pixels, per reason (the caller logs it). */
export interface ImageWithheldTally {
  earlierTurn: number;
  textOnly: number;
}

export interface ImageEligibilityOptions {
  capability: VisionCapability;
  /** The model the request goes to, quoted in the note so the reason is not a mystery. */
  model?: string;
  /**
   * Turns a PASTED image (bytes that never had a path) into a file, so a withheld one leaves an
   * ADDRESS behind instead of telling the model to ask the user to attach it again.
   *
   * INJECTED, not imported: this module derives and decides, it does not write. A caller with no
   * scratch directory simply passes nothing, and the note falls back to naming the transcript as
   * the only place the bytes still live.
   */
  materialize?: (dataUri: string) => string | undefined;
}

/** How many file paths a note lists before it stops: the note is a signpost, not an inventory. */
const MAX_LISTED_FILES = 3;

/**
 * The index of the message that OPENED the turn being served: the last thing the user actually
 * typed. Everything before it belongs to a previous turn and keeps its PROVENANCE (the text,
 * the file path), not its pixels.
 *
 * A `steer` message does NOT open a turn. It is injected MID-RUN, so letting it move the
 * boundary would make the image the model is working on disappear in the middle of the work —
 * the exact moment the pixels are still needed.
 *
 * Harness and synthetic prompts are not typed by the user at all (loop guard, delegation,
 * compaction): they are injected by the system, so they are not openings either. A compaction
 * that lands mid-run must not close a turn the user is still in.
 *
 * No opening found → `0`. With no boundary there is nothing proven "earlier", and the rule
 * that withholds pixels must never fire on a guess.
 */
export function turnStartIndex(messages: readonly ChatMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "user") continue;
    if (m.steer || m.harness || m.synthetic) continue;
    return i;
  }
  return 0;
}

/**
 * The conversation as the LLM should SEE it, with images narrowed to what this turn and this
 * model can use.
 *
 * Two independent filters, applied per REQUEST (so a mid-session model switch degrades this
 * turn, not the session):
 *
 *   · a model DECLARED as text-only gets no pixels at all — the 400 is not attempted;
 *   · images from an earlier turn are not re-sent — only the current turn's do, so a session
 *     does not carry every screenshot it ever saw into every request.
 *
 * Withholding is never silent: the message's `content` gains a bracketed note naming how many
 * images, why, and the file they live in — the address survives even when the pixels do not,
 * so the model can still ask to read the file. The note lands in this VIEW only: the stored
 * history, the transcript and the bubble keep their images.
 *
 * Returns the SAME array when nothing changes (the common case, called on every request).
 */
export function withImageEligibility(
  messages: ChatMessage[],
  opts: ImageEligibilityOptions,
): { messages: ChatMessage[]; withheld: ImageWithheldTally } {
  const withheld: ImageWithheldTally = { earlierTurn: 0, textOnly: 0 };
  if (!messages.some((m) => (m.images?.length ?? 0) > 0)) return { messages, withheld };

  const start = turnStartIndex(messages);
  let out: ChatMessage[] | undefined;
  messages.forEach((m, i) => {
    // USER messages only. Images on any other role are a MALFORMED history (the wire rules refuse
    // it and say it is a Harny bug); quietly deleting them here would hide the corruption instead,
    // and the note below would be a lie — nobody "attached" them in a turn.
    if (m.role !== "user") return;
    if ((m.images?.length ?? 0) === 0) return;
    const reason: ImageWithheldReason | undefined =
      opts.capability === "no" ? "text-only" : i < start ? "earlier-turn" : undefined;
    if (!reason) return;
    if (reason === "text-only") withheld.textOnly++;
    else withheld.earlierTurn++;
    if (!out) out = [...messages];
    const note = withheldNote(m, reason, opts);
    out[i] = { ...m, images: undefined, content: m.content ? `${m.content}\n\n${note}` : note };
  });
  return { messages: out ?? messages, withheld };
}

/** The note a withheld image leaves behind: how many, WHY, and where the file is. */
function withheldNote(m: ChatMessage, reason: ImageWithheldReason, opts: ImageEligibilityOptions): string {
  const n = m.images?.length ?? 0;
  const noun = n === 1 ? "image" : "images";
  const files = assetPaths(m, opts.materialize);
  const provenance =
    files.length === 0
      ? "the transcript keeps them, but no file path was recorded"
      : `the transcript keeps the file${files.length === 1 ? "" : "s"} ${listPaths(files)}`;
  if (reason === "text-only") {
    return (
      `[${n} ${noun} NOT sent — model "${opts.model ?? "unknown"}" declares no image input (text-only); ` +
      `${provenance}. Switch to a vision model to have them seen, or read the file if it is a document]`
    );
  }
  // "Ask the user again" is the LAST resort: a materialized paste HAS an address, and suggesting a
  // re-attach to a model that can Read the file is telling it to give up on a capability it has.
  const reattach = files.length === 0 ? ", or ask the user to re-attach it" : "";
  return (
    `[${n} ${noun} NOT sent — attached in an EARLIER turn, and only the current turn's images travel; ` +
    `${provenance}. Read one if that context still matters${reattach}]`
  );
}

/** The paths a note can afford to print: a signpost, not an inventory (`MAX_LISTED_FILES`). */
function listPaths(files: string[]): string {
  const shown = files.slice(0, MAX_LISTED_FILES);
  const rest = files.length - shown.length;
  return shown.map((p) => `\`${p}\``).join(", ") + (rest > 0 ? ` and ${rest} more` : "");
}
