import { basename } from "node:path";
import { readFileSync } from "node:fs";
import type { FileSystem } from "../core/tools/file-system";
import { formatSize, isImagePath } from "../core/tools/path-utils";
import { classifyContent, describeBinary, isBinaryText, type BinaryInfo, type ContentType } from "../core/tools/binary";
import type { AttachmentInfo, AttachmentPart } from "./attachment-types";

const MAX_ATTACHMENT_CHARS = 30000;
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;

export interface AttachmentContext {
  /** Text context (file contents / image notes) prepended to the user message. */
  text: string;
  /** Data URIs of attached images, sent as multimodal content to the LLM. */
  images: string[];
  /** Per-attachment parts, indexed to match the numbered list in `text`, so a
   * sub-agent can be given only the attachments its sub-task needs. */
  parts: AttachmentPart[];
}

/**
 * Picks files through a dialog and builds the LLM context from them:
 * text files become code blocks, images become data-URI content parts.
 * The dialog function is injected so the service stays testable.
 */
export class AttachmentService {
  constructor(
    private fs: FileSystem,
    private pickDialog: () => Promise<string[] | undefined>,
  ) {}

  async pick(): Promise<AttachmentInfo[]> {
    const paths = await this.pickDialog();
    if (!paths || paths.length === 0) return [];
    return this.fromPaths(paths);
  }

  /** Metadata for known paths (used by the file dialog AND a pasted path/URI).
   *  Missing paths are dropped, and so is anything that is not a FILE: a directory has no content
   *  to attach, and keeping it meant a chip named after the folder whose only payload, one turn
   *  later, was a note saying its content was not available. `refusalReason` says WHICH of the two
   *  happened, so the panel can refuse out loud (a folder dragged from the Explorer is a real
   *  gesture, not a typo). */
  fromPaths(paths: readonly string[]): AttachmentInfo[] {
    const out: AttachmentInfo[] = [];
    for (const raw of paths) {
      const path = typeof raw === "string" ? raw.trim() : "";
      if (path.length === 0 || !this.fs.exists(path) || this.fs.isDirectory(path)) continue;
      let size: number;
      try {
        size = this.fs.size(path);
      } catch {
        continue; // exists but cannot be stat'ed (permissions): same as missing, and said out loud
      }
      // WHAT the file is comes from its BYTES; the extension is only the last-resort hint
      // for a file that cannot be sniffed at all (unreadable). Trusting the name first is
      // how a `.png` that is really an HTML error page was offered as a thumbnail.
      const type = this.classify(path);
      const isImage = type ? type.kind === "image" : isImagePath(path);
      // Images carry an inline data URI so the webview can preview them
      // (thumbnail + lightbox) without any host round-trip.
      const dataUri = isImage ? this.imageDataUri(path, size, type?.mime) : undefined;
      out.push({ name: basename(path), path, size, isImage, ...(dataUri ? { dataUri } : {}) });
    }
    return out;
  }

  /** Why `fromPaths` refuses a path, as a REASON and not a sentence: the prose belongs to the
   *  webview, which is where the reader is looking (and where every other line of it lives). */
  refusalReason(path: string): "missing" | "folder" | "unreadable" {
    if (!this.fs.exists(path)) return "missing";
    if (this.fs.isDirectory(path)) return "folder";
    return "unreadable"; // a real file that `fromPaths` still could not take (size/read failed)
  }

