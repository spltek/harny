/**
 * The pending ATTACHMENTS: the queue behind the chips, the note that says why a gesture
 * did not attach, and the three gestures that fill it (+ picker, drag & drop, paste).
 *
 * What a File IS (its size rules, whether it is text, whether a string names a place, the
 * refusal sentences) lives in `./attach-files` and is pure. What the panel still needs to
 * decide here is behavioural, so it comes in through `AttachmentsDeps`: the host channel,
 * the hover card, the lightbox, the prompt's caret.
 */
import { MAX_IMAGE_BYTES } from "../attachment-limits";
import type { Vars } from "../../i18n";
import type { ViewAttachment } from "./state";
import {
  attachRefusalText,
  attachmentIcon,
  extFromMime,
  folderAsTextText,
  formatBytes,
  looksLikePath,
  looksLikeTextFile,
  pathCandidate,
  readAsDataUrl,
  readTextHead,
} from "./attach-files";

export interface AttachedFile extends ViewAttachment {
  /** Required HERE, optional in the message shape: the host re-reads the file from disk when
   * the prompt is finally sent, so a draft without a path would be a draft nobody can send. */
  path: string;
  isImage: boolean;
  /** Inlined text, read at pick time (the host never re-reads it for the model context). */
  content?: string;
  /** The file vanished or moved between picking and sending: ask the user to re-pick. */
  needsReattach?: boolean;
}

export interface AttachmentsDeps {
  /** The panel's single way out (a `vscode.postMessage`). */
  post(message: unknown): void;
  /** The shared hover card, keyed by catalog entry (see src/i18n/). */
  setTip(el: HTMLElement, key: string, args?: Vars): void;
  /** Enlarge a picked/pasted image: the thumbnail on its chip is the way in. */
  openImage(dataUri: string, name: string): void;
  /** Give text back to the prompt at the caret (a gesture that had to swallow it). */
  insertPrompt(text: string): void;
  /** Caret back to the prompt (a chip removed, the picker closed). */
  focusPrompt(): void;
}

export interface Attachments {
  /** The queue as it stands, as a COPY: the caller sends or parks it. */
  files(): AttachedFile[];
  /** Put a parked draft's files back (the session switch): re-renders the chips. */
  replace(files: AttachedFile[]): void;
  /** Append files a hand-back brought in: re-renders the chips. */
  append(files: AttachedFile[]): void;
  /** Drop the queue (the send took it). */
  clear(): void;
  /** Retire the notice: a fresh gesture starts from a clean line. */
  clearNotice(): void;
  /** Host → view: the "+" picker answered (`attachments`) — append, de-duplicated by path. */
  picked(msg: { files?: unknown }): void;
  /** Host → view: a dragged/pasted path was refused (`attachRefused`) — give it back. */
  refused(msg: { path?: unknown; reason?: unknown; text?: unknown }): void;
  /** The textarea's paste gesture. */
  handlePaste(e: ClipboardEvent): Promise<void>;
  /** Install the window-capture drag & drop handlers (over the whole panel). */
  installDragAndDrop(): void;
}

