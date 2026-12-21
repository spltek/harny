import { spawn } from "node:child_process";
import { defaultShell, isWindows } from "../platform";
import { killTree } from "../process/kill-tree";
import { BINARY_SAMPLE_BYTES, classifyContent, decodeText, type ContentType } from "./binary";

export interface CommandResult {
  stdout: string;
  stderr: string;
  code: number;
  timedOut: boolean;
  /** True when the run was cancelled through the abort signal (Stop). */
  aborted?: boolean;
  /** What a stream IS, when it is NOT text. Absent = text. A binary stream is never decoded:
   * `stdout` stays empty and the caller DECLARES it instead of pasting 4MB of pseudo-text. */
  stdoutKind?: ContentType;
  stderrKind?: ContentType;
  /** Total bytes the stream produced, BEFORE the memory cap (see `droppedBytes`). */
  stdoutBytes?: number;
  stderrBytes?: number;
  /** Bytes thrown away past the cap. Reported so a truncated dump is never silent. */
  droppedBytes?: number;
  /** The RAW bytes of a stream that is NOT text, so the caller can materialise them (a scratch file)
   * instead of only declaring them: a command's output exists in this process and nowhere else, and
   * a declaration the model cannot look at is a dead end the model has to work around. Absent for
   * text, where `stdout` already IS the bytes. */
  stdoutRaw?: Buffer;
  stderrRaw?: Buffer;
}

export interface CommandRunOptions {
  cwd: string;
  timeoutMs: number;
  maxBuffer?: number;
  /** Cancels the command (kills the process tree) when aborted, e.g. user Stop. */
  signal?: AbortSignal;
  /** Replaces (does not merge with) the child's environment. Used by a tool that must run a
   * program in a DETERMINISTIC environment — git, whose output changes with the user's pager,
   * prompts and optional locks. Omit to inherit this process's environment, unchanged. */
  env?: NodeJS.ProcessEnv;
}

export interface CommandRunner {
  /** Runs a COMMAND STRING through the platform shell: quoting, expansion and redirection are
   * the shell's business. For a caller that composes its own command line. */
  run(command: string, options: CommandRunOptions): Promise<CommandResult>;
  /** Runs a PROGRAM with an ARGUMENT LIST, through NO shell at all: nothing is quoted, nothing
   * is expanded, and no argument can turn into a second command. For a caller that knows
   * exactly what it wants to execute (a tool with a fixed argv template). */
  runArgv(file: string, args: readonly string[], options: CommandRunOptions): Promise<CommandResult>;
}

/**
 * CommandRunner backed by ASYNCHRONOUS `child_process.spawn`.
 *
 * It must NOT use `spawnSync`: a synchronous run blocks the whole VS Code
 * extension host (no other session can stream, no webview message is handled,
 * the UI freezes) for as long as the command runs. The async runner keeps the
 * host responsive, supports timeout and cancellation, and bounds the captured
 * output.
 */
export class NodeCommandRunner implements CommandRunner {
  run(command: string, options: CommandRunOptions): Promise<CommandResult> {
    // Windows console programs often emit in the OEM code page; force UTF-8 so
    // non-ASCII output is decoded correctly (Node reads it as UTF-8). This is the
    // ONE thing only a shell can do, so it stays HERE and not in the shared
    // pipeline: an argv run has no shell to prepend it to, and silently inheriting
    // it would be impossible to satisfy rather than merely unnecessary.
    const cmd = isWindows ? `chcp 65001>nul&&${command}` : command;

    return this.spawnCapturing({ file: cmd, cwd: options.cwd, shell: defaultShell(), detached: !isWindows }, options);
  }

  /** No shell, no string: the file and its argv are executed exactly as given. */
  runArgv(file: string, args: readonly string[], options: CommandRunOptions): Promise<CommandResult> {
    return this.spawnCapturing({ file, args, cwd: options.cwd, detached: !isWindows }, options);
  }

