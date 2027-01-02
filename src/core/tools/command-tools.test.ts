import { describe, it, expect } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandResult, CommandRunOptions, CommandRunner } from "./command-runner";
import { NodeCommandRunner } from "./command-runner";
import { ShellTool } from "./shell-tool";
import { safeSlice } from "./output-budget";
import { GrepTool } from "./grep-tool";
import { ReadTool } from "./read-tool";
import { GlobTool, globstarToRegex } from "./glob-tool";
import { nodeFileSystem, type FileSystem } from "./file-system";

/** What the fake ran, AND the runner contract: the recording is part of the returned type, so a
 *  test can read `runner.calls` without a cast. */
type RecordingRunner = CommandRunner & { calls: Array<{ command: string; options: CommandRunOptions }> };

function fakeRunner(results: CommandResult[]): RecordingRunner {
  const calls: Array<{ command: string; options: CommandRunOptions }> = [];
  const run: CommandRunner["run"] = async (command, options) => {
    calls.push({ command, options });
    return results.shift() ?? { stdout: "", stderr: "", code: 0, timedOut: false };
  };
  return {
    calls,
    run,
    // No tool under test runs an argv: if one ever does, the test must hear it rather than get a
    // plausible-looking result from a shell-joined line.
    runArgv: (file, args) => Promise.reject(new Error(`unexpected argv run: ${file} ${args.join(" ")}`)),
  };
}

const cwd = () => "/workspace";

/** In-memory FileSystem: `{ "/w/a.ts": "content" }`. Directories are derived
 * from the file paths, so Glob/Grep can be tested WITHOUT a real disk (and
 * therefore identically on every OS). */
function memFs(files: Record<string, string>, mtimes: Record<string, number> = {}): FileSystem {
  const norm = (p: string): string => p.replace(/^[A-Za-z]:/, "").replace(/\\/g, "/");
  const dirs = new Set<string>();
  for (const p of Object.keys(files)) {
    const parts = p.split("/");
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
  }
  return {
    readText: (p) => {
      const k = norm(p);
      if (!(k in files)) throw new Error(`ENOENT: ${k}`);
      return files[k];
    },
    readBytes: (p, maxBytes = 8192, offset = 0) =>
      Buffer.from(files[norm(p)] ?? "", "utf-8").subarray(offset, offset + maxBytes),
    writeText: () => {},
    exists: (p) => {
      const k = norm(p);
      return k in files || dirs.has(k);
    },
    isDirectory: (p) => dirs.has(norm(p)),
    realpath: (p) => p,
    list: (d) => {
      const k = norm(d);
      if (!dirs.has(k)) return [];
      const prefix = k.endsWith("/") ? k : k + "/";
      const out = new Set<string>();
      for (const p of [...Object.keys(files), ...dirs]) {
        if (!p.startsWith(prefix)) continue;
        const rest = p.slice(prefix.length);
        if (rest) out.add(rest.split("/")[0]);
      }
      return [...out];
    },
    size: (p) => (files[norm(p)] ?? "").length,
    mtimeMs: (p) => mtimes[norm(p)] ?? 0,
    mkdirRecursive: () => {},
    delete: () => {},
  };
}

describe("ShellTool", () => {
  it("returns stdout on success", async () => {
    const runner = fakeRunner([{ stdout: "hello", stderr: "", code: 0, timedOut: false }]);
    const tool = new ShellTool(runner, cwd);

    const result = await tool.execute({ command: "echo hello" });

    expect(result.isError).toBe(false);
    expect(result.content).toBe("hello");
  });

  it("returns an error with stdout+stderr on non-zero exit", async () => {
    const runner = fakeRunner([{ stdout: "out", stderr: "err", code: 2, timedOut: false }]);
    const tool = new ShellTool(runner, cwd);

    const result = await tool.execute({ command: "false" });

    expect(result.isError).toBe(true);
    expect(result.content).toContain("exited with code 2");
    expect(result.content).toContain("err");
  });

  it("reports timeouts", async () => {
    const runner = fakeRunner([{ stdout: "", stderr: "", code: -1, timedOut: true }]);
    const tool = new ShellTool(runner, cwd);

    const result = await tool.execute({ command: "sleep 100" });

    expect(result.isError).toBe(true);
    expect(result.content).toContain("timed out");
  });

  it("reports a user abort (Stop) distinctly from a timeout", async () => {
    const runner = fakeRunner([{ stdout: "", stderr: "", code: -1, timedOut: false, aborted: true }]);
    const tool = new ShellTool(runner, cwd);

    const result = await tool.execute({ command: "sleep 100" });

    expect(result.isError).toBe(true);
    expect(result.content).toContain("aborted");
  });

  it("clamps block_until_ms to the hard ceiling (a model cannot freeze the host)", async () => {
    const runner = fakeRunner([{ stdout: "", stderr: "", code: 0, timedOut: false }]);
    const tool = new ShellTool(runner, cwd);

    await tool.execute({ command: "ls", block_until_ms: 99_999_999 });

    expect(runner.calls[0].options.timeoutMs).toBe(300_000);
    await tool.execute({ command: "ls", block_until_ms: 10 });
    expect(runner.calls[1].options.timeoutMs).toBe(1000);
  });

  it("keeps stderr on SUCCESS (exit 0) — warnings must not vanish", async () => {
    const runner = fakeRunner([{ stdout: "done", stderr: "npm warn deprecated x", code: 0, timedOut: false }]);
    const tool = new ShellTool(runner, cwd);

    const result = await tool.execute({ command: "npm install" });

    expect(result.isError).toBe(false);
    expect(result.content).toContain("done");
    expect(result.content).toContain("npm warn deprecated x");
  });

  it("caps the output to the MODEL's window, not to a constant", async () => {
    // The same command, two models: on a small local model the result is cut much
    // earlier, because 50KB (~12k tokens) would be its WHOLE context — and this is
    // the newest result, so masking cannot touch it.
    const stdout = Array.from({ length: 4000 }, (_, i) => `line ${i} of a long listing`).join("\n");
    // The fake runner hands out its results in order (one per call), so the three
    // executions below need three entries.
    const once = { stdout, stderr: "", code: 0, timedOut: false };
    const runner = fakeRunner([{ ...once }, { ...once }, { ...once }]);
    const tool = new ShellTool(runner, cwd);

    const small = await tool.execute({ command: "ls" }, { contextBudget: 8_000 });
    const big = await tool.execute({ command: "ls" }, { contextBudget: 1_000_000 });

    expect(small.content.length).toBeLessThan(big.content.length);
    expect(small.content).toContain("truncated at 3KB"); // 10% of 8k tokens × 4 chars
    expect(small.content).toMatch(/narrower|head\/tail\/grep/); // and what to do about it
    expect(big.content).toContain("truncated at 50KB"); // the ceiling a big model keeps
    // No budget (a tool used outside a session): the old behaviour, exactly.
    const noBudget = await tool.execute({ command: "ls" });
    expect(noBudget.content).toContain("truncated at 50KB");
  });

  it("collapses runs of identical lines BEFORE the output cap", async () => {
    const runner = fakeRunner([{ stdout: "riga di output\n".repeat(100), stderr: "", code: 0, timedOut: false }]);
    const tool = new ShellTool(runner, cwd);

    const result = await tool.execute({ command: 'yes "riga di output" | head -c 200000' });

    expect(result.isError).toBe(false);
    expect(result.content).toContain("riga di output");
    expect(result.content).toContain("… [99 identical lines collapsed]");
    expect(result.content.length).toBeLessThan(200); // not 50KB of copies
  });

  it("ignores legacy permission arguments (no sandbox or permission gate)", async () => {
    const runner = fakeRunner([{ stdout: "ok", stderr: "", code: 0, timedOut: false }]);
    const tool = new ShellTool(runner, cwd);

    const result = await tool.execute({ command: "echo ok", required_permissions: ["all"] });

    // harny has no sandbox: the command runs as-is and the permission request
    // is inert (it is not part of the schema the model sees).
    expect(result.isError).toBe(false);
    expect(runner.calls).toHaveLength(1);
  });

  it("passes working_directory and timeout to the runner", async () => {
    const runner = fakeRunner([{ stdout: "", stderr: "", code: 0, timedOut: false }]);
    const tool = new ShellTool(runner, cwd);

    await tool.execute({ command: "ls", working_directory: "/tmp", block_until_ms: 5000 });

    expect(runner.calls[0].options).toEqual({ cwd: "/tmp", timeoutMs: 5000, maxBuffer: 50 * 1024 * 1024 });
  });
});

