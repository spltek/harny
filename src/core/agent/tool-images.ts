import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { classifyContent } from "../tools/binary";
import type { ChatMessage } from "../history/types";
import { turnStartIndex, type VisionCapability } from "./image-eligibility";

/**
 * THE PIXELS A TOOL READ, on their way to the model.
 *
 * `Read` already answers an image with an ADDRESS — "[Image file at: /…/shot.png] (12KB)" — because a
 * tool result cannot carry a picture (the wire accepts image parts on USER messages only). For a
 * model that can see, that note alone is a dead end: the agent has the file in hand and the model
 * gets a string. So the request gains one more message, right after those results, carrying the
 * bytes: a `user` message, because that is the only role the wire turns into a multimodal payload.
 *
 * Four rules, and each of them is a bug avoided:
 *
 *   · AFTER the whole run of tool results, never between them — the wire rules refuse a
 *     conversation whose tool calls are not answered contiguously (conversation-validity.ts).
 *   · The CURRENT turn only, by the same boundary the attachments use: pixels read ten turns ago
 *     are context the model already reasoned about, and re-sending them costs the window on every
 *     request forever.
 *   · Never for a model DECLARED text-only: the 400 is not attempted.
 *   · EVERY withholding says WHY. A picture that was promised and then not sent is the one thing
 *     the model cannot discover on its own: it sees the address and reasons around a hole it
 *     cannot name. So there is no silent `continue` below — four reasons, four notes.
 *
 * Nothing here is STORED. The message exists for one request; the stored history, the transcript
 * and the token estimate all see the same thing (`llmConversation` builds both), and no session
 * grows a base64 copy of every file it ever looked at.
 */
const READ_TOOL = "Read";

/**
 * What ONE image is charged in the request estimate, whatever its file size.
 *
 * The obvious rule — the data URI's length — is off by ~2,500×: attachments are never downscaled,
 * while vision costs roughly 1,000–2,800 tokens per image at ANY size, because providers resize
 * before tiling. Charging the characters would make every rejection look like a size problem, so a
 * 4xx that is really a bad key or a malformed body would pay a whole compaction for it.
 *
 * A flat ceiling is not a compromise here, it is the right SHAPE for the two things it feeds: the
 * request estimate (over-counting costs one compaction, under-counting is what lets a session die —
 * so it sits at the TOP of the real range on purpose) and the per-request image budget below.
 */
export const IMAGE_TOKENS = 2_000;

/** Images ONE REQUEST may carry — a ceiling of practicality, not of budget: each one is a file read
 * plus a base64 encode, and past a handful a model starts answering about the first pictures it saw
 * instead of all of them. The budget below usually bites first; this is the floor under it. */
const MAX_TOOL_IMAGES = 10;

/** What a request may carry when nobody knows the window (no `contextBudget`): the old flat cap,
 * because "unknown" must not mean "unlimited". */
const DEFAULT_TOOL_IMAGES = 4;

/** The share of the usable window images may take. Above this, pixels stop paying for themselves:
 * they are the least dense context in the request. */
const IMAGE_WINDOW_SHARE = 0.1;

/** The most image BYTES one request may carry (raw, before base64's +33%). The wire refuses
 * oversized bodies, so four 15 MB screenshots must not all leave — the count does not protect this,
 * and the per-file limit cannot: the limit belongs to the REQUEST. */
export const MAX_REQUEST_IMAGE_BYTES = 20 * 1024 * 1024;

/** How many bytes are enough to recognise a format: the same head `classifyContent` wants. */
const SNIFF_BYTES = 8192;

/** What an image file IS, from its head, plus how big it is. Policy-free on purpose: the "too big
 * to send" decision belongs to the request, which is the only place that knows what else it carries. */
export interface ImageFacts {
  mime: string;
  bytes: number;
}

export interface ToolImageOptions {
  capability: VisionCapability;
  /** A tool's path argument → the absolute path the TOOL itself resolved (same cwd, same rules). */
  resolve: (path: string) => string;
  /** What is at that path: its MIME from the BYTES, and its size. Undefined when it is not an image
   * at all. Cheap on purpose (a stat and one read of the head) — it is asked even when the pixels
   * will never be sent, because the answer is what a withholding note is made of. */
  facts: (path: string) => ImageFacts | undefined;
  /** The pixels of that file, as a data URI. Only asked for when they will actually be sent. */
  pixels: (path: string) => string | undefined;
  /** The model the request goes to, quoted when the pixels are withheld. */
  model?: string;
  /** The model's usable window, when the host knows it. Decides how many images THIS request may
   * carry (see `imagesAllowed`). Absent or 0 = unknown, and the flat default applies. */
  budget?: number;
}