export function createAttachments(deps: AttachmentsDeps): Attachments {
  const attachmentChips = document.getElementById("attachment-chips") as HTMLDivElement;
  const attachNotice = document.getElementById("attach-notice") as HTMLDivElement;
  /** The pending expiry of the attach notice (see showAttachNotice). */
  let attachNoticeTimer: number | undefined;
  let attachedFiles: AttachedFile[] = [];

  /**
   * Say that a drop carried nothing to attach — under the COMPOSER, for a few seconds.
   *
   * This is feedback on a GESTURE, not a message of the conversation, and it used to be a
   * transcript bubble (`addMessage("assistant", …)`). That was wrong three ways: it landed between
   * the blocks of a still-streaming answer (the reader was mid-turn and the notice had nothing to
   * do with what surrounded it), it wore the assistant's clothes so a warning about a DROP read as
   * something the model had said, and it lived in the DOM only — the next rebuild of the transcript
   * erased it without a trace, so it was either noise or a lie about durability. The place a failed
   * attachment is meaningful is the row the chips land on, so it lives there and it expires on its
   * own; a drop that DOES attach something clears it.
   */
  function showAttachNotice(text: string): void {
    if (attachNoticeTimer !== undefined) {
      clearTimeout(attachNoticeTimer);
      attachNoticeTimer = undefined;
    }
    attachNotice.textContent = text;
    attachNotice.classList.toggle("hidden", text === "");
    if (text !== "") attachNoticeTimer = window.setTimeout(() => showAttachNotice(""), 8000);
  }

  function renderAttachmentChips(): void {
    attachmentChips.innerHTML = "";
    attachmentChips.classList.toggle("hidden", attachedFiles.length === 0);
    attachedFiles.forEach((file, index) => {
      const chip = document.createElement("span");
      chip.className = "attach-chip";
      chip.title = file.path || file.name;

      // Pasted/picked images carry their data URI: show a clickable thumbnail.
      if (file.dataUri) {
        const thumb = document.createElement("img");
        thumb.className = "attach-thumb";
        thumb.src = file.dataUri;
        thumb.alt = file.name;
        deps.setTip(thumb, "attach.enlarge");
        thumb.addEventListener("click", (e) => {
          e.stopPropagation();
          deps.openImage(file.dataUri as string, file.name);
        });
        chip.appendChild(thumb);
      }

      const name = document.createElement("span");
      name.className = "attach-name";
      name.textContent = file.name;
      // A file that came back from a reload without its payload says so, on the chip:
      // the ⚠ is the only warning before send() refuses it.
      if (file.needsReattach) {
        chip.classList.add("attach-stale");
        chip.title = `${file.path || file.name} — too large to keep across a reload: re-attach it`;
        const warn = document.createElement("span");
        warn.className = "attach-warn";
        warn.textContent = "⚠";
        chip.appendChild(warn);
      }
      // Non-image files get the SAME per-type icon as the message cards, small.
      if (!file.dataUri) {
        const badge = document.createElement("span");
        badge.className = "attach-icon";
        badge.innerHTML = attachmentIcon(file.name, 16);
        chip.appendChild(badge);
      }

      const size = document.createElement("span");
      size.className = "attach-size";
      size.textContent = formatBytes(file.size);

      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "attach-remove";
      remove.textContent = "\u00d7";
      deps.setTip(remove, "attach.remove");
      remove.addEventListener("click", () => {
        attachedFiles.splice(index, 1);
        renderAttachmentChips();
        deps.focusPrompt();
      });

      chip.append(name, size, remove);
      attachmentChips.appendChild(chip);
    });
  }

  /** A unique "Image from clipboard" label (numbering extra ones). */
  function uniqueClipboardImageName(): string {
    const base = "Image from clipboard";
    const used = new Set(attachedFiles.map((f) => f.name));
    if (!used.has(base)) return base;
    let n = 2;
    while (used.has(`${base} ${n}`)) n++;
    return `${base} ${n}`;
  }

  /** Attach one pasted/dropped File: images inline as a data URI, text files
   * inline as their head; binary files (e.g. PDF) are attached with a clear note.
   *
   * Returns TRUE when something was actually attached. The caller needs the difference: a gesture can
   * be HANDLED and still have attached nothing (a file over the limit, an image whose bytes cannot be
   * read), and it used to count those as successes, so the one line that said why was wiped by the
   * same gesture that produced it. The refusal wording belongs here, next to the test that decides it.
   *
   * The SIZE rule is not the same for every kind, and the difference is what a file is FOR:
   *   · an image travels INLINE as a data URI, so its size is the panel's memory and the host cap —
   *     a hard limit, said out loud;
   *   · text is CONTEXT, and only its head is context (30 000 characters survive into the prompt —
   *     see `readTextHead`), so a 40 MB log is a perfectly good attachment and refusing it was a
   *     limit pretending to know better than the reader;
   *   · anything else (a PDF, a zip) has to travel WHOLE, so the same hard limit applies. */
  async function attachPastedFile(file: File, source: "clipboard" | "drop"): Promise<boolean> {
    if (file.type.startsWith("image/")) {
      if (file.size > MAX_IMAGE_BYTES) {
        // A rejected paste/drop reports itself beside the chips too: it is the same gesture, and a
        // bubble in the transcript would interrupt a live answer to say no.
        showAttachNotice(
          `That image is too large (${formatBytes(file.size)}): a preview travels inline, and the limit is ${formatBytes(MAX_IMAGE_BYTES)}.`,
        );
        return false;
      }
      // Clipboard images have no meaningful file name: call them
      // "Image from clipboard". Dropped images keep their real name.
      const name = source === "clipboard" ? uniqueClipboardImageName() : file.name || `image.${extFromMime(file.type)}`;
      try {
        attachedFiles.push({ name, path: "", size: file.size, isImage: true, dataUri: await readAsDataUrl(file) });
        return true;
      } catch {
        // A file the reader handed us that cannot be read is a REFUSAL, not silence: before, the chip
        // simply never appeared and nothing said why (byte order, a truncated download, a locked file).
        showAttachNotice(`That image could not be read: “${name}” was not attached.`);
        return false;
      }
    }
    const textLike = await looksLikeTextFile(file);
    if (!textLike && file.size > MAX_IMAGE_BYTES) {
      showAttachNotice(
        `That file is too large (${formatBytes(file.size)}): the limit is ${formatBytes(MAX_IMAGE_BYTES)}.`,
      );
      return false;
    }
    let content: string | undefined;
    if (textLike) {
      try {
        content = await readTextHead(file);
      } catch {
        /* ignore */
      }
    }
    attachedFiles.push({ name: file.name || "file", path: "", size: file.size, isImage: false, content });
    return true;
  }

  /** Drag & drop: VS Code explorer drags arrive as text/uri-list; OS drags as
   * File objects (which may expose a non-standard `path`). Both are handled. */
  async function handleDrop(e: DragEvent): Promise<void> {
    const dt = e.dataTransfer;
    // Diagnostic (logged to Output > Harny) so a non-working drop is diagnosable.
    deps.post({
      type: "dragDebug",
      detail: {
        types: dt && dt.types ? Array.from(dt.types) : [],
        files: dt ? dt.files.length : 0,
        uris: dt?.getData("text/uri-list")?.slice(0, 300) ?? "",
        text: dt?.getData("text/plain")?.slice(0, 300) ?? "",
      },
    });

    // 1) Paths from a VS Code drag (text/uri-list), e.g. the Explorer.
    const uriList = (dt?.getData("text/uri-list") || "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith("#"));
    let attached = false;
    /** A file the gesture brought that we could NOT take: the notice already names it, and it must
     *  outlive the gesture (see the verdict below). */
    let refused = false;
    for (const uri of uriList) {
      deps.post({ type: "attachPath", path: uri });
      attached = true;
    }

    // 2) File objects (OS drag): prefer an Electron `path`, else the content.
    const files = dt ? Array.from(dt.files) : [];
    const fromItems =
      files.length === 0 && dt && dt.items
        ? Array.from(dt.items)
            .filter((i) => i.kind === "file")
            .map((i) => i.getAsFile())
            .filter((f): f is File => !!f)
        : files;
    for (const f of fromItems) {
      const p = (f as unknown as { path?: string }).path;
      if (p && looksLikePath(p)) deps.post({ type: "attachPath", path: p });
      else if (!(await attachPastedFile(f, "drop"))) refused = true;
      attached = true;
    }

    // 3) Plain text: a PATH (try to attach it) or anything else (it is a PASTE — see below).
    // `pathCandidate` already refuses a multi-line payload, so no first-line trimming here: cutting at
    // the first newline was why a dropped SNIPPET kept only its first line.
    const rawPlain = dt?.getData("text/plain") ?? "";
    const candidate = pathCandidate(rawPlain);
    if (!attached && candidate) {
      // `gesture: "text"`: the host may refuse it, and then the TEXT must come back (a path that
      // arrived as text is a place to look, not a broken attachment).
      deps.post({ type: "attachPath", path: candidate, gesture: "text" });
      attached = true;
    } else if (!attached && rawPlain.trim() !== "") {
      // A selection dragged out of the editor arrives as text/plain, and the WHOLE window takes the
      // drop with `preventDefault` — so without this the text was swallowed and the reader was told
      // "nothing to attach" about text that never had anything to attach. The WHOLE payload goes in,
      // not the first line: a dropped snippet is a snippet, and cutting it at its first newline lost
      // every line after it. (Paths are the only single-line case, and they are handled above.)
      deps.insertPrompt(rawPlain);
      attached = true;
    }

    if (fromItems.length > 0) renderAttachmentChips();
    // ONE gesture, one verdict — and a refusal keeps the line that names the file. Clearing on
    // `attached` alone wiped it: `attached` says the gesture was HANDLED (a path was posted, a file
    // was tried), not that every file made it, so a lone 20 MB drop said nothing at all.
    if (!refused) {
      if (attached) showAttachNotice("");
      else showAttachNotice("Nothing to attach: the drop carried no file path and no content. Use + to pick a file.");
    }
  }

  /** Install window-capture drag & drop handlers (works over the whole panel). */
  function installDragAndDrop(): void {
    let depth = 0;
    window.addEventListener(
      "dragover",
      (e) => {
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
      },
      true,
    );
    window.addEventListener(
      "dragenter",
      (e) => {
        e.preventDefault();
        depth++;
        document.body.classList.add("drag-over");
      },
      true,
    );
    window.addEventListener(
      "dragleave",
      () => {
        depth = Math.max(0, depth - 1);
        if (depth === 0) document.body.classList.remove("drag-over");
      },
      true,
    );
    window.addEventListener(
      "drop",
      (e) => {
        e.preventDefault();
        depth = 0;
        document.body.classList.remove("drag-over");
        void handleDrop(e);
      },
      true,
    );
  }

  /**
   * Paste into the chat:
   *  · images -> attached inline as a data URI;
   *  · text files -> attached inline as text;
   *  · a pasted absolute path / file:// URI -> the host attaches that file;
   *  · plain text -> default behaviour.
   * A file copied in Finder/Explorer often reaches the webview only as its NAME
   * (text), not as a file — then nothing can be attached; use the "+" button.
   */
  async function handlePaste(e: ClipboardEvent): Promise<void> {
    const data = e.clipboardData;
    const items = data ? Array.from(data.items) : [];
    const fileItems = items.filter((i) => i.kind === "file");
    if (fileItems.length > 0) {
      e.preventDefault();
      let refused = false;
      for (const item of fileItems) {
        const file = item.getAsFile();
        if (file && !(await attachPastedFile(file, "clipboard"))) refused = true;
      }
      renderAttachmentChips();
      // Same verdict as a drop: a refusal keeps its own line, a clean paste retires the old one.
      if (!refused) showAttachNotice("");
      return;
    }
    const rawText = data && typeof data.getData === "function" ? data.getData("text/plain") : "";
    // `pathCandidate` and not "starts with a slash": pasted text can name a HOME folder (`~/proj`) or
    // a workspace one (`src/chat`), which the old rule never even tried — and a URL is left as a URL,
    // because a link belongs in the prompt where Harny can read it, not in a chip.
    const candidate = pathCandidate(rawText ?? "");
    if (candidate) {
      e.preventDefault();
      // `gesture: "text"` says HOW this path arrived: pasted, not dragged. The host tries the same
      // attachment, but if it cannot be made the reader gets the text BACK in the prompt instead of
      // a refusal — `/<qualcosa>` is a placeholder as often as it is a path, and losing it to
      // "Nothing to attach" was the whole bug (see the `attachRefused` handler).
      deps.post({ type: "attachPath", path: candidate, gesture: "text" });
    }
    // Otherwise: normal text paste.
  }

  /** The host took a path from a drag/paste and could NOT attach it (see attachRefusalText):
   * separate from `attachments: []`, which is also a cancelled picker and must stay silent.
   *
   * What comes NEXT depends on what the path was and how it arrived, because the panel had to
   * SWALLOW the reader's text to make the attempt:
   *   · pasted text (`text`)  → give the very string back, at the caret. The host echoes it RAW
   *     because `path` is decoded (`file://` unwrapped, spaces trimmed) and the prompt must get
   *     what was pasted. A folder gets one soft line; a path that simply is not there gets
   *     none (the reader typed text, and text is what they get back).
   *   · a DRAGGED folder      → the path goes in as text: Harny cannot attach a folder, but it
   *     can absolutely look inside one, and the old refusal threw away the only useful part. */
  function refused(msg: { path?: unknown; reason?: unknown; text?: unknown }): void {
    const path = String(msg.path ?? "");
    const reason = msg.reason;
    const typed = msg.text;
    if (typeof typed === "string" && typed !== "") {
      deps.insertPrompt(typed);
      showAttachNotice(reason === "folder" ? folderAsTextText(path) : "");
      return;
    }
    if (reason === "folder") {
      deps.insertPrompt(path);
      showAttachNotice(folderAsTextText(path));
      return;
    }
    showAttachNotice(attachRefusalText(path, reason));
  }

  return {
    files: () => attachedFiles.slice(),
    replace(files) {
      attachedFiles = files.slice();
      renderAttachmentChips();
    },
    append(files) {
      attachedFiles = attachedFiles.concat(files);
      renderAttachmentChips();
    },
    clear() {
      if (attachedFiles.length === 0) return;
      attachedFiles = [];
      renderAttachmentChips();
    },
    clearNotice: () => showAttachNotice(""),
    picked(msg) {
      // Host response to "pickFiles": APPEND the picked files (several picks accumulate),
      // de-duplicated by path, shown as chips and sent together.
      const files = Array.isArray(msg.files) ? (msg.files as AttachedFile[]) : [];
      if (files.length > 0) {
        const seen = new Set(attachedFiles.map((f) => f.path || f.name));
        for (const file of files) {
          if (seen.has(file.path)) continue;
          attachedFiles.push(file);
          seen.add(file.path);
        }
        renderAttachmentChips();
      }
      // The picker closed (files chosen OR cancelled): caret back to the prompt.
      deps.focusPrompt();
    },
    refused,
    handlePaste,
    installDragAndDrop,
  };
}
