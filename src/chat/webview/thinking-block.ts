/**
 * THE THINKING BLOCK, as the panel adds it: a transcript block that may still be LIVE.
 *
 * Two shapes, and the difference matters to everything downstream. A block built while reasoning
 * is in progress pulses (accent edges) until done and is the only kind Focus may open — the
 * reasoning phase starting IS the agent working in it. A historical block re-rendered from the
 * transcript passes `pulse: false`: it is not animating, must stay quiet (otherwise it pulses
 * forever), and must stay folded — a re-render is not the agent working anywhere, and a `refresh`
 * (compaction, panel reload, tab switch) would otherwise re-open half the transcript.
 */
import { THINKING_LABEL } from "./transcript-render";

export interface ThinkingBlockDeps {
  /** The transcript's own block factory: label, text, and where it goes. */
  thinking: (label: string, text: string, before?: HTMLElement | null) => HTMLDivElement;
  /** The running-turn pulse (see run-chrome.ts). */
  pulse: (el: HTMLElement) => void;
  /** Focus's "this is a live section the reader may be opened onto". */
  focus: (el: HTMLElement) => void;
}

export type AddThinkingBlock = (
  text: string,
  beforeEl?: HTMLElement | null,
  opts?: { pulse?: boolean; label?: string },
) => HTMLDivElement;

export function createThinkingBlock(deps: ThinkingBlockDeps): AddThinkingBlock {
  return (text, beforeEl, opts) => {
    const block = deps.thinking(opts?.label ?? THINKING_LABEL, text, beforeEl);
    if (opts?.pulse !== false) {
      block.classList.add("streaming");
      deps.pulse(block);
      deps.focus(block);
    }
    return block;
  };
}
