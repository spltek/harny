import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HttpClient, HttpResponse } from "../llm/http-client";
import { BINARY_SAMPLE_BYTES, classifyContent, decodeText, type ContentType } from "./binary";
import { safeSlice, toolOutputCapChars, truncationNote } from "./output-budget";
import { formatSize } from "./path-utils";
import { describeFetchError, normalizeUrl } from "./url-utils";
import type { Tool, ToolContext, ToolDefinition, ToolResult } from "./tool";

/** How many bytes of a body are KEPT. Past this the download is CANCELLED.
 *
 * `fetch`'s `text()` reads to the end, so a mislabelled 500MB video used to be buffered whole in
 * the extension host's memory to then hand the model a first page of mojibake. */
const MAX_BODY_BYTES = 5 * 1024 * 1024;

/** How many characters of a TEXT body go into the context; the model's budget can lower it. */
const MAX_TEXT_CHARS = 10_000;

/** Extension for a materialised binary body, from the CONTENT (never from the URL: a `.png` that
 * is really a Cloudflare challenge page is exactly the lie this avoids). */
const EXT_BY_FORMAT: Readonly<Record<string, string>> = {
  PNG: ".png",
  JPEG: ".jpg",
  GIF: ".gif",
  WEBP: ".webp",
  PDF: ".pdf",
  ZIP: ".zip",
  GZIP: ".tar.gz",
  BZIP2: ".bz2",
  XZ: ".xz",
  ZSTD: ".zst",
  "7Z": ".7z",
  RAR: ".rar",
  ELF: ".elf",
  MACHO: ".macho",
  WASM: ".wasm",
  SQLITE: ".sqlite",
  OLE2: ".ole2",
  TAR: ".tar",
};

export class WebFetchTool implements Tool {
  readonly name = "WebFetch";
  /** Read-only for Analyze, but NOT cacheable: the page can change between two calls.
   *
   * The only thing it ever writes is a NON-TEXT body, into Harny's own media directory — never
   * the workspace: the fetch stays read-only with respect to the user's code. */
  readonly analyzePolicy = "read-only" as const;
  readonly definition: ToolDefinition = {
    name: "WebFetch",
    description:
      "Fetch content from a specified URL and return its contents in a readable markdown format. Use this tool when you need to retrieve and analyze web content. A body that is NOT text (image, PDF, archive, executable) is never pasted as garbage: it is saved to disk and the path is returned, so it can be inspected with xxd/strings/file.",
    parameters: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "The URL to fetch. The content will be converted to a readable markdown format.",
        },
      },
      required: ["url"],
    },
  };

  constructor(
    private http: HttpClient,
    /** Where a NON-TEXT body is materialised. The SYSTEM's scratch directory by default: a fetched
     * body is a CACHE of something the URL can produce again, so `Harny` does not own it, does not
     * sweep it, and does not keep a folder for it in its own home — the OS already has a timestamp,
     * a size budget and a janitor for exactly this. Absent (or unwritable) → the body is DECLARED
     * and dropped: never pasted, never silently ignored. */
    private downloadsRoot: () => string | undefined = defaultDownloadRoot,
  ) {}

  async execute(args: Record<string, unknown>, ctx?: ToolContext): Promise<ToolResult> {
    const rawUrl = args.url as string | undefined;
    if (!rawUrl) {
      return {
        content: 'Tool WebFetch requires the argument "url" (string). Call again with {"url": "https://example.com"}.',
        isError: true,
      };
    }
    const url = normalizeUrl(rawUrl);

    try {
      const resp = await this.http.get(
        url,
        {
          "User-Agent": "Harny/0.1 (VS Code AI Coding Harness)",
          Accept: "text/html, text/plain, application/json",
        },
        AbortSignal.timeout(15000),
      );

      const contentType = resp.headers.get("content-type") || "";
      // fetch follows redirects transparently: surface WHERE the content came
      // from so a 302 hop is not mistaken for the requested URL.
      const finalUrl = resp.url || url;
      const head = finalUrl !== url ? `## Fetched: ${finalUrl} (redirected from ${url})` : `## Fetched: ${finalUrl}`;
      const where = `${head}\nStatus: ${resp.status}\nType: ${contentType || "unknown"}`;

      const { bytes, truncated } = await readBounded(resp, MAX_BODY_BYTES);
      // WHAT the body IS comes from the BYTES, never from the header: servers send `text/html` for
      // a PDF and `application/octet-stream` for plain text.
      const kind = classifyContent(bytes.subarray(0, BINARY_SAMPLE_BYTES));
      const cutNote = truncated
        ? `⚠️ Only the first ${formatSize(MAX_BODY_BYTES)} were downloaded (cap): the rest was NOT read, so the content below may stop mid-sentence.`
        : "";

      if (kind.kind !== "text") {
        const declared = this.declareBinary(kind, bytes, truncated, finalUrl);
        return { content: [where, "", declared].filter((line) => line !== "").join("\n"), isError: false };
      }

      const cap = toolOutputCapChars(MAX_TEXT_CHARS, ctx?.contextBudget);
      const body = renderText(decodeText(bytes), contentType);
      const cut = body.length > cap;
      const content = cut ? safeSlice(body, cap) + truncationNote(cap) : body;
      const notes = [cutNote].filter(Boolean);
      return { content: [where, ...notes, "", content].join("\n"), isError: false };
    } catch (err: unknown) {
      return { content: `WebFetch error: ${describeFetchError(err, url)}`, isError: true };
    }
  }

  /** A body nobody can read as text is DECLARED, and materialised so the model can look at it with
   * a projection (`xxd`, `strings`, `file`) — the same contract the Shell tool holds. Pasted as
   * text it would be megabytes of U+FFFD in the context and nothing to act on. */
  private declareBinary(kind: ContentType, bytes: Buffer, truncated: boolean, url: string): string {
    const what = kind.format ?? "unrecognised format";
    const size = truncated ? `first ${formatSize(bytes.length)} of a larger download` : formatSize(bytes.length);
    const saved = this.saveBinary(bytes, kind, url);
    const lines = [`⚠️ Binary body (${what}), ${size} — not displayed.`];
    if (saved) {
      lines.push(`Saved to: ${saved}`);
      // TEMPORARY is part of the address: this file lives in the system's scratch space, so a path
      // that stops resolving later is expected, not a bug to hunt. Saying it here is what keeps the
      // model from reporting a mystery.
      lines.push("This is a temporary file: the OS may delete it at any time — fetch again if it is gone.");
      lines.push(
        "Look at it with a projection: `file <path>`, `xxd -l 256 <path>`, `strings -a <path>`, " +
          "`od -A x -t x1z <path>`, or `base64 <path>` for a lossless copy.",
      );
    } else {
      lines.push(
        "It could not be saved to disk, so there is nothing to read here: fetch a text representation instead.",
      );
    }
    return lines.join("\n");
  }

  /** Write the body into the scratch directory, flat and unowned. Returns the path, or undefined
   * when there is nowhere to write or the write fails: a full disk must not turn a fetch into a
   * crash, and the fetch already told the model everything it needs to ask again. */
  private saveBinary(bytes: Buffer, kind: ContentType, url: string): string | undefined {
    const dir = this.downloadsRoot();
    if (!dir) return undefined;
    try {
      // 0700/0600: a fetched body is private to this user. `/tmp` is world-readable by default on
      // Linux, and "somebody else's pulled page" is not something to hand out.
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const path = join(dir, downloadName(url, kind));
      writeFileSync(path, bytes, { mode: 0o600 });
      return path;
    } catch {
      return undefined;
    }
  }
}

