import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { AttachmentInfo } from "../attachment-types";
import { infoLog } from "../../logger";

export interface WorkspaceAttachmentPort {
  pick(): Promise<AttachmentInfo[]>;
  fromPaths(paths: readonly string[]): AttachmentInfo[];
  refusalReason(path: string): "missing" | "folder" | "unreadable";
}

export interface WorkspaceMessageDeps {
  attachments: WorkspaceAttachmentPort;
  currentFolder(): string | undefined;
  hasView(): boolean;
  openWorkspace(): Promise<void>;
  openSessionFolder(id: string): Promise<void>;
  changeSessionFolder(id: string): Promise<void>;
  post(message: unknown): void;
}

/** Convert a pasted `file://` URI or plain path to a local filesystem path. */
function toLocalPath(input: string): string {
  const raw = input.trim();
  if (!raw) return "";
  if (raw.startsWith("file://")) {
    try {
      const url = new URL(raw);
      let p = decodeURIComponent(url.pathname);
      if (/^\/[A-Za-z]:\//.test(p)) p = p.slice(1);
      return p;
    } catch {
      return raw.replace(/^file:\/\//, "");
    }
  }
  return raw;
}

/** Resolve the three path spellings accepted by paste/drop: absolute, home-relative and workspace-relative. */
function resolvePastedPath(input: string, root: string | undefined): string {
  const local = toLocalPath(input);
  if (!local) return "";
  if (local === "~") return homedir();
  if (/^~[\\/]/.test(local)) return join(homedir(), local.slice(2));
  if (isAbsolute(local)) return local;
  // Never reinterpret a foreign absolute path against this host's workspace.
  if (/^[A-Za-z]:[\\/]/.test(local) || /^\\\\/.test(local)) return local;
  // JOIN, not resolve: the workspace is the only base and process.cwd() must not leak into the result.
  return root ? join(root, local) : local;
}

/** Routes folder and attachment gestures to their application services. */
export class WorkspaceMessageHandler {
  private static readonly types = new Set([
    "openWorkspace",
    "openSessionFolder",
    "sessionsManagerChangeFolder",
    "sessionsManagerOpenFolder",
    "pickFiles",
    "attachPath",
    "dragDebug",
  ]);

  constructor(private readonly deps: WorkspaceMessageDeps) {}

  handles(type: unknown): boolean {
    return typeof type === "string" && WorkspaceMessageHandler.types.has(type);
  }

  async handle(msg: any): Promise<void> {
    switch (msg.type) {
      case "openWorkspace":
        await this.deps.openWorkspace();
        break;
      case "openSessionFolder":
        if (typeof msg.id === "string") await this.deps.openSessionFolder(msg.id);
        break;
      case "sessionsManagerChangeFolder":
        if (typeof msg.id === "string") await this.deps.changeSessionFolder(msg.id);
        break;
      case "sessionsManagerOpenFolder":
        if (typeof msg.id === "string") await this.deps.openSessionFolder(msg.id);
        break;
      case "pickFiles": {
        if (this.deps.hasView()) {
          const files = await this.deps.attachments.pick();
          this.deps.post({ type: "attachments", files });
        }
        break;
      }
      case "attachPath": {
        const raw = String(msg.path ?? "");
        const local = resolvePastedPath(raw, this.deps.currentFolder());
        const files = local ? this.deps.attachments.fromPaths([local]) : [];
        this.deps.post({ type: "attachments", files });
        // An empty picker result is a cancel; a refused explicit path needs its own visible answer.
        if (local && files.length === 0) {
          this.deps.post({
            type: "attachRefused",
            path: local,
            reason: this.deps.attachments.refusalReason(local),
            ...(msg.gesture === "text" ? { gesture: "text", text: raw } : {}),
          });
        }
        break;
      }
      case "dragDebug":
        infoLog("webview drop:", JSON.stringify(msg.detail ?? {}));
        break;
    }
  }
}
