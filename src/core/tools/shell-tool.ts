import type { CommandRunner } from "./command-runner";
import { ANALYZE_BLOCKED_SHELL_MESSAGE, SHELL_READ_ONLY_NOTE, isSafeReadCommand } from "./mode-policy";
import { safeSlice, toolOutputCapChars, truncationNote } from "./output-budget";
import { formatSize, resolvePath } from "./path-utils";
import { MAX_SCRATCH_BYTES, notSavedLines, saveScratch, scratchLines, scratchName, scratchRoot } from "./scratch";
import type { ContentType } from "./binary";
import type { Tool, ToolContext, ToolDefinition, ToolResult } from "./tool";

const MAX_OUTPUT = 50000;
/** Memory the runner is allowed to buffer for one command. Declared HERE because the note that
 * reports a truncated output must quote the same number the cap used (they must not drift). */
const MAX_CAPTURE = 50 * 1024 * 1024;
/** Hard ceiling for a single command: the model can ask for less, never more
 * (an unbounded wait would keep a tool call pending for hours). */
const MAX_SHELL_TIMEOUT_MS = 300000;

/** The offset column of a hex dump (`xxd`, `od -A x`, `hexdump -C`). */
const DUMP_LINE = /^[0-9a-f]{4,16}[: ]/i;

/** A dump is recognisable from its first lines. Collapsing identical lines INSIDE one destroys
 * the offsets — and a zero-filled region is legitimately thousands of identical lines, exactly
 * where an RE job reads an address off the left column. */
function looksLikeHexDump(text: string): boolean {
  for (const line of text.split("\n", 32)) if (DUMP_LINE.test(line)) return true;
  return false;
}

/**
 * Collapse runs of consecutive identical lines (e.g. `yes … | head` floods)
 * into the first occurrence + a marker, so the output cap budget is spent on
 * UNIQUE content instead of thousands of copies.
 */
function collapseIdenticalRuns(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    let j = i + 1;
    while (j < lines.length && lines[j] === line) j++;
    const run = j - i;
    if (run > 1) out.push(line, `… [${run - 1} identical lines collapsed]`);
    else out.push(line);
    i = j;
  }
  return out.join("\n");
}

/** Bytes the runner threw away past the cap: a truncated dump must never be silent (an offset
 * computed from a cut hexdump is a wrong answer nobody can notice). */
function droppedNote(droppedBytes: number | undefined): string {
  if (!droppedBytes) return "";
  return (
    `⚠️ ${formatSize(droppedBytes)} of output were discarded past the ${formatSize(MAX_CAPTURE)} capture cap ` +
    "and never read. Narrow the command: `head`/`tail`/`grep`, or a projection such as `xxd -l …`."
  );
}

/** A stream that is not text is DECLARED, never pasted — and SAVED when its bytes exist nowhere
 * else. */

/** One TEXT stream as the model sees it: capped, and cut between characters. */
function textStream(text: string, cap: number): string {
  // Identical lines are collapsed only when the output is NOT a dump: in a dump the left column
  // is an offset, and "259 identical lines" is information the reader has to reconstruct.
  const body = looksLikeHexDump(text) ? text : collapseIdenticalRuns(text);
  return body.length > cap ? safeSlice(body, cap) + truncationNote(cap) : body;
}

export class ShellTool implements Tool {
  readonly name = "Shell";
  /** Not classifiable from the outside: a command may be `ls` or `rm -rf`, and only the
   * ARGUMENTS say which. So it is `guarded` — the allowlist below decides, per call. */
  readonly analyzePolicy = "guarded" as const;
  /** What the model is told about this tool IN ANALYZE ONLY. */
  readonly analyzeNote = SHELL_READ_ONLY_NOTE;

  /** Analyze (read-only) check for ONE command: undefined = allowed. This lives HERE,
   * with the tool, so the agent needs no `tc.name === "Shell"` special case. */
  guardAnalyze(args: Record<string, unknown>): string | undefined {
    const command = String(args.command ?? "");
    if (isSafeReadCommand(command)) return undefined;
    return ANALYZE_BLOCKED_SHELL_MESSAGE(command);
  }

