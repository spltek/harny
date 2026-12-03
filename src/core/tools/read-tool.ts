import type { FileSystem } from "./file-system";
import { formatSize, resolvePath } from "./path-utils";
import { detectBinary, describeBinary, isBinaryText, classifyContent } from "./binary";
import { byteWindow, hexDump, hexFooter } from "./hex-view";
import type { Tool, ToolDefinition, ToolResult } from "./tool";

export class ReadTool implements Tool {
  readonly name = "Read";
  readonly analyzePolicy = "read-only" as const;
  readonly cacheable = true;
  readonly definition: ToolDefinition = {
    name: "Read",
    description:
      "Reads a file from the local filesystem. This tool can also read image files when called with the appropriate path. Formats supported: jpeg/jpg, png, gif, webp.\n\n" +
      "A binary file is named, not displayed (a hex view of 1 KB of an ELF would be mostly padding). To see the BYTES, ask for a window: " +
      '{"path": "x.bin", "byte_offset": 0, "byte_limit": 256} prints an xxd-shaped hex dump with an offset column and an ASCII gutter — ' +
      "the projection that stands in for `xxd`, and the way to read a header field, a magic number or a section table at a known offset.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path, absolute or relative to the working directory." },
        offset: {
          type: "integer",
          description:
            "The line number to start reading from. Positive values are 1-indexed from the start of the file. Negative values count backwards from the end (e.g. -1 is the last line). Only provide if the file is too large to read at once.",
        },
        limit: {
          type: "integer",
          description: "The number of lines to read. Only provide if the file is too large to read at once.",
        },
        byte_offset: {
          type: "integer",
          description:
            'Start of a BYTE window (hex view instead of lines). 0 or more, counted from the start of the file; a hex string such as "0x3a0" is accepted too (so no numeric `minimum` here: it would reject the string the schema has to allow). Works on any file, including one Read would otherwise only name.',
        },
        byte_limit: {
          type: "integer",
          minimum: 1,
          description:
            "How many bytes the hex view shows: default 256, capped at 1024. Never combine with offset/limit, which count lines.",
        },
      },
      required: ["path"],
    },
  };

  constructor(
    private fs: FileSystem,
    private cwd: () => string,
  ) {}

  execute(args: Record<string, unknown>): ToolResult {
    const pathArg = args.path as string | undefined;
    if (!pathArg) {
      return {
        content:
          'Tool Read requires the argument "path" (absolute file path, string). Call again with {"path": "/abs/path/file"}.',
        isError: true,
      };
    }
    const filePath = resolvePath(pathArg, this.cwd());
    if (!this.fs.exists(filePath)) {
      return { content: `File not found: ${filePath}`, isError: true };
    }
    // A BYTE call is answered before any classification: the whole point of asking for bytes is the
    // file Read would otherwise only name, so an escape hatch behind a refusal would be no hatch.
    const window = byteWindow(args);
    if (window && "error" in window) {
      return { content: `Read: ${window.error}`, isError: true };
    }
    if (window) {
      return this.hexView(filePath, window);
    }
    try {
      // Content-based detection first: the magic bytes identify the type (so
      // the model knows WHAT it is) and stop binary garbage from being shown.
      // It also decides whether this IS an image: the note below is an ADDRESS the agent may turn
      // back into pixels, so announcing one on a `.png` that is really an HTML error page would
      // promise a picture that no provider will take (see tool-images.ts).
      const head = this.fs.readBytes(filePath, 8192);
      if (classifyContent(head).kind === "image") {
        return {
          content: `[Image file at: ${filePath}] (${formatSize(this.fs.size(filePath))})`,
          isError: false,
        };
      }
      const info = detectBinary(head);
      if (info.binary) {
        return {
          content:
            `⚠️ ${describeBinary(info)} file (${formatSize(this.fs.size(filePath))}) — content not displayed. ` +
            'It is still readable as BYTES: call again with "byte_offset": 0 (and "byte_limit" for a longer window).',
          isError: false,
        };
      }
      const content = this.fs.readText(filePath);
      // Fallback for a binary whose signature is beyond the sampled head.
      if (isBinaryText(content)) {
        return {
          content:
            `⚠️ Binary file (${formatSize(this.fs.size(filePath))}) — content not displayed. ` +
            'It is still readable as BYTES: call again with "byte_offset": 0.',
          isError: false,
        };
      }
      // A file ending with "\n" would split() into a phantom empty line that
      // shifts NEGATIVE offsets by one (-1 would hit the empty element and
      // return nothing). Drop it so -1 = the real last line, as documented.
      const lines = content.endsWith("\n") ? content.slice(0, -1).split("\n") : content.split("\n");
      const offset = args.offset as number | undefined;
      const limit = args.limit as number | undefined;

      let start: number;
      if (offset !== undefined && offset < 0) {
        start = Math.max(0, lines.length + offset);
      } else {
        start = (offset || 1) - 1;
      }
      const end = limit ? start + limit : lines.length;

      const result = lines.slice(start, end).join("\n");
      const truncated =
        end < lines.length ? `${result}\n\n[Truncated: lines ${start + 1}-${end} of ${lines.length}]` : result;
      return { content: truncated, isError: false };
    } catch (err: any) {
      return { content: `Error reading file: ${err.message}`, isError: true };
    }
  }

  /**
   * The byte view: a window of the file as hex.
   *
   * Kept out of `execute` so the text path stays what it was — this branch has its own failure mode
   * (a window past the end) and its own footer, and mixing the two in one `try` would make a read
   * error indistinguishable from a bad offset.
   */
  private hexView(filePath: string, window: { offset: number; length: number; asked: number }): ToolResult {
    const total = this.fs.size(filePath);
    if (window.offset >= total) {
      return {
        content:
          `Read: byte_offset ${window.offset} is past the end — ${filePath} is ${total} ` +
          `byte${total === 1 ? "" : "s"} (${formatSize(total)}).`,
        isError: true,
      };
    }
    const bytes = this.fs.readBytes(filePath, window.length, window.offset);
    const footer = hexFooter({ offset: window.offset, shown: bytes.length, total, asked: window.asked });
    return { content: `${hexDump(bytes, window.offset)}\n\n${footer}`, isError: false };
  }
}
