/**
 * COPY, AND THE TRANSCRIPT'S OWN CONTEXT MENU — one module, because they are one mechanism.
 *
 * The native menu of a webview is not a contract: VS Code does not inject one on every OS, so the
 * menu is OURS and Copy exists everywhere. It only offers what prose supports (Copy / Select all),
 * and it copies through the SAME two functions as ⌘C: a menu Copy that disagreed with the shortcut
 * about what the payload is would be a bug nobody could see from the code.
 *
 * What lives here: the menu element (emptied and rebuilt per opening), the remembered selection
 * range and its doc, the two clipboard writers and the asymmetry between them (see
 * `copyBubbleText`), and the listeners that keep the memory fresh and dismiss the menu. What it
 * needs from the panel: the transcript element, the menu element, the tips module. Nothing about
 * the run, the session, the fold or the host is visible from here.
 */
export interface ClipboardElements {
  /** The transcript (`#messages`): what a prose selection has to sit inside, and what Select all selects. */
  transcript: HTMLElement;
  /** The menu (`#ctx-menu`, `role="menu"`): emptied and rebuilt on every opening. */
  menu: HTMLElement;
}

export interface ClipboardDeps {
  /** The shared hover card, keyed by catalog entry (see src/i18n/). */
  setTip(el: HTMLElement, key: string): void;
}

/** One copy payload: the text, plus the range it came from (`null` when there is no live range). */
export interface CopyPayload {
  text: string;
  range: Range | null;
}

export interface Clipboard {
  /** True when the user has text selected OUTSIDE a form control — a copy gesture in progress. */
  hasTextSelection(): boolean;
  /** Does this element hold its OWN text selection (a textarea's, an input's)? */
  ownsSelection(el: Element | null): boolean;
  /** What a copy gesture should put on the clipboard: the live selection, else the remembered one. */
  copyable(allowRemembered?: boolean): CopyPayload;
  /** Put `text` on the clipboard (⌘C, and the menu's Copy). */
  copyText(text: string, range: Range | null): Promise<boolean>;
  /** A bubble's own text — the copy key in its action pill. Never falls back to the selection. */
  copyBubbleText(text: string): Promise<boolean>;
  /** The context menu's Copy: the selection as it stands, or the one it remembers. */
  copySelection(): Promise<boolean>;
  /** Open the menu at the pointer, clamped inside the panel. */
  showMenu(x: number, y: number): void;
  hideMenu(): void;
  /** Is the menu on screen? (Esc has to know whether it is the menu's Esc.) */
  isMenuOpen(): boolean;
}

