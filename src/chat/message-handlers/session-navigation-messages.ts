import type { SessionRegistry } from "../session-registry";

export interface SessionNavigationMessageDeps {
  registry: Pick<SessionRegistry, "reorder">;
  setActive(id: string): Promise<void>;
  closeTab(id: string): Promise<void>;
  createNew(): Promise<void>;
  openSession(id: string): void;
  renameSession(id: string): Promise<void>;
  branchSession(id: string): Promise<void>;
  branchAt(index: number): Promise<void>;
  truncateAt(index: number): Promise<void>;
  deleteSession(id: string): Promise<void>;
  sessionsManagerPayload(show: boolean): unknown;
  dropPendingSessionMeta(): void;
  sessionsForView(): unknown;
  searchSessions?(query: string): { sessionId: string; snippet: string }[];
  post(message: unknown): void;
}

/** Routes tab and session navigation without owning session lifecycle policy. */
export class SessionNavigationMessageHandler {
  private static readonly types = new Set([
    "switchTab",
    "closeTab",
    "reorderTabs",
    "newSession",
    "openSession",
    "renameSession",
    "branchSession",
    "branchAt",
    "truncateAt",
    "deleteSession",
    "getAllSessions",
    "refreshSessions",
    "searchSessions",
  ]);

  constructor(private readonly deps: SessionNavigationMessageDeps) {}

  handles(type: unknown): boolean {
    return typeof type === "string" && SessionNavigationMessageHandler.types.has(type);
  }

  async handle(msg: any): Promise<void> {
    switch (msg.type) {
      case "switchTab":
        if (typeof msg.id === "string") await this.deps.setActive(msg.id);
        break;
      case "closeTab":
        if (typeof msg.id === "string") await this.deps.closeTab(msg.id);
        break;
      case "reorderTabs":
        // The view has ALREADY moved the tab: only persist the order, without rebuilding the transcript.
        if (Array.isArray(msg.ids)) {
          this.deps.registry.reorder(msg.ids.filter((id: unknown): id is string => typeof id === "string"));
        }
        break;
      case "newSession":
        await this.deps.createNew();
        break;
      case "openSession":
        if (typeof msg.id === "string") this.deps.openSession(msg.id);
        break;
      case "renameSession":
        if (typeof msg.id === "string") await this.deps.renameSession(msg.id);
        break;
      case "branchSession":
        if (typeof msg.id === "string") await this.deps.branchSession(msg.id);
        break;
      case "branchAt":
        await this.deps.branchAt(Number(msg.index));
        break;
      case "truncateAt":
        await this.deps.truncateAt(Number(msg.index));
        break;
      case "deleteSession":
        if (typeof msg.id === "string") await this.deps.deleteSession(msg.id);
        break;
      case "getAllSessions":
        this.deps.post(this.deps.sessionsManagerPayload(true));
        break;
      case "refreshSessions":
        // One lightweight list post: transcript, config and live turn stay untouched.
        this.deps.dropPendingSessionMeta();
        this.deps.post({ type: "sessions", sessions: this.deps.sessionsForView() });
        break;
      case "searchSessions": {
        const query = typeof msg.query === "string" ? msg.query : "";
        this.deps.post({
          type: "sessionsSearchResult",
          query,
          scope: msg.scope === "main" ? "main" : "modal",
          matches: this.deps.searchSessions?.(query) ?? [],
        });
        break;
      }
    }
  }
}
