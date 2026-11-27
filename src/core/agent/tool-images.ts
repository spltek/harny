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
 * Three rules, and each of them is a bug avoided:
 *
 *   · AFTER the whole run of tool results, never between them — the wire rules refuse a
 *     conversation whose tool calls are not answered contiguously (conversation-validity.ts).
 *   · The CURRENT turn only, by the same boundary the attachments use: pixels read ten turns ago
 *     are context the model already reasoned about, and re-sending them costs the window on every
 *     request forever.
 *   · Never for a model DECLARED text-only: the 400 is not attempted.
 *
 * Nothing here is STORED. The message exists for one request; the stored history, the transcript
 * and the token estimate all see the same thing (`llmConversation` builds both), and no session
 * grows a base64 copy of every file it ever looked at.
 */
const READ_TOOL = "Read";

/** Images one injected message may carry. A batch of Reads is not a gallery, and every image is
 * ~2k tokens of window (see IMAGE_TOKENS): past a handful the pixels stop paying for themselves. */
const MAX_TOOL_IMAGES = 4;

/** Nothing bigger than this is sent as an image (providers refuse the request, not the file). */
export const MAX_TOOL_IMAGE_BYTES = 15 * 1024 * 1024;

/** How many bytes are enough to recognise a format: the same head `classifyContent` wants. */
const SNIFF_BYTES = 8192;

export interface ToolImageOptions {
  capability: VisionCapability;
  /** A tool's path argument → the absolute path the TOOL itself resolved (same cwd, same rules). */
  resolve: (path: string) => string;
  /** The MIME of an image file, from its BYTES; undefined when there is nothing sendable there.
   * Cheap on purpose: it answers "is this an image at all", which the note below needs even when
   * the pixels will not be sent. */
  type: (path: string) => string | undefined;
  /** The pixels of that file, as a data URI. Only asked for when they will actually be sent. */
  pixels: (path: string) => string | undefined;
  /** The model the request goes to, quoted when the pixels are withheld. */
  model?: string;
}

/**
 * The conversation with a `user` message of pixels after each current-turn `Read` of an image — and,
 * for a model that cannot take them, a note that says so in place of the silence.
 *
 * Returns the SAME array when there is nothing to add (the common case: called on every request).
 */
export function withToolImagePixels(
  messages: ChatMessage[],
  opts: ToolImageOptions,
): { messages: ChatMessage[]; injected: number; withheld: number } {
  const textOnly = opts.capability === "no";
  const start = turnStartIndex(messages);
  /** Insertions keyed by the index of the LAST result they follow. */
  const inserts = new Map<number, ChatMessage>();
  /** Results that gain a note instead: keyed by their own index. */
  const replaces = new Map<number, ChatMessage>();
  const seen = new Set<string>();
  let injected = 0;
  let withheld = 0;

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
    for (let j = i + 1; j < end && images.length < MAX_TOOL_IMAGES; j++) {
      const call = byId.get(messages[j].toolCallId ?? "");
      if (!call) continue;
      const arg = typeof call.arguments?.path === "string" ? call.arguments.path : "";
      if (!arg) continue;
      const path = opts.resolve(arg);
      // The same image read twice in one turn is one image on the wire.
      if (seen.has(path)) continue;
      // The bytes say whether this is a picture at all: a `.png` of HTML is neither sent nor
      // explained, because nothing was promised to begin with.
      if (!opts.type(path)) continue;
      if (textOnly) {
        // It IS an image, and this model will never see it: the result says WHY and names the
        // file, so the model stops guessing instead of reasoning about a picture it lacks.
        seen.add(path);
        withheld++;
        replaces.set(j, {
          ...messages[j],
          content: `${messages[j].content}\n\n${withheldNote(path, opts.model)}`,
        });
        continue;
      }
      const uri = opts.pixels(path);
      if (!uri) continue; // unreadable or past the size cap: the note stays the only trace
      seen.add(path);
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

/** What a withheld picture leaves behind: the reason, the model's name, and where the file is. */
function withheldNote(path: string, model: string | undefined): string {
  return (
    `[This image was NOT sent: model "${model ?? "unknown"}" declares no image input (text-only). ` +
    `The file is at \`${path}\` — read it as text if it is a document, or tell the user you cannot ` +
    `see it instead of guessing at its content]`
  );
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
    if (size === 0 || size > MAX_TOOL_IMAGE_BYTES) return undefined;
    const bytes = readFileSync(path);
    const type = classifyContent(bytes.subarray(0, SNIFF_BYTES));
    if (type.kind !== "image" || !type.mime) return undefined;
    return `data:${type.mime};base64,${bytes.toString("base64")}`;
  } catch {
    return undefined; // gone, unreadable, a directory: none of these are a reason to fail a turn
  }
}

/**
 * The MIME of an image file, from its BYTES, or undefined when it is not one.
 *
 * The cheap half of the pair: only the head is read, because the question "is this a picture at
 * all" is asked even when the answer is "and this model will never see it".
 */
export function imageFileType(path: string): string | undefined {
  try {
    const size = statSync(path).size;
    if (size === 0 || size > MAX_TOOL_IMAGE_BYTES) return undefined;
    const head = Buffer.alloc(Math.min(size, SNIFF_BYTES));
    const fd = openSync(path, "r");
    try {
      const read = readSync(fd, head, 0, head.length, 0);
      const type = classifyContent(head.subarray(0, read));
      return type.kind === "image" ? type.mime : undefined;
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}