describe("ShellTool — binary streams and byte fidelity", () => {
  it("DECLARES a binary stream instead of pasting it", async () => {
    // What `cat screenshot.png` returns: 4.2MB that the model could only read as garbage.
    const runner = fakeRunner([
      {
        stdout: "",
        stderr: "",
        code: 0,
        timedOut: false,
        stdoutKind: { kind: "binary", format: "PNG" },
        stdoutBytes: 4_400_000,
      },
    ]);
    const tool = new ShellTool(runner, cwd);

    const result = await tool.execute({ command: "cat screenshot.png" });

    expect(result.isError).toBe(false);
    expect(result.content).toContain("Binary output (PNG)");
    expect(result.content).toContain("4.2MB");
    expect(result.content).toContain("not displayed");
    // No bytes in hand (the runner kept none): the note must not promise a file, and must hand over
    // the ONE step that produces one instead of the `xxd -l 256 <file>` dead end.
    expect(result.content).toContain("not on disk");
    expect(result.content).toContain("cmd > /tmp/x.bin");
    // The next step is a PROJECTION the model chooses, not a guess by the code.
    expect(result.content).toContain("xxd -l");
    expect(result.content).toContain("strings -a");
    expect(result.content).toContain("base64");
    expect(result.content.length).toBeLessThan(400); // a note, not a payload
  });

  it("SAVES the bytes it has, so the projection has a path to read", async () => {
    // A command's stdout exists in this process and NOWHERE else: the address is the only thing that
    // makes the note useful, and it is built by the same code as WebFetch's (see scratch.ts).
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
    const dir = mkdtempSync(join(tmpdir(), "harny-shell-scratch-"));
    const runner = fakeRunner([
      {
        stdout: "",
        stderr: "",
        code: 0,
        timedOut: false,
        stdoutKind: { kind: "binary", format: "PNG" },
        stdoutBytes: png.length,
        stdoutRaw: png,
      },
    ]);
    const tool = new ShellTool(runner, cwd, () => dir);

    const result = await tool.execute({ command: "cat shot.png" });

    const saved = result.content.split("Saved to: ")[1].split("\n")[0];
    expect(saved.startsWith(dir)).toBe(true);
    expect(saved.endsWith(".png")).toBe(true); // the extension follows the CONTENT
    expect(readFileSync(saved)).toEqual(png);
    expect(result.content).toContain("temporary file");
    expect(result.content).toContain("run the command again");
    rmSync(dir, { recursive: true, force: true });
  });

  it("admits when it could only keep the first bytes of a truncated stream", async () => {
    // `droppedBytes` past the capture cap: what is on disk is a PREFIX, and an offset read from it
    // would be a wrong answer nobody can notice.
    const raw = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]);
    const dir = mkdtempSync(join(tmpdir(), "harny-shell-scratch-"));
    const runner = fakeRunner([
      {
        stdout: "",
        stderr: "",
        code: 0,
        timedOut: false,
        stdoutKind: { kind: "binary", format: "ZIP" },
        stdoutBytes: 40_000_000,
        stdoutRaw: raw,
        droppedBytes: 30_000_000,
      },
    ]);
    const tool = new ShellTool(runner, cwd, () => dir);

    const result = await tool.execute({ command: "cat big.zip" });

    expect(result.content).toContain("Only the first 8B");
    expect(result.content).toContain("never captured");
    rmSync(dir, { recursive: true, force: true });
  });

  it("really lands the bytes on disk: the runner, the tool and the note agree", async () => {
    // The two halves are tested apart (the runner keeps `stdoutRaw`, the tool saves it); this is the
    // SEAM, and it spawns: a signature in a fake and a signature from a real process are not the
    // same claim.
    const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const dir = mkdtempSync(join(tmpdir(), "harny-shell-e2e-"));
    const tool = new ShellTool(
      new NodeCommandRunner(),
      () => process.cwd(),
      () => dir,
    );

    const result = await tool.execute({
      command: `node -e "process.stdout.write(Buffer.from([137,80,78,71,13,10,26,10]))"`,
    });

    const saved = result.content.split("Saved to: ")[1].split("\n")[0];
    expect(saved.startsWith(dir)).toBe(true);
    expect(readFileSync(saved)).toEqual(png);
    rmSync(dir, { recursive: true, force: true });
  });

  it("declares a binary STDERR too, and keeps the exit code and the text stream", async () => {
    const runner = fakeRunner([
      {
        stdout: "collected 12 items",
        stderr: "",
        code: 1,
        timedOut: false,
        stderrKind: { kind: "binary", format: "ZIP" },
        stderrBytes: 900,
      },
    ]);
    const tool = new ShellTool(runner, cwd);

    const result = await tool.execute({ command: "probe" });

    expect(result.isError).toBe(true);
    expect(result.content).toContain("exited with code 1");
    expect(result.content).toContain("collected 12 items");
    expect(result.content).toContain("Binary output (ZIP)");
  });

  it("says when the output of a FAILING command was cut (it used to be a silent slice)", async () => {
    const stdout = Array.from({ length: 4000 }, (_, i) => `line ${i} of a long listing`).join("\n");
    const runner = fakeRunner([{ stdout, stderr: "boom", code: 1, timedOut: false }]);
    const tool = new ShellTool(runner, cwd);

    const result = await tool.execute({ command: "false" });

    expect(result.content).toContain("boom");
    expect(result.content).toContain("truncated at");
    expect(result.content).toMatch(/narrower|head\/tail\/grep/);
  });

  it("reports the bytes discarded past the capture cap", async () => {
    const runner = fakeRunner([
      { stdout: "dati", stderr: "", code: 0, timedOut: false, stdoutBytes: 60_000_000, droppedBytes: 10_000_000 },
    ]);
    const tool = new ShellTool(runner, cwd);

    const result = await tool.execute({ command: "cat huge.log" });

    expect(result.content).toContain("discarded");
    expect(result.content).toContain("9.5MB");
    expect(result.content).toContain("50.0MB");
  });

  it("does NOT collapse identical lines inside a hex dump (the offsets ARE the output)", async () => {
    const zero = "00000010: 0000 0000 0000 0000 0000 0000 0000 0000  ................";
    const tail = "00000020: 8950 4e47 0d0a 1a0a 0000 000d 4948 4452  .PNG........IHDR";
    const runner = fakeRunner([{ stdout: `${zero}\n`.repeat(50) + tail, stderr: "", code: 0, timedOut: false }]);
    const tool = new ShellTool(runner, cwd);

    const result = await tool.execute({ command: "xxd firmware.bin" });

    expect(result.content).not.toContain("identical lines collapsed");
    expect(result.content.match(/00000010:/g)).toHaveLength(50); // every line survives
    expect(result.content).toContain("00000020:");
  });

  it("still collapses a flood of identical NON-dump lines", async () => {
    const runner = fakeRunner([{ stdout: "riga\n".repeat(10), stderr: "", code: 0, timedOut: false }]);
    const tool = new ShellTool(runner, cwd);

    const result = await tool.execute({ command: "yes riga | head" });

    expect(result.content).toContain("… [9 identical lines collapsed]");
  });

  describe("safeSlice", () => {
    it("never leaves half a surrogate pair", () => {
      expect(safeSlice("ab😀cd", 3)).toBe("ab"); // index 2 is the HIGH surrogate
      expect(safeSlice("ab😀cd", 4)).toBe("ab😀"); // boundary after the full pair
      expect(safeSlice("abc", 10)).toBe("abc");
      expect(safeSlice("abc", 0)).toBe("");
    });
  });
});

