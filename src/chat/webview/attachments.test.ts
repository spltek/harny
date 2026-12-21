// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createAttachments, type AttachedFile, type Attachments } from "./attachments";

/**
 * The pending-attachments queue on its own.
 *
 * `view.test.ts` walks a whole drop → chip → send; these pin what THIS module owns: the queue
 * and the chips it renders (thumbnail, badge, ⚠ stale, remove), the notice that says why a
 * gesture attached nothing, the three gestures, and the two host answers (`attachments`,
 * `attachRefused`) that give text back.
 */

const html = `<div id="attachment-chips" class="hidden"></div><div id="attach-notice" class="hidden"></div>`;

const file = (name: string, extra: Partial<AttachedFile> = {}): AttachedFile => ({
  name,
  path: `/tmp/${name}`,
  size: 2048,
  isImage: false,
  ...extra,
});

const chipsEl = (): HTMLDivElement => document.getElementById("attachment-chips") as HTMLDivElement;
const noticeEl = (): HTMLDivElement => document.getElementById("attach-notice") as HTMLDivElement;
const chips = (): HTMLElement[] => [...chipsEl().querySelectorAll<HTMLElement>(".attach-chip")];
const chipNames = (): (string | null)[] => chips().map((c) => c.querySelector(".attach-name")!.textContent);

let post: ReturnType<typeof vi.fn<(message: unknown) => void>>;
let setTip: ReturnType<typeof vi.fn<(el: HTMLElement, key: string, args?: unknown) => void>>;
let openImage: ReturnType<typeof vi.fn<(dataUri: string, name: string) => void>>;
let insertPrompt: ReturnType<typeof vi.fn<(text: string) => void>>;
let focusPrompt: ReturnType<typeof vi.fn<() => void>>;
let attach: Attachments;

/** A clipboard event we can hand to `handlePaste`: only what the module reads. */
const pasteEvent = (
  items: { kind: string; file?: File }[],
  text = "",
): { e: ClipboardEvent; prevented: () => boolean } => {
  let prevented = false;
  const e = {
    preventDefault: () => {
      prevented = true;
    },
    clipboardData: {
      items: items.map((i) => ({
        kind: i.kind,
        getAsFile: () => i.file ?? null,
      })),
      getData: (type: string) => (type === "text/plain" ? text : ""),
    },
  } as unknown as ClipboardEvent;
  return { e, prevented: () => prevented };
};

beforeEach(() => {
  document.body.innerHTML = html;
  post = vi.fn<(message: unknown) => void>();
  setTip = vi.fn<(el: HTMLElement, key: string, args?: unknown) => void>();
  openImage = vi.fn<(dataUri: string, name: string) => void>();
  insertPrompt = vi.fn<(text: string) => void>();
  focusPrompt = vi.fn<() => void>();
  document.body.classList.remove("drag-over");
  attach = createAttachments({ post, setTip, openImage, insertPrompt, focusPrompt });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the queue", () => {
  it("starts empty and hidden", () => {
    expect(attach.files()).toEqual([]);
    expect(chipsEl().classList.contains("hidden")).toBe(true);
  });

  it("hands out a COPY: the caller cannot edit the queue", () => {
    attach.append([file("a.txt")]);
    const got = attach.files();
    got.push(file("b.txt"));
    expect(attach.files().map((f) => f.name)).toEqual(["a.txt"]);
  });

  it("replace() sets the queue and shows the chips", () => {
    attach.replace([file("a.txt"), file("b.ts")]);
    expect(attach.files().map((f) => f.name)).toEqual(["a.txt", "b.ts"]);
    expect(chipNames()).toEqual(["a.txt", "b.ts"]);
    expect(chipsEl().classList.contains("hidden")).toBe(false);
  });

  it("replace([]) hides the row again", () => {
    attach.replace([file("a.txt")]);
    attach.replace([]);
    expect(chips()).toEqual([]);
    expect(chipsEl().classList.contains("hidden")).toBe(true);
  });

  it("append() adds to the queue and re-renders", () => {
    attach.replace([file("a.txt")]);
    attach.append([file("b.ts")]);
    expect(attach.files().map((f) => f.name)).toEqual(["a.txt", "b.ts"]);
    expect(chipNames()).toEqual(["a.txt", "b.ts"]);
  });

  it("clear() empties the queue and hides the row", () => {
    attach.replace([file("a.txt")]);
    attach.clear();
    expect(attach.files()).toEqual([]);
    expect(chipsEl().classList.contains("hidden")).toBe(true);
  });

  it("clear() on an empty queue touches nothing", () => {
    attach.replace([]);
    attach.clear();
    expect(chips()).toEqual([]);
  });
});

