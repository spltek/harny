import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import type { ChatMessage } from "../history/types";
import { safePathSegment } from "./home";

/**
 * The two folders Harny owns under `<home>`, and the only difference that matters between them:
 *
 *   · `cache/downloads/<sessionId>/` — REGENERABLE. A WebFetch put a body here because it could
 *     not be pasted as text; the URL is still in the transcript, so the file can be thrown away
 *     and fetched again. It may be swept on age.
 *
 *   · `data/attachments/<sessionId>/` — PRIMARY. A clipboard image or pasted text exists NOWHERE
 *     else: the bytes lived in the webview's memory and nothing on disk will bring them back. So
 *     it is never swept on age; it goes away only with the session that owns it.
 *
 * Both are scoped by SESSION, and the id is verified (`safePathSegment`) before it becomes a path
 * segment: that is what makes "delete this session" a complete gesture instead of a wish.
 */
export const ATTACHMENTS_DIR = join("data", "attachments");
export const DOWNLOADS_DIR = join("cache", "downloads");

/** A session may keep this many clipboard payloads. Generous for people, small enough that a
 * runaway copy-paste loop cannot fill the disk. */
export const MAX_ATTACHMENTS_FILES = 50;
/** …and this many bytes in total. */
export const MAX_ATTACHMENTS_BYTES = 200 * 1024 * 1024;
/** How long a REGENERABLE download may sit unused before a sweep may remove it. */
export const DOWNLOAD_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Where a session's primary attachments live, or undefined when the id is not one. */
export function sessionAttachmentsDir(home: string | undefined, sessionId: string | undefined): string | undefined {
  const id = safePathSegment(sessionId);
  if (!home || !id) return undefined;
  return join(home, ATTACHMENTS_DIR, id);
}

/** Where a session's regenerable downloads live, or undefined when the id is not one. */
export function sessionDownloadsDir(home: string | undefined, sessionId: string | undefined): string | undefined {
  const id = safePathSegment(sessionId);
  if (!home || !id) return undefined;
  return join(home, DOWNLOADS_DIR, id);
}

/** What this module needs to know about an attachment: what to call it, and its bytes — a path
 * already on disk, or the in-memory payload of a clipboard paste. */
export interface AttachmentPayload {
  name: string;
  path: string;
  dataUri?: string;
  content?: string;
}

/**
 * Give every attachment an ADDRESS that will still resolve later, and return them in the SAME
 * order (`""` = still nowhere on disk, i.e. nothing could be written).
 *
 * Only what has no file of its own is written. A file the user attached from disk already has a
 * stable path, and copying it into Harny's storage would create a SECOND copy that goes stale the
 * moment the original is edited — plus it would let one attached video quietly consume the whole
 * budget for data the user already has. A clipboard paste is the opposite case: the bytes exist
 * only in memory, and after this turn the transcript would point at nothing at all.
 *
 * Best effort BY CONSTRUCTION: a write that fails (full disk, permissions, cap reached) returns
 * `""` for that file and the message is still sent. An attachment is never a reason to refuse a
 * prompt — the payload is already in the request either way.
 */
export function storeSessionAttachments(
  home: string | undefined,
  sessionId: string | undefined,
  files: readonly AttachmentPayload[],
): string[] {
  const unchanged = files.map((f) => f.path);
  const dir = sessionAttachmentsDir(home, sessionId);
  if (!dir) return unchanged;

  // The budget is read from what is ALREADY there, so the cap holds across sends and restarts
  // instead of being reset every time a turn starts.
  let count = 0;
  let bytes = 0;
  try {
    if (existsSync(dir)) {
      for (const name of readdirSync(dir)) {
        count++;
        try {
          bytes += statSync(join(dir, name)).size;
        } catch {
          // vanished between readdir and stat: not ours to account for
        }
      }
    }
  } catch {
    return unchanged; // the folder cannot even be listed: write nothing rather than guess
  }

  const out = [...unchanged];
  for (const [i, f] of files.entries()) {
    if (f.path) continue; // a real file: it is already its own address
    const payload = payloadOf(f);
    if (!payload) continue;
    if (count >= MAX_ATTACHMENTS_FILES || bytes + payload.length > MAX_ATTACHMENTS_BYTES) continue;
    try {
      mkdirSync(dir, { recursive: true });
      const path = join(dir, freeName(dir, f.name, payload));
      writeFileSync(path, payload);
      out[i] = path;
      count++;
      bytes += payload.length;
    } catch {
      // A disk that cannot take the copy must not take the message down with it.
    }
  }
  return out;
}

/** The bytes of a clipboard paste: a data URI for an image, inline text otherwise. `undefined`
 * when the attachment carries neither (a file whose content never crossed the protocol). */
function payloadOf(f: AttachmentPayload): Buffer | undefined {
  if (f.dataUri) {
    const comma = f.dataUri.indexOf(",");
    if (comma < 0) return undefined;
    const header = f.dataUri.slice(0, comma);
    if (!header.includes(";base64")) return undefined;
    try {
      const bytes = Buffer.from(f.dataUri.slice(comma + 1), "base64");
      return bytes.length > 0 ? bytes : undefined;
    } catch {
      return undefined;
    }
  }
  if (f.content !== undefined) {
    const bytes = Buffer.from(f.content, "utf8");
    return bytes.length > 0 ? bytes : undefined;
  }
  return undefined;
}

/**
 * A file name that stays INSIDE `dir` and does not overwrite anybody.
 *
 * `basename` is the whole security story here: an attachment is named by whoever made it (`..`,
 * `a/b.png`, an absolute path), and its NAME is the one part of a path that nothing validates.
 * When the name is taken, identical bytes REUSE it (a message re-sent, a queue that fired twice)
 * and different bytes get a number: never an overwrite, which would silently rewrite an
 * attachment an earlier message still points at.
 */
