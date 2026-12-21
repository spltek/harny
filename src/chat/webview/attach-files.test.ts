// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import {
  attachName,
  attachRefusalText,
  attachmentIcon,
  extFromMime,
  folderAsTextText,
  formatBytes,
  isTextLikeFile,
  looksLikePath,
  looksLikeTextFile,
  pathCandidate,
  readAsBytes,
  readAsDataUrl,
  readAsText,
  readTextHead,
} from "./attach-files";
import { MAX_ATTACHMENT_CHARS } from "../attachment-limits";

/**
 * The attachment FILE rules on their own: no panel, no queue, no host.
 *
 * `view.test.ts` walks the whole gesture (drop → chip → send); these pin the two decisions a
 * gesture hangs on — is this string a PLACE, and is this File TEXT — plus the sentences a
 * refusal says and the head a big file keeps.
 */

const file = (parts: BlobPart[], name: string, type = ""): File => new File(parts, name, { type });

describe("formatBytes", () => {
  it("names the unit and keeps one decimal below ten", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1024)).toBe("1.0 KB");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(10240)).toBe("10 KB");
    expect(formatBytes(1024 * 1024)).toBe("1.0 MB");
    expect(formatBytes(5 * 1024 * 1024 * 1024)).toBe("5.0 GB");
  });

  it("says 0 B for a value that is not a size", () => {
    expect(formatBytes(-1)).toBe("0 B");
    expect(formatBytes(Number.NaN)).toBe("0 B");
  });
});

describe("attachmentIcon", () => {
  it("colours by category and labels by extension", () => {
    const md = attachmentIcon("notes.md");
    expect(md).toContain("#a98dff");
    expect(md).toContain(">MD<");
    expect(attachmentIcon("app.ts")).toContain("#61afef");
    expect(attachmentIcon("sheet.csv")).toContain("#98c379");
    expect(attachmentIcon("archive.tar.gz")).toContain("#e5c07b");
    expect(attachmentIcon("data.json")).toContain("#e5c07b");
    expect(attachmentIcon("scan.pdf")).toContain("#e06c75");
    expect(attachmentIcon("photo.png")).toContain("#56b6c2");
  });

  it("caps the label at three characters, and names a nameless file FILE", () => {
    expect(attachmentIcon("weird.xyzzy")).toContain(">XYZ<");
    expect(attachmentIcon("Makefile")).toContain(">MAK<");
    expect(attachmentIcon("trailing.")).toContain(">FILE<");
  });

  it("carries the size it was asked for", () => {
    expect(attachmentIcon("a.ts", 16)).toMatch(/width="16"|height="16"/);
    expect(attachmentIcon("a.ts")).toMatch(/width="44"|height="44"/);
  });
});

describe("extFromMime", () => {
  it("maps the image types and falls back to png", () => {
    expect(extFromMime("image/jpeg")).toBe("jpg");
    expect(extFromMime("image/webp")).toBe("webp");
    expect(extFromMime("image/gif")).toBe("gif");
    expect(extFromMime("image/whatever")).toBe("png");
  });
});

describe("readers", () => {
  it("read text, bytes and a data URL", async () => {
    const f = file(["hello"], "a.txt", "text/plain");
    expect(await readAsText(f)).toBe("hello");
    const bytes = await readAsBytes(f);
    expect([...bytes]).toEqual([104, 101, 108, 108, 111]);
    expect(await readAsDataUrl(f)).toMatch(/^data:(text\/plain)?;?base64,/);
  });
});

describe("isTextLikeFile", () => {
  it("trusts a text mime, the json/xml family, and the usual extensions", () => {
    expect(isTextLikeFile("text/plain", "x")).toBe(true);
    expect(isTextLikeFile("application/json", "x")).toBe(true);
    expect(isTextLikeFile("application/xml", "x")).toBe(true);
    expect(isTextLikeFile("", "README.md")).toBe(true);
    expect(isTextLikeFile("", "src/view.ts")).toBe(true);
    expect(isTextLikeFile("", "config.yaml")).toBe(true);
  });

  it("does not call a binary text because it has no extension", () => {
    expect(isTextLikeFile("application/pdf", "a.pdf")).toBe(false);
    expect(isTextLikeFile("image/png", "a.png")).toBe(false);
    expect(isTextLikeFile("", "blob.bin")).toBe(false);
    expect(isTextLikeFile("", "Makefile")).toBe(false);
  });
});

describe("looksLikePath", () => {
  it("accepts the absolute shapes an OS drag hands over", () => {
    expect(looksLikePath("/Users/me/proj")).toBe(true);
    expect(looksLikePath("C:\\dev\\app")).toBe(true);
    expect(looksLikePath("\\\\server\\share")).toBe(true);
    expect(looksLikePath("file:///Users/me/a.txt")).toBe(true);
  });

  it("refuses a home-relative path, a URL and anything on two lines", () => {
    expect(looksLikePath("~/proj")).toBe(false);
    expect(looksLikePath("src/chat")).toBe(false);
    expect(looksLikePath("https://example.com")).toBe(false);
    expect(looksLikePath("/a\nb")).toBe(false);
    expect(looksLikePath("")).toBe(false);
  });
});

