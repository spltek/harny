import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatMessage } from "../history/types";
import {
  ATTACHMENTS_DIR,
  DOWNLOADS_DIR,
  MAX_ATTACHMENTS_BYTES,
  MAX_ATTACHMENTS_FILES,
  pruneSessionAttachments,
  removeSessionFiles,
  sessionAttachmentsDir,
  sessionDownloadsDir,
  storeSessionAttachments,
  sweepDownloadCache,
} from "./session-files";

const SESSION = "3f0a1c62-5d4b-4f27-9d3e-0b1a2c3d4e5f";
const OTHER = "9c8b7a65-4321-4fed-8cba-0987654321fe";
const DAY = 24 * 60 * 60 * 1000;

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "harny-files-"));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

/** A clipboard image: no path, the bytes live in the data URI. */
function pasted(name: string, bytes: string): { name: string; path: string; dataUri: string } {
  return { name, path: "", dataUri: `data:image/png;base64,${Buffer.from(bytes).toString("base64")}` };
}

describe("the two folders (and which one is allowed to expire)", () => {
  it("scopes each folder by session, and only for an id that IS one", () => {
    expect(sessionAttachmentsDir(home, SESSION)).toBe(join(home, ATTACHMENTS_DIR, SESSION));
    expect(sessionDownloadsDir(home, SESSION)).toBe(join(home, DOWNLOADS_DIR, SESSION));
    // Refused, never sanitised: a folder name that could climb out is not a folder name.
    expect(sessionAttachmentsDir(home, "../../etc")).toBeUndefined();
    expect(sessionAttachmentsDir(undefined, SESSION)).toBeUndefined();
  });
});

