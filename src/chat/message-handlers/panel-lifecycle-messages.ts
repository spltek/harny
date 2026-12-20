import type { DbVacuumStats } from "../../core/sessions/types";

export interface PanelLifecycleMessageDeps {
  pageReplaced(): void;
  flushModals(): void;
  postSwitchView(force: boolean): Promise<void>;
  modalResponse(id: number, value: unknown): void;
  runVacuum(): Promise<void>;
  vacuumStats(): DbVacuumStats;
  openVacuumModal(stats: DbVacuumStats): Promise<void>;
  setVacuumThreshold(percent: number): Promise<void>;
  setVacuumMinFreeMB(mb: number): Promise<void>;
}

/** Owns the page handshake, modal replies and database-maintenance messages. */
export class PanelLifecycleMessageHandler {
  private static readonly types = new Set([
    "ready",
    "modalResponse",
    "runVacuum",
    "openVacuumModal",
    "setVacuumThreshold",
    "setVacuumMinFreeMB",
  ]);

  constructor(private readonly deps: PanelLifecycleMessageDeps) {}

  handles(type: unknown): boolean {
    return typeof type === "string" && PanelLifecycleMessageHandler.types.has(type);
  }

  async handle(msg: any): Promise<void> {
    switch (msg.type) {
      case "ready":
        // A postMessage is reliable only once the document says it is alive. Reconcile the modal
        // queue first, then repaint current state; the provider returns this promise directly so
        // the handshake keeps its original microtask ordering.
        this.deps.pageReplaced();
        this.deps.flushModals();
        await this.deps.postSwitchView(true);
        break;
      case "modalResponse":
        if (typeof msg.id === "number") this.deps.modalResponse(msg.id, msg.value);
        break;
      case "runVacuum":
        await this.deps.runVacuum();
        break;
      case "openVacuumModal":
        // NOT awaited: the modal stays open until the user closes it.
        void this.deps.openVacuumModal(this.deps.vacuumStats());
        break;
      case "setVacuumThreshold":
        await this.deps.setVacuumThreshold(Number(msg.percent));
        break;
      case "setVacuumMinFreeMB":
        await this.deps.setVacuumMinFreeMB(Number(msg.mb));
        break;
    }
  }
}
