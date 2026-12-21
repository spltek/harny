/**
 * The CHROME a transcript bubble is assembled from: HTML escaping, the JSON a tool call carries,
 * the name/target pair a header prints, the fold-button wiring and the "running" spinner.
 *
 * Extracted from `view.ts` when the sub-agent bubbles moved into `subagent-bubbles.ts`: a
 * sub-agent bubble paints with the SAME primitives the tool bubble does — a second copy is how
 * the two headers drifted apart (one coloured its Input, the other printed it flat grey), and
 * an escape that exists twice is an escape that gets fixed once.
 */
import { toolArgTarget } from "../../core/tools/tool-call-text";

/** The ONE "something is happening" mark: an arc in the accent, turning. It replaces the ⏳ the
 *  placeholders used to carry — an emoji draws differently on every OS (and ⌛ vs ⏳ is not even the
 *  same glyph), while this is the panel's own recipe and looks the same everywhere. Decorative: the
 *  word beside it ("running…", "working…") is what says the state, so it is hidden from the ATs. */
export const SPINNER = '<span class="harny-spinner" aria-hidden="true"></span>';

export function escapeHtml(s: string): string {
  return (s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** A tool call's arguments as the bubble prints them: pretty JSON, or the string itself when it
 *  cannot be serialised (a cyclic or exotic value must still be readable, never throw). */
export function formatArgs(args: unknown): string {
  if (!args) return "";
  try {
    return JSON.stringify(args, null, 2);
  } catch {
    return String(args);
  }
}

/**
 * Target of a tool call shown in the header after the tool name. The IMPLEMENTATION
 * is shared with the compactor (see core/tools/tool-call-text.ts): the transcript and
 * the summarizer must describe a call the same way, and a second copy is exactly how
 * the summarizer ended up blind to tool calls in the first place.
 */
export function toolTargetArg(args: unknown): string | undefined {
  return toolArgTarget(args);
}

/**
 * The name a tool bubble PAINTS: the tool's own, or — for a call whose name field carried
 * the arguments (`Greplike" string="true`, a real transcript) — a clamped version of it.
 * The bubble must not lie about the shape of a name, and a 200-char name must not push the
 * icons of the header apart. The FULL text stays in the `title`, so hovering still shows
 * exactly what the model emitted.
 */
const TOOL_LABEL_MAX_CHARS = 44;
export function toolLabel(name: string): string {
  return name.length > TOOL_LABEL_MAX_CHARS ? name.slice(0, TOOL_LABEL_MAX_CHARS) + "…" : name;
}

/**
 * A fold header behaves like a BUTTON, so it IS one for the keyboard and the screen reader too.
 * Without this, `aria-expanded` would sit on a plain `div`: announced to nobody, unreachable by Tab.
 */
export function asDisclosureButton(header: Element | null): void {
  if (!(header instanceof HTMLElement)) return;
  header.setAttribute("role", "button");
  header.setAttribute("tabindex", "0");
  if (!header.hasAttribute("aria-expanded")) header.setAttribute("aria-expanded", "false");
  header.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    header.click();
  });
}

/** Wire the collapsible details header (shared by tool + sub-agent bubbles). The fold helper is
 *  PASSED IN: `setBodyFold` is the panel's own (it also releases a selection the fold would
 *  hide), and a module that reached for `setFold` directly would skip that release. */
export function wireCollapsible(div: HTMLElement, setBodyFold: (body: Element, open: boolean) => void): void {
  const header = div.querySelector(".tool-header");
  asDisclosureButton(header);
  header?.addEventListener("click", () => {
    const details = div.querySelector(".tool-details");
    const tog = div.querySelector(".tool-toggle");
    if (!details || !tog) return;
    // …and the same fold helper, so closing releases the selection it is about to hide.
    setBodyFold(details, details.classList.contains("collapsed"));
  });
}
