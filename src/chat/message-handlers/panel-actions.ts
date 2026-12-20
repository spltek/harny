export interface PanelAlertOptions {
  kind: "info" | "error" | "confirm";
  title: string;
  message: string;
  confirmText?: string;
  danger?: boolean;
}