describe("the chips", () => {
  it("name, size and path a non-image file, with the per-type badge", () => {
    attach.replace([file("notes.md", { size: 2048 })]);
    const chip = chips()[0];
    expect(chip.title).toBe("/tmp/notes.md");
    expect(chip.querySelector(".attach-name")!.textContent).toBe("notes.md");
    expect(chip.querySelector(".attach-size")!.textContent).toBe("2.0 KB");
    expect(chip.querySelector(".attach-icon")!.innerHTML).toContain("<svg");
    expect(chip.querySelector(".attach-thumb")).toBeNull();
  });

  it("tip the chip's controls from the catalog", () => {
    attach.replace([file("a.txt")]);
    const remove = chips()[0].querySelector<HTMLButtonElement>(".attach-remove")!;
    expect(remove.textContent).toBe("\u00d7");
    expect(setTip.mock.calls.some((c) => c[0] === remove && c[1] === "attach.remove")).toBe(true);
  });

  it("show a clickable thumbnail for an image (the lightbox is the panel's)", () => {
    attach.replace([file("pic.png", { isImage: true, dataUri: "data:image/png;base64,AAA" })]);
    const thumb = chips()[0].querySelector<HTMLImageElement>(".attach-thumb")!;
    expect(thumb.src).toBe("data:image/png;base64,AAA");
    expect(thumb.alt).toBe("pic.png");
    expect(chips()[0].querySelector(".attach-icon")).toBeNull();
    expect(setTip.mock.calls.some((c) => c[0] === thumb && c[1] === "attach.enlarge")).toBe(true);
    let stopped = false;
    thumb.addEventListener("click", (e) => {
      stopped = e.defaultPrevented || true;
    });
    thumb.click();
    expect(stopped).toBe(true);
    expect(openImage).toHaveBeenCalledWith("data:image/png;base64,AAA", "pic.png");
  });

  it("warn on a file that came back from a reload without its payload", () => {
    attach.replace([file("big.txt", { needsReattach: true, path: "/tmp/big.txt" })]);
    const chip = chips()[0];
    expect(chip.classList.contains("attach-stale")).toBe(true);
    expect(chip.querySelector(".attach-warn")!.textContent).toBe("⚠");
    expect(chip.title).toBe("/tmp/big.txt — too large to keep across a reload: re-attach it");
  });

  it("remove one chip: that index leaves the queue and the caret goes back", () => {
    attach.replace([file("a.txt"), file("b.txt"), file("c.txt")]);
    chips()[1].querySelector<HTMLButtonElement>(".attach-remove")!.click();
    expect(attach.files().map((f) => f.name)).toEqual(["a.txt", "c.txt"]);
    expect(chipNames()).toEqual(["a.txt", "c.txt"]);
    expect(focusPrompt).toHaveBeenCalled();
  });

  it("removing the last chip hides the row", () => {
    attach.replace([file("a.txt")]);
    chips()[0].querySelector<HTMLButtonElement>(".attach-remove")!.click();
    expect(chipsEl().classList.contains("hidden")).toBe(true);
  });
});