describe("GrepTool (pure Node, cross-platform)", () => {
  it("returns matches as path:line:text", async () => {
    const fs = memFs({ "/w/a.ts": "a\nb\nfoo\n", "/w/b.ts": "foo\n", "/w/c.txt": "bar\n" });
    const tool = new GrepTool(fs, cwd);

    const result = await tool.execute({ pattern: "foo", path: "/w", output_mode: "content" });

    expect(result.isError).toBe(false);
    expect(result.content).toContain("/w/a.ts:3:foo");
    expect(result.content).toContain("/w/b.ts:1:foo");
    expect(result.content).not.toContain("/w/c.txt");
  });

  it("treats a missing match as 'No matches found'", async () => {
    const fs = memFs({ "/w/a.ts": "hello\n" });
    const tool = new GrepTool(fs, cwd);

    const result = await tool.execute({ pattern: "zzz", path: "/w" });

    expect(result.isError).toBe(false);
    expect(result.content).toBe("No matches found");
  });

  it("hints when hidden entries were skipped by a zero-match DIRECTORY search", async () => {
    const fs = memFs({ "/w/file.txt": "nothing\n", "/w/.hidden": "x\n", "/w/.config": "y\n" });
    const tool = new GrepTool(fs, cwd);

    const result = await tool.execute({ pattern: "hidden", path: "/w" });

    expect(result.content).toContain("No matches found");
    expect(result.content).toContain("2 hidden entries");
    expect(result.content).toContain('"hidden": true');
  });

  it("stays clean ('No matches found') when a directory has NO hidden entries", async () => {
    const fs = memFs({ "/w/file.txt": "nothing\n", "/w/src/main.ts": "nothing\n" });
    const tool = new GrepTool(fs, cwd);

    const result = await tool.execute({ pattern: "hidden", path: "/w" });

    expect(result.content).toBe("No matches found");
  });

  it("searches hidden files when hidden: true", async () => {
    const fs = memFs({ "/w/.hidden": "x\n" });
    const tool = new GrepTool(fs, cwd);

    const result = await tool.execute({ pattern: "x", path: "/w", hidden: true });

    expect(result.content).toContain("/w/.hidden:1:x");
  });

  it("errors explicitly when the target path does not exist", async () => {
    const fs = memFs({ "/w/a.ts": "x\n" });
    const tool = new GrepTool(fs, cwd);

    const result = await tool.execute({ pattern: "foo", path: "/nope/missing" });

    expect(result.isError).toBe(true);
    expect(result.content).toContain("Path not found");
  });

  describe("GrepTool — a binary target (printable runs, BYTE OFFSETS)", () => {
    /** A file from parts joined by NULs. Every byte stays under 0x80, so the string form `memFs`
     *  stores is byte-for-byte the file and the offsets in the assertions are the offsets in the file. */
    const bin = (...parts: string[]): string => parts.join("\u0000");
    const grep = (files: Record<string, string>): GrepTool => new GrepTool(memFs(files), cwd);

    it("searches a binary through its printable runs, in BYTE OFFSETS", async () => {
      // It used to be `skipped binary file: /w/bin` — a true sentence that answered nothing, in a mode
      // with no shell to fall back on. A binary has no lines, but it has text: `defg` starts at byte 7
      // (four characters, then three control bytes).
      const result = await grep({ "/w/bin": "abcd\u0000\u0001\u0002defg" }).execute({
        pattern: "defg",
        path: "/w/bin",
      });

      expect(result.isError).toBe(false);
      expect(result.content.split("\n")[0]).toBe("0x000007  defg");
    });

    it("gives an offset Read can OPEN: find, then look", async () => {
      // The point of answering in offsets: the number Grep prints is an argument Read accepts. If the
      // two tools ever disagree about the unit, this is the test that says so.
      const fs = memFs({ "/w/artifact.bin": "header\u0000\u0001\u0002SIGSEGV: segmentation violation" });
      const found = await new GrepTool(fs, cwd).execute({ pattern: "SIGSEGV", path: "/w/artifact.bin" });
      const offset = found.content.split("\n")[0].split("  ")[0];

      const window = await new ReadTool(fs, cwd).execute({
        path: "/w/artifact.bin",
        byte_offset: offset,
        byte_limit: 16,
      });

      expect(offset).toBe("0x000009");
      // 16 bytes from 0x9 are "SIGSEGV: segment": the gutter of the row Read opens is the pattern.
      expect(window.content).toContain("|SIGSEGV: segment|");
    });

    it("points at the MATCH inside a run, not at the start of the run", async () => {
      // A run is not a string: on a real 10 MB Mach-O the longest is 7 039 characters of adjacent Go
      // strings, so the run's start can sit dozens of strings away from what matched.
      const result = await grep({ "/w/bin": "plenty of text before\u0000NEEDLE here" }).execute({
        pattern: "NEEDLE",
        path: "/w/bin",
      });

      expect(result.content.split("\n")[0]).toBe("0x000016  NEEDLE here");
    });

    it("clips a long run around the match, with an ellipsis on the side that lost text", async () => {
      const long = "x".repeat(200) + "NEEDLE" + "y".repeat(200);
      // The trailing `tail` is what makes the file BINARY: without a control byte it would be text,
      // and this test would be measuring the line path by accident.
      const result = await grep({ "/w/bin": bin(long, "tail") }).execute({ pattern: "NEEDLE", path: "/w/bin" });

      // 16 characters before, and 64 from the START of the match — so 58 of the y's, not 64. The two
      // ellipses say which sides lost text; neither of these runs was clipped mid-word.
      expect(result.content.split("\n")[0]).toMatch(/^0x0000c8 {2}…x{16}NEEDLEy{58}…$/);
    });

    it("counts MATCHES inside one run, not runs, and places each hit on its own byte", async () => {
      // `foo` twice in the first run, once in the second: 3 matches over 2 runs. And `fooo`, not
      // `foo`: a three-character tail is below the run minimum and would not be searched at all.
      const files = { "/w/bin": bin("foofoo", "fooo") };
      const counted = await grep(files).execute({ pattern: "foo", path: "/w/bin", output_mode: "count" });
      const listed = await grep(files).execute({ pattern: "foo", path: "/w/bin" });

      expect(counted.content.split("\n")[0]).toBe("/w/bin:3");
      // Two of the three are in the FIRST run, three bytes apart: the offsets have to say so.
      expect(listed.content.split("\n").slice(0, 3)).toEqual([
        "0x000000  foofoo",
        "0x000003  foofoo",
        "0x000007  fooo",
      ]);
    });

    it("says 'at least' when one run holds more matches than the worker reports", async () => {
      // 1 500 non-overlapping matches in a single 3 000-character run, against a per-run cap of 1 000
      // spans: past that, any total is a lower bound and must be printed as one.
      const result = await grep({ "/w/repeat.bin": bin("ab".repeat(1500), "tail") }).execute({
        pattern: "ab",
        path: "/w/repeat.bin",
        output_mode: "count",
      });

      expect(result.content.split("\n")[0]).toBe("/w/repeat.bin:at least 1000");
    });

    it("answers files_with_matches with the path once, however many runs match", async () => {
      const result = await grep({ "/w/bin": bin("alpha", "alpha", "alpha") }).execute({
        pattern: "alpha",
        path: "/w/bin",
        output_mode: "files_with_matches",
      });

      expect(result.content.split("\n")[0]).toBe("/w/bin");
      expect(result.content).not.toContain("alpha");
    });

    it("pages the hits with offset/head_limit, and still says how many there are", async () => {
      const files = { "/w/bin": bin("aaa1", "aaa2", "aaa3", "aaa4", "aaa5") };
      const result = await grep(files).execute({ pattern: "aaa", path: "/w/bin", offset: 1, head_limit: 2 });

      expect(result.content).toContain("aaa2");
      expect(result.content).toContain("aaa3");
      expect(result.content).not.toContain("aaa1");
      expect(result.content).toContain("[Showing 2-3 of at least 5 matches]");
    });

    it("honours ignore_case and a real regex over the runs", async () => {
      const files = { "/w/bin": bin("SIGSEGV: segmentation fault", "sigbus: bus error") };
      const result = await grep(files).execute({
        pattern: "^sig(segv|bus):",
        path: "/w/bin",
        "-i": true,
        output_mode: "count",
      });

      expect(result.content.split("\n")[0]).toBe("/w/bin:2");
    });

    it("still respects a glob or a type that excludes the named file", async () => {
      // The caller's own filter, applied to a NAMED file as the line path applies it: a file the
      // caller excluded is not a file to search, whatever it is made of.
      const files = { "/w/bin": bin("alpha", "alpha") };

      const byGlob = await grep(files).execute({ pattern: "alpha", path: "/w/bin", glob: "*.ts" });
      const byType = await grep(files).execute({ pattern: "alpha", path: "/w/bin", type: "ts" });

      expect(byGlob.content).toBe("No matches found");
      expect(byType.content).toBe("No matches found");
    });

    it("reports a binary it could not READ instead of pretending it searched it", async () => {
      const fs = memFs({ "/w/locked.bin": bin("alpha", "alpha") });
      fs.readBytes = () => {
        throw new Error("EACCES");
      };
      fs.readText = () => {
        throw new Error("EACCES");
      };

      const result = await new GrepTool(fs, cwd).execute({ pattern: "alpha", path: "/w/locked.bin" });

      expect(result.content).toContain("No matches found");
      expect(result.content).toContain("1 unreadable file (locked.bin)");
    });

    it("says there is no printable run at all, instead of 'no matches'", async () => {
      // Two 2-character runs, under the four-character minimum: the file has no text to search, and
      // that is a different sentence from "the text I searched does not contain it".
      const short = await grep({ "/w/bin": bin("ab", "cd") }).execute({ pattern: "ab", path: "/w/bin" });
      // An EMPTY file is not binary (there is nothing to sniff) and stays on the line path, where
      // `No matches found` is the whole truth: no text, no runs, no tail left unread.
      const empty = await grep({ "/w/bin": "" }).execute({ pattern: "x", path: "/w/bin" });

      expect(short.content).toContain("No printable run of 4+ ASCII characters in /w/bin");
      expect(empty.content).toBe("No matches found");
    });

    it("says which unit a binary search used when nothing matches", async () => {
      // Without this line `No matches found` reads as an absolute: the pattern is not in the file. It
      // is not in the RUNS — printable, ASCII, four characters or more — and only the note says so.
      const result = await grep({ "/w/bin": "abcd\u0000\u0001\u0002defg" }).execute({
        pattern: "zzz",
        path: "/w/bin",
      });

      expect(result.content).toContain("No matches found");
      expect(result.content).toContain("[searched 2 printable runs of 4+ ASCII characters]");
    });

    it("refuses -A/-B/-C on a binary instead of ignoring them", async () => {
      // Line context over a file with no lines: silently dropping the knob teaches the model nothing
      // and makes the answer look like it honoured a request it never read.
      const result = await grep({ "/w/bin": "abcd\u0000defg" }).execute({
        pattern: "defg",
        path: "/w/bin",
        "-C": 2,
      });

      expect(result.isError).toBe(true);
      expect(result.content).toContain('"-A"/"-B"/"-C" count LINES, and a binary has none');
    });

    // 30 s is a HANG GUARD, not a speed assertion: this test feeds an 11 MB buffer through the pure
    // scanner, which is 311 ms here and was over the 5 s default in the nightly Mutation run — the
    // dry run of the `bytes` matrix instruments the sources and drives four vitest workers on a
    // 2-core runner. The assertion below is unchanged.
    it("says the rest of a binary was NOT searched when the size cap cuts it", { timeout: 30_000 }, async () => {
      // A 40 MB image is read up to MAX_FILE_BYTES: a `No matches found` over the head of it would be
      // a false negative with a straight face, and in Analyze there is no `strings` to contradict it.
      const big = "a\u0000" + "x".repeat(11 * 1024 * 1024);
      const result = await grep({ "/w/big.bin": big }).execute({ pattern: "qqq", path: "/w/big.bin" });

      expect(result.content).toContain("the rest was not searched");
    });

    it("uses the same 8 KB sniff as Read: a NUL past it does not make the file binary", async () => {
      // The classification had to be the one Read makes (head + magic) or the two tools disagree about
      // what counts as text — and a 12 KB source file with a stray NUL at the very end would be
      // searched as runs by one tool and as lines by the other.
      const late = "alpha\n".repeat(2000) + "\u0000";
      const result = await grep({ "/w/late.txt": late }).execute({
        pattern: "alpha",
        path: "/w/late.txt",
        head_limit: 1,
      });

      expect(result.content.split("\n")[0]).toBe("/w/late.txt:1:alpha");
    });

    it("does not let the 30 KB output cap eat the notes that say it is partial", async () => {
      const runs = Array.from({ length: 3000 }, (_, i) => `needle ${String(i).padStart(5, "0")}`);
      const result = await grep({ "/w/many.bin": bin(...runs) }).execute({ pattern: "needle", path: "/w/many.bin" });

      expect(result.content).toContain("[stopped at");
      expect(result.content).toContain("[searched 3000 printable runs of 4+ ASCII characters]");
      // Cut on a LINE, never mid-character: every surviving line is a whole hit with a whole offset.
      for (const line of result.content.split("\n\n")[0].split("\n")) {
        expect(line).toMatch(/^0x[0-9a-f]{6} {2}needle \d{5}$/);
      }
    });
  });

  it("surfaces a bad regex as an error instead of 'no matches'", async () => {
    const fs = memFs({ "/w/a.ts": "x\n" });
    const tool = new GrepTool(fs, cwd);

    const result = await tool.execute({ pattern: "(", path: "/w" });

    expect(result.isError).toBe(true);
    expect(result.content).toContain("error parsing regex");
  });

  it("filters files by glob", async () => {
    const fs = memFs({ "/w/a.txt": "line\n", "/w/b.ts": "line\n" });
    const tool = new GrepTool(fs, cwd);

    const result = await tool.execute({ pattern: "line", path: "/w", glob: "*.txt" });

    expect(result.content).toContain("/w/a.txt:1:line");
    expect(result.content).not.toContain("b.ts");
  });

  it("filters files by type", async () => {
    const fs = memFs({ "/w/a.ts": "TODO\n", "/w/b.py": "TODO\n" });
    const tool = new GrepTool(fs, cwd);

    const result = await tool.execute({ pattern: "TODO", path: "/w", type: "ts" });

    expect(result.content).toContain("a.ts");
    expect(result.content).not.toContain("b.py");
  });

  it("is case-insensitive with -i", async () => {
    const fs = memFs({ "/w/a.ts": "Foo\n" });
    const tool = new GrepTool(fs, cwd);

    expect((await tool.execute({ pattern: "foo", path: "/w", "-i": true })).content).toContain("Foo");
    expect((await tool.execute({ pattern: "foo", path: "/w" })).content).toBe("No matches found");
  });

  it("lists matching files in files_with_matches mode", async () => {
    const fs = memFs({ "/w/a.ts": "foo\nfoo\n", "/w/b.ts": "bar\n" });
    const tool = new GrepTool(fs, cwd);

    const result = await tool.execute({ pattern: "foo", path: "/w", output_mode: "files_with_matches" });

    expect(result.content).toBe("/w/a.ts");
  });

  it("counts per file in count mode", async () => {
    const fs = memFs({ "/w/a.ts": "foo\nfoo\nbar\nfoo\n", "/w/b.ts": "foo\n" });
    const tool = new GrepTool(fs, cwd);

    const result = await tool.execute({ pattern: "foo", path: "/w", output_mode: "count" });

    expect(result.content).toContain("/w/a.ts:3");
    expect(result.content).toContain("/w/b.ts:1");
  });

  it("shows context lines with -C", async () => {
    const fs = memFs({ "/w/a.ts": "l1\nl2\nfoo\nl4\nl5\n" });
    const tool = new GrepTool(fs, cwd);

    const result = await tool.execute({ pattern: "foo", path: "/w", "-C": 1 });

    expect(result.content).toContain("/w/a.ts:3:foo");
    expect(result.content).toContain("/w/a.ts-2-l2"); // before, '-' separator
    expect(result.content).toContain("/w/a.ts-4-l4"); // after
  });

  it("applies head_limit and offset", async () => {
    const fs = memFs({ "/w/a.ts": "m1\nm2\nm3\nm4\n" });
    const tool = new GrepTool(fs, cwd);

    const result = await tool.execute({ pattern: "m", path: "/w", offset: 1, head_limit: 2 });

    expect(result.content).toContain("[Showing 2-3 of at least 4 matches]");
    expect(result.content).toContain("/w/a.ts:2:m2");
    expect(result.content).not.toContain("m1");
    expect(result.content).not.toContain("m4");
  });

  it("uses ':' for a match line even when reached as another match's context, and '-' for context", async () => {
    const fs = memFs({ "/w/a.ts": "x\nm2\nm3\n" });
    const tool = new GrepTool(fs, cwd);

    const result = await tool.execute({ pattern: "m", path: "/w", "-C": 1 });

    expect(result.content).toContain("/w/a.ts:2:m2");
    expect(result.content).toContain("/w/a.ts:3:m3"); // match → ':' (not '-')
    expect(result.content).toContain("/w/a.ts-1-x"); // context → '-'
    expect(result.content).not.toContain("/w/a.ts-3-m3");
  });

  it("inserts a '--' separator between non-adjacent context groups", async () => {
    const fs = memFs({ "/w/a.ts": "m1\nx\nx\nx\nm5\n" });
    const tool = new GrepTool(fs, cwd);

    const result = await tool.execute({ pattern: "m", path: "/w", "-C": 1 });

    expect(result.content).toContain("--");
    expect(result.content).toContain("/w/a.ts:5:m5");
  });

  it("supports -A and -B independently", async () => {
    const fs = memFs({ "/w/a.ts": "a\nfoo\nb\n" });
    const tool = new GrepTool(fs, cwd);

    expect((await tool.execute({ pattern: "foo", path: "/w", "-A": 1 })).content).toContain("/w/a.ts-3-b");
    expect((await tool.execute({ pattern: "foo", path: "/w", "-B": 1 })).content).toContain("/w/a.ts-1-a");
  });

  it("matches across lines ONLY in multiline mode", async () => {
    const fs = memFs({ "/w/a.ts": "foo\nbar\n" });
    const tool = new GrepTool(fs, cwd);

    expect((await tool.execute({ pattern: "foo\\nbar", path: "/w" })).content).toBe("No matches found");
    expect((await tool.execute({ pattern: "foo\\nbar", path: "/w", multiline: true })).content).toContain("a.ts:1");
  });

  it("handles CRLF files (line numbers and matches)", async () => {
    const fs = memFs({ "/w/a.ts": "l1\r\nfoo\r\nl3\r\n" });
    const tool = new GrepTool(fs, cwd);

    expect((await tool.execute({ pattern: "foo", path: "/w" })).content).toContain("/w/a.ts:2:foo");
  });

  it("supports regex alternation and anchors on empty lines", async () => {
    const fs = memFs({ "/w/a.ts": "foo\nbar\n\nbaz\n" });
    const tool = new GrepTool(fs, cwd);

    expect((await tool.execute({ pattern: "foo|baz", path: "/w" })).content).toContain("a.ts:1:foo");
    expect((await tool.execute({ pattern: "foo|baz", path: "/w" })).content).toContain("a.ts:4:baz");
    expect((await tool.execute({ pattern: "^$", path: "/w" })).content).toContain("/w/a.ts:3:");
  });

  it("skips node_modules and other heavy dirs while walking", async () => {
    const fs = memFs({ "/w/node_modules/x.ts": "foo\n", "/w/src/y.ts": "foo\n" });
    const tool = new GrepTool(fs, cwd);

    const result = await tool.execute({ pattern: "foo", path: "/w" });

    expect(result.content).toContain("src/y.ts");
    expect(result.content).not.toContain("node_modules");
  });

  it("expands brace globs {ts,tsx}", async () => {
    const fs = memFs({ "/w/a.ts": "foo\n", "/w/b.tsx": "foo\n", "/w/c.md": "foo\n" });
    const tool = new GrepTool(fs, cwd);

    const result = await tool.execute({ pattern: "foo", path: "/w", glob: "*.{ts,tsx}" });

    expect(result.content).toContain("a.ts");
    expect(result.content).toContain("b.tsx");
    expect(result.content).not.toContain("c.md");
  });

  it("errors on an unknown --type", async () => {
    const tool = new GrepTool(memFs({ "/w/a.ts": "x\n" }), cwd);
    expect((await tool.execute({ pattern: "x", path: "/w", type: "nope" })).isError).toBe(true);
  });

  it("reports 'No matches found' for files_with_matches / count with zero hits", async () => {
    const fs = memFs({ "/w/a.ts": "bar\n" });
    const tool = new GrepTool(fs, cwd);

    expect((await tool.execute({ pattern: "zzz", path: "/w", output_mode: "files_with_matches" })).content).toBe(
      "No matches found",
    );
    expect((await tool.execute({ pattern: "zzz", path: "/w", output_mode: "count" })).content).toBe("No matches found");
  });

  it("head_limit 0 says nothing was shown instead of '[Showing 1-0 …]'", async () => {
    const fs = memFs({ "/w/a.ts": "m\n" });
    const tool = new GrepTool(fs, cwd);

    const result = await tool.execute({ pattern: "m", path: "/w", head_limit: 0 });

    expect(result.content).toContain("Showing 0 of at least 1");
  });

  it("searches a single FILE target and reports its path", async () => {
    const fs = memFs({ "/w/a.ts": "one\ntwo\n" });
    const tool = new GrepTool(fs, cwd);

    const result = await tool.execute({ pattern: "two", path: "/w/a.ts" });

    expect(result.content).toContain("/w/a.ts:2:two");
  });

  it("says WHICH binary file it did not search, instead of answering as if it were not there", async () => {
    // The bug this pins: `No matches found` over a `.bin` that holds the string reads exactly like
    // a real answer. In Analyze there is no `strings` to contradict it, so the tool has to admit the
    // hole itself — and a found match does not close it either, because the skipped neighbour could
    // hold the OTHER place the name appears.
    const fs = memFs({ "/w/a.ts": "foo\n", "/w/bin.dat": "a\u0000foo" });
    const tool = new GrepTool(fs, cwd);

    const result = await tool.execute({ pattern: "foo", path: "/w" });

    expect(result.content).toContain("/w/a.ts:1:foo");
    expect(result.content).not.toContain("bin.dat:1");
    expect(result.content).toContain("[Not searched: 1 binary file (bin.dat) — a match can hide there.]");
  });

  it("carries the note onto `No matches found`, the answer that needs it most", async () => {
    const fs = memFs({ "/w/a.ts": "bar\n", "/w/bin.dat": "baz\u0000" });
    const tool = new GrepTool(fs, cwd);

    const result = await tool.execute({ pattern: "baz", path: "/w" });

    expect(result.content).toBe(
      "No matches found\n\n[Not searched: 1 binary file (bin.dat) — a match can hide there.]",
    );
  });

  it("counts past three and stops naming them", async () => {
    const fs = memFs({
      "/w/a.ts": "foo\n",
      "/w/one.bin": "\u0000",
      "/w/two.bin": "\u0000",
      "/w/three.bin": "\u0000",
      "/w/four.bin": "\u0000",
    });
    const tool = new GrepTool(fs, cwd);

    const result = await tool.execute({ pattern: "foo", path: "/w" });

    expect(result.content).toContain("[Not searched: 4 binary files — a match can hide there.]");
  });

  it("names the size limit instead of passing a too-large file by in silence", async () => {
    const huge = "x".repeat(10 * 1024 * 1024 + 1);
    const fs = memFs({ "/w/a.ts": "foo\n", "/w/huge.log": huge });
    const tool = new GrepTool(fs, cwd);

    const result = await tool.execute({ pattern: "foo", path: "/w" });

    expect(result.content).toContain("1 file over 10.0MB (huge.log)");
  });

  it("counts a file it could not READ as one it did not search", async () => {
    const inner = memFs({ "/w/a.ts": "foo\n", "/w/locked.ts": "foo\n" });
    const fs: FileSystem = {
      ...inner,
      readText: (p) => {
        // Compared the way `memFs` compares its own keys: on Windows the walk hands the reader
        // `\\w\\locked.ts` (a separator the POSIX spelling below never matches), so a raw `===`
        // would let the file be read and the test would "pass" the branch it never entered.
        const key = p.replace(/^[A-Za-z]:/, "").replace(/\\/g, "/");
        if (key === "/w/locked.ts") throw new Error("EACCES");
        return inner.readText(p);
      },
    };
    const tool = new GrepTool(fs, cwd);

    const result = await tool.execute({ pattern: "foo", path: "/w" });

    expect(result.content).toContain("/w/a.ts:1:foo");
    expect(result.content).toContain("1 unreadable file (locked.ts)");
  });

  it("keeps a directory walk from reading binaries, and says how many it skipped", async () => {
    // The walk keeps its economics: a 10 MB artifact inside `node_modules` is not read on the chance
    // that something matches it. That is what the "Not searched" note is for.
    const fs = memFs({ "/w/bin.dat": "a\u0000foo", "/w/a.ts": "nomatch\n" });
    const tool = new GrepTool(fs, cwd);

    const result = await tool.execute({ pattern: "foo", path: "/w" });

    expect(result.content).toContain("No matches found");
    expect(result.content).toContain("1 binary file (bin.dat)");
  });

  it("errors when the pattern is missing", async () => {
    const tool = new GrepTool(memFs({}), cwd);
    expect((await tool.execute({})).isError).toBe(true);
  });

  it("works against the REAL filesystem (validates isDirectory + walk)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harny-globgrep-"));
    try {
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "src", "a.ts"), "hello\nfoo\n");
      writeFileSync(join(dir, "b.md"), "foo\n");
      const glob = new GlobTool(nodeFileSystem, () => dir);
      const grep = new GrepTool(nodeFileSystem, () => dir);

      const globbed = await glob.execute({ glob_pattern: "*.ts" });
      expect(globbed.content).toContain("src/a.ts");
      expect(globbed.content).not.toContain("b.md");

      const grepped = await grep.execute({ pattern: "foo", glob: "*.ts" });
      expect(grepped.content).toContain("foo");
      expect(grepped.content).toContain("src/a.ts");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("GlobTool (pure Node, cross-platform)", () => {
  it("auto-prepends **/ and matches relative-to-root paths", () => {
    const fs = memFs({ "/workspace/src/main.ts": "", "/workspace/readme.md": "" });
    const tool = new GlobTool(fs, cwd);

    const result = tool.execute({ glob_pattern: "*.ts" });

    expect(result.content).toContain("main.ts");
    expect(result.content).not.toContain("readme.md");
  });

  it("sorts results by modification time (newest first)", () => {
    const fs = memFs(
      { "/workspace/old.ts": "", "/workspace/new.ts": "" },
      { "/workspace/old.ts": 100, "/workspace/new.ts": 200 },
    );
    const tool = new GlobTool(fs, cwd);

    const result = tool.execute({ glob_pattern: "**/*.ts" });

    expect(result.content).toBe("/workspace/new.ts\n/workspace/old.ts");
  });

  it("returns 'No files found' on no match", () => {
    const fs = memFs({ "/workspace/a.md": "" });
    const tool = new GlobTool(fs, cwd);

    const result = tool.execute({ glob_pattern: "*.ts" });

    expect(result.isError).toBe(false);
    expect(result.content).toBe("No files found");
  });

  it("skips hidden files by default (fd/rg default)", () => {
    const fs = memFs({ "/workspace/.hidden.ts": "", "/workspace/a.ts": "" });
    const tool = new GlobTool(fs, cwd);

    const result = tool.execute({ glob_pattern: "*.ts" });

    expect(result.content).toContain("a.ts");
    expect(result.content).not.toContain(".hidden.ts");
  });

  it("skips node_modules and other heavy dirs", () => {
    const fs = memFs({ "/workspace/node_modules/x.ts": "", "/workspace/src/y.ts": "" });
    const tool = new GlobTool(fs, cwd);

    const result = tool.execute({ glob_pattern: "**/*.ts" });

    expect(result.content).toContain("src/y.ts");
    expect(result.content).not.toContain("node_modules");
  });

  it("honours target_directory (relative to the working directory)", () => {
    const fs = memFs({ "/workspace/src/a.ts": "", "/workspace/b.ts": "" });
    const tool = new GlobTool(fs, cwd);

    const result = tool.execute({ glob_pattern: "*.ts", target_directory: "src" });

    expect(result.content).toContain("src/a.ts");
    expect(result.content).not.toContain("/workspace/b.ts");
  });

  it("expands brace alternation in the pattern", () => {
    const fs = memFs({ "/workspace/a.ts": "", "/workspace/b.tsx": "", "/workspace/c.md": "" });
    const tool = new GlobTool(fs, cwd);

    const result = tool.execute({ glob_pattern: "*.{ts,tsx}" });

    expect(result.content).toContain("a.ts");
    expect(result.content).toContain("b.tsx");
    expect(result.content).not.toContain("c.md");
  });

  it("anchors a leading '/' pattern to the FULL path (no substring match)", () => {
    const fs = memFs({ "/workspace/a.ts": "", "/workspace/src/a.ts": "" });
    const tool = new GlobTool(fs, cwd);

    const result = tool.execute({ glob_pattern: "/workspace/a.ts" });

    expect(result.content).toContain("/workspace/a.ts");
    expect(result.content).not.toContain("/workspace/src/a.ts");
  });

  it("does not loop forever on a symlink cycle (realpath guard)", () => {
    // /r/loop resolves (realpath) back to /r — a classic infinite loop.
    const dirs = new Set(["/r", "/r/loop"]);
    const fs: FileSystem = {
      readText: (p) =>
        p === "/r/a.ts"
          ? ""
          : (() => {
              throw new Error("ENOENT");
            })(),
      readBytes: () => Buffer.alloc(0),
      writeText: () => {},
      exists: (p) => p === "/r/a.ts" || dirs.has(p),
      isDirectory: (p) => dirs.has(p),
      realpath: (p) => (p.startsWith("/r/loop") ? "/r" : p),
      list: (d) => (d === "/r" || d === "/r/loop" ? ["a.ts", "loop"] : []),
      size: () => 0,
      mtimeMs: () => 0,
      mkdirRecursive: () => {},
      delete: () => {},
    };
    const tool = new GlobTool(fs, () => "/r");

    const result = tool.execute({ glob_pattern: "**/*.ts" });

    expect(result.content).toContain("/r/a.ts");
  });

  describe("globstarToRegex", () => {
    // mirrors the tool's usage: relative patterns get a leading .*, anchored at $
    const re = (g: string) => new RegExp(".*" + globstarToRegex(g) + "$");

    it("a/**/b matches a/b (zero dirs) and deeper paths", () => {
      expect(re("a/**/b").test("a/b")).toBe(true);
      expect(re("a/**/b").test("a/x/b")).toBe(true);
      expect(re("a/**/b").test("a/x/y/b")).toBe(true);
      expect(re("a/**/b").test("b")).toBe(false);
      expect(re("a/**/b").test("a/bx")).toBe(false);
    });

    it("a/**/*.ts matches files directly in a/ and in subdirs", () => {
      expect(re("a/**/*.ts").test("a/f.ts")).toBe(true);
      expect(re("a/**/*.ts").test("a/x/f.ts")).toBe(true);
      expect(re("a/**/*.ts").test("root.ts")).toBe(false);
    });

    it("single * stays inside one path component", () => {
      expect(re("a/*.ts").test("a/f.ts")).toBe(true);
      expect(re("a/*.ts").test("a/x/f.ts")).toBe(false);
    });

    it("trailing ** matches zero or more levels", () => {
      expect(re("src/**").test("src/a.ts")).toBe(true);
      expect(re("src/**").test("src/x/a.ts")).toBe(true);
      expect(re("src/**").test("other/a.ts")).toBe(false);
    });

    it("anchors to the end of the path (no substring false positives)", () => {
      expect(re("a/**/b").test("a/bx")).toBe(false);
      expect(re("a/**/b").test("x/a/b")).toBe(true);
      expect(re("*.ts").test("a/foo.ts.bak")).toBe(false);
    });

    it("escapes regex specials in literals (no char-class expansion)", () => {
      // [1] is literal: matches the file literally named "f[1].txt"
      expect(re("v1.0/**/f[1].txt").test("v1.0/f[1].txt")).toBe(true);
      expect(re("v1.0/**/f[1].txt").test("v1.0/f1.txt")).toBe(false);
    });

    it("expands brace alternation {a,b}", () => {
      expect(re("**/*.{js,txt}").test("a/f.js")).toBe(true);
      expect(re("**/*.{js,txt}").test("a/f.txt")).toBe(true);
      expect(re("**/*.{js,txt}").test("a/f.py")).toBe(false);
      expect(re("v1.{0,1}/x").test("v1.1/x")).toBe(true);
      expect(re("v1.{0,1}/x").test("v1.2/x")).toBe(false);
    });
  });
});
