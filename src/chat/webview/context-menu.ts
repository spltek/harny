/**
 * THE TRANSCRIPT'S OWN CONTEXT MENU — and the one OS ambiguity it has to defuse.
 *
 * A webview cannot rely on a native menu: whether VS Code injects one is not a contract (Windows,
 * Linux and every build disagree), and Copy is the only entry prose needs. So right-clicking the
 * transcript's PROSE opens ours (`clipboard.showMenu`), while everything that is already a control
 * keeps the browser's own behaviour.
 *
 * The other half is macOS: `Ctrl+click` IS a secondary click there, so over a control it would pop
 * the native cut/copy/paste menu and swallow the Ctrl+click. On Windows/Linux Ctrl+click is nothing
 * special and the menu is never suppressed. A text SELECTION is a copy request everywhere: hiding
 * its menu would leave Copy to the shortcut alone, so the selection wins over the suppression.
 */
export interface ContextMenuDeps {
  /** The panel's clipboard: it owns the custom menu and knows when text is selected. */
  clipboard: { showMenu(x: number, y: number): void; hasTextSelection(): boolean };
  /** macOS: the only platform where Ctrl+click opens a native menu over a control. */
  isMac: () => boolean;
}

/** Fields the user types into: their menu is always the native one (cut/copy/paste belong there). */
const EDITABLE = "input, textarea, [contenteditable='true']";
/** Controls: right-clicking them is never prose, and on macOS the Ctrl+click ambiguity lives here. */
const CONTROLS = "button, select, label, summary, a, .tool-header, .thinking-header";

/** Install the delegated `contextmenu` rule on the page's document. */
export function installContextMenu(document: Document, deps: ContextMenuDeps): void {
  document.addEventListener("contextmenu", (e) => {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    if (target.closest(EDITABLE)) return;
    // Right-click on the TRANSCRIPT's prose: the menu is OURS.
    if (target.closest("#messages") && !target.closest(CONTROLS)) {
      e.preventDefault();
      deps.clipboard.showMenu(e.clientX, e.clientY);
      return;
    }
    if (deps.clipboard.hasTextSelection()) return;
    if (!deps.isMac()) return;
    // Chrome only: a card header, a button, a select. Prose (the transcript, a tool output) keeps
    // the native menu, where Copy lives.
    if (target.closest(CONTROLS)) e.preventDefault();
  });
}