/**
 * How many images one request may carry on a window of `budget` tokens: a share of the window
 * divided by what one image costs, floored at 1 (a vision model that can never be shown a picture
 * is a bug, not a policy) and capped at {@link MAX_TOOL_IMAGES}.
 *
 * A CONSTANT cannot be right here: 4 images are 4% of a 200k window and 100% of an 8k one — timid
 * where there is room, fatal where there is none, and compaction cannot rescue the small case
 * because injected pixels belong to the current turn and are never compacted.
 */
export function imagesAllowed(budget: number | undefined): number {
  if (!budget || budget <= 0) return DEFAULT_TOOL_IMAGES;
  const affording = Math.floor((budget * IMAGE_WINDOW_SHARE) / IMAGE_TOKENS);
  return Math.max(1, Math.min(MAX_TOOL_IMAGES, affording));
}

/**
 * The conversation with a `user` message of pixels after each current-turn `Read` of an image — and,
 * for every image that is NOT sent, a note in its result that says which of the four reasons it was.
 *
 * Returns the SAME array when there is nothing to add (the common case: called on every request).
 */
export function withToolImagePixels(
  messages: ChatMessage[],
  opts: ToolImageOptions,
): { messages: ChatMessage[]; injected: number; withheld: number } {
  const textOnly = opts.capability === "no";
  const start = turnStartIndex(messages);
  const allowed = imagesAllowed(opts.budget);
  /** Insertions keyed by the index of the LAST result they follow. */
  const inserts = new Map<number, ChatMessage>();
  /** Results that gain a note instead: keyed by their own index. */
  const replaces = new Map<number, ChatMessage>();
  const seen = new Set<string>();
  let injected = 0;
  let withheld = 0;
  // PER REQUEST, not per run: a turn with three tool loops that read four images each must not
  // send twelve. The counter lives out here for exactly that reason.
  let sent = 0;
  let bytes = 0;

  /** The one place a picture is refused: the reason goes into the result, never into silence. */
  const withhold = (index: number, path: string, reason: WithheldReason, facts: ImageFacts): void => {
    seen.add(path);
    withheld++;
    replaces.set(index, {
      ...messages[index],
      content: `${messages[index].content}\n\n${withheldNote(path, reason, { facts, model: opts.model, allowed, sent, bytes })}`,
    });
  };

  for (let i = Math.max(0, start); i < messages.length; i++) {
    const m = messages[i];
    if (m.role !== "assistant") continue;
    const reads = (m.toolCalls ?? []).filter((tc) => tc.name === READ_TOOL);
    if (reads.length === 0) continue;
    // The contiguous run of results that answers this turn. Empty = the call is still running:
    // there is nothing to annotate yet.
    let end = i + 1;
    while (end < messages.length && messages[end].role === "tool") end++;
    if (end === i + 1) continue;
    const byId = new Map(reads.filter((tc) => tc.id).map((tc) => [tc.id as string, tc]));
    const paths: string[] = [];
    const images: string[] = [];
    for (let j = i + 1; j < end; j++) {
      const call = byId.get(messages[j].toolCallId ?? "");
      if (!call) continue;
      const arg = typeof call.arguments?.path === "string" ? call.arguments.path : "";
      if (!arg) continue;
      const path = opts.resolve(arg);
      // The same image read twice in one turn is one image on the wire — and one note at most.
      if (seen.has(path)) continue;
      // The bytes say whether this is a picture at all: a `.png` of HTML is neither sent nor
      // explained, because nothing was promised to begin with.
      const facts = opts.facts(path);
      if (!facts) continue;
      if (textOnly) {
        withhold(j, path, "text-only", facts);
        continue;
      }
      if (sent >= allowed) {
        withhold(j, path, "over-count", facts);
        continue;
      }
      if (bytes + facts.bytes > MAX_REQUEST_IMAGE_BYTES) {
        withhold(j, path, "over-bytes", facts);
        continue;
      }
      const uri = opts.pixels(path);
      if (!uri) {
        // It IS an image, so it was promised; it just cannot be read any more. Still not silence.
        withhold(j, path, "unreadable", facts);
        continue;
      }
      seen.add(path);
      sent++;
      bytes += facts.bytes;
      paths.push(path);
      images.push(uri);
    }
    if (images.length === 0) continue;
    injected += images.length;
    inserts.set(end - 1, {
      role: "user",
      content:
        images.length === 1
          ? `[Image read by the Read tool: ${paths[0]}]`
          : `[Images read by the Read tool: ${paths.join(", ")}]`,
      images,
      timestamp: Date.now(),
      // Injected by the SYSTEM, not typed by the user: the same marker a loop-guard nudge wears, so
      // this can never be mistaken for a new turn by anything reading the view.
      harness: true,
    });
  }

  if (inserts.size === 0 && replaces.size === 0) return { messages, injected: 0, withheld: 0 };
  const out: ChatMessage[] = [];
  for (const [i, m] of messages.entries()) {
    out.push(replaces.get(i) ?? m);
    const insert = inserts.get(i);
    if (insert) out.push(insert);
  }
  return { messages: out, injected, withheld };
}

