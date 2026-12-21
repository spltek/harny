/**
 * The attachment FILE rules: how big a thing is, what a dropped/pasted `File` IS, and how
 * its bytes are read.
 *
 * Pure of the panel — no DOM, no host, no queue — so every answer here ("is this text?",
 * "is this a place?", "what does a refusal say?") is a sentence about a file and can be
 * tested without a webview. The QUEUE and the gestures live in `./attachments`.
 */
import { MAX_ATTACHMENT_CHARS } from "../attachment-limits";
import { fileBadgeIcon } from "../icons";

/** Bytes sniffed to decide whether a File with an unhelpful name is text (see looksLikeTextFile). */
const TEXT_SNIFF_BYTES = 512;

/** Human size for a chip, a refusal and a truncation note. */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = n;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/** Large, per-type icon for a non-image attachment: the category picks the
 * COLOUR and the label (data), the document shape itself is artwork and lives
 * in media/icons/file-badge.svg. */
export function attachmentIcon(name: string, size = 44): string {
  const ext = (name.split(".").pop() ?? "").toLowerCase();
  const code = [
    "js",
    "jsx",
    "ts",
    "tsx",
    "py",
    "rb",
    "go",
    "rs",
    "java",
    "c",
    "cc",
    "cpp",
    "h",
    "hpp",
    "cs",
    "php",
    "swift",
    "kt",
    "sh",
    "bash",
    "zsh",
    "sql",
    "html",
    "css",
    "scss",
    "vue",
    "svelte",
  ];
  const sheet = ["csv", "tsv", "xls", "xlsx", "ods"];
  const archive = ["zip", "tar", "gz", "tgz", "rar", "7z", "bz2"];
  const data = ["json", "jsonc", "yaml", "yml", "toml", "xml"];
  let color = "#9a9a9a";
  let label = ext ? ext.toUpperCase().slice(0, 3) : "FILE";
  if (ext === "pdf") color = "#e06c75";
  else if (ext === "md") {
    color = "#a98dff";
    label = "MD";
  } else if (code.includes(ext)) color = "#61afef";
  else if (sheet.includes(ext)) color = "#98c379";
  else if (archive.includes(ext)) color = "#e5c07b";
  else if (data.includes(ext)) color = "#e5c07b";
  else if (["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg"].includes(ext)) color = "#56b6c2";
  return fileBadgeIcon(label, color, size);
}

/** Read a dragged/pasted File as a base64 data URL. */
export function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

export function extFromMime(mime: string): string {
  const map: Record<string, string> = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/gif": "gif",
    "image/webp": "webp",
    "image/bmp": "bmp",
  };
  return map[mime] ?? "png";
}

export function readAsText(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(file);
  });
}

export function readAsBytes(blob: Blob): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

/** Text-like mime types / extensions we can inline as a text attachment. */
export function isTextLikeFile(mime: string, name: string): boolean {
  if (mime.startsWith("text/")) return true;
  if (/^application\/(json|xml|javascript|x-yaml|yaml)\b/.test(mime)) return true;
  return /\.(txt|md|markdown|json|jsonc|ya?ml|xml|html?|css|scss|less|js|jsx|ts|tsx|py|rb|go|rs|java|c|cc|cpp|h|hpp|cs|sh|bash|zsh|sql|csv|log|ini|toml|env)$/i.test(
    name,
  );
}

/** True for a single-line absolute path or file:// URI (a pasted path).
 *
 * Kept for the ONE caller that has an authoritative answer already — Electron's `File.path` on an
 * OS drag — where the question is "did the drag hand me a real location?" and not "does this text
 * look like one?". Everything a READER types goes through `pathCandidate`, which is generous on
 * purpose and cannot lose text (see there). */
export function looksLikePath(text: string): boolean {
  if (!text || text.includes("\n")) return false;
  return /^(file:\/\/|\/|[A-Za-z]:[\\/]|\\\\)/.test(text.trim());
}

/** Recognise a pasted or dropped string as a PLACE, and return it as written (`undefined` = text).
 *
 * This is the decision the whole gesture hangs on, and it decides an ATTEMPT — never an outcome: a
 * candidate the host cannot take comes back as text (see the `attachRefused` handler), so a generous
 * guess costs one round trip and nothing else. Generosity is the point. The old rule demanded a
 * leading `/`, so `~/proj`, `src/chat/webview/view.ts` and `C:\dev\app` were never even TRIED,
 * while `/qualcosa` — a placeholder as often as it is a path — was tried and then loudly refused.
 *
 * Deliberately NOT a path, however path-shaped it looks:
 *   · anything spanning lines — a path is one line, a snippet is not;
 *   · a URL (`https://…`, `mailto:`): that is a reference to READ, and Harny acts on it as a link in
 *     the prompt (`WebFetch` is the tool for it), not as a file on disk;
 *   · a lone `/`, `~`, `.` or `..` — nothing there to open.
 *
 * A space is allowed in an ABSOLUTE shape only (`/Users/me/My Project` is a folder people have), and
 * never in the relative one: prose carries slashes too (`and/or`, `12/04`, `GET /api/health`), and
 * a space is the fence that keeps a sentence from becoming an attachment attempt. A command line
 * (`/bin/zsh -lc …`) therefore IS a candidate — it resolves to nothing, and comes back as text. */
