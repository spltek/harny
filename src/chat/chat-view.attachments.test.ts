import { describe, it, expect, vi, beforeEach } from "vitest";
import { homedir } from "node:os";
import { join } from "node:path";
import { buildHarness, resolveWith, resetSharedState } from "../../tests/helpers/chat-view-harness";
import type { AttachmentService } from "./attachment-service";

vi.mock("../logger", () => ({ infoLog: vi.fn(), debugLog: vi.fn() }));
vi.mock("vscode", async () => (await import("../../tests/helpers/chat-view-mock-state")).vscodeModule());

/**
 * The attachment suite: what the panel may attach — picked files, a pasted path, a bare tilde, a
 * drive or UNC path — and the refusals that come back on their own message instead of a throw.
 *
 * Split out of `chat-view.test.ts`. The harness (the vscode mock state, the store, the provider)
 * is shared, see `tests/helpers/chat-view-harness.ts`.
 */
beforeEach(() => resetSharedState());

describe("ChatViewProvider attachments", () => {
  it("send with attachments only builds context and sends (no text needed)", async () => {
    const attachments = {
      pick: vi.fn(async () => []),
      buildContext: vi.fn(async () => ({ text: 'Attached file "a.txt":\n```\nhi\n```', images: [] })),
    } as unknown as AttachmentService;
    const { registry, provider } = buildHarness({ attachments });
    const { handler } = resolveWith(provider);
    await provider.createNew(); // s1
    await handler({ type: "setModel", model: "m", provider: "p" });
    const agent = registry.get("s1")!.agent as any;

    await handler({
      type: "send",
      text: "",
      attachments: [{ name: "a.txt", path: "/tmp/a.txt", size: 2, isImage: false }],
    });

    expect(attachments.buildContext).toHaveBeenCalled();
    expect(agent.send).toHaveBeenCalledWith(
      expect.stringContaining("Attached file"),
      expect.objectContaining({
        attachments: [{ name: "a.txt", path: "/tmp/a.txt", size: 2, isImage: false }],
        displayText: "",
      }),
    );
  });

  it("pickFiles asks the attachment service and posts the picked files", async () => {
    const picked = [{ name: "a.txt", path: "/tmp/a.txt", size: 2, isImage: false }];
    const attachments = {
      pick: vi.fn(async () => picked),
      buildContext: vi.fn(async () => ({ text: "", images: [] })),
    } as unknown as AttachmentService;
    const { provider } = buildHarness({ attachments });
    const { handler, view } = resolveWith(provider);
    await provider.createNew();
    view.webview.postMessage.mockClear();

    await handler({ type: "pickFiles" });

    expect(attachments.pick).toHaveBeenCalled();
    expect(view.webview.postMessage).toHaveBeenCalledWith({ type: "attachments", files: picked });
  });

  it("pickFiles with the panel GONE does not throw: there is nowhere to put the answer", async () => {
    // The panel can be closed while the request sits on the message queue (VS Code disposes the
    // view). Opening the picker for a panel that is gone would leave an answer with no one to show
    // it to — and, one `this.view.webview` later, a rejected message handler. Driven through
    // `onMessage` (the entry point the webview calls) so no panel has ever been resolved.
    const attachments = {
      pick: vi.fn(async () => [{ name: "a.txt", path: "/tmp/a.txt", size: 2, isImage: false }]),
      buildContext: vi.fn(async () => ({ text: "", images: [] })),
    } as unknown as AttachmentService;
    const { provider } = buildHarness({ attachments });
    const onMessage = (provider as unknown as { onMessage(m: unknown): Promise<void> }).onMessage.bind(provider);

    await expect(onMessage({ type: "pickFiles" })).resolves.toBeUndefined();
    // Nothing was asked of the host: the picker is not even opened.
    expect(attachments.pick).not.toHaveBeenCalled();
  });

  it("attachPath refuses a path it cannot attach, on its own message", async () => {
    // `attachments: []` is ALSO what a cancelled picker sends, and the panel ignores an empty list
    // so a cancel cannot clear a selection — so a refusal travelling on that message was silence.
    const attachments = {
      fromPaths: vi.fn(() => []),
      refusalReason: vi.fn(() => "folder"),
    } as unknown as AttachmentService;
    const { provider } = buildHarness({ attachments });
    const { handler, view } = resolveWith(provider);
    await provider.createNew();
    view.webview.postMessage.mockClear();

    await handler({ type: "attachPath", path: "/tmp/some-folder" });

    expect(view.webview.postMessage).toHaveBeenCalledWith({ type: "attachments", files: [] });
    expect(view.webview.postMessage).toHaveBeenCalledWith({
      type: "attachRefused",
      path: "/tmp/some-folder",
      reason: "folder",
    });
  });

  it("attachPath hands the RAW pasted text back with a refusal, and only for a TEXT gesture", async () => {
    const attachments = {
      fromPaths: vi.fn(() => []),
      refusalReason: vi.fn(() => "missing"),
    } as unknown as AttachmentService;
    const { provider } = buildHarness({ attachments });
    const { handler, view } = resolveWith(provider);
    await provider.createNew();
    view.webview.postMessage.mockClear();

    // A `file://` URI: `path` in the refusal is the DECODED local path, so the panel could not use it
    // to restore what the reader pasted. `text` is the raw string — and it rides along ONLY when the
    // gesture was text (`gesture: "text"`), because only then was something swallowed.
    await handler({ type: "attachPath", path: "file:///tmp/a%20b.txt", gesture: "text" });

    expect(view.webview.postMessage).toHaveBeenCalledWith({
      type: "attachRefused",
      path: "/tmp/a b.txt",
      reason: "missing",
      gesture: "text",
      text: "file:///tmp/a%20b.txt",
    });

    // A DRAG carries no text back: nothing was swallowed, so nothing is given back.
    view.webview.postMessage.mockClear();
    await handler({ type: "attachPath", path: "/tmp/a b.txt" });
    expect(view.webview.postMessage).toHaveBeenCalledWith({
      type: "attachRefused",
      path: "/tmp/a b.txt",
      reason: "missing",
    });
  });

  it("resolves a HOME path and a WORKSPACE-relative one before attaching", async () => {
    const attachments = {
      fromPaths: vi.fn(() => [{ name: "notes.md", path: "/x", size: 1, isImage: false }]),
      refusalReason: vi.fn(() => "missing"),
    } as unknown as AttachmentService;
    const { provider } = buildHarness({ attachments, currentFolder: () => "/work/app" });
    const { handler } = resolveWith(provider);
    await provider.createNew();

    // `~/proj` is how people type a home folder and there is no shell to expand it: the panel is a
    // webview, so the tilde survives all the way here and the path would simply not exist.
    await handler({ type: "attachPath", path: "~/proj/notes.md", gesture: "text" });
    expect(attachments.fromPaths).toHaveBeenCalledWith([join(homedir(), "proj/notes.md")]);

    // `src/chat/view.ts` is how a file is named in a conversation. The workspace is the only base
    // the panel and the host share, and resolving against it is what makes the paste meaningful.
    await handler({ type: "attachPath", path: "src/chat/view.ts", gesture: "text" });
    expect(attachments.fromPaths).toHaveBeenCalledWith([join("/work/app", "src/chat/view.ts")]);

    // An absolute path is left exactly as written — no workspace in front of it.
    await handler({ type: "attachPath", path: "/tmp/a b.txt", gesture: "text" });
    expect(attachments.fromPaths).toHaveBeenCalledWith(["/tmp/a b.txt"]);
  });

  it("leaves a drive path, a UNC path and a bare tilde alone or expands it — never a half-resolved name", async () => {
    const attachments = {
      fromPaths: vi.fn(() => [{ name: "a.txt", path: "/x", size: 1, isImage: false }]),
      refusalReason: vi.fn(() => "missing"),
    } as unknown as AttachmentService;
    const { provider } = buildHarness({ attachments, currentFolder: () => "/work/app" });
    const { handler, view } = resolveWith(provider);
    await provider.createNew();

    // A Windows path on a POSIX host is still ABSOLUTE to the reader: resolving it against the
    // workspace would invent `/work/app/C:\dev\app`, a name that esteems nobody. It fails to
    // attach, and the panel gives the text back.
    await handler({ type: "attachPath", path: "C:\\dev\\app", gesture: "text" });
    expect(attachments.fromPaths).toHaveBeenLastCalledWith(["C:\\dev\\app"]);
    await handler({ type: "attachPath", path: "\\\\server\\share\\x", gesture: "text" });
    expect(attachments.fromPaths).toHaveBeenLastCalledWith(["\\\\server\\share\\x"]);

    // `~` alone is the home folder; `~/x` is inside it.
    await handler({ type: "attachPath", path: "~", gesture: "text" });
    expect(attachments.fromPaths).toHaveBeenLastCalledWith([homedir()]);
    await handler({ type: "attachPath", path: "~/proj", gesture: "text" });
    expect(attachments.fromPaths).toHaveBeenLastCalledWith([join(homedir(), "proj")]);
    // …but only at the START: a `~` in the middle of a real path is a directory called `~user`.
    await handler({ type: "attachPath", path: "/home/~user/x", gesture: "text" });
    expect(attachments.fromPaths).toHaveBeenLastCalledWith(["/home/~user/x"]);

    // …and a WORKSPACE path with a `~` in the middle is a folder called `~`: `notes/~/x` is not
    // `~/x`, and expanding it puts the home folder where the reader typed nothing.
    await handler({ type: "attachPath", path: "notes/~/x.md", gesture: "text" });
    expect(attachments.fromPaths).toHaveBeenLastCalledWith([join("/work/app", "notes/~/x.md")]);

    // A backslash path is WINDOWS-shaped, but on a POSIX host only a LEADING pair is a UNC root:
    // `src\chat\x.md` is workspace-relative, and taking it for an absolute one loses the file.
    await handler({ type: "attachPath", path: "src\\chat\\x.md", gesture: "text" });
    expect(attachments.fromPaths).toHaveBeenLastCalledWith([join("/work/app", "src\\chat\\x.md")]);

    // An EMPTY path is not a gesture at all: nothing to resolve, nothing asked to the service — a
    // `missing` refusal for "" would put an empty line in the prompt.
    view.webview.postMessage.mockClear();
    vi.mocked(attachments.fromPaths).mockClear();
    await handler({ type: "attachPath", path: "", gesture: "text" });
    expect(attachments.fromPaths).not.toHaveBeenCalled();
    expect(view.webview.postMessage).toHaveBeenCalledWith({ type: "attachments", files: [] });

    // A message with no `path` at all is the same nothing, and must not become the string
    // "undefined" asked of the file system.
    view.webview.postMessage.mockClear();
    await handler({ type: "attachPath" });
    expect(attachments.fromPaths).not.toHaveBeenCalled();
    expect(view.webview.postMessage).toHaveBeenCalledWith({ type: "attachments", files: [] });
  });

  it("resolves a workspace-relative path against the WORKSPACE, never against the process", async () => {
    const attachments = {
      fromPaths: vi.fn(() => [{ name: "a.txt", path: "/x", size: 1, isImage: false }]),
      refusalReason: vi.fn(() => "missing"),
    } as unknown as AttachmentService;
    // The root is deliberately NOT drive-qualified (`/work/app` is a fake workspace anywhere): the
    // point is that a base is a BASE. `path.resolve` also consults the process, and on
    // `windows-latest` that put the runner's own drive in front of the reader's path —
    // `D:\work\app\src\chat\view.ts` for a workspace they are standing in (red on 1d5e487,
    // green on macOS and Linux, where the two functions agree). `join` has no cwd to mix in.
    // This pin is PORTABLE on purpose: with `resolve` it fails on every OS, not only on Windows.
    const { provider } = buildHarness({ attachments, currentFolder: () => "rel/app" });
    const { handler } = resolveWith(provider);
    await provider.createNew();

    await handler({ type: "attachPath", path: "src/chat/view.ts", gesture: "text" });
    expect(attachments.fromPaths).toHaveBeenLastCalledWith([join("rel/app", "src/chat/view.ts")]);
  });

  it("attaches nothing, and throws nothing, when the message arrives after the view is gone", async () => {
    const attachments = {
      fromPaths: vi.fn(() => []),
      refusalReason: vi.fn(() => "missing"),
    } as unknown as AttachmentService;
    const { provider } = buildHarness({ attachments });
    const { handler } = resolveWith(provider);
    await provider.createNew();
    // VS Code keeps the panel object alive after the webview goes away, and a message already in
    // flight still arrives: `this.view` is undefined by then. The ANSWER is lost either way — but
    // an unguarded `postMessage` threw instead, on a host that has nothing left to show it to.
    (provider as unknown as { view: undefined }).view = undefined;
    await expect(handler({ type: "attachPath", path: "/tmp/a.txt", gesture: "text" })).resolves.toBeUndefined();
  });

  it("attachPath attaches a real file and says nothing", async () => {
    const file = { name: "a.txt", path: "/tmp/a.txt", size: 2, isImage: false };
    const attachments = {
      fromPaths: vi.fn(() => [file]),
      refusalReason: vi.fn(() => "missing"),
    } as unknown as AttachmentService;
    const { provider } = buildHarness({ attachments });
    const { handler, view } = resolveWith(provider);
    await provider.createNew();
    view.webview.postMessage.mockClear();

    await handler({ type: "attachPath", path: "/tmp/a.txt" });

    expect(view.webview.postMessage).toHaveBeenCalledWith({ type: "attachments", files: [file] });
    expect(view.webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "attachRefused" }));
    expect(attachments.refusalReason).not.toHaveBeenCalled();
  });
});