  /**
   * ONE spawn, ONE capture pipeline, ONE clock — shared by every way of starting a
   * process: a command STRING through a shell (`run`) and a program with an argv
   * list that goes through no shell at all. The streaming capture, the byte cap,
   * the timeout/abort kill and the binary classification are the parts that must
   * never diverge between the two, so they exist here and nowhere else.
   */
  private spawnCapturing(
    spec: { file: string; args?: readonly string[]; cwd: string; shell?: string; detached: boolean },
    options: CommandRunOptions,
  ): Promise<CommandResult> {
    const maxBuffer = options.maxBuffer ?? 50 * 1024 * 1024;

    return new Promise<CommandResult>((resolve) => {
      const child = spawn(spec.file, [...(spec.args ?? [])], {
        cwd: spec.cwd,
        // Absent = NO shell: the file is executed as-is with its own argv.
        ...(spec.shell ? { shell: spec.shell } : {}),
        // Absent = inherit ours, exactly as before.
        ...(options.env ? { env: options.env } : {}),
        windowsHide: true,
        // POSIX: make the process a group leader so killTree can signal the whole
        // tree (-pid). A shell command needs it for its children, an argv run for
        // whatever that program spawns.
        detached: spec.detached,
      });

      // BYTES, not strings, until the very end. `chunk.toString("utf8")` per chunk invents a
      // U+FFFD whenever a multibyte sequence straddles two chunks, and destroys CP1252 /
      // Shift-JIS output (a `strings` dump of legacy code) that an RE job is looking for.
      const out = new StreamBuffer();
      const err = new StreamBuffer();
      let captured = 0;
      let dropped = 0;
      let timedOut = false;
      let aborted = false;
      let settled = false;

      const finish = (code: number): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        const stdout = renderStream(out);
        const stderr = renderStream(err);
        resolve({
          stdout: stdout.text,
          stderr: stderr.text,
          code,
          timedOut,
          ...(stdout.kind ? { stdoutKind: stdout.kind } : {}),
          ...(stderr.kind ? { stderrKind: stderr.kind } : {}),
          ...(stdout.raw ? { stdoutRaw: stdout.raw } : {}),
          ...(stderr.raw ? { stderrRaw: stderr.raw } : {}),
          ...(out.total > 0 ? { stdoutBytes: out.total } : {}),
          ...(err.total > 0 ? { stderrBytes: err.total } : {}),
          ...(dropped > 0 ? { droppedBytes: dropped } : {}),
          ...(aborted ? { aborted: true } : {}),
        });
      };

      const capture = (chunk: Buffer, isErr: boolean): void => {
        const stream = isErr ? err : out;
        captured += chunk.length;
        // Bound memory: past the cap the rest of the output is dropped — and COUNTED, so the
        // result can say so instead of handing back a silently truncated dump (an offset read
        // from a cut hexdump is a wrong answer with no way to notice).
        if (captured > maxBuffer) {
          stream.drop(chunk.length);
          dropped += chunk.length;
          return;
        }
        stream.push(chunk);
      };

      child.stdout?.on("data", (chunk: Buffer) => capture(chunk, false));
      child.stderr?.on("data", (chunk: Buffer) => capture(chunk, true));
      child.on("error", (e: Error) => {
        err.push(Buffer.from((err.total ? "\n" : "") + e.message, "utf8"));
        finish(-1);
      });
      child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
        finish(code ?? (signal ? -1 : 0));
      });

      const timer = setTimeout(() => {
        timedOut = true;
        killTree(child);
      }, options.timeoutMs);

      const onAbort = (): void => {
        aborted = true;
        killTree(child);
      };
      if (options.signal?.aborted) onAbort();
      else options.signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}

/** Raw bytes of one stream, kept as the original chunks: a short output costs no copy at all. */
class StreamBuffer {
  private chunks: Buffer[] = [];
  /** Bytes the stream produced, INCLUDING the ones dropped past the cap. */
  total = 0;
  push(chunk: Buffer): void {
    this.total += chunk.length;
    this.chunks.push(chunk);
  }
  /** Bytes seen and thrown away (the cap): counted, never kept. */
  drop(bytes: number): void {
    this.total += bytes;
  }
  bytes(): Buffer {
    if (this.chunks.length === 0) return Buffer.alloc(0);
    if (this.chunks.length === 1) return this.chunks[0];
    return Buffer.concat(this.chunks);
  }
}

/** Decode one stream for the caller: never a binary one, and never lossily. A binary stream keeps
 * its BYTES (`raw`) so the tool can write them somewhere the model can look at. */
function renderStream(buffer: StreamBuffer): { text: string; kind?: ContentType; raw?: Buffer } {
  const bytes = buffer.bytes();
  if (bytes.length === 0) return { text: "" };
  const head = bytes.length > BINARY_SAMPLE_BYTES ? bytes.subarray(0, BINARY_SAMPLE_BYTES) : bytes;
  const kind = classifyContent(head);
  // A binary stream is NOT decoded: the caller declares WHAT it is and how to read it. Pasting
  // it as text would spend the context on characters the model cannot interpret anyway.
  if (kind.kind !== "text") return { text: "", kind, raw: bytes };
  return { text: decodeText(bytes) };
}