export function pathCandidate(raw: string): string | undefined {
  const text = raw.trim();
  if (text === "" || text.length > 4096) return undefined;
  if (/[\r\n]/.test(text)) return undefined;
  if (/^file:\/\//i.test(text)) return text;
  // A scheme that is not a drive letter is a URL (http, https, mailto, vscode-remote…).
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(text) && !/^[A-Za-z]:[\\/]/.test(text)) return undefined;
  if (text === "/" || text === "~" || text === "." || text === "..") return undefined;
  // Absolute, home-relative, drive and UNC shapes: these may hold a SPACE.
  if (/^([\\/]|~[\\/]|[A-Za-z]:[\\/])/.test(text)) return text;
  // Workspace- or dot-relative: `src/chat/webview/view.ts`, `./src`, `../lib` — ONE token.
  if (/^[\w.@+-]+(?:[\\/][\w.@+-]+)+[\\/]?$/.test(text)) return text;
  return undefined;
}

/** The last segment of a path: the sentence names the thing, not its location. */
export function attachName(path: string): string {
  return (
    path
      .split(/[\\/]/)
      .filter((p) => p.length > 0)
      .pop() ?? path
  );
}

/** The host refused a path this gesture DRAGGED at (a file that moved mid-drag, one it cannot
 * read). The reason travels as a code and the SENTENCE lives here: the panel is where the reader is
 * looking, and a message the host wrote would land in the transcript's voice. A folder never gets
 * here — it is not a refusal, it is a place Harny can go and look (see folderAsTextText). */
export function attachRefusalText(path: string, reason: unknown): string {
  const name = attachName(path);
  if (reason === "missing") {
    return `Nothing to attach: “${name}” is not there any more. It may have moved since the drag started.`;
  }
  return `Nothing to attach: “${name}” could not be read.`;
}

/** A folder is not a thing to attach, and it is not a failure either: the PATH is what Harny needs
 * to go and look inside, so the path goes into the prompt as text.
 *
 * Refusing a folder — worse, swallowing the text it was pasted AS — was a limit with nothing behind
 * it: `/qualcosa`, `~/proj`, `src/chat` are PLACES, and telling the model where to look is exactly
 * what a prompt is for. Harny can inspect a folder; it just cannot attach one. */
export function folderAsTextText(path: string): string {
  return `“${attachName(path)}” is a folder: the path is in the prompt, so Harny can look inside.`;
}

/** Can this File be inlined as TEXT? The NAME is a hint, not the answer.
 *
 * `isTextLikeFile` knows the extensions a reader expects to be text, and `Makefile`, `Dockerfile`,
 * `.gitignore` (no extension at all), `.tsv`, `.kt`, `.proto` are not on that list — so they were
 * attached as an empty chip whose only payload, one turn later, was a note saying its content was
 * not available: a file the reader can SEE, handed over and lost. The first bytes decide instead,
 * which is what the host already does for a path (`classifyContent`) — and a declared mime that is
 * not text (pdf, image, zip) is an answer we do not have to sniff twice. */
export async function looksLikeTextFile(file: File): Promise<boolean> {
  if (isTextLikeFile(file.type, file.name)) return true;
  if (file.size === 0) return false; // nothing to inline, and "empty" is not "binary"
  const declared = file.type;
  if (
    declared !== "" &&
    !declared.startsWith("text/") &&
    !/^application\/(json|xml|javascript|x-yaml|yaml)\b/.test(declared)
  ) {
    return false;
  }
  try {
    const head = await readAsBytes(file.slice(0, TEXT_SNIFF_BYTES));
    // The same fence `isBinaryText` uses on the host: no text encoding produces a NUL byte.
    for (let i = 0; i < head.length; i++) if (head[i] === 0) return false;
    return head.length > 0;
  } catch {
    return false;
  }
}

/** The HEAD of a text file, and only the head — cut where the prompt would cut it anyway, and SAYING
 * so. Reading the whole file would spend the webview's memory on bytes the host drops one message
 * later (`MAX_ATTACHMENT_CHARS`), and it is what made a big log a refusal rather than an attachment.
 * The slice asks for `MAX_ATTACHMENT_CHARS * 4` bytes because UTF-8 spends at most 4 on a character,
 * so the prefix always holds enough; the character cut then happens on the decoded string, where the
 * limit actually lives. */
export async function readTextHead(file: File): Promise<string> {
  const slice = file.slice(0, MAX_ATTACHMENT_CHARS * 4);
  const head = await readAsText(slice);
  if (slice.size >= file.size && head.length <= MAX_ATTACHMENT_CHARS) return head;
  return `${head.slice(0, MAX_ATTACHMENT_CHARS)}\n\n[Content truncated: the first ${MAX_ATTACHMENT_CHARS} characters of ${formatBytes(file.size)}]`;
}
