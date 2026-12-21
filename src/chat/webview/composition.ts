/**
 * THE DRAFT OF A SESSION — the text AND the attachments you had typed or picked for it.
 *
 * What you write belongs to the SESSION, not to the panel: switching tab parks the box and coming
 * back brings it back, chips included, and `""` is the slot used while no session is open. A steer
 * the run could never apply comes back as text here too (see `returnSteer`), because the turn
 * boundary it was parked for will never arrive while the session it was meant for is in the
 * background.
 *
 * The drafts also survive a webview RELOAD: `load` reads what `persist` wrote into the webview
 * state, in the two shapes that state has had — the historical `drafts` text map, kept as-is so a
 * state written by an older version still loads, and `draftFiles` for the attachments. The payload
 * of an attachment is bounded per file (`MAX_PERSISTED_ATTACHMENT_BYTES`): `setState` keeps the
 * value for the whole life of the panel, so a pasted screenshot must not live there at 15MB. Past
 * the budget the file is still remembered (name, size, path) but marked `needsReattach`, so
 * nothing is silently sent as an empty attachment.
 *
 * The box and the chip queue are the panel's: this module asks for them through `deps` and hands
 * back what belongs to the session it is asked about.
 */
import type { AttachedFile } from "./attachments";

/** Above this much payload an attachment is remembered WITHOUT its content (see `forPersist`). */
export const MAX_PERSISTED_ATTACHMENT_BYTES = 256 * 1024;

/**
 * The key a session's parked state lives under: `""` is the slot of "no session open", because a
 * draft (or what you had open) still needs a key. Shared with the view memory and the focus arming.
 */
export function draftKey(id: string | undefined): string {
  return id ?? "";
}

/** What a session's draft is: the text and the files, in the order the user built them. */
interface Composition {
  text: string;
  files: AttachedFile[];
}

/** A steer the run refused: the host names the session, the words and the files it swallowed. */
export interface ReturnedSteer {
  sessionId?: string;
  text?: string;
  attachments?: AttachedFile[];
}

export interface CompositionsDeps {
  /** The session ON SCREEN: its draft is in the live box, not (yet) in the map. */
  activeId(): string | undefined;
  /** The live box's text. */
  text(): string;
  /** Put a draft's text back in the box (the session switch, a hand-back). */
  setText(text: string): void;
  /** The files queued in the live box, as a COPY. */
  files(): AttachedFile[];
  /** Put a parked draft's files back. */
  replaceFiles(files: AttachedFile[]): void;
  /** Append files a hand-back brought in. */
  appendFiles(files: AttachedFile[]): void;
  /** The box changed size: the panel's textarea grows with its text. */
  resized(): void;
  /** The caret back in the box. */
  focus(): void;
  /** The webview state, as the last `save` left it (a JSON blob: it may be older, or newer). */
  state(): Record<string, unknown> | undefined;
  /** Write the webview state back. */
  save(state: Record<string, unknown>): void;
}

export interface Compositions {
  /** Park the live box under `id` (called right before switching away). */
  stash(id: string | undefined): void;
  /** Put the composition of `id` back in the box (empty when there is none). */
  restore(id: string | undefined): void;
  /** Give a refused steer back to the composer of ITS session (not necessarily the visible one). */
  returnSteer(msg: ReturnedSteer): void;
  /** The message was sent: the session's draft is consumed. */
  clear(id: string | undefined): void;
  /** Read the drafts a previous webview left in the state (text map, then attachments). */
  load(): void;
  /** A session that no longer exists (closed tab, deleted): free its draft. */
  prune(openIds: string[]): void;
}