describe("storeSessionAttachments (giving a pasted payload an address)", () => {
  it("writes a clipboard image under the session's folder and returns that path", () => {
    const paths = storeSessionAttachments(home, SESSION, [pasted("shot.png", "hello")]);

    const expected = join(home, ATTACHMENTS_DIR, SESSION, "shot.png");
    expect(paths).toEqual([expected]);
    expect(readFileSync(expected, "utf8")).toBe("hello");
  });

  it("writes pasted TEXT too: the same gap, the same fix", () => {
    const paths = storeSessionAttachments(home, SESSION, [{ name: "notes.txt", path: "", content: "two words" }]);

    expect(readFileSync(paths[0], "utf8")).toBe("two words");
  });

  it("leaves a file that already has a path alone — no copy, no second version to go stale", () => {
    const paths = storeSessionAttachments(home, SESSION, [
      { name: "real.png", path: "/somewhere/real.png", dataUri: "data:image/png;base64,AAAA" },
    ]);

    expect(paths).toEqual(["/somewhere/real.png"]);
    expect(existsSync(join(home, ATTACHMENTS_DIR, SESSION))).toBe(false);
  });

  it("keeps the order, so a path belongs to the attachment it came from", () => {
    const paths = storeSessionAttachments(home, SESSION, [
      pasted("a.png", "one"),
      { name: "b.txt", path: "/tmp/b.txt" },
      pasted("c.png", "three"),
    ]);

    expect(paths[2].endsWith(join(SESSION, "c.png"))).toBe(true);
    expect(paths[1]).toBe("/tmp/b.txt");
    expect(readFileSync(paths[0], "utf8")).toBe("one");
  });

  it("REUSES the file when the same payload is sent twice, instead of piling up copies", () => {
    const first = storeSessionAttachments(home, SESSION, [pasted("shot.png", "same")]);
    const second = storeSessionAttachments(home, SESSION, [pasted("shot.png", "same")]);

    expect(second).toEqual(first);
    expect(readdirSync(join(home, ATTACHMENTS_DIR, SESSION))).toEqual(["shot.png"]);
  });

  it("never overwrites a DIFFERENT payload with the same name: it numbers it", () => {
    const first = storeSessionAttachments(home, SESSION, [pasted("shot.png", "one")]);
    const second = storeSessionAttachments(home, SESSION, [pasted("shot.png", "two")]);

    expect(second[0]).not.toBe(first[0]);
    expect(readFileSync(second[0], "utf8")).toBe("two");
    // …and the first message's address still resolves to what it was sent with.
    expect(readFileSync(first[0], "utf8")).toBe("one");
  });

  it("keeps a hostile NAME inside the folder: a name is the one part of a path nothing validates", () => {
    const paths = storeSessionAttachments(home, SESSION, [pasted("../../escape.png", "x"), pasted("..", "y")]);

    const dir = join(home, ATTACHMENTS_DIR, SESSION);
    for (const p of paths) expect(p.startsWith(dir)).toBe(true);
    expect(existsSync(join(home, "escape.png"))).toBe(false);
    expect(readdirSync(dir).sort()).toEqual(["attachment", "escape.png"]);
  });

  it("stops at the FILE cap, and the message still goes out (it just has no address)", () => {
    const many = Array.from({ length: MAX_ATTACHMENTS_FILES + 2 }, (_, i) => pasted(`f${i}.png`, `p${i}`));

    const paths = storeSessionAttachments(home, SESSION, many);

    expect(paths.filter((p) => p !== "")).toHaveLength(MAX_ATTACHMENTS_FILES);
    expect(paths[MAX_ATTACHMENTS_FILES + 1]).toBe("");
    expect(readdirSync(join(home, ATTACHMENTS_DIR, SESSION))).toHaveLength(MAX_ATTACHMENTS_FILES);
  });

  it("counts what is ALREADY there, so the cap is not reset on every turn", () => {
    const dir = join(home, ATTACHMENTS_DIR, SESSION);
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < MAX_ATTACHMENTS_FILES; i++) writeFileSync(join(dir, `old${i}.png`), "x");

    const paths = storeSessionAttachments(home, SESSION, [pasted("new.png", "y")]);

    expect(paths).toEqual([""]);
  });

  it("stops at the BYTE cap without writing a partial file", () => {
    const dir = join(home, ATTACHMENTS_DIR, SESSION);
    mkdirSync(dir, { recursive: true });
    // One byte short of the budget is already taken: nothing more fits.
    writeFileSync(join(dir, "big.bin"), Buffer.alloc(MAX_ATTACHMENTS_BYTES - 1));

    const paths = storeSessionAttachments(home, SESSION, [pasted("new.png", "yz")]);

    expect(paths).toEqual([""]);
    expect(existsSync(join(dir, "new.png"))).toBe(false);
  });

  it("writes nothing when there is no session to own the file", () => {
    expect(storeSessionAttachments(home, undefined, [pasted("a.png", "x")])).toEqual([""]);
    expect(storeSessionAttachments(home, "not-a-uuid", [pasted("a.png", "x")])).toEqual([""]);
    expect(existsSync(join(home, ATTACHMENTS_DIR))).toBe(false);
  });

  it("ignores a payload that carries no bytes at all (a file whose content never arrived)", () => {
    expect(storeSessionAttachments(home, SESSION, [{ name: "ghost.pdf", path: "" }])).toEqual([""]);
    expect(
      storeSessionAttachments(home, SESSION, [{ name: "empty.png", path: "", dataUri: "not-a-data-uri" }]),
    ).toEqual([""]);
  });
});

describe("removeSessionFiles (a deleted session leaves nothing behind)", () => {
  it("removes the attachments AND the download cache, and touches nobody else's", () => {
    storeSessionAttachments(home, SESSION, [pasted("shot.png", "x")]);
    const downloads = sessionDownloadsDir(home, SESSION) as string;
    mkdirSync(downloads, { recursive: true });
    writeFileSync(join(downloads, "body.pdf"), "pdf");
    storeSessionAttachments(home, OTHER, [pasted("keep.png", "keep")]);

    removeSessionFiles(home, SESSION);

    expect(existsSync(join(home, ATTACHMENTS_DIR, SESSION))).toBe(false);
    expect(existsSync(downloads)).toBe(false);
    // Another session's attachments are somebody else's session: untouched.
    expect(existsSync(join(home, ATTACHMENTS_DIR, OTHER, "keep.png"))).toBe(true);
  });

  it("is a no-op for an id that is not one", () => {
    storeSessionAttachments(home, SESSION, [pasted("shot.png", "x")]);

    removeSessionFiles(home, "..");

    expect(existsSync(join(home, ATTACHMENTS_DIR, SESSION))).toBe(true);
  });
});