describe("the notice", () => {
  it("says why a gesture attached nothing, then expires on its own", () => {
    vi.useFakeTimers();
    attach.replace([]);
    const { e } = pasteEvent([
      { kind: "file", file: { name: "big.bin", size: 16 * 1024 * 1024, type: "application/octet-stream" } as File },
    ]);
    void attach.handlePaste(e);
    return Promise.resolve()
      .then(() => {
        expect(noticeEl().classList.contains("hidden")).toBe(false);
        expect(noticeEl().textContent).toContain("That file is too large");
        vi.advanceTimersByTime(7999);
        expect(noticeEl().classList.contains("hidden")).toBe(false);
        vi.advanceTimersByTime(1);
        expect(noticeEl().classList.contains("hidden")).toBe(true);
      })
      .finally(() => vi.useRealTimers());
  });

  it("clearNotice() retires it at once (the '+' button's gesture supersedes it)", () => {
    attach.refused({ path: "/tmp/gone.txt", reason: "missing" });
    expect(noticeEl().classList.contains("hidden")).toBe(false);
    attach.clearNotice();
    expect(noticeEl().textContent).toBe("");
    expect(noticeEl().classList.contains("hidden")).toBe(true);
  });
});

describe("handlePaste", () => {
  it("attaches a pasted text file inline and shows the chip", async () => {
    const { e, prevented } = pasteEvent([{ kind: "file", file: new File(["all:\n\techo hi\n"], "Makefile") }]);
    await attach.handlePaste(e);
    expect(prevented()).toBe(true);
    expect(attach.files()).toHaveLength(1);
    expect(attach.files()[0]).toMatchObject({ name: "Makefile", isImage: false, content: "all:\n\techo hi\n" });
    expect(chipNames()).toEqual(["Makefile"]);
  });

  it("names a clipboard image after what it is, numbering the extra ones", async () => {
    const pic = (): File => new File([new Uint8Array([137, 80, 78, 71])], "", { type: "image/png" });
    await attach.handlePaste(pasteEvent([{ kind: "file", file: pic() }]).e);
    await attach.handlePaste(pasteEvent([{ kind: "file", file: pic() }]).e);
    expect(attach.files().map((f) => f.name)).toEqual(["Image from clipboard", "Image from clipboard 2"]);
    expect(attach.files()[0].isImage).toBe(true);
    expect(attach.files()[0].dataUri).toMatch(/^data:image\/png;base64,/);
  });

  it("tries a pasted path as a place, handing the gesture to the host", async () => {
    const { e, prevented } = pasteEvent([], "/Users/me/My Project");
    await attach.handlePaste(e);
    expect(prevented()).toBe(true);
    expect(post).toHaveBeenCalledWith({ type: "attachPath", path: "/Users/me/My Project", gesture: "text" });
    expect(attach.files()).toEqual([]);
  });

  it("leaves prose and a URL to the normal paste", async () => {
    await attach.handlePaste(pasteEvent([], "hello there").e);
    await attach.handlePaste(pasteEvent([], "https://example.com/a").e);
    expect(post).not.toHaveBeenCalled();
    expect(attach.files()).toEqual([]);
  });

  it("says why an oversized image was refused, and keeps the line", async () => {
    const huge = { name: "huge.png", size: 16 * 1024 * 1024, type: "image/png" } as File;
    const { e, prevented } = pasteEvent([{ kind: "file", file: huge }]);
    await attach.handlePaste(e);
    expect(prevented()).toBe(true);
    expect(noticeEl().classList.contains("hidden")).toBe(false);
    expect(noticeEl().textContent).toBe(
      "That image is too large (16 MB): a preview travels inline, and the limit is 15 MB.",
    );
    expect(attach.files()).toEqual([]);
  });

  it("a clean paste retires an older verdict", async () => {
    attach.refused({ path: "/tmp/gone.txt", reason: "missing" });
    await attach.handlePaste(
      pasteEvent([{ kind: "file", file: new File(["hello"], "a.txt", { type: "text/plain" }) }]).e,
    );
    expect(noticeEl().classList.contains("hidden")).toBe(true);
  });

  it("leaves a clipboard item that is not a file to the normal paste", async () => {
    const { e, prevented } = pasteEvent([{ kind: "string" }], "hello there");
    await attach.handlePaste(e);
    expect(prevented()).toBe(false);
    expect(attach.files()).toEqual([]);
  });

  it("names an unnamed pasted file 'file'", async () => {
    await attach.handlePaste(pasteEvent([{ kind: "file", file: new File(["hello"], "", { type: "text/plain" }) }]).e);
    expect(attach.files().map((f) => f.name)).toEqual(["file"]);
    expect(chipNames()).toEqual(["file"]);
  });

  it("does nothing when the event carries no clipboardData", async () => {
    const e = { preventDefault: () => undefined } as unknown as ClipboardEvent;
    await attach.handlePaste(e);
    expect(attach.files()).toEqual([]);
    expect(chipNames()).toEqual([]);
  });
});

