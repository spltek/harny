import { window, type OutputChannel } from "vscode";
import { appendScratch } from "./core/tools/scratch";

/** Where `HARNY_DEBUG` writes: `<tmpdir>/harny-<uid>/harny-debug.log`.
 *
 * Not `<tmpdir>/harny-debug.log`, which is what it used to be: `/tmp` is shared between users and
 * world-readable, and this file holds prompts, models and session ids. The per-user directory also
 * settles the fixed name — two accounts appending to one path disagree about who owns it.
 *
 * `scratch.ts` is the one place that knows the rule (see its header): everything Harny writes that
 * lives nowhere else goes there, `0700`/`0600`, and nobody sweeps it because Harny does not own it.
 */
const LOG_NAME = "harny-debug.log";
const enabled = !!process.env.HARNY_DEBUG;

let outputChannel: OutputChannel | undefined;

/** Always-visible output channel (View > Output > Harny). No env var needed. */
function getOutputChannel(): OutputChannel {
  if (!outputChannel) {
    outputChannel = window.createOutputChannel("Harny");
  }
  return outputChannel;
}

export function infoLog(...args: any[]): void {
  const line = `[${new Date().toISOString()}] ${args.map(String).join(" ")}`;
  try {
    getOutputChannel().appendLine(line);
  } catch {
    /* ignore */
  }
}

export function debugLog(...args: any[]): void {
  if (!enabled) return;
  const line = `[${new Date().toISOString()}] ${args.map(String).join(" ")}`;
  try {
    appendScratch(LOG_NAME, line + "\n");
  } catch {
    /* ignore */
  }
  console.log(line);
}
