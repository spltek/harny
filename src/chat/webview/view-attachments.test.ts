// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from "vitest";
import { vi } from "vitest";
import { posted, setupDom, loadView, hostMessage, setupFixture } from "../../../tests/helpers/view-harness.test-utils";

// ONE fixture for the whole panel: every test starts from the same clean DOM, empty outbox and
// fresh module (see setupFixture in the harness).
beforeEach(() => {
  setupFixture();
});

describe("view webview client — attachments, pastes and drops", () => {
  it("attaches files via the + button and sends them with the message", async () => {
    await loadView();
    posted.length = 0;
    (document.getElementById("attach-btn") as HTMLButtonElement).click();
    expect(posted).toContainEqual({ type: "pickFiles" });

    // Host returns the picked files -> chips appear below the textarea.
    hostMessage({
      type: "attachments",
      files: [
        { name: "notes.txt", path: "/tmp/notes.txt", size: 2048, isImage: false },
        { name: "shot.png", path: "/tmp/shot.png", size: 1048576, isImage: true },
      ],
    });
    const chips = document.getElementById("attachment-chips") as HTMLDivElement;
    expect(chips.classList.contains("hidden")).toBe(false);
    expect(chips.querySelectorAll(".attach-chip").length).toBe(2);
    expect(chips.querySelector(".attach-name")?.textContent).toBe("notes.txt");

    // Removing a chip drops just that file.
    (chips.querySelectorAll(".attach-remove")[1] as HTMLButtonElement).click();
    expect(chips.querySelectorAll(".attach-chip").length).toBe(1);

    // Sending posts the remaining attachment and clears the chips.
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "look";
    posted.length = 0;
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    const sendMsg = posted.find((m) => (m as { type?: string }).type === "send") as Record<string, unknown>;
    expect(sendMsg.text).toBe("look");
    expect((sendMsg.attachments as unknown[]).length).toBe(1);
    expect(chips.classList.contains("hidden")).toBe(true);
  });

  it("accumulates attachments across picks (dedup by path)", async () => {
    await loadView();
    hostMessage({ type: "attachments", files: [{ name: "a.txt", path: "/a", size: 1, isImage: false }] });
    hostMessage({
      type: "attachments",
      files: [
        { name: "a.txt", path: "/a", size: 1, isImage: false }, // duplicate path
        { name: "b.txt", path: "/b", size: 2, isImage: false },
      ],
    });
    const chips = document.getElementById("attachment-chips") as HTMLDivElement;
    expect(chips.querySelectorAll(".attach-chip").length).toBe(2);
    // A cancelled pick (empty list) must NOT clear the current selection.
    hostMessage({ type: "attachments", files: [] });
    expect(chips.querySelectorAll(".attach-chip").length).toBe(2);
  });

  it("pastes a clipboard image as an attachment and sends its data URI", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    const file = new File([new Uint8Array([1, 2, 3, 4])], "shot.png", { type: "image/png" });
    const ev = new Event("paste", { cancelable: true }) as unknown as ClipboardEvent & { clipboardData: unknown };
    (ev as unknown as { clipboardData: unknown }).clipboardData = {
      items: [{ kind: "file", type: "image/png", getAsFile: () => file }],
    };
    input.dispatchEvent(ev);

    const chips = document.getElementById("attachment-chips") as HTMLDivElement;
    // FileReader is async: WAIT for the chip (a fixed delay is flaky on slow CI).
    await vi.waitFor(() => expect(chips.querySelectorAll(".attach-chip").length).toBe(1));
    expect(chips.querySelector(".attach-name")?.textContent).toBe("Image from clipboard");
    // The pasted image shows a preview thumbnail (its inline data URI).
    const thumb = chips.querySelector(".attach-thumb") as HTMLImageElement;
    expect(thumb).toBeTruthy();
    expect(thumb.src).toContain("data:image/png");

    // Sending carries the inline data URI (no path on disk).
    input.value = "look at this";
    posted.length = 0;
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    const sendMsg = posted.find((m) => (m as { type?: string }).type === "send") as Record<string, unknown>;
    const atts = sendMsg.attachments as Array<Record<string, unknown>>;
    expect(atts).toHaveLength(1);
    expect(String(atts[0].dataUri)).toContain("data:image/png");
    expect(atts[0].path).toBe("");
  });

  it("pastes a text file from the clipboard as an inline text attachment", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    const file = new File(["# hello"], "notes.md", { type: "text/markdown" });
    const ev = new Event("paste", { cancelable: true }) as unknown as ClipboardEvent & { clipboardData: unknown };
    (ev as unknown as { clipboardData: unknown }).clipboardData = {
      items: [{ kind: "file", type: "text/markdown", getAsFile: () => file }],
    };
    input.dispatchEvent(ev);
    const chips = document.getElementById("attachment-chips") as HTMLDivElement;
    await vi.waitFor(() => expect(chips.querySelectorAll(".attach-chip").length).toBe(1));

    input.value = "summarize";
    posted.length = 0;
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    const sendMsg = posted.find((m) => (m as { type?: string }).type === "send") as Record<string, unknown>;
    const atts = sendMsg.attachments as Array<Record<string, unknown>>;
    expect(atts[0].content).toContain("# hello");
  });

  it("names a second clipboard image 'Image from clipboard 2'", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    const paste = (): void => {
      const file = new File([new Uint8Array([1])], "x.png", { type: "image/png" });
      const ev = new Event("paste", { cancelable: true }) as unknown as ClipboardEvent & { clipboardData: unknown };
      (ev as unknown as { clipboardData: unknown }).clipboardData = {
        items: [{ kind: "file", type: "image/png", getAsFile: () => file }],
      };
      input.dispatchEvent(ev);
    };
    paste();
    await vi.waitFor(() => expect(document.querySelectorAll(".attach-name").length).toBe(1));
    paste();
    await vi.waitFor(() => expect(document.querySelectorAll(".attach-name").length).toBe(2));
    const names = [...document.querySelectorAll(".attach-name")].map((e) => e.textContent);
    expect(names).toEqual(["Image from clipboard", "Image from clipboard 2"]);
  });

  it("numbers the THIRD clipboard image past the names already taken", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    const paste = (): void => {
      const file = new File([new Uint8Array([1])], "x.png", { type: "image/png" });
      const ev = new Event("paste", { cancelable: true }) as unknown as ClipboardEvent & { clipboardData: unknown };
      (ev as unknown as { clipboardData: unknown }).clipboardData = {
        items: [{ kind: "file", type: "image/png", getAsFile: () => file }],
      };
      input.dispatchEvent(ev);
    };
    paste();
    await vi.waitFor(() => expect(document.querySelectorAll(".attach-name").length).toBe(1));
    paste();
    await vi.waitFor(() => expect(document.querySelectorAll(".attach-name").length).toBe(2));
    paste();
    await vi.waitFor(() => expect(document.querySelectorAll(".attach-name").length).toBe(3));
    // The label is the first number still FREE, and finding it means walking UP from 2 — a counter
    // that stops at the last collision hands the third image a copy of the second one's name.
    const names = [...document.querySelectorAll(".attach-name")].map((e) => e.textContent);
    expect(names).toEqual(["Image from clipboard", "Image from clipboard 2", "Image from clipboard 3"]);
  });

  it("attaches a file dropped onto the panel", async () => {
    await loadView();
    const file = new File([new Uint8Array([1, 2, 3])], "dropped.png", { type: "image/png" });
    const ev = new Event("drop", { cancelable: true }) as unknown as DragEvent & { dataTransfer: unknown };
    (ev as unknown as { dataTransfer: unknown }).dataTransfer = { files: [file], getData: () => "" };
    document.body.dispatchEvent(ev);
    await vi.waitFor(() => expect(document.querySelector(".attach-chip")).toBeTruthy());
    const chip = document.querySelector(".attach-chip") as HTMLElement;
    expect(chip).toBeTruthy();
    expect(chip.querySelector(".attach-name")?.textContent).toBe("dropped.png");
  });

  it("takes a dropped file's real LOCATION when the drag hangs one on it", async () => {
    await loadView();
    const file = new File([new Uint8Array([1, 2, 3])], "photo.png", { type: "image/png" });
    // Only an OS drag has this: a `File` has no standard place for "where it lives". When the
    // location IS there it wins over the bytes — a file on disk is what a later turn can re-read,
    // while an inlined copy is dead weight in every message that carries it.
    Object.defineProperty(file, "path", { value: "/Users/me/Pictures/photo.png" });
    const ev = new Event("drop", { cancelable: true }) as unknown as DragEvent & { dataTransfer: unknown };
    (ev as unknown as { dataTransfer: unknown }).dataTransfer = { files: [file], items: [], getData: () => "" };
    posted.length = 0;
    document.body.dispatchEvent(ev);
    await vi.waitFor(() => expect(posted).toContainEqual({ type: "attachPath", path: "/Users/me/Pictures/photo.png" }));
    expect(document.querySelectorAll(".attach-chip").length).toBe(0);
  });

  it("does not read a `path` that is not a one-line location: it keeps the bytes", async () => {
    await loadView();
    const chips = (): number => document.querySelectorAll(".attach-chip").length;
    const dropWith = (path: string, name: string): void => {
      const file = new File([new Uint8Array([1])], name, { type: "image/png" });
      Object.defineProperty(file, "path", { value: path });
      const ev = new Event("drop", { cancelable: true }) as unknown as DragEvent & { dataTransfer: unknown };
      (ev as unknown as { dataTransfer: unknown }).dataTransfer = { files: [file], items: [], getData: () => "" };
      posted.length = 0;
      document.body.dispatchEvent(ev);
    };

    // A relative string is a NAME, not a place: asking the host to stat it refuses a file that was
    // right there in the drop, and the chip it could have made never appears.
    dropWith("Pictures/shot.png", "shot.png");
    await vi.waitFor(() => expect(chips()).toBe(1));
    expect(posted).not.toContainEqual(expect.objectContaining({ type: "attachPath" }));

    // …and a location is ONE line: a second one is content that leaked into the name.
    dropWith("/tmp/a\nb.png", "second.png");
    await vi.waitFor(() => expect(chips()).toBe(2));
    expect(posted).not.toContainEqual(expect.objectContaining({ type: "attachPath" }));
  });

  it("knows the shapes a location comes in, drive letters and UNC roots included", async () => {
    await loadView();
    const dropWith = (path: string): void => {
      const file = new File([new Uint8Array([1])], "shot.png", { type: "image/png" });
      Object.defineProperty(file, "path", { value: path });
      const ev = new Event("drop", { cancelable: true }) as unknown as DragEvent & { dataTransfer: unknown };
      (ev as unknown as { dataTransfer: unknown }).dataTransfer = { files: [file], items: [], getData: () => "" };
      posted.length = 0;
      document.body.dispatchEvent(ev);
    };
    const asked = async (path: string): Promise<void> => {
      dropWith(path);
      // The RAW string is what goes to the host (it owns the trimming, see `toLocalPath`): here only
      // the DECISION reads it trimmed.
      await vi.waitFor(() => expect(posted).toContainEqual({ type: "attachPath", path }));
    };

    // A Windows path is a location to the reader even on a host that cannot open it: the HOST decides
    // what it can read, and it can say "missing" far better than a chip made of the wrong bytes.
    await asked("C:\\dev\\app\\shot.png");
    await asked("\\\\server\\share\\shot.png");
    // A location copied out of a terminal arrives with a blank still on the front: trimming it is
    // what makes it a location, and the padding must not drop the whole shape.
    await asked("  /Users/me/Pictures/shot.png");
  });

  it("highlights the panel while a drag is over it, until the LAST one leaves", async () => {
    await loadView();
    const drag = (type: string): void => {
      document.body.dispatchEvent(new Event(type, { bubbles: true, cancelable: true }));
    };
    const over = (): boolean => document.body.classList.contains("drag-over");

    // A drag enters the panel once per ELEMENT it crosses, so the counter is not an optimisation:
    // dropping the highlight on the first `dragleave` makes it flicker off while the file is still
    // over the panel, and the drop zone stops looking like one.
    drag("dragenter");
    expect(over()).toBe(true);
    drag("dragenter");
    drag("dragleave");
    expect(over()).toBe(true);
    drag("dragleave");
    expect(over()).toBe(false);

    // A DROP ends the gesture at once, however deep the nesting had gone — and it is taken from
    // the browser (`preventDefault`), otherwise the panel navigates to the file.
    drag("dragenter");
    drag("dragenter");
    const drop = new Event("drop", { cancelable: true }) as unknown as DragEvent & { dataTransfer: unknown };
    (drop as unknown as { dataTransfer: unknown }).dataTransfer = { files: [], items: [], getData: () => "" };
    document.body.dispatchEvent(drop);
    expect(drop.defaultPrevented).toBe(true);
    expect(over()).toBe(false);

    // The listener sits on the way DOWN, not on the way up: an element inside the panel that stops
    // the event (the modal backdrop does) would otherwise take the highlight with it, leaving a
    // drop zone that never lights up.
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    const swallow = (e: Event): void => e.stopPropagation();
    input.addEventListener("dragenter", swallow);
    input.addEventListener("dragleave", swallow);
    input.dispatchEvent(new Event("dragenter", { bubbles: true, cancelable: true }));
    expect(over()).toBe(true);
    // …and the same for the way OUT: a swallow that the panel never heard would leave the counter
    // one too high, and the highlight would stay on after the drag has gone.
    drag("dragenter");
    input.dispatchEvent(new Event("dragleave", { bubbles: true, cancelable: true }));
    input.removeEventListener("dragenter", swallow);
    input.removeEventListener("dragleave", swallow);
    expect(over()).toBe(true);
    drag("dragleave");
    expect(over()).toBe(false);
  });

  it("attaches a path dropped as text/uri-list", async () => {
    await loadView();
    const ev = new Event("drop", { cancelable: true }) as unknown as DragEvent & { dataTransfer: unknown };
    (ev as unknown as { dataTransfer: unknown }).dataTransfer = {
      files: [],
      getData: (t: string) => (t === "text/uri-list" ? "file:///Users/x/report.pdf" : ""),
    };
    posted.length = 0;
    document.body.dispatchEvent(ev);
    expect(posted).toContainEqual({ type: "attachPath", path: "file:///Users/x/report.pdf" });
  });

  it("reports an empty drop under the composer, never as a bubble in the transcript", async () => {
    await loadView();
    const notice = document.getElementById("attach-notice") as HTMLDivElement;
    const bubbles = () => document.querySelectorAll("#messages .msg").length;
    const before = bubbles();

    const ev = new Event("drop", { cancelable: true }) as unknown as DragEvent & { dataTransfer: unknown };
    (ev as unknown as { dataTransfer: unknown }).dataTransfer = {
      files: [],
      items: [],
      types: [],
      getData: () => "",
    };
    document.body.dispatchEvent(ev);

    await vi.waitFor(() => expect(notice.classList.contains("hidden")).toBe(false));
    expect(notice.textContent).toContain("Nothing to attach");
    // RED before the fix: the failure was an `assistant` bubble, so a warning about a GESTURE sat
    // between the blocks of a live answer, in the model's clothes, and a rebuild erased it.
    expect(bubbles()).toBe(before);
    expect(document.querySelector("#messages .msg.assistant")).toBeNull();

    // A drop that DOES carry something clears it: the notice belongs to the gesture, not to the panel.
    const ok = new Event("drop", { cancelable: true }) as unknown as DragEvent & { dataTransfer: unknown };
    (ok as unknown as { dataTransfer: unknown }).dataTransfer = {
      files: [],
      items: [],
      types: ["text/uri-list"],
      getData: (t: string) => (t === "text/uri-list" ? "file:///Users/x/report.pdf" : ""),
    };
    document.body.dispatchEvent(ok);
    await vi.waitFor(() => expect(notice.classList.contains("hidden")).toBe(true));
  });

  it("keeps the refusal of a file it would not take, and says which one", async () => {
    await loadView();
    const notice = document.getElementById("attach-notice") as HTMLDivElement;
    const big = new File([new Uint8Array([1])], "huge.png", { type: "image/png" });
    Object.defineProperty(big, "size", { value: 20 * 1024 * 1024 });

    const ev = new Event("drop", { cancelable: true }) as unknown as DragEvent & { dataTransfer: unknown };
    (ev as unknown as { dataTransfer: unknown }).dataTransfer = {
      files: [big],
      items: [],
      types: [],
      getData: () => "",
    };
    document.body.dispatchEvent(ev);

    // RED before the fix: `attached` was set for a gesture that attached NOTHING, so the verdict at
    // the end of handleDrop cleared the very line that named the file — a 20 MB drop said nothing.
    await vi.waitFor(() => expect(notice.classList.contains("hidden")).toBe(false));
    expect(notice.textContent).toContain("too large");
    expect(document.querySelectorAll(".attach-chip").length).toBe(0);
  });

  it("keeps the refusal even when another file of the same drop made it", async () => {
    await loadView();
    const notice = document.getElementById("attach-notice") as HTMLDivElement;
    const big = new File([new Uint8Array([1])], "huge.png", { type: "image/png" });
    Object.defineProperty(big, "size", { value: 20 * 1024 * 1024 });
    const ok = new File([new Uint8Array([1, 2, 3])], "small.png", { type: "image/png" });

    const ev = new Event("drop", { cancelable: true }) as unknown as DragEvent & { dataTransfer: unknown };
    (ev as unknown as { dataTransfer: unknown }).dataTransfer = {
      files: [big, ok],
      items: [],
      types: [],
      getData: () => "",
    };
    document.body.dispatchEvent(ev);

    await vi.waitFor(() => expect(document.querySelector(".attach-chip")).toBeTruthy());
    // The chip is the success; the line about the OTHER file is still the reader's business.
    expect(notice.classList.contains("hidden")).toBe(false);
    expect(notice.textContent).toContain("too large");
  });

  it("a new attempt through + retires the old verdict", async () => {
    await loadView();
    const notice = document.getElementById("attach-notice") as HTMLDivElement;
    const ev = new Event("drop", { cancelable: true }) as unknown as DragEvent & { dataTransfer: unknown };
    (ev as unknown as { dataTransfer: unknown }).dataTransfer = { files: [], items: [], types: [], getData: () => "" };
    document.body.dispatchEvent(ev);
    await vi.waitFor(() => expect(notice.classList.contains("hidden")).toBe(false));

    (document.getElementById("attach-btn") as HTMLButtonElement).click();
    expect(notice.classList.contains("hidden")).toBe(true);
  });

  it("the notice is not permanent: it expires on its own", async () => {
    await loadView();
    const notice = document.getElementById("attach-notice") as HTMLDivElement;
    // No `await` sits on this path (an empty drop attaches nothing), so the line is up before the
    // dispatch returns and the fake clock can drive the expiry exactly.
    vi.useFakeTimers();
    try {
      const ev = new Event("drop", { cancelable: true }) as unknown as DragEvent & { dataTransfer: unknown };
      (ev as unknown as { dataTransfer: unknown }).dataTransfer = {
        files: [],
        items: [],
        types: [],
        getData: () => "",
      };
      document.body.dispatchEvent(ev);
      expect(notice.classList.contains("hidden")).toBe(false);

      vi.advanceTimersByTime(7999);
      expect(notice.classList.contains("hidden")).toBe(false);
      vi.advanceTimersByTime(1);
      expect(notice.classList.contains("hidden")).toBe(true);
      expect(notice.textContent).toBe("");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a folder the host refused lands in the prompt AS TEXT, where Harny can use it", async () => {
    await loadView();
    const notice = document.getElementById("attach-notice") as HTMLDivElement;
    const input = document.getElementById("user-input") as HTMLTextAreaElement;

    hostMessage({ type: "attachRefused", path: "/Users/me/proj/src", reason: "folder" });

    // The prose lives in the panel: the host ships a CODE, so a message about a gesture never
    // arrives in the transcript's voice. The SENTENCE names the basename — the whole path would be
    // noise in a one-line notice — but the PROMPT gets the whole path, which is the point: a folder
    // cannot be attached and can absolutely be inspected. RED before the fix: the path was thrown
    // away with "Nothing to attach”, the most useful thing a folder drag can carry.
    expect(notice.classList.contains("hidden")).toBe(false);
    expect(notice.textContent).toContain("“src” is a folder");
    expect(notice.textContent).not.toContain("/Users/me/proj");
    expect(input.value).toBe("/Users/me/proj/src");
    expect(document.querySelectorAll(".attach-chip").length).toBe(0);
  });

  it("names the THING a refusal is about, never its location", async () => {
    await loadView();
    const notice = document.getElementById("attach-notice") as HTMLDivElement;

    // The path that moved is a location, and a one-line notice is about the FILE. `attachName` is
    // the split on both separators, with the empty segments dropped — so a path that ENDS on a
    // separator names the segment above it, not nothing at all.
    hostMessage({ type: "attachRefused", path: "C:\\Users\\me\\report.pdf", reason: "missing" });
    expect(notice.textContent).toContain("“report.pdf” is not there any more");
    expect(notice.textContent).not.toContain("Users");

    hostMessage({ type: "attachRefused", path: "/Users/me/target/", reason: "missing" });
    expect(notice.textContent).toContain("“target”");
  });

  it("an empty `attachments` (a cancelled picker) still says NOTHING", async () => {
    await loadView();
    const notice = document.getElementById("attach-notice") as HTMLDivElement;
    hostMessage({
      type: "attachments",
      files: [{ name: "notes.txt", path: "/tmp/notes.txt", size: 2, isImage: false }],
    });
    expect(document.querySelectorAll(".attach-chip").length).toBe(1);

    hostMessage({ type: "attachments", files: [] });

    // The invariant the refusal message had to move AWAY from: a cancel cannot clear a selection,
    // and it cannot accuse the reader of anything either.
    expect(notice.classList.contains("hidden")).toBe(true);
    expect(document.querySelectorAll(".attach-chip").length).toBe(1);
  });

  it("opens a full-size lightbox when a thumbnail is clicked", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    const file = new File([new Uint8Array([1, 2, 3, 4])], "shot.png", { type: "image/png" });
    const ev = new Event("paste", { cancelable: true }) as unknown as ClipboardEvent & { clipboardData: unknown };
    (ev as unknown as { clipboardData: unknown }).clipboardData = {
      items: [{ kind: "file", type: "image/png", getAsFile: () => file }],
    };
    input.dispatchEvent(ev);
    await vi.waitFor(() => expect(document.querySelector(".attach-thumb")).toBeTruthy());

    (document.querySelector(".attach-thumb") as HTMLImageElement).click();
    const lightbox = document.querySelector(".img-lightbox") as HTMLElement;
    expect(lightbox).toBeTruthy();
    expect(lightbox.classList.contains("hidden")).toBe(false);
    expect((lightbox.querySelector("img") as HTMLImageElement).src).toContain("data:image/png");

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(lightbox.classList.contains("hidden")).toBe(true);
  });

  it("Esc stops the run while working (the textarea is disabled)", async () => {
    await loadView();
    hostMessage({ type: "status", active: true, workingIds: [] });
    posted.length = 0;
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(posted).toContainEqual({ type: "abort" });
  });

  it("Esc does NOT abort when idle, nor when an overlay is open", async () => {
    await loadView();
    // Idle: the Stop button is disabled → Esc is inert.
    posted.length = 0;
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(posted).not.toContainEqual({ type: "abort" });

    // Working (Stop enabled) BUT an alert modal is open: Esc closes the modal,
    // it must not abort the run.
    hostMessage({ type: "status", active: true, workingIds: [] });
    hostMessage({ type: "modal", modalId: 7, kind: "alert", alertKind: "info", title: "t", message: "m" });
    posted.length = 0;
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(posted).not.toContainEqual({ type: "abort" });
  });

  it("Esc in the PROMPT does not abort while an overlay is open (textarea handler)", async () => {
    await loadView();
    hostMessage({ type: "status", active: true, workingIds: [] });
    hostMessage({ type: "modal", modalId: 9, kind: "alert", alertKind: "info", title: "t", message: "m" });
    posted.length = 0;
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    // The textarea's own Escape handler must defer to the overlay.
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(posted).not.toContainEqual({ type: "abort" });
    // The LIFO dispatcher closed the alert (response posted with its id).
    expect(
      posted.some(
        (m) => (m as { type?: string; id?: number }).type === "modalResponse" && (m as { id?: number }).id === 9,
      ),
    ).toBe(true);
  });

  it("attaches a pasted absolute path via the host", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    const ev = new Event("paste", { cancelable: true }) as unknown as ClipboardEvent & { clipboardData: unknown };
    (ev as unknown as { clipboardData: unknown }).clipboardData = {
      items: [],
      getData: (t: string) => (t === "text/plain" ? "/Users/x/report.pdf" : ""),
    };
    input.dispatchEvent(ev);
    // `gesture: "text"` rides along: the paste is SWALLOWED to make the attempt, so the host must
    // be able to tell the panel how to give it back if it refuses (see the next test).
    expect(posted).toContainEqual({ type: "attachPath", path: "/Users/x/report.pdf", gesture: "text" });
  });

  it("a pasted URL stays TEXT: it is a reference to read, not a file on disk", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    const paste = (text: string): Event => {
      const ev = new Event("paste", { cancelable: true }) as unknown as ClipboardEvent & { clipboardData: unknown };
      (ev as unknown as { clipboardData: unknown }).clipboardData = {
        items: [],
        getData: (t: string) => (t === "text/plain" ? text : ""),
      };
      input.dispatchEvent(ev);
      return ev;
    };

    // A URL is path-SHAPED and it is not a path: `WebFetch` reads it, and the prompt is where Harny
    // can see it. Taking the paste (and `preventDefault`ing it) to try a stat on `https:` was the
    // same mistake as `/qualcosa`, one scheme over.
    expect(paste("https://example.com/api/orders").defaultPrevented).toBe(false);
    expect(posted).not.toContainEqual(expect.objectContaining({ type: "attachPath" }));

    // A multi-line paste is a SNIPPET, whatever its first line looks like.
    expect(paste("src/a.ts\nsrc/b.ts").defaultPrevented).toBe(false);
    expect(posted).not.toContainEqual(expect.objectContaining({ type: "attachPath" }));
  });

  it("tries a HOME path and a workspace-relative one, which the old rule never saw", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    const paste = (text: string): void => {
      const ev = new Event("paste", { cancelable: true }) as unknown as ClipboardEvent & { clipboardData: unknown };
      (ev as unknown as { clipboardData: unknown }).clipboardData = {
        items: [],
        getData: (t: string) => (t === "text/plain" ? text : ""),
      };
      input.dispatchEvent(ev);
    };

    // Both are places a reader writes, and both were refused even a LOOK before: `looksLikePath`
    // wanted a leading `/`. The host expands the tilde and resolves the relative one against the
    // workspace (`resolvePastedPath`), so the attempt is what makes them meaningful.
    paste("~/proj/notes.md");
    expect(posted).toContainEqual({ type: "attachPath", path: "~/proj/notes.md", gesture: "text" });
    paste("src/chat/webview/view.ts");
    expect(posted).toContainEqual({ type: "attachPath", path: "src/chat/webview/view.ts", gesture: "text" });

    // Prose with a slash in it is prose: a space is the fence.
    paste("either/or both");
    expect(posted).not.toContainEqual(expect.objectContaining({ path: "either/or both" }));
  });

  it("decides what a paste NAMES from the shape of the text, in one table", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    const paste = (text: string): Event => {
      posted.length = 0;
      const ev = new Event("paste", { cancelable: true }) as unknown as ClipboardEvent & { clipboardData: unknown };
      (ev as unknown as { clipboardData: unknown }).clipboardData = {
        items: [],
        getData: (t: string) => (t === "text/plain" ? text : ""),
      };
      input.dispatchEvent(ev);
      return ev;
    };
    /** An attempt is visible in two places, and both must agree: the paste is SWALLOWED (the panel
     *  had to take the text to ask), and the host is asked about exactly that path. */
    const attempted = (text: string): string | undefined => {
      expect(paste(text).defaultPrevented).toBe(true);
      const sent = posted.find((m) => (m as { type?: string }).type === "attachPath") as { path?: string } | undefined;
      expect(sent).toBeDefined();
      return sent?.path;
    };
    const leftAlone = (text: string): void => {
      expect(paste(text).defaultPrevented).toBe(false);
      expect(posted).not.toContainEqual(expect.objectContaining({ type: "attachPath" }));
    };

    // Every shape that names a location, with the spaces a real path may hold, and the trim that
    // makes a paste with stray whitespace the same paste.
    expect(attempted("  /Users/x/report.pdf  ")).toBe("/Users/x/report.pdf");
    expect(attempted("/Users/a b/report.pdf")).toBe("/Users/a b/report.pdf");
    expect(attempted("~/proj/my notes.md")).toBe("~/proj/my notes.md");
    expect(attempted("C:/Users/x/report.pdf")).toBe("C:/Users/x/report.pdf");
    expect(attempted("c:\\Users\\x\\report.pdf")).toBe("c:\\Users\\x\\report.pdf");
    expect(attempted("\\\\server\\share\\f.txt")).toBe("\\\\server\\share\\f.txt");
    expect(attempted("file:///Users/x/a.txt")).toBe("file:///Users/x/a.txt");
    // …a scheme is case-insensitive, and it is a URI either way.
    expect(attempted("FILE:///Users/x/a.txt")).toBe("FILE:///Users/x/a.txt");
    expect(attempted("./src")).toBe("./src");
    expect(attempted("../lib")).toBe("../lib");
    expect(attempted("src/a/")).toBe("src/a/");

    // The shapes that are NOT a location: a scheme that is not a drive letter, a snippet, a bare
    // word, prose, a root or a dot that names no file at all.
    leftAlone("");
    leftAlone("   ");
    leftAlone("https://example.com/api/orders");
    leftAlone("mailto:someone@example.com");
    leftAlone("vscode-remote://ssh-remote+host/Users/x");
    leftAlone("src/a.ts\nsrc/b.ts");
    leftAlone("src/a.ts\r\nsrc/b.ts");
    leftAlone("src/a.ts\rsrc/b.ts");
    leftAlone("just-text");
    leftAlone("either/or both");
    leftAlone("/");
    leftAlone("~");
    leftAlone(".");
    leftAlone("..");

    // The length fence: a 4096-character path is still a path, one more character is a document.
    expect(attempted(`/${"a".repeat(4095)}`)).toBe(`/${"a".repeat(4095)}`);
    leftAlone(`/${"a".repeat(4096)}`);
  });

  it("drops a Makefile WITH its content: the name is not what decides text", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    const file = new File(["all:\n\techo hi\n"], "Makefile", { type: "" });
    const ev = new Event("paste", { cancelable: true }) as unknown as ClipboardEvent & { clipboardData: unknown };
    (ev as unknown as { clipboardData: unknown }).clipboardData = {
      items: [{ kind: "file", type: "", getAsFile: () => file }],
    };
    input.dispatchEvent(ev);
    const chips = document.getElementById("attachment-chips") as HTMLDivElement;
    await vi.waitFor(() => expect(chips.querySelectorAll(".attach-chip").length).toBe(1));

    input.value = "what does this do?";
    posted.length = 0;
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    const sendMsg = posted.find((m) => (m as { type?: string }).type === "send") as Record<string, unknown>;
    const atts = sendMsg.attachments as Array<Record<string, unknown>>;
    // RED before the fix: `Makefile` has no extension, `isTextLikeFile` said no, and the chip carried
    // NO content — a file the reader can see, handed over and turned into "content not available" one
    // turn later. The first bytes decide now.
    expect(String(atts[0].content)).toContain("echo hi");
  });

  it("does NOT inline a binary file with an unhelpful name", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    const file = new File([new Uint8Array([1, 0, 2, 0, 3])], "blob", { type: "" });
    const ev = new Event("paste", { cancelable: true }) as unknown as ClipboardEvent & { clipboardData: unknown };
    (ev as unknown as { clipboardData: unknown }).clipboardData = {
      items: [{ kind: "file", type: "", getAsFile: () => file }],
    };
    input.dispatchEvent(ev);
    const chips = document.getElementById("attachment-chips") as HTMLDivElement;
    await vi.waitFor(() => expect(chips.querySelectorAll(".attach-chip").length).toBe(1));

    input.value = "it is a chip";
    posted.length = 0;
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    const sendMsg = posted.find((m) => (m as { type?: string }).type === "send") as Record<string, unknown>;
    const atts = sendMsg.attachments as Array<Record<string, unknown>>;
    // A NUL byte is the fence: the same one the host uses in `isBinaryText`. Sniffing must not turn
    // a binary into megabytes of mojibake in the prompt.
    expect(atts[0].content).toBeUndefined();
  });

  it("attaches a HUGE log by its head instead of refusing it", async () => {
    await loadView();
    const notice = document.getElementById("attach-notice") as HTMLDivElement;
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    const file = new File(["the first line\n"], "app.log", { type: "text/plain" });
    Object.defineProperty(file, "size", { value: 40 * 1024 * 1024 });
    const ev = new Event("paste", { cancelable: true }) as unknown as ClipboardEvent & { clipboardData: unknown };
    (ev as unknown as { clipboardData: unknown }).clipboardData = {
      items: [{ kind: "file", type: "text/plain", getAsFile: () => file }],
    };
    input.dispatchEvent(ev);
    const chips = document.getElementById("attachment-chips") as HTMLDivElement;
    await vi.waitFor(() => expect(chips.querySelectorAll(".attach-chip").length).toBe(1));
    expect(notice.classList.contains("hidden")).toBe(true);

    input.value = "what failed?";
    posted.length = 0;
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    const sendMsg = posted.find((m) => (m as { type?: string }).type === "send") as Record<string, unknown>;
    const atts = sendMsg.attachments as Array<Record<string, unknown>>;
    // A 40 MB log is a GOOD attachment: only its head ever reaches the prompt. RED before the fix:
    // one flat 15 MB cap refused it outright, while the host would have truncated it happily.
    expect(String(atts[0].content)).toContain("the first line");
    expect(String(atts[0].content)).toContain("Content truncated");
  });

  it("recognises every SHAPE of path a reader can paste — and nothing else", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    const paste = (text: string): void => {
      const ev = new Event("paste", { cancelable: true }) as unknown as ClipboardEvent & { clipboardData: unknown };
      (ev as unknown as { clipboardData: unknown }).clipboardData = {
        items: [],
        getData: (t: string) => (t === "text/plain" ? text : ""),
      };
      input.dispatchEvent(ev);
    };
    const tried = (): string[] =>
      posted
        .filter((m) => (m as { type?: string }).type === "attachPath")
        .map((m) => String((m as { path?: unknown }).path));

    // The shapes that ARE a place. The two with a space are deliberate: "/Users/me/My Project" is a
    // folder people have, and the old rule accepted it only by accident of the leading slash.
    for (const path of [
      "/Users/me/a b.txt",
      "~/proj",
      "C:\\dev\\app",
      "\\\\server\\share\\x",
      "file:///tmp/x.txt",
      "./src/main.ts",
      "../lib/util.ts",
    ]) {
      posted.length = 0;
      paste(path);
      expect(tried(), path).toEqual([path]);
    }

    // The shapes that are NOT, each for its own reason: nothing to open, a scheme that is a URL,
    // two lines, a sentence, a payload too long to be a path, and prose with a slash in it.
    for (const text of [
      "/",
      "~",
      ".",
      "..",
      "https://x.dev/a",
      "mailto:me@x.dev",
      "src/a.ts\nsrc/b.ts",
      "open src/a.ts and/or src/b.ts",
      `src/${"x".repeat(5000)}`,
    ]) {
      posted.length = 0;
      paste(text);
      expect(tried(), text.slice(0, 40)).toEqual([]);
    }
  });

  it("gives the text back at the CARET, replacing the selection, as if it had been typed", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;

    input.value = "see: [here]";
    input.setSelectionRange(5, 11);
    hostMessage({ type: "attachRefused", path: "/qualcosa", reason: "missing", text: "", gesture: "text" });
    expect(input.value, "an EMPTY payload is not a paste: nothing to restore").toBe("see: [here]");

    input.setSelectionRange(5, 11);
    hostMessage({ type: "attachRefused", path: "/qualcosa", reason: "folder", text: "/qualcosa", gesture: "text" });
    // `setRangeText`: the text lands where the caret was, over the selection, and the undo stack
    // survives — a paste the panel swallowed must be indistinguishable from one it did not.
    expect(input.value).toBe("see: /qualcosa");
    expect(document.getElementById("attach-notice")?.textContent ?? "").toContain("“qualcosa” is a folder");
  });

  it("names the file when a DRAGGED path is gone or unreadable, and gives nothing back", async () => {
    await loadView();
    const notice = document.getElementById("attach-notice") as HTMLDivElement;
    const input = document.getElementById("user-input") as HTMLTextAreaElement;

    // A drag swallowed nothing, so there is no text to return — what it earns is the NAME of the
    // thing it pointed at, which is the one piece of information the reader does not already have.
    hostMessage({ type: "attachRefused", path: "/Users/me/proj/gone.txt", reason: "missing" });
    expect(notice.textContent).toContain("“gone.txt” is not there any more");
    expect(input.value).toBe("");

    hostMessage({ type: "attachRefused", path: "/Users/me/proj/locked.bin", reason: "unreadable" });
    expect(notice.textContent).toContain("“locked.bin” could not be read");
  });

  it("takes an image of exactly the cap and refuses the next byte", async () => {
    await loadView();
    const notice = document.getElementById("attach-notice") as HTMLDivElement;
    const chips = document.getElementById("attachment-chips") as HTMLDivElement;
    const pasteImage = (size: number): void => {
      const file = new File([new Uint8Array([1, 2, 3])], "shot.png", { type: "image/png" });
      Object.defineProperty(file, "size", { value: size });
      const ev = new Event("paste", { cancelable: true }) as unknown as ClipboardEvent & { clipboardData: unknown };
      (ev as unknown as { clipboardData: unknown }).clipboardData = {
        items: [{ kind: "file", type: "image/png", getAsFile: () => file }],
      };
      (document.getElementById("user-input") as HTMLTextAreaElement).dispatchEvent(ev);
    };

    pasteImage(15 * 1024 * 1024);
    await vi.waitFor(() => expect(chips.querySelectorAll(".attach-chip").length).toBe(1));
    expect(notice.classList.contains("hidden")).toBe(true);

    pasteImage(15 * 1024 * 1024 + 1);
    // The limit is a LIMIT, not an approximation: 15 MB travels, 15 MB + 1 byte does not.
    expect(chips.querySelectorAll(".attach-chip").length).toBe(1);
    expect(notice.textContent).toContain("too large");
  });

  it("reads the head of a text file and SAYS it was cut; a short one travels whole", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    const chips = document.getElementById("attachment-chips") as HTMLDivElement;
    const contentOf = async (file: File): Promise<string> => {
      const ev = new Event("paste", { cancelable: true }) as unknown as ClipboardEvent & { clipboardData: unknown };
      (ev as unknown as { clipboardData: unknown }).clipboardData = {
        items: [{ kind: "file", type: file.type, getAsFile: () => file }],
      };
      input.dispatchEvent(ev);
      await vi.waitFor(() => expect(chips.querySelectorAll(".attach-chip").length).toBe(1));
      input.value = "read it";
      posted.length = 0;
      (document.getElementById("send-btn") as HTMLButtonElement).click();
      const sendMsg = posted.find((m) => (m as { type?: string }).type === "send") as Record<string, unknown>;
      const atts = sendMsg.attachments as Array<Record<string, unknown>>;
      return String(atts[0].content ?? "");
    };

    const short = await contentOf(new File(["short and sweet"], "a.txt", { type: "text/plain" }));
    expect(short).toBe("short and sweet");

    const long = await contentOf(new File(["a".repeat(30050)], "b.log", { type: "text/plain" }));
    // Cut exactly at the prompt's own limit (`MAX_ATTACHMENT_CHARS`), and never silently: a
    // truncation the reader was not told about is a lie about the file.
    expect(long).toContain("Content truncated: the first 30000 characters");
    expect(long.length).toBeGreaterThan(30000);
    expect(long.length).toBeLessThan(30100);
  });

  it("takes a declared non-text file at its word, and inlines a declared text one", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    const chips = document.getElementById("attachment-chips") as HTMLDivElement;
    const contentOf = async (file: File): Promise<unknown> => {
      const ev = new Event("paste", { cancelable: true }) as unknown as ClipboardEvent & { clipboardData: unknown };
      (ev as unknown as { clipboardData: unknown }).clipboardData = {
        items: [{ kind: "file", type: file.type, getAsFile: () => file }],
      };
      input.dispatchEvent(ev);
      await vi.waitFor(() => expect(chips.querySelectorAll(".attach-chip").length).toBe(1));
      input.value = "and this?";
      posted.length = 0;
      (document.getElementById("send-btn") as HTMLButtonElement).click();
      const sendMsg = posted.find((m) => (m as { type?: string }).type === "send") as Record<string, unknown>;
      return (sendMsg.attachments as Array<Record<string, unknown>>)[0].content;
    };

    // `application/pdf` is a binary answer we do not have to sniff twice…
    expect(await contentOf(new File(["%PDF-1.4"], "doc.pdf", { type: "application/pdf" }))).toBeUndefined();
    // …while a JSON payload declares itself text without being `text/*`.
    expect(await contentOf(new File(['{"a":1}'], "x.json", { type: "application/json" }))).toBe('{"a":1}');
  });

  it("trims, bounds and refuses what only LOOKS like a place", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    const paste = (text: string): Event => {
      const ev = new Event("paste", { cancelable: true }) as unknown as ClipboardEvent & { clipboardData: unknown };
      (ev as unknown as { clipboardData: unknown }).clipboardData = {
        items: [],
        getData: (t: string) => (t === "text/plain" ? text : ""),
      };
      input.dispatchEvent(ev);
      return ev;
    };
    const tried = (): string[] =>
      posted
        .filter((m) => (m as { type?: string }).type === "attachPath")
        .map((m) => String((m as { path?: unknown }).path));

    // The caret never sees the padding: a path copied out of a chat that wrapped it arrives with
    // spaces around it, and those are not part of a file name.
    expect(paste("  /tmp/a.txt  ").defaultPrevented).toBe(true);
    expect(tried()).toEqual(["/tmp/a.txt"]);

    // Swallowing a paste is what the whole gesture costs, so it must be PREVENTED when tried…
    posted.length = 0;
    expect(paste("/tmp/b.txt").defaultPrevented).toBe(true);
    // …and a whitespace-only payload is nothing at all.
    posted.length = 0;
    expect(paste("   ").defaultPrevented).toBe(false);
    expect(tried()).toEqual([]);

    // TWO paths on two lines: the first one is absolute, so only the newline guard keeps this a
    // snippet instead of an attachment.
    posted.length = 0;
    paste("/tmp/a.txt\n/tmp/b.txt");
    expect(tried()).toEqual([]);

    // 4096 characters is a path; 4097 is a payload pretending to be one.
    posted.length = 0;
    paste(`/${"a".repeat(4095)}`);
    expect(tried().length).toBe(1);
    posted.length = 0;
    paste(`/${"a".repeat(4096)}`);
    expect(tried()).toEqual([]);
  });

  it("an image travels as an IMAGE, under the name its gesture deserves", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    const notice = document.getElementById("attach-notice") as HTMLDivElement;
    const chips = document.getElementById("attachment-chips") as HTMLDivElement;
    const sendNow = (): Array<Record<string, unknown>> => {
      input.value = "what is this?";
      posted.length = 0;
      (document.getElementById("send-btn") as HTMLButtonElement).click();
      const sendMsg = posted.find((m) => (m as { type?: string }).type === "send") as Record<string, unknown>;
      return sendMsg.attachments as Array<Record<string, unknown>>;
    };

    const pasteImage = (size?: number): void => {
      const file = new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" });
      if (size !== undefined) Object.defineProperty(file, "size", { value: size });
      const ev = new Event("paste", { cancelable: true }) as unknown as ClipboardEvent & { clipboardData: unknown };
      (ev as unknown as { clipboardData: unknown }).clipboardData = {
        items: [{ kind: "file", type: "image/png", getAsFile: () => file }],
      };
      input.dispatchEvent(ev);
    };

    // A refusal leaves a line behind; the paste that SUCCEEDS is what retires it. If a good image
    // reported `false` on the way out, the old line would outlive the gesture it described.
    pasteImage(20 * 1024 * 1024);
    await vi.waitFor(() => expect(notice.textContent).toContain("too large"));
    pasteImage();
    await vi.waitFor(() => expect(notice.classList.contains("hidden")).toBe(true));
    await vi.waitFor(() => expect(chips.querySelectorAll(".attach-chip").length).toBe(1));

    // …and a second one is numbered instead of stacking two chips with the same label.
    pasteImage();
    await vi.waitFor(() => expect(chips.querySelectorAll(".attach-chip").length).toBe(2));
    expect(chips.textContent).toContain("Image from clipboard 2");

    const first = sendNow()[0];
    // A clipboard image has no file name worth showing, so the chip NAMES the gesture — and the
    // payload stays an image (`isImage` + a data URI), not text that happens to look like one.
    expect(first.name).toBe("Image from clipboard");
    expect(first.isImage).toBe(true);
    expect(String(first.dataUri)).toMatch(/^data:image\/png/);
    await vi.waitFor(() => expect(chips.querySelectorAll(".attach-chip").length).toBe(0));

    // A DROP keeps the real name: it came with one.
    const dropped = new File([new Uint8Array([137, 80, 78, 71])], "diagram.png", { type: "image/png" });
    const ev = new Event("drop", { cancelable: true }) as unknown as DragEvent & { dataTransfer: unknown };
    (ev as unknown as { dataTransfer: unknown }).dataTransfer = {
      files: [dropped],
      items: [dropped],
      types: ["Files"],
      getData: () => "",
    };
    document.body.dispatchEvent(ev);
    await vi.waitFor(() => expect(chips.querySelectorAll(".attach-chip").length).toBe(1));
    expect(chips.textContent).toContain("diagram.png");

    // …and a dropped image that arrives with NO name gets one from its type, never an empty chip.
    input.value = "";
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    await vi.waitFor(() => expect(chips.querySelectorAll(".attach-chip").length).toBe(0));
    const nameless = new File([new Uint8Array([137, 80, 78, 71])], "", { type: "image/png" });
    const ev2 = new Event("drop", { cancelable: true }) as unknown as DragEvent & { dataTransfer: unknown };
    (ev2 as unknown as { dataTransfer: unknown }).dataTransfer = {
      files: [nameless],
      items: [nameless],
      types: ["Files"],
      getData: () => "",
    };
    document.body.dispatchEvent(ev2);
    await vi.waitFor(() => expect(chips.querySelectorAll(".attach-chip").length).toBe(1));
    expect(chips.textContent).toContain("image.png");
  });

  it("a file the webview cannot READ is a refusal, not silence", async () => {
    await loadView();
    const notice = document.getElementById("attach-notice") as HTMLDivElement;
    const chips = document.getElementById("attachment-chips") as HTMLDivElement;
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    const paste = (file: File): void => {
      const ev = new Event("paste", { cancelable: true }) as unknown as ClipboardEvent & { clipboardData: unknown };
      (ev as unknown as { clipboardData: unknown }).clipboardData = {
        items: [{ kind: "file", type: file.type, getAsFile: () => file }],
      };
      input.dispatchEvent(ev);
    };

    // Before this, a file that could not be decoded simply never produced a chip: the reader was
    // left to conclude that the paste had not happened.
    class FailingReader {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      result: unknown = null;
      error = new Error("cannot read");
      readAsDataURL(): void {
        queueMicrotask(() => this.onerror?.());
      }
      readAsText(): void {
        queueMicrotask(() => this.onerror?.());
      }
      readAsArrayBuffer(): void {
        queueMicrotask(() => this.onerror?.());
      }
    }
    const real = window.FileReader;
    (window as unknown as { FileReader: unknown }).FileReader = FailingReader;
    try {
      paste(new File([new Uint8Array([137, 80, 78, 71])], "broken.png", { type: "image/png" }));
      await vi.waitFor(() => expect(notice.textContent).toContain("could not be read"));
      // A clipboard image is named after the GESTURE, not after the file it came from.
      expect(notice.textContent).toContain("Image from clipboard");
      expect(chips.querySelectorAll(".attach-chip").length).toBe(0);

      // A DROP keeps the real name, and it is the name the notice must use: it is the only way the
      // reader knows WHICH of the things they dragged failed.
      const broken = new File([new Uint8Array([137, 80, 78, 71])], "broken.png", { type: "image/png" });
      const drop = new Event("drop", { cancelable: true }) as unknown as DragEvent & { dataTransfer: unknown };
      (drop as unknown as { dataTransfer: unknown }).dataTransfer = {
        files: [broken],
        items: [broken],
        types: ["Files"],
        getData: () => "",
      };
      document.body.dispatchEvent(drop);
      await vi.waitFor(() => expect(notice.textContent).toContain("broken.png"));
      expect(chips.querySelectorAll(".attach-chip").length).toBe(0);

      // A file we meant to SNIFF and could not read is a plain attachment without inlined content,
      // not a refusal: the bytes are still the host's to read.
      notice.textContent = "";
      paste(new File(["abc"], "mystery"));
      await vi.waitFor(() => expect(chips.querySelectorAll(".attach-chip").length).toBe(1));
      input.value = "what is it?";
      posted.length = 0;
      (document.getElementById("send-btn") as HTMLButtonElement).click();
      const sendMsg = posted.find((m) => (m as { type?: string }).type === "send") as Record<string, unknown>;
      expect((sendMsg.attachments as Array<Record<string, unknown>>)[0].content).toBeUndefined();
    } finally {
      (window as unknown as { FileReader: unknown }).FileReader = real;
    }
  });

  it("refuses a BINARY over the cap, and inlines nothing it cannot call text", async () => {
    await loadView();
    const notice = document.getElementById("attach-notice") as HTMLDivElement;
    const chips = document.getElementById("attachment-chips") as HTMLDivElement;
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    const sendNow = (): Array<Record<string, unknown>> => {
      input.value = "read it";
      posted.length = 0;
      (document.getElementById("send-btn") as HTMLButtonElement).click();
      const sendMsg = posted.find((m) => (m as { type?: string }).type === "send") as Record<string, unknown>;
      return sendMsg.attachments as Array<Record<string, unknown>>;
    };
    /** Paste ONE file, wait for its chip, then send it: the payload is the whole story. */
    const pasteOnce = async (file: File): Promise<Record<string, unknown>> => {
      const before = chips.querySelectorAll(".attach-chip").length;
      const ev = new Event("paste", { cancelable: true }) as unknown as ClipboardEvent & { clipboardData: unknown };
      (ev as unknown as { clipboardData: unknown }).clipboardData = {
        items: [{ kind: "file", type: file.type, getAsFile: () => file }],
      };
      input.dispatchEvent(ev);
      await vi.waitFor(() => expect(chips.querySelectorAll(".attach-chip").length).toBe(before + 1));
      return sendNow()[0];
    };
    const sizedPdf = (name: string, size: number): File => {
      const file = new File(["%PDF-1.4"], name, { type: "application/pdf" });
      Object.defineProperty(file, "size", { value: size });
      return file;
    };

    // A binary has to travel WHOLE, so the hard cap still applies — the text rule must not leak
    // into it just because the reader dropped it.
    const ev = new Event("paste", { cancelable: true }) as unknown as ClipboardEvent & { clipboardData: unknown };
    (ev as unknown as { clipboardData: unknown }).clipboardData = {
      items: [{ kind: "file", type: "application/pdf", getAsFile: () => sizedPdf("huge.pdf", 20 * 1024 * 1024) }],
    };
    input.dispatchEvent(ev);
    await vi.waitFor(() => expect(notice.textContent).toContain("too large"));
    expect(chips.querySelectorAll(".attach-chip").length).toBe(0);
    posted.length = 0;

    // The cap is a LIMIT: a binary of exactly 15 MB still travels, and travels as a FILE.
    const exact = await pasteOnce(sizedPdf("exact.pdf", 15 * 1024 * 1024));
    expect(exact.name).toBe("exact.pdf");
    expect(exact.isImage).toBe(false);
    expect(exact.content).toBeUndefined();

    // A file with no name at all still needs a label: the chip cannot be blank.
    expect((await pasteOnce(new File(["anon"], "", { type: "text/plain" }))).content).toBe("anon");
    expect((await pasteOnce(new File(["named"], "notes.txt", { type: "text/plain" }))).name).toBe("notes.txt");

    // An EMPTY file is not text: there is nothing to inline.
    expect((await pasteOnce(new File([], "empty"))).content).toBeUndefined();

    // The NAME wins where it is a text extension, even with a NUL byte inside: a `.ts` is text
    // because the reader said so, and `attachedFiles` must not second-guess it.
    expect((await pasteOnce(new File(["a\u0000b"], "weird.ts", { type: "" }))).content).toBe("a\u0000b");

    // A declared `application/*` that is not the json/xml family is a binary answer, and a
    // LOOKALIKE of one (“application/jsonx”) does not get in on the prefix.
    expect((await pasteOnce(new File(["abc"], "x", { type: "application/xtext/" }))).content).toBeUndefined();
    expect((await pasteOnce(new File(["abc"], "y", { type: "application/jsonx" }))).content).toBeUndefined();
  });

  it("sniffs only the HEAD of the bytes: a NUL deeper in the file is not a reason to refuse", async () => {
    await loadView();
    const chips = document.getElementById("attachment-chips") as HTMLDivElement;
    const input = document.getElementById("user-input") as HTMLTextAreaElement;

    // No extension and no mime: the bytes have to answer. They answer about the first 512 of them,
    // because that is what a person means by “is this file text” — reading gigabytes to find one
    // stray byte the prompt would never show is the cost this decision must not pay.
    const file = new File([`${"a".repeat(600)}\u0000tail`], "notes");
    const ev = new Event("paste", { cancelable: true }) as unknown as ClipboardEvent & { clipboardData: unknown };
    (ev as unknown as { clipboardData: unknown }).clipboardData = {
      items: [{ kind: "file", type: "", getAsFile: () => file }],
    };
    input.dispatchEvent(ev);
    await vi.waitFor(() => expect(chips.querySelectorAll(".attach-chip").length).toBe(1));

    input.value = "and?";
    posted.length = 0;
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    const sendMsg = posted.find((m) => (m as { type?: string }).type === "send") as Record<string, unknown>;
    const atts = sendMsg.attachments as Array<Record<string, unknown>>;
    expect(String(atts[0].content)).toContain("aaaa");
    expect(atts[0].isImage).toBe(false);
  });

  it("cuts at exactly 30 000 characters and says nothing it did not have to", async () => {
    await loadView();
    const chips = document.getElementById("attachment-chips") as HTMLDivElement;
    const input = document.getElementById("user-input") as HTMLTextAreaElement;

    const file = new File(["a".repeat(30000)], "exact.log", { type: "text/plain" });
    const ev = new Event("paste", { cancelable: true }) as unknown as ClipboardEvent & { clipboardData: unknown };
    (ev as unknown as { clipboardData: unknown }).clipboardData = {
      items: [{ kind: "file", type: "text/plain", getAsFile: () => file }],
    };
    input.dispatchEvent(ev);
    await vi.waitFor(() => expect(chips.querySelectorAll(".attach-chip").length).toBe(1));

    input.value = "all of it";
    posted.length = 0;
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    const sendMsg = posted.find((m) => (m as { type?: string }).type === "send") as Record<string, unknown>;
    const atts = sendMsg.attachments as Array<Record<string, unknown>>;
    // The limit is INCLUSIVE: a file that fits is not “truncated”, and saying it was would teach the
    // reader to distrust a marker that is otherwise always true.
    expect(String(atts[0].content).length).toBe(30000);
    expect(String(atts[0].content)).not.toContain("Content truncated");
  });

  it("a DROPPED path is tried as an attachment, and nothing is inserted behind its back", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;

    const ev = new Event("drop", { cancelable: true }) as unknown as DragEvent & { dataTransfer: unknown };
    (ev as unknown as { dataTransfer: unknown }).dataTransfer = {
      files: [],
      items: [],
      types: ["text/plain"],
      getData: (t: string) => (t === "text/plain" ? "src/chat/view.ts" : ""),
    };
    document.body.dispatchEvent(ev);

    // Text that NAMES a place is the same gesture as pasting it: tried ONCE, and only inserted if
    // the host says there is nothing there (see the refusal handler).
    await vi.waitFor(() =>
      expect(posted).toContainEqual({ type: "attachPath", path: "src/chat/view.ts", gesture: "text" }),
    );
    expect(posted.filter((m) => (m as { type?: string }).type === "attachPath").length).toBe(1);
    expect(input.value).toBe("");
  });

  it("puts the returned text back the way an `input` event would: sized, menu-aware, focused", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    const menu = document.getElementById("slash-menu") as HTMLDivElement;

    // A paste the panel swallowed must leave the composer in the state TYPING would have: this is
    // the difference between “the text came back” and “the text was dropped into an unattended box”.
    hostMessage({ type: "attachRefused", path: "/skill", reason: "missing", text: "/skill", gesture: "text" });
    expect(input.value).toBe("/skill");
    expect(document.activeElement).toBe(input);
    expect(input.style.height).not.toBe("");
    expect(menu.classList.contains("hidden")).toBe(false);
  });

  it("a refusal payload that is not text does not reach the prompt", async () => {
    await loadView();
    const notice = document.getElementById("attach-notice") as HTMLDivElement;
    const input = document.getElementById("user-input") as HTMLTextAreaElement;

    // The host sends `text` only for a TEXT gesture, and this is the panel's own fence: something
    // typed, or nothing. A number would become the string "42" in the reader's prompt.
    hostMessage({ type: "attachRefused", path: "/Users/me/proj/gone.txt", reason: "missing", text: 42 });
    expect(input.value).toBe("");
    expect(notice.textContent).toContain("“gone.txt” is not there any more");
  });

  it("a pasted path the host cannot attach comes back as TEXT, not as an accusation", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    const notice = document.getElementById("attach-notice") as HTMLDivElement;

    const ev = new Event("paste", { cancelable: true }) as unknown as ClipboardEvent & { clipboardData: unknown };
    (ev as unknown as { clipboardData: unknown }).clipboardData = {
      items: [],
      getData: (t: string) => (t === "text/plain" ? "/qualcosa" : ""),
    };
    input.dispatchEvent(ev);
    expect(posted).toContainEqual({ type: "attachPath", path: "/qualcosa", gesture: "text" });

    // The host answers "there is nothing there", and the text the reader pasted goes back in the
    // prompt — SILENTLY: they pasted text, they get text. RED before the fix: the paste vanished and
    // the line read “Nothing to attach: “qualcosa” is not there any more”, which is a strange thing
    // to say about a placeholder the reader meant to type.
    hostMessage({ type: "attachRefused", path: "/qualcosa", reason: "missing", text: "/qualcosa" });
    expect(input.value).toBe("/qualcosa");
    expect(notice.classList.contains("hidden")).toBe(true);
  });

  it("drops PLAIN TEXT into the prompt instead of swallowing it", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    const notice = document.getElementById("attach-notice") as HTMLDivElement;

    const ev = new Event("drop", { cancelable: true }) as unknown as DragEvent & { dataTransfer: unknown };
    (ev as unknown as { dataTransfer: unknown }).dataTransfer = {
      files: [],
      items: [],
      types: ["text/plain"],
      getData: (t: string) => (t === "text/plain" ? "line one\nline two" : ""),
    };
    document.body.dispatchEvent(ev);

    // A selection dragged out of the editor is a PASTE. The whole window takes the drop with
    // `preventDefault`, so before this the text vanished and “nothing to attach” blamed the reader
    // for text that never had anything to attach — and only its FIRST line was ever looked at.
    await vi.waitFor(() => expect(input.value).toBe("line one\nline two"));
    expect(posted).not.toContainEqual(expect.objectContaining({ type: "attachPath" }));
    expect(notice.classList.contains("hidden")).toBe(true);
  });

  it("a dropped snippet does what an `input` event would: the box grows, the slash menu is re-read", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    const menu = document.getElementById("slash-menu") as HTMLElement;
    // The menu is open on a "/" prompt…
    input.value = "/";
    input.dispatchEvent(new Event("input"));
    expect(menu.classList.contains("hidden")).toBe(false);

    // …and a SNIPPET lands in the box. `setRangeText` dispatches nothing, so the two `input`
    // listeners are run by hand: without them the menu keeps offering commands for a prompt that
    // is no longer one, and the box keeps the height of the line it had before the drop.
    input.style.height = "";
    const elsewhere = document.getElementById("attach-btn") as HTMLButtonElement;
    elsewhere.focus();
    const ev = new Event("drop", { cancelable: true }) as unknown as DragEvent & { dataTransfer: unknown };
    (ev as unknown as { dataTransfer: unknown }).dataTransfer = {
      files: [],
      items: [],
      getData: (t: string) => (t === "text/plain" ? "line one\nline two" : ""),
    };
    document.body.dispatchEvent(ev);
    await vi.waitFor(() => expect(input.value).toContain("line one"));
    expect(input.value).not.toBe("/");
    expect(menu.classList.contains("hidden")).toBe(true);
    expect(input.style.height).not.toBe("");
    // The caret follows the text: the reader dropped a snippet to keep writing after it.
    expect(document.activeElement).toBe(input);
  });

  it("a refusal that names no path does not touch the box, nor take the focus", async () => {
    await loadView();
    const notice = document.getElementById("attach-notice") as HTMLDivElement;
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    input.value = "half a thought";
    const elsewhere = document.getElementById("attach-btn") as HTMLButtonElement;
    elsewhere.focus();

    // A folder refusal carries the path as text, and a malformed one carries the empty string: an
    // "insert" of nothing is not a gesture, so it must not re-measure the box or pull the focus out
    // of whatever the reader was doing — and it must not eat the draft that is already there.
    hostMessage({ type: "attachRefused", reason: "folder" });

    expect(input.value).toBe("half a thought");
    expect(document.activeElement).toBe(elsewhere);
    expect(notice.classList.contains("hidden")).toBe(false);
  });

  it("survives a host message with no payload at all", async () => {
    await loadView();
    const errors: string[] = [];
    const onError = (e: ErrorEvent): void => {
      errors.push(e.message);
    };
    window.addEventListener("error", onError);
    try {
      hostMessage(undefined);
      hostMessage(null);
      hostMessage({});
    } finally {
      window.removeEventListener("error", onError);
    }
    // `msg` is not ours to trust: a null `data` reached `msg.type` and threw INSIDE the listener,
    // which VS Code logs as a webview error and the reader sees as a panel that stopped answering.
    expect(errors).toEqual([]);
  });

  it("ignores a plain-text paste (keeps default behaviour)", async () => {
    await loadView();
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    const ev = new Event("paste", { cancelable: true }) as unknown as ClipboardEvent & { clipboardData: unknown };
    (ev as unknown as { clipboardData: unknown }).clipboardData = {
      items: [{ kind: "string", type: "text/plain", getAsFile: () => null }],
    };
    input.dispatchEvent(ev);
    await new Promise((r) => setTimeout(r, 10));
    expect(document.querySelectorAll(".attach-chip").length).toBe(0);
  });

  it("keeps the attach button enabled while working (attachments on pending)", async () => {
    await loadView();
    const btn = document.getElementById("attach-btn") as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
    hostMessage({ type: "status", active: true });
    expect(btn.disabled).toBe(false);
    hostMessage({ type: "done" });
    expect(btn.disabled).toBe(false);
  });

  it("drops pending attachments when switching to another session", async () => {
    await loadView(); // activeId "a"
    hostMessage({ type: "attachments", files: [{ name: "a.txt", path: "/a", size: 1, isImage: false }] });
    const chips = document.getElementById("attachment-chips") as HTMLDivElement;
    expect(chips.classList.contains("hidden")).toBe(false);

    hostMessage({
      type: "switchView",
      activeId: "b",
      sessions: [],
      openIds: ["a", "b"],
      messages: [],
      config: {},
      workingIds: [],
    });
    expect(chips.classList.contains("hidden")).toBe(true);
  });

  it("keeps the prompt AND its attachments PER SESSION (switch away and back)", async () => {
    // What you typed/picked belongs to the session, not to the panel: switching tab
    // must not throw it away (it used to drop the chips and keep the text — the
    // worst of both).
    await loadView(); // activeId "a"
    const input = document.getElementById("user-input") as HTMLTextAreaElement;
    const chips = document.getElementById("attachment-chips") as HTMLDivElement;
    hostMessage({ type: "attachments", files: [{ name: "relazione.pdf", path: "/rel", size: 2048, isImage: false }] });
    input.value = "draft for A";

    // Away: A's composition is parked and the box is CLEAN for B.
    hostMessage({
      type: "switchView",
      activeId: "b",
      sessions: [],
      openIds: ["a", "b"],
      messages: [],
      config: {},
      workingIds: [],
    });
    expect(input.value).toBe("");
    expect(chips.classList.contains("hidden")).toBe(true);

    // Back: the text AND the chip are there again.
    hostMessage({
      type: "switchView",
      activeId: "a",
      sessions: [],
      openIds: ["a", "b"],
      messages: [],
      config: {},
      workingIds: [],
    });
    expect(input.value).toBe("draft for A");
    expect(chips.classList.contains("hidden")).toBe(false);
    expect(chips.textContent).toContain("relazione.pdf");
  });

  it("restores the typed prompt after a webview reload (text only)", async () => {
    setupDom({}, { drafts: { a: "resume from here" } });
    await loadView();
    expect((document.getElementById("user-input") as HTMLTextAreaElement).value).toBe("resume from here");
  });

  it("sends an attachment-only message (no text typed)", async () => {
    await loadView();
    hostMessage({
      type: "attachments",
      files: [{ name: "only.txt", path: "/tmp/only.txt", size: 10, isImage: false }],
    });
    (document.getElementById("user-input") as HTMLTextAreaElement).value = "";
    posted.length = 0;
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    const sendMsg = posted.find((m) => (m as { type?: string }).type === "send") as Record<string, unknown>;
    expect(sendMsg.text).toBe("");
    expect((sendMsg.attachments as unknown[]).length).toBe(1);
  });

  it("renders attached files as chips in the user bubble, not the inlined content", async () => {
    await loadView();
    hostMessage({
      type: "refresh",
      messages: [
        {
          role: "user",
          content: 'Attached file "a.txt":\n```\nSECRET\n```\n\nlook',
          displayText: "look",
          attachments: [{ name: "a.txt", size: 2048 }],
        },
      ],
    });
    const bubble = document.querySelector(".msg.user") as HTMLElement;
    expect(bubble.textContent).toContain("look");
    expect(bubble.textContent).not.toContain("SECRET");
    expect(bubble.querySelector(".msg-attach-file-name")?.textContent).toContain("a.txt");
  });

  it("attachment-only bubble shows just the file chip, never the content", async () => {
    await loadView();
    hostMessage({
      type: "refresh",
      messages: [
        {
          role: "user",
          content: 'Attached file "a.txt":\n```\nSECRET\n```',
          displayText: "",
          attachments: [{ name: "a.txt", size: 2 }],
        },
      ],
    });
    const bubble = document.querySelector(".msg.user") as HTMLElement;
    expect(bubble.textContent).not.toContain("SECRET");
    expect(bubble.querySelector(".msg-attach-file-name")?.textContent).toBe("a.txt");
  });
});