export function createClipboard(els: ClipboardElements, deps: ClipboardDeps): Clipboard {
  const { transcript: messagesEl, menu: ctxMenu } = els;

  /** The selected prose text (UNtrimmed, or "") — a copy gesture in progress. */
  function selectedProseText(): string {
    const sel = window.getSelection?.();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return "";
    // A selection INSIDE the prompt is the textarea's own (select-all before retyping, say): not a
    // copy gesture on the transcript, so it must not block the Steer indicator either.
    const anchor = sel.anchorNode;
    const el = anchor instanceof Element ? anchor : (anchor?.parentElement ?? null);
    if (el?.closest("input, textarea, [contenteditable='true']")) return "";
    const text = sel.toString();
    return text.trim() ? text : "";
  }

  /**
   * The last REAL selection the user made over the transcript, remembered as a CLONED range.
   *
   * `⌘C` / Ctrl+C must copy what the user selected, and the browser's own copy does that only while
   * the DOM selection is alive AND the panel's frame owns the focus. Two everyday gestures take
   * that away: a repaint of the live bubble (the deferred paint lands as soon as the selection is
   * gone, and a rebuild puts different nodes there), and the caret returning to the prompt (a
   * `done`, a pending item), after which Chromium copies the TEXTAREA's selection and never looks
   * at the transcript — an empty one, so the clipboard keeps whatever it held before. Reported from
   * the field exactly like that: "the first ⌘C loads the clipboard, then it keeps the first capture
   * for ever". A cloned range is independent of both the selection and the focus, and it is only
   * honoured while its nodes are still on screen (see `copyable`), so a rebuild invalidates it
   * instead of resurrecting text that is no longer there.
   */
  let lastSelectionRange: Range | null = null;

  /** Refresh the memory from the live selection. Never CLEARS it: the collapse that a copy or a
   *  repaint causes is precisely the case the memory exists for. */
  function rememberSelection(): void {
    const sel = window.getSelection?.();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
    if (!selectedProseText()) return; // a control's own selection is not the transcript's
    const range = sel.getRangeAt(0).cloneRange();
    const inside = messagesEl.contains(range.startContainer) || messagesEl.contains(range.endContainer);
    lastSelectionRange = inside ? range : null;
  }

  document.addEventListener("selectionchange", rememberSelection);
  // A drag ends on `mouseup` even where `selectionchange` is batched to the next frame: the copy
  // happens on a keystroke that can be faster than the event it would be waiting for.
  document.addEventListener("mouseup", rememberSelection);

  function hideMenu(): void {
    ctxMenu.classList.add("hidden");
    ctxMenu.innerHTML = "";
  }

  function isMenuOpen(): boolean {
    return !ctxMenu.classList.contains("hidden");
  }

  function copySelection(): Promise<boolean> {
    const { text, range } = copyable();
    return copyText(text, range);
  }

  function showMenu(x: number, y: number): void {
    ctxMenu.innerHTML = "";
    const selected = copyable().text !== "";
    const copy = document.createElement("button");
    copy.type = "button";
    copy.setAttribute("role", "menuitem");
    copy.textContent = "Copy";
    copy.disabled = !selected;
    deps.setTip(copy, selected ? "copy.selection" : "copy.none");
    copy.addEventListener("click", () => {
      void copySelection();
      hideMenu();
    });
    const all = document.createElement("button");
    all.type = "button";
    all.setAttribute("role", "menuitem");
    all.textContent = "Select all";
    all.addEventListener("click", () => {
      const sel = window.getSelection?.();
      if (sel) {
        sel.removeAllRanges();
        const r = document.createRange();
        r.selectNodeContents(messagesEl);
        sel.addRange(r);
      }
      hideMenu();
    });
    ctxMenu.append(copy, all);
    ctxMenu.classList.remove("hidden");
    // Anchor at the pointer, clamped so the menu never spills out of the panel.
    const w = ctxMenu.offsetWidth;
    const h = ctxMenu.offsetHeight;
    ctxMenu.style.left = `${Math.max(2, Math.min(x, window.innerWidth - w - 4))}px`;
    ctxMenu.style.top = `${Math.max(2, Math.min(y, window.innerHeight - h - 4))}px`;
  }

  /** Does this element hold its OWN text selection (a textarea's, an input's)?
   *
   *  When it does, `⌘C` is the CONTROL's copy and the browser must handle it: the control's
   *  selection lives inside the widget and is invisible to `window.getSelection()`. */
  function ownsSelection(el: Element | null): boolean {
    const control = el as HTMLInputElement | HTMLTextAreaElement | null;
    if (!control) return false;
    if (typeof control.selectionStart === "number" && typeof control.selectionEnd === "number") {
      return control.selectionEnd > control.selectionStart;
    }
    // A contenteditable (or anything else editable we do not model): its selection is its own.
    return true;
  }

  /** What a copy gesture should put on the clipboard: the live selection, else the remembered one.
   *
   *  `allowRemembered` is false while a modal covers the transcript: text inside a dialog must still
   *  be copyable (the live selection), but a passage left selected BEHIND the dialog is not what the
   *  keystroke means. */
  function copyable(allowRemembered = true): CopyPayload {
    const live = window.getSelection?.();
    const liveRange = live && live.rangeCount > 0 && !live.isCollapsed ? live.getRangeAt(0).cloneRange() : null;
    const text = selectedProseText();
    if (text) return { text, range: liveRange };
    const remembered = lastSelectionRange;
    if (!remembered || !allowRemembered) return { text: "", range: null };
    // The nodes it points into are gone (a rebuild, a session switch, a folded block): nothing to
    // copy, and the memory must not outlive them.
    if (!messagesEl.contains(remembered.startContainer) || !messagesEl.contains(remembered.endContainer)) {
      lastSelectionRange = null;
      return { text: "", range: null };
    }
    const rememberedText = remembered.toString();
    return rememberedText.trim() ? { text: rememberedText, range: remembered } : { text: "", range: null };
  }

  /** Put `text` on the clipboard. `navigator.clipboard` first (a click or a keystroke is a user
   *  gesture, so it is allowed); the legacy path covers a webview where it is unavailable and the
   *  one where the write is refused because the document is not focused. */
  async function copyText(text: string, range: Range | null): Promise<boolean> {
    if (!text.trim()) return false;
    // `?.` alone would be a lie: with no clipboard API the awaited `undefined` resolves happily and
    // we would report success without copying anything — and never try the legacy path.
    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        // Permission denied, or a document that is not focused: fall through to the legacy path.
      }
    }
    // `execCommand("copy")` copies the SELECTION, not a string: when the text being copied is a
    // remembered range the DOM selection no longer holds, select it first — which also shows the
    // user exactly what went to the clipboard.
    const sel = window.getSelection?.();
    if (sel && range && (sel.isCollapsed || sel.toString() !== text)) {
      sel.removeAllRanges();
      sel.addRange(range);
    }
    try {
      return document.execCommand("copy");
    } catch {
      return false;
    }
  }

  /** A bubble's own text onto the clipboard — the copy key in its action pill.
   *
   *  NOT `copyText()`: that one falls back to `execCommand("copy")`, which copies the SELECTION.
   *  Right for ⌘C, where the selection IS the payload; wrong here, where the payload is a STRING
   *  that need not match the DOM at all (the markdown source, not the rendered text). A refused
   *  async write would there have copied whatever the reader happened to have highlighted, and
   *  reported success — the one failure a copy button must never have.
   *
   *  So the legacy path, when it is needed at all, is given its own payload: a textarea nobody
   *  paints, selected for the length of one `execCommand`.
   *
   *  ONE mutation of this function survives by construction and is named here so nobody hunts it
   *  again (`survivors-baseline.json` carries it under `webview`): forcing the
   *  `navigator.clipboard?.writeText` guard to `true` only turns "no clipboard API" into a throw
   *  INSIDE the `try` below — the same fall-through — so the guard only says the intent out loud.
   *  The `readonly` ATTRIBUTE's value, by contrast, is asserted (`""`: a flag, not a value), and
   *  the `catch` that holds only a comment has nothing to delete. */
  async function copyBubbleText(text: string): Promise<boolean> {
    if (!text.trim()) return false;
    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        // Refused, or a document that is not focused: fall through to the legacy path.
      }
    }
    const holder = document.createElement("textarea");
    holder.value = text;
    holder.setAttribute("readonly", "");
    holder.style.cssText = "position:fixed;top:-1000px;left:-1000px;opacity:0";
    document.body.appendChild(holder);
    holder.select();
    try {
      return document.execCommand("copy");
    } catch {
      return false;
    } finally {
      holder.remove();
    }
  }

  // Any click outside closes the menu; so does Esc (its own listener, in the panel) and a scroll
  // (the position it was anchored to no longer means anything).
  document.addEventListener("mousedown", (e) => {
    if (isMenuOpen() && !ctxMenu.contains(e.target as Node)) hideMenu();
  });
  messagesEl.addEventListener("scroll", () => hideMenu());

  return {
    hasTextSelection: () => selectedProseText() !== "",
    ownsSelection,
    copyable,
    copyText,
    copyBubbleText,
    copySelection,
    showMenu,
    hideMenu,
    isMenuOpen,
  };
}