describe("pruneSessionAttachments (a transcript that lost part of itself)", () => {
  const folder = () => join(home, ATTACHMENTS_DIR, SESSION);

  /** A message that points at a stored file the way a send records it: the full path. */
  function withFile(path: string, content = "see this"): ChatMessage {
    return { role: "user", content, timestamp: 1, attachments: [{ name: "x", path }] };
  }

  it("keeps what a surviving message recorded and drops the rest", () => {
    const [keptPath, gonePath] = storeSessionAttachments(home, SESSION, [
      pasted("keep.png", "keep"),
      pasted("gone.png", "gone"),
    ]);

    const removed = pruneSessionAttachments(home, SESSION, [withFile(keptPath)]);

    expect(removed).toBe(1);
    expect(existsSync(keptPath)).toBe(true);
    expect(existsSync(gonePath)).toBe(false);
    // The folder still has a file in it, so it stays: it is somebody's address.
    expect(existsSync(folder())).toBe(true);
  });

  it("removes the folder too when it empties: no shadow of a directory with nothing in it", () => {
    const [path] = storeSessionAttachments(home, SESSION, [pasted("shot.png", "x")]);

    expect(pruneSessionAttachments(home, SESSION, [])).toBe(1);

    expect(existsSync(path)).toBe(false);
    expect(existsSync(folder())).toBe(false);
  });

  it("keeps a file its name is still MENTIONED for: over-keeping costs bytes, under-keeping data", () => {
    // A `Read` result points at the file by its path inside the text, with no attachment metadata.
    const [path] = storeSessionAttachments(home, SESSION, [pasted("chart.png", "x")]);
    const toolResult: ChatMessage = { role: "user", content: `read ${path} — 640x480`, timestamp: 1 };

    expect(pruneSessionAttachments(home, SESSION, [toolResult])).toBe(0);
    expect(existsSync(path)).toBe(true);
  });

  it("is a no-op where there is nothing to prune, and for an id that is not one", () => {
    expect(pruneSessionAttachments(home, SESSION, [])).toBe(0); // folder never written
    storeSessionAttachments(home, SESSION, [pasted("shot.png", "x")]);
    expect(pruneSessionAttachments(home, "..", [])).toBe(0);
    expect(existsSync(folder())).toBe(true);
  });
});

describe("sweepDownloadCache (regenerable only, and only when stale)", () => {
  function download(session: string, file: string, ageMs: number): string {
    const dir = join(home, DOWNLOADS_DIR, session);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, file);
    writeFileSync(path, "body");
    const when = new Date(Date.now() - ageMs);
    utimesSync(path, when, when);
    return dir;
  }

  it("removes a folder nothing touched for longer than the TTL", () => {
    const dir = download(SESSION, "old.pdf", 40 * DAY);

    expect(sweepDownloadCache(home, Date.now())).toBe(1);
    expect(existsSync(dir)).toBe(false);
  });

  it("keeps a fresh one", () => {
    const dir = download(SESSION, "new.pdf", 2 * DAY);

    expect(sweepDownloadCache(home, Date.now())).toBe(0);
    expect(existsSync(dir)).toBe(true);
  });

  it("judges the folder by its NEWEST file, not its oldest", () => {
    download(SESSION, "ancient.pdf", 90 * DAY);
    const dir = download(SESSION, "fresh.pdf", 0);

    expect(sweepDownloadCache(home, Date.now())).toBe(0);
    expect(existsSync(dir)).toBe(true);
  });

  it("NEVER sweeps attachments, however old: those are primary, not a cache", () => {
    storeSessionAttachments(home, SESSION, [pasted("shot.png", "x")]);
    const dir = join(home, ATTACHMENTS_DIR, SESSION);
    const when = new Date(Date.now() - 400 * DAY);
    utimesSync(join(dir, "shot.png"), when, when);

    expect(sweepDownloadCache(home, Date.now())).toBe(0);
    expect(existsSync(join(dir, "shot.png"))).toBe(true);
  });

  it("does not touch a folder that is not a session id", () => {
    const dir = join(home, DOWNLOADS_DIR, "not-a-session");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "f.bin");
    writeFileSync(path, "x");
    const when = new Date(Date.now() - 90 * DAY);
    utimesSync(path, when, when);

    expect(sweepDownloadCache(home, Date.now())).toBe(0);
    expect(existsSync(path)).toBe(true);
  });

  it("returns 0 when there is no cache at all", () => {
    expect(sweepDownloadCache(home, Date.now())).toBe(0);
  });
});