  async buildContext(files: AttachmentInfo[]): Promise<AttachmentContext> {
    const textParts: string[] = [];
    const images: string[] = [];
    const parts: AttachmentPart[] = [];

    // Per-attachment kind for the numbered header, indexed like `files`.
    const kinds: string[] = [];

    for (const [i, f] of files.entries()) {
      // ONE decision, taken from the BYTES. `f.isImage` is a hint only: it comes from the
      // picker (which now sniffs too) or from a clipboard image, which has no file at all.
      const type = f.path && f.content === undefined ? this.classify(f.path) : undefined;
      const isImage = type ? type.kind === "image" : f.isImage;
      // Header label, from the SAME decision. A pasted file whose content never arrived over
      // the protocol is labelled "binary" so it matches its own note: the orchestrator must
      // not offer as "text" something whose text is not in the prompt.
      const contentMissing = f.content === undefined && !f.path;
      const binary = type?.kind === "binary" || contentMissing;
      kinds[i] = isImage ? "image" : binary ? "binary" : "text";
      if (isImage) {
        const where = f.path ? ` at ${f.path}` : " (pasted from clipboard)";
        const note = `[Image attached: ${f.name} (${formatSize(f.size)})${where}]`;
        // Clipboard images arrive as a data URI (no file on disk); file images
        // are read from their path.
        const dataUri = f.dataUri ?? this.imageDataUri(f.path, f.size, type?.mime);
        parts.push({ name: f.name, isImage: true, ...(dataUri ? { dataUri } : {}) });
        if (dataUri) {
          images.push(dataUri);
          textParts.push(note);
        } else {
          textParts.push(`${note} — could not be read or is too large (max 15MB)`);
        }
        continue;
      }
      // Inline text (a pasted text file) OR a real file read from disk.
      let content: string | undefined = f.content;
      // The classification already decoded the head: never inline binary garbage.
      // The model is told WHAT the file is so it can plan (read it in Build).
      if (content === undefined && type?.kind === "binary") {
        parts.push({ name: f.name, isImage: false });
        textParts.push(
          this.binaryNote(f.name, f.size, { binary: true, ...(type.format ? { format: type.format } : {}) }),
        );
        continue;
      }
      if (content === undefined) {
        if (!f.path) {
          parts.push({ name: f.name, isImage: false });
          textParts.push(
            `[Attached file "${f.name}" (${formatSize(f.size)}) could not be included: its content is not ` +
              "available (binary file or unsupported over the chat protocol)]",
          );
          continue;
        }
        try {
          content = this.fs.readText(f.path);
        } catch {
          parts.push({ name: f.name, isImage: false });
          textParts.push(`[Could not read file: ${f.name}]`);
          continue;
        }
      }
      // Fallback for a binary whose signature is beyond the sampled head.
      if (isBinaryText(content)) {
        kinds[i] = "binary";
        parts.push({ name: f.name, isImage: false });
        textParts.push(this.binaryNote(f.name, f.size, { binary: true }));
        continue;
      }
      if (content.length > MAX_ATTACHMENT_CHARS) {
        content = content.slice(0, MAX_ATTACHMENT_CHARS) + "\n\n[Content truncated...]";
      }
      parts.push({ name: f.name, isImage: false, text: content });
      textParts.push(`Attached file "${f.name}":\n\`\`\`\n${content}\n\`\`\``);
    }

    // Numbered list so the orchestrator can reference attachments per sub-task
    // (`Delegate.attachments: [n]`); the order matches `parts`.
    const header =
      files.length > 0
        ? `[User attachments — reference them by number in Delegate "attachments"]\n` +
          files.map((f, i) => `${i + 1}. "${f.name}" (${kinds[i] ?? "text"})`).join("\n") +
          "\n\n"
        : "";

    return { text: header + textParts.join("\n\n"), images, parts };
  }

  /** `data:` URI for an image, with the MIME taken from the BYTES. A missing `mime` means
   * "not an image we can send": we never guess one, because `image/png` declared over an
   * HTML body is rejected by the provider as an invalid image and reads like a model bug. */
  private imageDataUri(path: string, size: number, mime: string | undefined): string | undefined {
    if (size <= 0 || size > MAX_IMAGE_BYTES || !mime) return undefined;
    try {
      const base64 = readFileSync(path).toString("base64");
      return `data:${mime};base64,${base64}`;
    } catch {
      return undefined;
    }
  }

  /** First bytes → what the file is. `undefined` when it cannot be read at all, which is
   * NOT the same as "text": the caller falls back to the hint instead of guessing. */
  private classify(path: string): ContentType | undefined {
    try {
      return classifyContent(this.fs.readBytes(path, 8192));
    } catch {
      return undefined;
    }
  }

  /** Clear, actionable note for a binary attachment: says WHAT it is and how to
   * proceed (Build), instead of inlining undecodable bytes. */
  private binaryNote(name: string, size: number, info: BinaryInfo): string {
    return (
      `[Attached ${describeBinary(info)} file "${name}" (${formatSize(size)}) — binary, content not inlined. ` +
      "To read or change it, switch to Build and use a script/tool for that format.]"
    );
  }
}