export function createCompositions(deps: CompositionsDeps): Compositions {
  const compositions = new Map<string, Composition>();

  /**
   * Persist every session's draft — TEXT and ATTACHMENTS — so a webview reload (a VS Code window
   * reload, a view moved to another side bar) does not silently drop the files you picked.
   */
  function persist(): void {
    const prev = deps.state() ?? {};
    const drafts: Record<string, string> = {};
    const draftFiles: Record<string, AttachedFile[]> = {};
    for (const [key, c] of compositions) {
      if (c.text) drafts[key] = c.text;
      if (c.files.length > 0) draftFiles[key] = c.files.map(forPersist);
    }
    deps.save({ ...prev, drafts, draftFiles });
  }

  function stash(id: string | undefined): void {
    const key = draftKey(id);
    const text = deps.text();
    const files = deps.files();
    // An EMPTY box is not a draft: park nothing and drop what was there, or a cleared prompt would
    // come back the moment you switch away and return.
    if (!text && files.length === 0) compositions.delete(key);
    else compositions.set(key, { text, files });
    persist();
  }

  function restore(id: string | undefined): void {
    const saved = compositions.get(draftKey(id));
    deps.setText(saved?.text ?? "");
    deps.replaceFiles(saved ? saved.files.slice() : []);
    deps.resized();
  }

  /**
   * A steer that the run could never apply comes BACK as text.
   *
   * It was parked for a turn boundary that will never come (the run stopped because the dry run was
   * ready, see `SessionEngine.send`), so the words return to the composer of THEIR session — right
   * where the user is about to write the request again — instead of being sent as a fresh run in
   * the mode they are leaving, or dropped. Session-scoped on purpose: a background tab gets its
   * text back too, which is why the panel calls this BEFORE the visible-tab guard.
   */
  function returnSteer(msg: ReturnedSteer): void {
    const text = typeof msg.text === "string" ? msg.text : "";
    const files = Array.isArray(msg.attachments) ? msg.attachments : [];
    if (!text && files.length === 0) return;
    // Append, never overwrite: something may already be drafted there, and a hand-back must not
    // be the reason a draft disappears.
    const append = (prev: string): string => (prev ? `${prev}\n\n${text}` : text);
    if (msg.sessionId === deps.activeId()) {
      // The live box IS this session's composition: the map is only written when switching away.
      deps.setText(append(deps.text()));
      if (files.length > 0) deps.appendFiles(files);
      deps.resized();
      deps.focus();
      return;
    }
    const key = draftKey(msg.sessionId);
    const saved = compositions.get(key) ?? { text: "", files: [] };
    compositions.set(key, { text: append(saved.text), files: saved.files.concat(files) });
    persist();
  }

  function clear(id: string | undefined): void {
    compositions.delete(draftKey(id));
    persist();
  }

  function load(): void {
    const state = deps.state();
    const drafts = (state as { drafts?: Record<string, string> } | undefined)?.drafts;
    if (drafts) {
      for (const [key, text] of Object.entries(drafts)) compositions.set(key, { text, files: [] });
    }
    const draftFiles = (state as { draftFiles?: Record<string, unknown> } | undefined)?.draftFiles;
    if (draftFiles) {
      for (const [key, rawList] of Object.entries(draftFiles)) {
        const files = (Array.isArray(rawList) ? rawList : []).map(fromPersisted).filter((f): f is AttachedFile => !!f);
        if (files.length === 0) continue;
        // The text of this key came from `drafts` (or there is none): keep it.
        const existing = compositions.get(key) ?? { text: "", files: [] };
        compositions.set(key, { text: existing.text, files });
      }
    }
  }

  function prune(openIds: string[]): void {
    for (const key of [...compositions.keys()]) {
      if (key && !openIds.includes(key)) compositions.delete(key);
    }
  }

  return { stash, restore, returnSteer, clear, load, prune };
}

/** Metadata always; the payload only while it fits the budget. See the header. */
function forPersist(file: AttachedFile): AttachedFile {
  const meta: AttachedFile = { name: file.name, path: file.path, size: file.size, isImage: file.isImage };
  const payload = file.dataUri ?? file.content;
  if (payload === undefined || payload.length <= MAX_PERSISTED_ATTACHMENT_BYTES) {
    return {
      ...meta,
      ...(file.dataUri ? { dataUri: file.dataUri } : {}),
      ...(file.content ? { content: file.content } : {}),
    };
  }
  return { ...meta, needsReattach: true };
}

/** Rebuild an attachment from the persisted state, ignoring anything malformed (the state
 *  is a JSON blob that a FUTURE or an OLDER version may have written). */
function fromPersisted(raw: unknown): AttachedFile | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const f = raw as Partial<AttachedFile>;
  if (typeof f.name !== "string") return undefined;
  const file: AttachedFile = {
    name: f.name,
    path: typeof f.path === "string" ? f.path : "",
    size: typeof f.size === "number" ? f.size : 0,
    isImage: f.isImage === true,
  };
  if (typeof f.dataUri === "string") file.dataUri = f.dataUri;
  if (typeof f.content === "string") file.content = f.content;
  if (f.needsReattach === true) file.needsReattach = true;
  return file;
}
