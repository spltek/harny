import { draftKey } from "./composition";

/**
 * Per-session VIEW MEMORY: what you had open.
 *
 * A transcript is rebuilt from history on every switch (and on every refresh), so without this a
 * session you come back to has every section folded.
 *
 * The SCROLL is deliberately NOT remembered: opening a session lands on its end, always. A saved
 * offset is a claim about a transcript that has grown since — a run went on, a compaction rewrote
 * the head — so restoring it would drop the reader into the middle of a history they have never
 * seen. The last message is the one thing that is always the same place, and it is where a
 * conversation is picked up.
 */
interface ViewMemory {
  /** Indexes (document order) of the EXPANDED sections. Appends only ADD sections at the end, so
   * the indexes of an existing transcript stay valid. */
  open: number[];
}

export interface ViewMemoryDeps {
  /** Every collapsible section of the transcript (thinking, tool, sub-agent), in document order. */
  sections: () => HTMLElement[];
  /** The one section that follows the STREAM and not the saved state: a live block is skipped. */
  live: () => HTMLElement | null;
  /** Fold or unfold one section — through the one door that also releases a hidden selection. */
  setFold: (body: HTMLElement, open: boolean) => void;
}

export function createViewMemory(deps: ViewMemoryDeps) {
  const { sections, live, setFold } = deps;
  const viewMemory = new Map<string, ViewMemory>();

  /**
   * How many messages each session had at its last rebuild.
   *
   * The open sections are keyed by DOCUMENT ORDER, which is only stable while the transcript grows
   * at the end. A COMPACTION (and a ✂ cut, and a branch) rewrites the head: the kept messages slide
   * down, so index 3 stops being the section you opened — the panel would open a section nobody
   * asked for, or silently close the one you were reading. A shrinking transcript is the honest,
   * cheap signal that this happened (compaction always folds the head into a summary), so the saved
   * set is dropped and the sections come back CLOSED: the default of a session opened from scratch,
   * which is predictable. Guessing is the one thing worth avoiding here.
   */
  const transcriptSize = new Map<string, number>();

  /** Park the expanded sections of the session we are leaving. */
  function stash(id: string | undefined): void {
    const open: number[] = [];
    sections().forEach((body, i) => {
      if (!body.classList.contains("collapsed")) open.push(i);
    });
    viewMemory.set(draftKey(id), { open });
  }

  /** Record how many messages this session just rendered, dropping a memory the head rewrite made
   * meaningless (see the note above `transcriptSize`). */
  function noteSize(id: string | undefined, size: number): void {
    const key = draftKey(id);
    const previous = transcriptSize.get(key);
    transcriptSize.set(key, size);
    if (previous === undefined || size >= previous) return; // first visit, or it grew
    const mem = viewMemory.get(key);
    if (mem) mem.open = [];
  }

  /**
   * Put the expanded sections back (no-op on a first visit). Never the scroll: every open lands on
   * the end, which is the one position that means the same thing before and after a rebuild.
   */
  function restore(id: string | undefined): void {
    const mem = viewMemory.get(draftKey(id));
    if (!mem) return;
    // What was open. The live streaming block is skipped: it follows the stream, not the saved
    // state. Sections replayed LIVE after this point start collapsed (they are recreated, not
    // restored) — clicking one is the only cost, and it is the honest one: a live bubble can differ
    // on every rebuild.
    const open = new Set(mem.open);
    const streaming = live();
    sections().forEach((body, i) => {
      if (body === streaming) return;
      const wantOpen = open.has(i);
      setFold(body, wantOpen);
    });
  }

  /** A session that no longer exists (closed tab, deleted) frees its draft — and its memory. */
  function prune(openIds: string[]): void {
    for (const key of [...viewMemory.keys()]) {
      if (key && !openIds.includes(key)) viewMemory.delete(key);
    }
    for (const key of [...transcriptSize.keys()]) {
      if (key && !openIds.includes(key)) transcriptSize.delete(key);
    }
  }

  return { stash, noteSize, restore, prune };
}