/** `<tmpdir>/harny`. One directory, no session in the name: the same URL is the same file, so two
 * sessions that fetched it share the copy, and there is no owner to attribute or to clean up. */
function defaultDownloadRoot(): string {
  return join(tmpdir(), "harny");
}

/** Read the body, but never more than `limit` bytes; past it the download is CANCELLED (a body
 * nobody will read must not keep the socket, and the memory, busy until the timeout). */
async function readBounded(resp: HttpResponse, limit: number): Promise<{ bytes: Buffer; truncated: boolean }> {
  const stream = resp.body;
  if (!stream) {
    // Hosts (and tests) without a stream: take the text body and cut the BYTES we got.
    const all = Buffer.from(await resp.text(), "utf8");
    return all.length > limit ? { bytes: all.subarray(0, limit), truncated: true } : { bytes: all, truncated: false };
  }
  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      // `Buffer.from(uint8array)` COPIES: the chunk belongs to the runtime and is recycled.
      const chunk = Buffer.from(value);
      const room = limit - size;
      if (chunk.length > room) {
        chunks.push(chunk.subarray(0, room));
        truncated = true;
        break;
      }
      chunks.push(chunk);
      size += chunk.length;
    }
  } finally {
    if (truncated) await reader.cancel().catch(() => undefined);
  }
  return { bytes: Buffer.concat(chunks), truncated };
}

/** A body declared as text, as the model should read it: JSON pretty-printed, HTML reduced to its
 * text, everything else untouched — a plain-text body keeps its `<x>` (stripping tags from
 * something that is not markup is data loss, not cleanup). */
function renderText(text: string, contentType: string): string {
  if (/json/i.test(contentType)) {
    try {
      return "```json\n" + JSON.stringify(JSON.parse(text), null, 2) + "\n```";
    } catch {
      // The header said JSON and the body is not: show the body as it is.
    }
  }
  const isHtml = /html/i.test(contentType) || /^\s*</.test(text);
  if (!isHtml) return text.trim();
  return text
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<[^>]*>/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** A file name readable in a shell (so `xxd <path>` is easy to type) and unique enough: timestamp,
 * host, last path segment, and the extension of what the bytes ACTUALLY are. */
export function downloadName(url: string, kind: ContentType, now: Date = new Date()): string {
  const stamp = now
    .toISOString()
    .replace(/\.\d+Z$/, "")
    .replace(/[-:]/g, "")
    .replace("T", "-");
  let host = "download";
  let slug = "";
  try {
    const parsed = new URL(url);
    host = parsed.hostname.replace(/[^a-z0-9.-]/gi, "") || "download";
    slug = (parsed.pathname.split("/").filter(Boolean).pop() ?? "")
      .replace(/\.[a-z0-9]{1,5}$/i, "") // the URL's extension is a CLAIM, not a fact
      .replace(/[^a-z0-9._-]/gi, "")
      .slice(0, 40);
  } catch {
    // An unparseable URL still gets a name: the bytes are the point.
  }
  const ext = (kind.format && EXT_BY_FORMAT[kind.format]) || ".bin";
  return [stamp, host, slug].filter(Boolean).join("-") + ext;
}
