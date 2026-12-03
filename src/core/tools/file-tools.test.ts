import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeFileSystem } from "./file-system";
import { ReadTool } from "./read-tool";
import { WriteTool } from "./write-tool";
import { StrReplaceTool } from "./str-replace-tool";
import { DeleteTool } from "./delete-tool";

describe("file tools", () => {
  /** A real PNG signature: enough for `classifyContent` to say "image/png". */
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

  let dir: string;
  const cwd = () => dir;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "harny-tools-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  describe("ReadTool", () => {
    it("returns file content", () => {
      const p = join(dir, "a.txt");
      writeFileSync(p, "line1\nline2\nline3");
      const tool = new ReadTool(nodeFileSystem, cwd);

      const result = tool.execute({ path: p });

      expect(result.isError).toBe(false);
      expect(result.content).toBe("line1\nline2\nline3");
    });

    it("respects offset and limit (1-indexed)", () => {
      const p = join(dir, "a.txt");
      writeFileSync(p, "1\n2\n3\n4\n5");
      const tool = new ReadTool(nodeFileSystem, cwd);

      const result = tool.execute({ path: p, offset: 2, limit: 2 });

      expect(result.content).toBe("2\n3\n\n[Truncated: lines 2-3 of 5]");
    });

    it("supports negative offsets counting from the end", () => {
      const p = join(dir, "a.txt");
      writeFileSync(p, "1\n2\n3\n4\n5");
      const tool = new ReadTool(nodeFileSystem, cwd);

      const result = tool.execute({ path: p, offset: -2 });

      expect(result.content).toBe("4\n5");
    });

    it("negative offsets are not shifted when the file ends with a newline", () => {
      // split() on a trailing-newline file yields a phantom empty line that
      // used to make -1 return nothing and -2 return the last line.
      const p = join(dir, "nl.txt");
      writeFileSync(p, "1\n2\n3\n4\n5\n");
      const tool = new ReadTool(nodeFileSystem, cwd);

      expect(tool.execute({ path: p, offset: -1 }).content).toBe("5");
      expect(tool.execute({ path: p, offset: -2 }).content).toBe("4\n5");
    });

    it("notes when output is truncated", () => {
      const p = join(dir, "a.txt");
      writeFileSync(p, "1\n2\n3\n4\n5");
      const tool = new ReadTool(nodeFileSystem, cwd);

      const result = tool.execute({ path: p, offset: 1, limit: 2 });

      expect(result.content).toContain("[Truncated: lines 1-2 of 5]");
    });

    it("reports missing files as errors", () => {
      const tool = new ReadTool(nodeFileSystem, cwd);
      const result = tool.execute({ path: join(dir, "nope.txt") });
      expect(result.isError).toBe(true);
      expect(result.content).toContain("File not found");
    });

    it("flags binary files instead of showing raw garbage", () => {
      const p = join(dir, "bin.dat");
      writeFileSync(p, "abc\u0000\u0001\u0002def");
      const tool = new ReadTool(nodeFileSystem, cwd);

      const result = tool.execute({ path: p });

      expect(result.isError).toBe(false);
      expect(result.content).toContain("Binary file");
      expect(result.content).toContain("content not displayed");
      expect(result.content).not.toContain("\u0000");
    });

    it("names the binary TYPE from the content (magic bytes), not the extension", () => {
      const p = join(dir, "report.pdf");
      writeFileSync(p, "%PDF-1.7\n1 0 obj\nstream\nbinary");
      const tool = new ReadTool(nodeFileSystem, cwd);

      const result = tool.execute({ path: p });

      expect(result.isError).toBe(false);
      expect(result.content).toContain("PDF file");
      expect(result.content).toContain("content not displayed");
    });

    it("answers an image with its ADDRESS, since a tool result cannot carry a picture", () => {
      const p = join(dir, "shot.png");
      writeFileSync(p, PNG);
      const tool = new ReadTool(nodeFileSystem, cwd);

      const result = tool.execute({ path: p });

      expect(result.isError).toBe(false);
      expect(result.content).toBe(`[Image file at: ${p}] (12B)`);
    });

    it("does not call it an image when the BYTES say it is not: a `.png` full of HTML is text", () => {
      // The name lies in both directions, and promising a picture the providers will reject breaks
      // a whole turn (the same reason `classifyContent` exists).
      const p = join(dir, "failed-download.png");
      writeFileSync(p, "<!doctype html><title>Just a moment…</title>");
      const tool = new ReadTool(nodeFileSystem, cwd);

      const result = tool.execute({ path: p });

      expect(result.content).not.toContain("Image file at");
      expect(result.content).toContain("Just a moment");
    });

    it("finds an image with NO extension: the content names the type", () => {
      const p = join(dir, "Screenshot 2024-03-01 at 10.12.44");
      writeFileSync(p, PNG);
      const tool = new ReadTool(nodeFileSystem, cwd);

      expect(tool.execute({ path: p }).content).toContain("Image file at");
    });

    it("resolves relative paths against the workspace root", () => {
      writeFileSync(join(dir, "rel.txt"), "hello");
      const tool = new ReadTool(nodeFileSystem, cwd);
      const result = tool.execute({ path: "rel.txt" });
      expect(result.isError).toBe(false);
      expect(result.content).toBe("hello");
    });

    describe("byte view (the projection that replaces `xxd`)", () => {
      const dump = (name: string, bytes: Buffer | string): string => {
        const p = join(dir, name);
        writeFileSync(p, bytes);
        return p;
      };

      it("prints an xxd-shaped row per 16 bytes, with the offset and the ASCII gutter", () => {
        const p = dump("ascii.bin", "0123456789abcdef");
        const tool = new ReadTool(nodeFileSystem, cwd);

        const result = tool.execute({ path: p, byte_offset: 0, byte_limit: 16 });

        expect(result.isError).toBe(false);
        expect(result.content.split("\n")[0]).toBe(
          "00000000  30 31 32 33 34 35 36 37  38 39 61 62 63 64 65 66  |0123456789abcdef|",
        );
      });

      it("takes the window from where the caller says, and the offset column says so", () => {
        // The number a reader compares against a header field is the FILE's position, not a row
        // number renumbered from zero: a window at 0x3a0 must print 3a0.
        const p = dump("window.bin", "0123456789abcdefXY");
        const tool = new ReadTool(nodeFileSystem, cwd);

        const result = tool.execute({ path: p, byte_offset: 16, byte_limit: 2 });
        const row = result.content.split("\n")[0];

        expect(row.startsWith("00000010  58 59")).toBe(true);
        expect(row.endsWith("|XY|")).toBe(true);
        expect(result.content).toContain("this is the end of the file");
      });

      it("shows a non-printable byte as a dot, never as itself", () => {
        // A raw NUL in a tool result is invisible AND a defect: the gutter is the readable column.
        const p = dump("nul.bin", Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x41]));
        const tool = new ReadTool(nodeFileSystem, cwd);

        const result = tool.execute({ path: p, byte_offset: 0 });

        expect(result.content).not.toContain("\u0000");
        expect(result.content).toContain("|.ELF.A|");
      });

      it("answers the file Read would otherwise only NAME (an ELF header)", () => {
        const p = dump("prog", Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]));
        const tool = new ReadTool(nodeFileSystem, cwd);

        const named = tool.execute({ path: p });
        expect(named.content).toContain("content not displayed");
        // ...and the refusal teaches the hatch, or the model never learns it exists.
        expect(named.content).toContain('readable as BYTES: call again with "byte_offset": 0');

        const hexed = tool.execute({ path: p, byte_offset: 0, byte_limit: 8 });
        expect(hexed.content.startsWith("00000000  7f 45 4c 46 02 01 01 00")).toBe(true);
      });

      it("defaults to 256 bytes and caps the window at 1024, SAYING it capped", () => {
        const p = dump("big.bin", Buffer.alloc(4000, 0x41));
        const tool = new ReadTool(nodeFileSystem, cwd);

        const byDefault = tool.execute({ path: p, byte_offset: 0 }).content.split("\n");
        expect(byDefault.length).toBe(256 / 16 + 2); // 16 rows + blank + footer

        const capped = tool.execute({ path: p, byte_offset: 0, byte_limit: 5000 });
        expect(capped.content).toContain("asked 5000, capped at 1024");
        expect(capped.content).toContain("another `byte_offset` shows what follows");
      });

      it("refuses a window past the end by naming the size, not by returning nothing", () => {
        const p = dump("small.bin", "abc");
        const tool = new ReadTool(nodeFileSystem, cwd);

        const result = tool.execute({ path: p, byte_offset: 99 });

        expect(result.isError).toBe(true);
        expect(result.content).toContain("byte_offset 99 is past the end");
        expect(result.content).toContain("is 3 bytes (3B)");
      });

      it("refuses mixing LINE and BYTE parameters instead of guessing which one was meant", () => {
        const p = dump("mixed.txt", "a\nb\n");
        const tool = new ReadTool(nodeFileSystem, cwd);

        const both = tool.execute({ path: p, offset: 1, byte_offset: 0 });
        expect(both.isError).toBe(true);
        expect(both.content).toContain("count LINES, `byte_offset`/`byte_limit` count BYTES");

        expect(tool.execute({ path: p, byte_offset: -1 }).isError).toBe(true);
        expect(tool.execute({ path: p, byte_limit: 0 }).content).toContain("must be at least 1");
      });

      it("reads a TEXT file as bytes too: the window is not a binary-only escape", () => {
        const p = dump("plain.txt", "hi\n");
        const tool = new ReadTool(nodeFileSystem, cwd);

        const result = tool.execute({ path: p, byte_limit: 3 });

        expect(result.content.split("\n")[0].startsWith("00000000  68 69 0a")).toBe(true);
      });

      it("numbers every row from the FILE's position, not from the window's start", () => {
        const p = dump("rows.bin", "0123456789abcdef0123456789abcdef0123456789abcdef");
        const tool = new ReadTool(nodeFileSystem, cwd);

        const rows = tool.execute({ path: p, byte_offset: 16, byte_limit: 32 }).content.split("\n");

        expect(rows[0].startsWith("00000010  ")).toBe(true);
        expect(rows[1].startsWith("00000020  ")).toBe(true);
        expect(rows[2]).toBe("");
        expect(rows[3]).toBe("[bytes 0x10\u20130x2f of 48 (48B) \u2014 this is the end of the file]");
      });

      it("pads the last short row so the gutter stays a column, and prints space and ~ as themselves", () => {
        // 0x20 and 0x7e are the two ENDS of printable ASCII: a strictly-greater or strictly-less
        // comparison on either side turns a real space, or a tilde, into a dot. The padding is what
        // keeps the ASCII gutter under itself from row to row.
        const p = dump("short.bin", " ~");
        const tool = new ReadTool(nodeFileSystem, cwd);

        const row = tool.execute({ path: p, byte_offset: 0 }).content.split("\n")[0];

        expect(row).toBe(`00000000  20 7e${" ".repeat(18)}  ${" ".repeat(23)}  | ~|`);
      });

      it("does not claim a cap it did not apply", () => {
        // The footer's `capped` is about the CEILING (`asked > MAX_HEX_BYTES`), not about what came
        // back: a window the file itself cut short is explained by the same line, on the right.
        const p = dump("four.bin", "0123456789abcdef");
        const tool = new ReadTool(nodeFileSystem, cwd);

        const footer = tool.execute({ path: p, byte_offset: 0, byte_limit: 4 }).content.split("\n").at(-1);

        expect(footer).toBe("[bytes 0x0\u20130x3 of 16 (16B) \u2014 another `byte_offset` shows what follows]");

        // ...and a window asked for in full is not "capped" either, even when it ends at the cap.
        const exact = tool.execute({ path: p, byte_offset: 0, byte_limit: 1024 }).content.split("\n").at(-1);
        expect(exact).toBe("[bytes 0x0\u20130xf of 16 (16B) \u2014 this is the end of the file]");
      });

      it("allows a ONE-byte window: the smallest real question is still a question", () => {
        const p = dump("one.bin", "MZ");
        const tool = new ReadTool(nodeFileSystem, cwd);

        const result = tool.execute({ path: p, byte_offset: 1, byte_limit: 1 });

        expect(result.isError).toBe(false);
        expect(result.content.split("\n")[0].startsWith("00000001  5a")).toBe(true);
      });

      it("treats a null byte parameter as absent, so a text read stays a text read", () => {
        // A JSON `null` is how a model says "no value": `Number(null)` is 0, i.e. a byte view at
        // offset 0, and answering a window nobody asked for would be the wrong kind of helpful.
        const p = dump("null.txt", "hello\n");
        const tool = new ReadTool(nodeFileSystem, cwd);

        expect(tool.execute({ path: p, byte_offset: null, byte_limit: null }).content).toBe("hello");
      });

      it("accepts a HEX STRING offset, which is what a model types after reading 0x3a0 elsewhere", () => {
        // Found by dogfooding a real Mach-O: the header says `0x10` and the next call says
        // `byte_offset: "0x10"`. `Number("0x10")` is 16, so the coercion already worked — it is
        // pinned here so it keeps working, and declared in the schema so it can be relied on.
        const p = dump("hexstr.bin", "0123456789abcdefXY");
        const tool = new ReadTool(nodeFileSystem, cwd);

        const result = tool.execute({ path: p, byte_offset: "0x10", byte_limit: 2 });

        expect(result.isError).toBe(false);
        expect(result.content.split("\n")[0].startsWith("00000010  58 59")).toBe(true);
      });

      it("refuses a LINE limit next to byte parameters, and names the negative offset", () => {
        const p = dump("mix.txt", "a\nb\n");
        const tool = new ReadTool(nodeFileSystem, cwd);

        // `limit` alone (no `offset`) is the half of the pair a guard can forget to check.
        const mixed = tool.execute({ path: p, limit: 1, byte_offset: 0 });
        expect(mixed.isError).toBe(true);
        expect(mixed.content).toContain("ask for one or the other");

        const negative = tool.execute({ path: p, byte_offset: -1 });
        expect(negative.content).toBe(
          "Read: `byte_offset` must be 0 or more: a byte position is counted from the start of the file.",
        );
      });
    });
  });

  describe("WriteTool", () => {
    it("creates a file with contents", () => {
      const tool = new WriteTool(nodeFileSystem, cwd);
      const result = tool.execute({ path: join(dir, "out.txt"), contents: "hello world" });

      expect(result.isError).toBe(false);
      expect(nodeFileSystem.readText(join(dir, "out.txt"))).toBe("hello world");
    });

    it("creates parent directories automatically", () => {
      const tool = new WriteTool(nodeFileSystem, cwd);
      const result = tool.execute({ path: join(dir, "nested", "deep", "out.txt"), contents: "x" });
      expect(result.isError).toBe(false);
      expect(nodeFileSystem.exists(join(dir, "nested", "deep", "out.txt"))).toBe(true);
    });

    it("dry-run (Analyze preview): reports the proposal but writes NOTHING", () => {
      const tool = new WriteTool(nodeFileSystem, cwd);
      const p = join(dir, "preview.txt");
      const result = tool.execute({ path: p, contents: "hello" }, { dryRun: true });

      expect(result.isError).toBe(false);
      expect(result.content).toContain("PROPOSED");
      expect(result.content).not.toContain("Successfully wrote");
      expect(result.content).toContain("```diff");
      expect(nodeFileSystem.exists(p)).toBe(false);
    });

    it("fails when path or contents are missing", () => {
      const tool = new WriteTool(nodeFileSystem, cwd);
      expect(tool.execute({}).isError).toBe(true);
      expect(tool.execute({ path: "/x" }).isError).toBe(true);
    });

    it("tells the model exactly which field is missing", () => {
      const tool = new WriteTool(nodeFileSystem, cwd);
      const noPath = tool.execute({ contents: "body { color: red; }" });
      expect(noPath.isError).toBe(true);
      expect(noPath.content).toContain('forgot the REQUIRED "path"');
      expect(noPath.content).toContain(cwd());
      expect(noPath.content).toContain('"style.css"');

      const noContents = tool.execute({ path: "a.css" });
      expect(noContents.isError).toBe(true);
      expect(noContents.content).toContain('forgot the REQUIRED "contents"');

      const neither = tool.execute({});
      expect(neither.content).toContain("missing BOTH");
    });

    it("reports both char and byte counts (UTF-8)", () => {
      const p = join(dir, "uni.txt");
      const tool = new WriteTool(nodeFileSystem, cwd);

      const result = tool.execute({ path: p, contents: "café ☕" });

      expect(result.isError).toBe(false);
      expect(result.content).toContain("6 chars (9 bytes)");
    });

    it("emits an all-additions diff preview for a NEW file (view diff bubble)", () => {
      const tool = new WriteTool(nodeFileSystem, cwd);
      const result = tool.execute({ path: join(dir, "new.ts"), contents: "a\nb\nc" });

      expect(result.isError).toBe(false);
      expect(result.content).toContain("```diff");
      expect(result.content).toContain("@@ -0,0 +1,3 @@");
      expect(result.content).toContain("+a");
      expect(result.content).toContain("+b");
      expect(result.content).toContain("+c");
      // Scope the "no removals" check to the DIFF block: the message also
      // carries the temp file path, whose random suffix can contain "-a".
      const diffBlock = result.content.split("```diff")[1] ?? "";
      expect(diffBlock).not.toMatch(/^-[abc]/m);
    });

    it("emits a mixed diff preview when overwriting an existing file", () => {
      writeFileSync(join(dir, "upd.txt"), "aaa\nbbb\nccc");
      const tool = new WriteTool(nodeFileSystem, cwd);
      const result = tool.execute({ path: join(dir, "upd.txt"), contents: "aaa\nxxx\nccc" });

      expect(result.isError).toBe(false);
      expect(result.content).toContain("```diff");
      expect(result.content).toContain("-bbb");
      expect(result.content).toContain("+xxx");
    });
  });

  describe("StrReplaceTool", () => {
    it("replaces a UNIQUE old_string (ambiguous ones are rejected)", () => {
      const p = join(dir, "a.txt");
      writeFileSync(p, "aaa bbb aaa");
      const tool = new StrReplaceTool(nodeFileSystem, cwd);

      const result = tool.execute({ path: p, old_string: "bbb", new_string: "XXX" });

      expect(result.isError).toBe(false);
      expect(nodeFileSystem.readText(p)).toBe("aaa XXX aaa");
    });

    it("replaces all occurrences with replace_all", () => {
      const p = join(dir, "a.txt");
      writeFileSync(p, "aaa bbb aaa");
      const tool = new StrReplaceTool(nodeFileSystem, cwd);

      tool.execute({ path: p, old_string: "aaa", new_string: "XXX", replace_all: true });

      expect(nodeFileSystem.readText(p)).toBe("XXX bbb XXX");
    });

    it("dry-run (Analyze preview): reports the proposal but writes NOTHING", () => {
      const p = join(dir, "a.txt");
      writeFileSync(p, "aaa bbb aaa");
      const tool = new StrReplaceTool(nodeFileSystem, cwd);

      const result = tool.execute({ path: p, old_string: "bbb", new_string: "XXX" }, { dryRun: true });

      expect(result.isError).toBe(false);
      expect(result.content).toContain("PROPOSED");
      expect(result.content).toContain("```diff");
      expect(nodeFileSystem.readText(p)).toBe("aaa bbb aaa"); // unchanged on disk
    });

    it("emits a mixed diff preview (view diff bubble)", () => {
      const p = join(dir, "a.txt");
      writeFileSync(p, "aaa bbb aaa");
      const tool = new StrReplaceTool(nodeFileSystem, cwd);

      const result = tool.execute({ path: p, old_string: "bbb", new_string: "XXX" });

      expect(result.isError).toBe(false);
      expect(result.content).toContain("```diff");
      expect(result.content).toContain("-aaa bbb aaa");
      expect(result.content).toContain("+aaa XXX aaa");
    });

    it("fails when old_string is not unique without replace_all (no silent partial replace)", () => {
      const p = join(dir, "dup.txt");
      writeFileSync(p, "aaa\nbbb\naaa\n");
      const tool = new StrReplaceTool(nodeFileSystem, cwd);

      const result = tool.execute({ path: p, old_string: "aaa", new_string: "AAA" });

      expect(result.isError).toBe(true);
      expect(result.content).toContain("more than once");
      expect(nodeFileSystem.readText(p)).toBe("aaa\nbbb\naaa\n"); // file untouched
    });

    it("tolerates trailing whitespace in old_string (Unicode/whitespace-tolerant match)", () => {
      const p = join(dir, "tol.txt");
      writeFileSync(p, "line 2\n");
      const tool = new StrReplaceTool(nodeFileSystem, cwd);

      const result = tool.execute({ path: p, old_string: "line 2 ", new_string: "line TWO" });

      expect(result.isError).toBe(false);
      expect(nodeFileSystem.readText(p)).toBe("line TWO\n");
    });

    it("tolerates smart quotes when the old_string is a whole line", () => {
      const p = join(dir, "q.txt");
      writeFileSync(p, "\u201Cworld\u201D\n"); // smart quotes around a word, own line
      const tool = new StrReplaceTool(nodeFileSystem, cwd);

      const result = tool.execute({ path: p, old_string: '"world"', new_string: "[world]" });

      expect(result.isError).toBe(false);
      expect(nodeFileSystem.readText(p)).toBe("[world]\n");
    });

    it("fails EXPLICITLY for partial-line smart-quote differences (never corrupts silently)", () => {
      const p = join(dir, "q2.txt");
      writeFileSync(p, "Hello \u201Cworld\u201D nice\n");
      const tool = new StrReplaceTool(nodeFileSystem, cwd);

      const result = tool.execute({ path: p, old_string: '"world"', new_string: "[world]" });

      expect(result.isError).toBe(true);
      expect(result.content).toContain("not found");
      expect(nodeFileSystem.readText(p)).toBe("Hello \u201Cworld\u201D nice\n"); // untouched
    });

    it("preserves a matched line's trailing whitespace on tolerant matches", () => {
      const p = join(dir, "ws.txt");
      writeFileSync(p, "ｗｏｒｌｄ   \n"); // full-width NFKC→world + 3 trailing spaces
      const tool = new StrReplaceTool(nodeFileSystem, cwd);

      const result = tool.execute({ path: p, old_string: "world", new_string: "X" });

      expect(result.isError).toBe(false);
      expect(nodeFileSystem.readText(p)).toBe("X   \n");
    });

    it("warns (never blocks) about mid-word replacements with replace_all", () => {
      const p = join(dir, "mw.txt");
      writeFileSync(p, "catalog of cats");
      const tool = new StrReplaceTool(nodeFileSystem, cwd);

      const result = tool.execute({ path: p, old_string: "cat", new_string: "gatto", replace_all: true });

      expect(result.isError).toBe(false);
      expect(nodeFileSystem.readText(p)).toBe("gattoalog of gattos");
      expect(result.content).toContain("⚠️ 2 of 2 replacements were mid-word");
      expect(result.content).toContain('"catalog → gattoalog"');
    });

    it("rejects an EMPTY old_string instantly on the replace_all path (never hangs)", () => {
      const p = join(dir, "empty.txt");
      writeFileSync(p, "abc");
      const tool = new StrReplaceTool(nodeFileSystem, cwd);

      // No wall-clock assertion: `execute` is synchronous, so "it returned" already proves it
      // did not hang — and a time bound is the one kind of assertion a busy machine can break.
      const result = tool.execute({ path: p, old_string: "", new_string: "X", replace_all: true });

      expect(result.isError).toBe(true);
      expect(result.content).toContain("old_string cannot be empty");
      expect(result.content).toContain("Edit"); // teaches the alternative
      expect(nodeFileSystem.readText(p)).toBe("abc"); // byte-for-byte unchanged
    });

    it("rejects an EMPTY old_string on the single-replace path with the same didactic error", () => {
      const p = join(dir, "empty2.txt");
      writeFileSync(p, "abc");
      const tool = new StrReplaceTool(nodeFileSystem, cwd);

      const result = tool.execute({ path: p, old_string: "", new_string: "X" });

      expect(result.isError).toBe(true);
      expect(result.content).toContain("old_string cannot be empty");
      expect(nodeFileSystem.readText(p)).toBe("abc");
    });

    it("rejects a whitespace-only old_string too", () => {
      const p = join(dir, "ws-empty.txt");
      writeFileSync(p, "abc");
      const tool = new StrReplaceTool(nodeFileSystem, cwd);

      const result = tool.execute({ path: p, old_string: "   ", new_string: "X", replace_all: true });

      expect(result.isError).toBe(true);
      expect(result.content).toContain("old_string cannot be empty");
    });

    it("errors when old_string is not found", () => {
      const p = join(dir, "a.txt");
      writeFileSync(p, "hello");
      const tool = new StrReplaceTool(nodeFileSystem, cwd);

      const result = tool.execute({ path: p, old_string: "nope", new_string: "x" });

      expect(result.isError).toBe(true);
      expect(result.content).toContain("not found");
    });

    it("errors when the file does not exist", () => {
      const tool = new StrReplaceTool(nodeFileSystem, cwd);
      const result = tool.execute({ path: join(dir, "nope.txt"), old_string: "a", new_string: "b" });
      expect(result.isError).toBe(true);
    });
  });

  describe("DeleteTool", () => {
    it("deletes an existing file", () => {
      const p = join(dir, "a.txt");
      writeFileSync(p, "content");
      const tool = new DeleteTool(nodeFileSystem, cwd);

      const result = tool.execute({ path: p });

      expect(result.isError).toBe(false);
      expect(nodeFileSystem.exists(p)).toBe(false);
    });

    it("emits an all-removals diff preview (view diff bubble)", () => {
      const p = join(dir, "gone.ts");
      writeFileSync(p, "x\ny");
      const tool = new DeleteTool(nodeFileSystem, cwd);

      const result = tool.execute({ path: p });

      expect(result.isError).toBe(false);
      expect(result.content).toContain("```diff");
      expect(result.content).toContain("@@ -1,2 +0,0 @@");
      expect(result.content).toContain("-x");
      expect(result.content).toContain("-y");
      expect(result.content).not.toContain("+x");
    });

    it("dry-run (Analyze preview): reports the deletion but deletes NOTHING", () => {
      const p = join(dir, "keep.txt");
      writeFileSync(p, "content");
      const tool = new DeleteTool(nodeFileSystem, cwd);

      const result = tool.execute({ path: p }, { dryRun: true });

      expect(result.isError).toBe(false);
      expect(result.content).toContain("PROPOSED");
      expect(nodeFileSystem.exists(p)).toBe(true); // still on disk
    });

    it("errors when the file does not exist", () => {
      const tool = new DeleteTool(nodeFileSystem, cwd);
      const result = tool.execute({ path: join(dir, "nope.txt") });
      expect(result.isError).toBe(true);
    });
  });
});
