import { describe, it, expect } from "vitest";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { NodeCommandRunner } from "./command-runner";

const runner = new NodeCommandRunner();
const cwd = process.cwd();

// Commands are written with `node -e "…"` so they run IDENTICALLY through the
// native shell on every OS (cmd.exe on Windows, sh/zsh on POSIX) — no `echo`,
// `sleep`, `pwd` or `/tmp`.
const node = (script: string): string => `node -e "${script}"`;

describe("NodeCommandRunner", () => {
  it("runs a command and captures stdout with exit code 0", async () => {
    const res = await runner.run(node("console.log('hello')"), { cwd, timeoutMs: 5000 });
    expect(res.code).toBe(0);
    expect(res.stdout.trim()).toBe("hello");
    expect(res.timedOut).toBe(false);
  });

  it("captures non-zero exit codes with stderr", async () => {
    const res = await runner.run(node("console.error('oops'); process.exit(3)"), { cwd, timeoutMs: 5000 });
    expect(res.code).toBe(3);
    expect(res.stderr).toContain("oops");
  });

  it("reports timeouts", async () => {
    const res = await runner.run(node("setTimeout(() => {}, 10000)"), { cwd, timeoutMs: 300 });
    expect(res.timedOut).toBe(true);
    expect(res.code).not.toBe(0);
  });

  it("honors the working directory", async () => {
    const res = await runner.run(node("console.log(process.cwd())"), { cwd: tmpdir(), timeoutMs: 5000 });
    // realpath both sides: on macOS `tmpdir()` is `/var/...` while the child
    // reports `/private/var/...` (same dir through a symlink).
    expect(realpathSync(res.stdout.trim())).toBe(realpathSync(tmpdir()));
  });

  it("does not block the event loop while the command runs (async spawn)", async () => {
    // A synchronous runner (spawnSync) would freeze the timer below; the async
    // one must let it fire while the command is still running.
    let ticked = false;
    const tick = new Promise<void>((resolve) =>
      setTimeout(() => {
        ticked = true;
        resolve();
      }, 30),
    );
    const run = runner.run(node("setTimeout(() => {}, 500)"), { cwd, timeoutMs: 5000 });
    await tick;
    expect(ticked).toBe(true);
    await run;
  });

  it("cancels a running command when the signal aborts", async () => {
    const controller = new AbortController();
    const pending = runner.run(node("setTimeout(() => {}, 10000)"), {
      cwd,
      timeoutMs: 10000,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 50);
    const res = await pending;
    expect(res.aborted).toBe(true);
    expect(res.timedOut).toBe(false);
  });

  it("declares a binary stream instead of decoding it as text", async () => {
    // The full PNG signature: a stream nobody can read as text, so it is NOT decoded at all.
    const res = await runner.run(node("process.stdout.write(Buffer.from([137,80,78,71,13,10,26,10]))"), {
      cwd,
      timeoutMs: 5000,
    });

    expect(res.stdout).toBe("");
    expect(res.stdoutKind).toEqual({ kind: "image", format: "PNG", mime: "image/png" });
    expect(res.stdoutBytes).toBe(8);
    // …and the BYTES travel, so the tool can write them where the model can look: declaring a stream
    // nobody can reach is a dead end, not a disclosure.
    expect(res.stdoutRaw).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  });

  it("keeps a NUL-bearing stream out of the text channel", async () => {
    const res = await runner.run(node("process.stdout.write('a\\u0000b')"), { cwd, timeoutMs: 5000 });

    expect(res.stdout).toBe("");
    expect(res.stdoutKind?.kind).toBe("binary");
    expect(res.stdoutBytes).toBe(3);
  });

  it("decodes non-UTF-8 text LOSSLESSLY (Latin-1), not as U+FFFD soup", async () => {
    // "café" in CP1252: 0xE9 is not valid UTF-8. What an RE job reads out of a legacy binary.
    const res = await runner.run(node("process.stdout.write(Buffer.from([99,97,102,233]))"), {
      cwd,
      timeoutMs: 5000,
    });

    expect(res.stdoutKind).toBeUndefined(); // text, not binary
    expect(res.stdoutRaw).toBeUndefined(); // text already IS its bytes: nothing was kept twice
    expect(res.stdout).toBe("café");
    expect(Buffer.from(res.stdout, "latin1")).toEqual(Buffer.from([99, 97, 102, 233])); // reversible
  });

  it("does not invent U+FFFD when a multibyte char straddles two chunks", async () => {
    // 'è' is 0xC3 0xA8: writing one byte per chunk splits the sequence, and the old per-chunk
    // `toString("utf8")` turned it into two replacement characters that were never there.
    const res = await runner.run(
      node("process.stdout.write(Buffer.from([0xc3]));setTimeout(() => process.stdout.write(Buffer.from([0xa8])), 60)"),
      { cwd, timeoutMs: 5000 },
    );

    expect(res.stdout).toBe("è");
    expect(res.stdout).not.toContain("\uFFFD");
  });

  it("counts the bytes discarded past the cap instead of dropping them silently", async () => {
    const res = await runner.run(node("process.stdout.write('x'.repeat(10000))"), {
      cwd,
      timeoutMs: 5000,
      maxBuffer: 100,
    });

    expect(res.stdout).toBe("");
    expect(res.droppedBytes).toBe(10_000);
    expect(res.stdoutBytes).toBe(10_000);
  });
});