describe("pathCandidate", () => {
  it("tries generous shapes a reader can actually type", () => {
    expect(pathCandidate("/Users/me/My Project")).toBe("/Users/me/My Project");
    expect(pathCandidate("/qualcosa")).toBe("/qualcosa");
    expect(pathCandidate("~/proj")).toBe("~/proj");
    expect(pathCandidate("C:\\dev\\app")).toBe("C:\\dev\\app");
    expect(pathCandidate("\\\\server\\share")).toBe("\\\\server\\share");
    expect(pathCandidate("src/chat/webview/view.ts")).toBe("src/chat/webview/view.ts");
    expect(pathCandidate("./src")).toBe("./src");
    expect(pathCandidate("../lib")).toBe("../lib");
    expect(pathCandidate("file:///Users/me/a.txt")).toBe("file:///Users/me/a.txt");
  });

  it("trims, and leaves a plain sentence to the paste", () => {
    expect(pathCandidate("  /tmp/x  ")).toBe("/tmp/x");
    expect(pathCandidate("")).toBeUndefined();
    expect(pathCandidate("   ")).toBeUndefined();
    expect(pathCandidate("hello there")).toBeUndefined();
    expect(pathCandidate("GET /api/health")).toBeUndefined();
  });

  it("never treats a URL as a file on disk", () => {
    expect(pathCandidate("https://example.com/a")).toBeUndefined();
    expect(pathCandidate("http://localhost:3000")).toBeUndefined();
    expect(pathCandidate("mailto:me@example.com")).toBeUndefined();
    expect(pathCandidate("vscode-remote://ssh/x")).toBeUndefined();
  });

  it("refuses a snippet, a lone root and an over-long string", () => {
    expect(pathCandidate("/a/b\nsecond line")).toBeUndefined();
    expect(pathCandidate("/")).toBeUndefined();
    expect(pathCandidate("~")).toBeUndefined();
    expect(pathCandidate(".")).toBeUndefined();
    expect(pathCandidate("..")).toBeUndefined();
    expect(pathCandidate("/" + "a".repeat(4096))).toBeUndefined();
  });
});

describe("attachName", () => {
  it("names the thing, not its location, on both separators", () => {
    expect(attachName("/Users/me/My Project")).toBe("My Project");
    expect(attachName("C:\\dev\\app")).toBe("app");
    expect(attachName("/a/b/")).toBe("b");
    expect(attachName("plain")).toBe("plain");
  });
});

describe("the refusal sentences", () => {
  it("says a missing file is gone, and anything else unreadable", () => {
    expect(attachRefusalText("/tmp/notes.txt", "missing")).toBe(
      "Nothing to attach: “notes.txt” is not there any more. It may have moved since the drag started.",
    );
    expect(attachRefusalText("/tmp/notes.txt", "unreadable")).toBe("Nothing to attach: “notes.txt” could not be read.");
    expect(attachRefusalText("/tmp/notes.txt", undefined)).toBe("Nothing to attach: “notes.txt” could not be read.");
  });

  it("explains a folder without calling it a failure", () => {
    expect(folderAsTextText("/Users/me/proj")).toBe(
      "“proj” is a folder: the path is in the prompt, so Harny can look inside.",
    );
  });
});

describe("looksLikeTextFile", () => {
  it("trusts the name and the declared mime, then sniffs the bytes", async () => {
    expect(await looksLikeTextFile(file(["x"], "a.txt", "text/plain"))).toBe(true);
    expect(await looksLikeTextFile(file(["all:\n"], "Makefile"))).toBe(true);
    expect(await looksLikeTextFile(file(["{}"], "data.json", "application/json"))).toBe(true);
    expect(await looksLikeTextFile(file(["a,b"], "t.tsv", "text/tab-separated-values"))).toBe(true);
  });

  it("refuses an empty unnamed file and a declared binary", async () => {
    expect(await looksLikeTextFile(file([], "blob"))).toBe(false);
    expect(await looksLikeTextFile(file(["%PDF-1.4"], "a.pdf", "application/pdf"))).toBe(false);
    expect(await looksLikeTextFile(file(["\x89PNG"], "a.png", "image/png"))).toBe(false);
  });

  it("reads a NUL byte as binary even when the name says nothing", async () => {
    expect(await looksLikeTextFile(file(["plain text"], "blob"))).toBe(true);
    expect(await looksLikeTextFile(file(["ab\u0000cd"], "blob"))).toBe(false);
  });
});

describe("readTextHead", () => {
  it("returns a file that fits whole, untouched", async () => {
    expect(await readTextHead(file(["short"], "a.txt", "text/plain"))).toBe("short");
  });

  it("cuts a long file at the character budget and says how big it was", async () => {
    const big = "x".repeat(MAX_ATTACHMENT_CHARS + 100);
    const head = await readTextHead(file([big], "big.log", "text/plain"));
    expect(head.startsWith("x".repeat(MAX_ATTACHMENT_CHARS))).toBe(true);
    expect(head).toContain(`\n\n[Content truncated: the first ${MAX_ATTACHMENT_CHARS} characters of `);
  });

  it("counts characters, not bytes, for a multi-byte prefix", async () => {
    const big = "è".repeat(MAX_ATTACHMENT_CHARS + 10);
    const head = await readTextHead(file([big], "big.txt", "text/plain"));
    // 4 bytes per character is the most UTF-8 spends: the prefix is always enough input.
    expect(head.startsWith("è".repeat(MAX_ATTACHMENT_CHARS))).toBe(true);
    expect(head).toContain("[Content truncated");
  });
});