function freeName(dir: string, wanted: string, bytes: Buffer): string {
  const clean = safeFileName(wanted);
  const ext = extname(clean);
  const stem = ext ? clean.slice(0, -ext.length) : clean;
  for (let n = 1; ; n++) {
    const name = n === 1 ? clean : `${stem}-${n}${ext}`;
    const path = join(dir, name);
    if (!existsSync(path) || sameBytes(path, bytes)) return name;
  }
}

function sameBytes(path: string, bytes: Buffer): boolean {
  try {
    return readFileSync(path).equals(bytes);
  } catch {
    return false;
  }
}

/** One path segment, from a name that may be anything. Empty or dot-only names get a readable
 * default instead of an error: the attachment still has to be stored. */
function safeFileName(name: string): string {
  const base = basename(typeof name === "string" ? name.trim() : "");
  // Control characters and the separators a filesystem would refuse (Windows: `<>:"|?*`).
  const cleaned = base.replace(/[\u0000-\u001f<>:"|?*]/g, "-").trim();
  if (cleaned.length === 0 || cleaned === "." || cleaned === "..") return "attachment";
  return cleaned.slice(0, 120);
}

/**
 * Remove everything a session owned: its primary attachments AND its download cache.
 *
 * Called when the session itself goes away. Both folders are removed in one gesture because a
 * session the user deleted must not leave bytes behind that nothing can ever attribute again.
 */
export function removeSessionFiles(home: string | undefined, sessionId: string | undefined): void {
  for (const dir of [sessionAttachmentsDir(home, sessionId), sessionDownloadsDir(home, sessionId)]) {
    if (!dir) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // A file in use on Windows must not fail the deletion of the session itself.
    }
  }
}

/**
 * Remove the PRIMARY files of a session that no SURVIVING message can reach any more, and return how
 * many went.
 *
 * {@link removeSessionFiles} is the gesture for a session that no longer exists; this is the one for
 * a transcript that lost PART of itself ("empty" and "rewind" on the 🗑 button). The distinction is
 * the whole point: an attachment is primary — nothing else holds those bytes — so the moment the
 * message that carried it is dropped, the file is unreachable garbage that no sweep will ever look
 * at, because this folder is never swept on age. Leaving it there is a leak with no way back.
 *
 * A file is KEPT when a surviving message refers to it: by the path it recorded for its attachments,
 * or by merely mentioning its name in its text. The second rule is deliberately over-inclusive — a
 * name that appears in prose rescues a file nobody needs, while a stricter matcher (exact recorded
 * path only) would delete a file that a `Read` tool result still points at. Over-keeping costs a few
 * bytes; under-keeping is data loss.
 *
 * The folder itself goes when it empties: a session the user emptied must not keep the shadow of a
 * directory it no longer has files for.
 */
export function pruneSessionAttachments(
  home: string | undefined,
  sessionId: string | undefined,
  kept: readonly ChatMessage[],
): number {
  const dir = sessionAttachmentsDir(home, sessionId);
  if (!dir) return 0;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return 0; // nothing was ever written here: the common case, and not an error
  }
  const recorded = recordedAttachmentNames(kept);
  const text = kept.map((m) => m.content ?? "").join("\n");
  let removed = 0;
  for (const name of names) {
    if (recorded.has(name) || text.includes(name)) continue;
    try {
      rmSync(join(dir, name), { recursive: true, force: true });
      removed++;
    } catch {
      // Locked (Windows) or already gone: a stranded file must not fail the empty itself.
    }
  }
  try {
    if (readdirSync(dir).length === 0) rmSync(dir, { recursive: true, force: true });
  } catch {
    // already gone: the folder is exactly as empty as we wanted it
  }
  return removed;
}

/** The file names a surviving transcript points at, taken from the path each message RECORDED —
 * the authoritative link between a bubble and its bytes. */
function recordedAttachmentNames(messages: readonly ChatMessage[]): Set<string> {
  const names = new Set<string>();
  for (const m of messages) {
    for (const a of m.attachments ?? []) {
      if (typeof a.path === "string" && a.path !== "") names.add(basename(a.path));
    }
  }
  return names;
}

/**
 * Drop REGENERABLE download folders that nothing has touched for `ttlMs`, and return how many went.
 *
 * Only `cache/downloads/<uuid>/` is looked at: attachments are primary (never swept on age), and a
 * folder that is not a session id is not ours to delete. A folder is stale when its NEWEST file is
 * older than the cutoff — the session might still be reading something it fetched long ago.
 */
export function sweepDownloadCache(home: string | undefined, now: number, ttlMs = DOWNLOAD_CACHE_TTL_MS): number {
  if (!home) return 0;
  const root = join(home, DOWNLOADS_DIR);
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return 0; // no cache yet: nothing to sweep
  }
  let swept = 0;
  for (const name of entries) {
    // The shape check is what keeps the sweep from deleting a folder it did not create.
    if (!safePathSegment(name)) continue;
    const dir = join(root, name);
    let newest = 0;
    try {
      for (const file of readdirSync(dir)) {
        try {
          newest = Math.max(newest, statSync(join(dir, file)).mtimeMs);
        } catch {
          // vanished: ignore
        }
      }
    } catch {
      continue;
    }
    if (newest === 0 || newest > now - ttlMs) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
      swept++;
    } catch {
      // locked: try again next launch
    }
  }
  return swept;
}