  readonly definition: ToolDefinition = {
    name: "Shell",
    description:
      "Executes a given command in a shell session, blocking for up to `block_until_ms` milliseconds.\n\n" +
      "Commands that run longer than `block_until_ms` are terminated and reported as timed out — " +
      "they are NOT moved to the background.\n\n" +
      "Commands run directly in your local shell with no sandbox.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "The command to execute" },
        description: {
          type: "string",
          description:
            "Clear, concise description of what this command does in 5-10 words. Examples:\nInput: ls -> Lists files in current directory\nInput: git status -> Shows working tree status",
        },
        working_directory: {
          type: "string",
          description: "The absolute path to the working directory (defaults to current directory)",
        },
        block_until_ms: {
          type: "number",
          description: "How long to block and wait for the command to complete (in milliseconds). Defaults to 30000ms.",
        },
      },
      required: ["command"],
    },
  };

  constructor(
    private runner: CommandRunner,
    private cwd: () => string,
    /** Override for where a binary stream is materialised; defaults to the OS's scratch directory
     * (see `scratch.ts`). A command's stdout lives in this process and NOWHERE else, so it is the
     * one case where "the bytes exist only for a moment" ends in a file — the same place, and with
     * the same note, as a body WebFetch pulled. `undefined` as the VALUE → declared and dropped. */
    private scratch: () => string | undefined = scratchRoot,
  ) {}

  /** One stream as the model sees it: a text body, or a declaration of what the bytes ARE. */
  private streamText(
    text: string,
    kind: ContentType | undefined,
    bytes: number | undefined,
    cap: number,
    raw?: Buffer,
  ): string {
    return kind ? this.declareBinary(kind, bytes ?? 0, raw) : textStream(text, cap);
  }

  /** Declare a non-text stream. The note names the format and the size, hands over the lossless way
   * to look, and — when the bytes are still in hand — says where they were kept. Neither the model
   * nor the code has to guess: what travels is decided here, HOW to look stays the model's call. */
  private declareBinary(kind: ContentType, bytes: number, raw?: Buffer): string {
    const lines = [`⚠️ Binary output (${kind.format ?? "unrecognised format"}), ${formatSize(bytes)} — not displayed.`];
    const available = raw?.length ?? 0;
    const kept = Math.min(available, MAX_SCRATCH_BYTES);
    const saved =
      raw && kept > 0
        ? saveScratch(this.scratch(), scratchName(["output"], kind.format), raw.subarray(0, kept))
        : undefined;
    if (saved) {
      // "run the command again" is the honest recovery: there is no URL to refetch.
      lines.push(...scratchLines(saved, { again: "run the command again", truncatedBytes: bytes > kept ? kept : 0 }));
    } else {
      lines.push(
        ...notSavedLines(
          "pipe it into a file and project that — `cmd > /tmp/x.bin && xxd -l 256 /tmp/x.bin` " +
            "(`strings -a`, `od -A x -t x1z`, `base64` read it the same way) — or narrow the command with `head`/`grep`.",
        ),
      );
    }
    return lines.join("\n");
  }

  async execute(args: Record<string, unknown>, ctx?: ToolContext): Promise<ToolResult> {
    const command = args.command as string | undefined;
    if (!command) {
      return {
        content:
          'Tool Shell requires the argument "command" (shell command string). Call again with {"command": "ls -la"}.',
        isError: true,
      };
    }
    // The cap follows the MODEL (see output-budget.ts): a fixed 50KB is ~12k tokens,
    // the whole window of a small local model — and this is the NEWEST result, so
    // observation masking cannot touch it. Every truncation point below uses this.
    const cap = toolOutputCapChars(MAX_OUTPUT, ctx?.contextBudget);

    const workingDir = args.working_directory as string | undefined;
    const wd = workingDir ? resolvePath(workingDir, this.cwd()) : this.cwd();

    // Clamp the requested wait into [1s, MAX_SHELL_TIMEOUT_MS] so a model cannot
    // freeze the host (or leave the call pending) with an extreme value.
    const requested = typeof args.block_until_ms === "number" ? args.block_until_ms : 30000;
    const timeout = Math.min(Math.max(requested, 1000), MAX_SHELL_TIMEOUT_MS);
    const result = await this.runner.run(command, {
      cwd: wd,
      timeoutMs: timeout,
      maxBuffer: MAX_CAPTURE,
      signal: ctx?.signal,
    });

    if (result.aborted) {
      return { content: `Command aborted by the user (Stop): ${command}`, isError: true };
    }
    if (result.timedOut) {
      return { content: `Command timed out after ${timeout}ms: ${command}`, isError: true };
    }
    if (result.code !== 0) {
      // On failure the budget is SPLIT: the diagnosis and the payload each get half, so the
      // message cannot grow to twice the cap. Both halves say when they were cut.
      const half = Math.max(1_000, Math.floor(cap / 2));
      const body = [`Command exited with code ${result.code}`];
      const out = this.streamText(result.stdout, result.stdoutKind, result.stdoutBytes, half, result.stdoutRaw);
      const err = this.streamText(result.stderr.trim(), result.stderrKind, result.stderrBytes, half, result.stderrRaw);
      if (out) body.push(`STDOUT:\n${out}`);
      if (err) body.push(`STDERR:\n${err}`);
      const dropped = droppedNote(result.droppedBytes);
      if (dropped) body.push(dropped);
      return { content: body.join("\n"), isError: true };
    }
    // Success path: stderr is NOT dropped — CLI tools emit warnings there
    // with exit code 0 (npm deprecations, git behind, compiler warnings) and
    // the model must see them. stdout runs of identical lines are collapsed
    // BEFORE the cap so a flood cannot eat the whole budget.
    const parts = [
      this.streamText(result.stdout, result.stdoutKind, result.stdoutBytes, cap, result.stdoutRaw),
      this.streamText(result.stderr.trim(), result.stderrKind, result.stderrBytes, cap, result.stderrRaw),
    ].filter(Boolean);
    const dropped = droppedNote(result.droppedBytes);
    if (dropped) parts.push(dropped);
    return { content: parts.join("\n\n"), isError: false };
  }
}