describe("the host answers", () => {
  it("picked(): appends a picker answer, de-duplicated by path, and returns the caret", () => {
    attach.replace([file("a.txt")]);
    attach.picked({
      files: [file("a.txt"), file("b.txt"), file("b.txt", { name: "b-again.txt", path: "/tmp/b.txt" })],
    });
    expect(attach.files().map((f) => f.name)).toEqual(["a.txt", "b.txt"]);
    expect(chipNames()).toEqual(["a.txt", "b.txt"]);
    expect(focusPrompt).toHaveBeenCalled();
  });

  it("picked(): a cancelled picker is silent but still takes the caret back", () => {
    attach.picked({ files: [] });
    attach.picked({});
    expect(attach.files()).toEqual([]);
    expect(chipNames()).toEqual([]);
    expect(noticeEl().classList.contains("hidden")).toBe(true);
    expect(focusPrompt).toHaveBeenCalledTimes(2);
  });

  it("refused(): a pasted path that could not be attached comes back as typed text", () => {
    attach.refused({ path: "/qualcosa", reason: "missing", text: "/qualcosa" });
    expect(insertPrompt).toHaveBeenCalledWith("/qualcosa");
    expect(noticeEl().classList.contains("hidden")).toBe(true);
  });

  it("refused(): a pasted FOLDER comes back and gets one soft line", () => {
    attach.refused({ path: "/Users/me/proj", reason: "folder", text: "/Users/me/proj" });
    expect(insertPrompt).toHaveBeenCalledWith("/Users/me/proj");
    expect(noticeEl().textContent).toBe("“proj” is a folder: the path is in the prompt, so Harny can look inside.");
  });

  it("refused(): a DRAGGED folder goes into the prompt as a path", () => {
    attach.refused({ path: "/Users/me/proj", reason: "folder" });
    expect(insertPrompt).toHaveBeenCalledWith("/Users/me/proj");
    expect(noticeEl().textContent).toContain("is a folder");
  });

  it("refused(): a dragged file says whether it moved or could not be read", () => {
    attach.refused({ path: "/tmp/gone.txt", reason: "missing" });
    expect(insertPrompt).not.toHaveBeenCalled();
    expect(noticeEl().textContent).toBe(
      "Nothing to attach: “gone.txt” is not there any more. It may have moved since the drag started.",
    );
    attach.refused({ path: "/tmp/locked.txt", reason: "unreadable" });
    expect(noticeEl().textContent).toBe("Nothing to attach: “locked.txt” could not be read.");
  });
});

describe("drag & drop", () => {
  it("tracks the drag over the panel with the body class", () => {
    attach.installDragAndDrop();
    window.dispatchEvent(new Event("dragenter", { cancelable: true }));
    expect(document.body.classList.contains("drag-over")).toBe(true);
    window.dispatchEvent(new Event("dragenter", { cancelable: true }));
    window.dispatchEvent(new Event("dragleave"));
    expect(document.body.classList.contains("drag-over")).toBe(true);
    window.dispatchEvent(new Event("dragleave"));
    expect(document.body.classList.contains("drag-over")).toBe(false);
  });

  it("says 'nothing to attach' for a drop that carried neither a path nor content", async () => {
    attach.installDragAndDrop();
    window.dispatchEvent(new Event("drop", { cancelable: true }));
    await Promise.resolve();
    expect(noticeEl().classList.contains("hidden")).toBe(false);
    expect(noticeEl().textContent).toBe(
      "Nothing to attach: the drop carried no file path and no content. Use + to pick a file.",
    );
    expect(document.body.classList.contains("drag-over")).toBe(false);
    expect(post).toHaveBeenCalledWith({ type: "dragDebug", detail: { types: [], files: 0, uris: "", text: "" } });
  });
});
