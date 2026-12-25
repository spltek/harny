/**
 * The action PILL on a bubble — lifted out of `view.ts` whole.
 *
 * ONE pill and not two keys, because they are the same gesture pointed in different directions —
 * and TWO BUTTONS inside it, because one `<button>` can only be all or nothing: a run that
 * disables branch/cut has no business disabling copy, which changes nothing (`updateTranscriptActions`
 * only ever touches `.branch-at` / `.truncate-at`, never `.msg-copy`).
 *
 * DECLARED FACADE (the slice contract's one per wave): no panel state moved in with it — the pill
 * is built from the text it copies, and the text is captured by the caller at build time. The only
 * state it owns is the tick's timer, which belongs to the key showing it.
 */
import { icon } from "../icons";
import type { Clipboard } from "./clipboard";
import { setTip } from "./tips";

/** How long the copy key wears its tick before it goes back to being a copy key. */
const COPIED_MS = 1200;

export interface BubbleActionsDeps {
  /** The transcript's own clipboard (the copy key writes the bubble's SOURCE text through it). */
  clipboard: Pick<Clipboard, "copyBubbleText">;
  /** The host is the only one who can branch or cut a session: the key asks, it does not do. */
  post: (message: { type: "branchAt" | "truncateAt"; index: number }) => void;
}

export interface BubbleActions {
  /**
   * The copy key: the bubble's own text, straight to the clipboard.
   *
   * It answers with a tick in the SAME slot — the pill has no room for a label, and a key that
   * says nothing leaves you wondering whether the click landed. The tip changes with it, so the
   * answer is also the accessible one (the tick is `aria-hidden` artwork; the words are the tip).
   */
  copyKey(text: string): HTMLButtonElement;
  /**
   * The action PILL on a bubble: the copy key, a hairline, and the bubble's own action key.
   *
   * `kind: "branch"` — the ⎇ key on an assistant reply: branches the session UP TO AND INCLUDING
   * this message (popup-modal naming, uniqueness enforced, mirror of the sessions-list branch).
   * `kind: "cut"` — the ✂ key on a USER prompt: cuts THIS session from that prompt DOWNWARD, in
   * place, after a confirmation. The destructive companion to branch, used to "sanitize" a
   * conversation that took a bad turn and continue from a clean point.
   * Both are revealed on hover and disabled while the session works.
   *
   * `text` is what the copy key puts on the clipboard: the SOURCE of what the bubble shows
   * (`displayText ?? content`), captured here at build time. The DOM holds the RENDERED version —
   * `**bold**` is bold there — and a copy that silently loses the markdown is a copy you cannot
   * paste back into a prompt.
   */
  attach(el: HTMLElement, index: number, text: string, kind: "branch" | "cut"): void;
}

export function createBubbleActions(deps: BubbleActionsDeps): BubbleActions {
  function copyKey(text: string): HTMLButtonElement {
    const b = document.createElement("button");
    b.className = "msg-copy";
    setTip(b, "message.copy");
    b.innerHTML = icon("copy", 12);
    let timer = 0;
    b.addEventListener("click", (e) => {
      // The bubble is not a control: the click stops here.
      e.stopPropagation();
      void deps.clipboard.copyBubbleText(text).then((ok) => {
        if (!ok) return;
        b.innerHTML = icon("check", 12);
        setTip(b, "message.copied");
        window.clearTimeout(timer);
        timer = window.setTimeout(() => {
          b.innerHTML = icon("copy", 12);
          setTip(b, "message.copy");
        }, COPIED_MS);
      });
    });
    return b;
  }

  function attach(el: HTMLElement, index: number, text: string, kind: "branch" | "cut"): void {
    const pill = document.createElement("span");
    pill.className = "msg-actions";
    pill.appendChild(copyKey(text));
    // Says "two actions, not one wide one" without a word: it takes the pill's own colour.
    const sep = document.createElement("span");
    sep.className = "msg-actions-sep";
    pill.appendChild(sep);
    const b = document.createElement("button");
    b.className = kind === "branch" ? "branch-at" : "truncate-at";
    setTip(b, kind === "branch" ? "message.branch" : "message.cut");
    b.innerHTML = icon(kind === "branch" ? "branch" : "scissors", 12);
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      deps.post({ type: kind === "branch" ? "branchAt" : "truncateAt", index });
    });
    pill.appendChild(b);
    el.appendChild(pill);
  }

  return { copyKey, attach };
}