/** Why a promised picture is not in the request. Every one of them gets a note. */
type WithheldReason = "text-only" | "over-count" | "over-bytes" | "unreadable";

interface WithheldContext {
  facts: ImageFacts;
  model: string | undefined;
  /** How many images this request may carry (see `imagesAllowed`). */
  allowed: number;
  /** How many are already in it, and how many bytes. */
  sent: number;
  bytes: number;
}

/** What a withheld picture leaves behind: the reason, the way out, and where the file is. */
function withheldNote(path: string, reason: WithheldReason, ctx: WithheldContext): string {
  const at = `The file is at \`${path}\``;
  switch (reason) {
    case "text-only":
      return (
        `[This image was NOT sent: model "${ctx.model ?? "unknown"}" declares no image input (text-only). ` +
        `${at} — read it as text if it is a document, or tell the user you cannot see it instead of ` +
        `guessing at its content]`
      );
    case "over-count":
      return (
        `[This image was NOT sent: the request already carries ${ctx.allowed} ` +
        `image${ctx.allowed === 1 ? "" : "s"}, which is the limit for this model's window ` +
        `(~${IMAGE_TOKENS} tokens each). ${at} — read it in a later turn, one at a time, or say what ` +
        `you need it for]`
      );
    case "over-bytes":
      return (
        `[This image was NOT sent: it is ${megabytes(ctx.facts.bytes)}, and this request is already ` +
        `carrying ${megabytes(ctx.bytes)} of the ${megabytes(MAX_REQUEST_IMAGE_BYTES)} one request may ` +
        `hold. ${at} — downscale it first (\`sips -Z 1568\`, or \`magick -resize 1568x1568\`) and read ` +
        `it again]`
      );
    default:
      return (
        `[This image was NOT sent: it is an image (${ctx.facts.mime}), but its bytes could not be ` +
        `read — gone, empty, or not a regular file any more. ${at}, if you want to check]`
      );
  }
}

function megabytes(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

/**
 * The pixels of an image file as a data URI, or undefined when there is nothing sendable there.
 *
 * The type comes from the BYTES, never from the extension (`classifyContent`): a `.png` that is
 * really the HTML of a failed download would otherwise be shipped to the provider as an image and
 * rejected as a malformed request — breaking a whole turn over a file that was never a picture.
 */
export function imageFilePixels(path: string): string | undefined {
  try {
    const size = statSync(path).size;
    // Nothing bigger than a whole request can ever be sent, so this is also the memory guard: the
    // file is read entire and base64'd, ~2.3× its size in flight. The per-request budget upstream
    // refuses it with a note; this is the last line, not the decision.
    if (size === 0 || size > MAX_REQUEST_IMAGE_BYTES) return undefined;
    const bytes = readFileSync(path);
    const type = classifyContent(bytes.subarray(0, SNIFF_BYTES));
    if (type.kind !== "image" || !type.mime) return undefined;
    return `data:${type.mime};base64,${bytes.toString("base64")}`;
  } catch {
    return undefined; // gone, unreadable, a directory: none of these are a reason to fail a turn
  }
}

/**
 * What is at this path: its MIME from the BYTES, and its size — or undefined when it is not an image.
 *
 * The cheap half of the pair: only the head is read, because the question "is this a picture at
 * all" is asked even when the answer is "and this model will never see it". Size is NOT a reason to
 * answer undefined: "not an image" and "too big for this request" are different answers, and only
 * the caller knows what the request can hold.
 */
export function imageFileFacts(path: string): ImageFacts | undefined {
  try {
    const bytes = statSync(path).size;
    if (bytes === 0) return undefined;
    const head = Buffer.alloc(Math.min(bytes, SNIFF_BYTES));
    const fd = openSync(path, "r");
    try {
      const read = readSync(fd, head, 0, head.length, 0);
      const type = classifyContent(head.subarray(0, read));
      return type.kind === "image" && type.mime ? { mime: type.mime, bytes } : undefined;
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}
