import { escapeHtml } from "./bubble-chrome";
import { splitDiffFence, countDiff } from "./diff-fence";
import Prism from "./prism";
import { langIdForPath } from "./lang-map";
import { highlightToHtml } from "./highlight";

export interface ToolOutputDeps {
  /** The box may have grown or shrunk: no hand set the position, the ledger has to notice. */
  syncLedger: () => void;
}

export function createToolOutput(deps: ToolOutputDeps) {
  /** Path of the file the tool touched, read from the tool-call args JSON. */
  function extractPath(pre: HTMLElement): string | undefined {
    const argsEl = pre.closest(".msg.tool")?.querySelector(".tool-args");
    if (!argsEl?.textContent) return undefined;
    try {
      const args = JSON.parse(argsEl.textContent) as Record<string, unknown>;
      return typeof args.path === "string" && args.path ? args.path : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Renders the diff as the THIRD section of the tool bubble (Input / Output /
   * Diff) for file-touching tools. Diff graphics: + lines green, − lines red,
   * @@ hunks accent, context gray. Code lines get editor-style syntax tokens
   * when the file has a known language; unknown languages fall back to plain
   * diff coloring. The section lives inside the collapsed `.tool-details` like
   * Input and Output, so it expands with the tool bubble.
   */
  function populateToolDiff(pre: HTMLElement, body: string, stat: string | undefined): void {
    const details = pre.closest(".tool-details");
    if (!details) return;
    // Defensive: a re-render into the same bubble must not stack diff sections. That removal — and
    // the (possibly taller) section appended below — moves the box without a hand (`syncLedger`).
    details.querySelector(".tool-diff")?.remove();
    deps.syncLedger();
    const langId = extractPath(pre) ? langIdForPath(extractPath(pre)!) : undefined;
    const grammar = langId ? Prism.languages[langId] : undefined;

    const wrap = document.createElement("div");
    wrap.className = "tool-diff";
    const head = document.createElement("div");
    head.className = "tool-diff-head";
    const label = document.createElement("span");
    label.className = "tool-label";
    label.textContent = "Diff";
    head.appendChild(label);
    const counts = document.createElement("span");
    counts.className = "fd-stat";
    counts.textContent = stat ?? countDiff(body);
    head.appendChild(counts);

    const list = document.createElement("div");
    list.className = "fd-body";
    // Critical layout is INLINE (not in the stylesheet): the body can never
    // collapse to a single row even if the injected CSS is stale/missing.
    list.style.display = "block";
    for (const raw of body.split("\n")) {
      const line = document.createElement("div");
      line.style.display = "block";
      if (raw.startsWith("@@")) line.className = "fd-hunk";
      else if (raw.startsWith("+") && !raw.startsWith("+++")) line.className = "fd-add";
      else if (raw.startsWith("-") && !raw.startsWith("---")) line.className = "fd-del";
      else line.className = "fd-ctx";
      if (grammar && !raw.startsWith("@@")) {
        // Keep the diff prefix out of the tokenizer (Prism would mangle +/-),
        // escape it, and let Prism.highlight produce escaped token HTML.
        const prefix = raw.charAt(0);
        const code = raw.slice(1);
        if (code.trim()) {
          line.innerHTML = escapeHtml(prefix) + Prism.highlight(code, grammar, langId!);
        } else {
          line.textContent = raw;
        }
      } else {
        line.textContent = raw;
      }
      list.appendChild(line);
    }
    wrap.appendChild(head);
    wrap.appendChild(list);

    const output = pre.closest(".tool-output");
    if (output && output.nextSibling) output.after(wrap);
    else details.appendChild(wrap);
  }

  /**
   * THE LANGUAGE an OUTPUT may be coloured with: the file it came from, or — when there is no file —
   * the only other thing that can be PROVED rather than guessed: the text parses as JSON. A tool that
   * answers with an object (an MCP call, a structured listing) used to sit there flat, and "it is
   * JSON" is not an opinion: `JSON.parse` succeeds or it does not.
   */
  function looksLikeJson(text: string): boolean {
    const head = text.trimStart()[0];
    if (head !== "{" && head !== "[") return false;
    // No value out of the try: the LAST line is the answer, so an emptied catch block cannot pass
    // silently. (`try { … return true } catch { return false }` reads the same and leaves a mutant
    // that no test can tell from the original: a hole nothing would guard.)
    try {
      JSON.parse(text);
    } catch {
      return false;
    }
    return true;
  }

  /**
   * THE ONE TRAILER a tool output can carry: `read-tool.ts` appends it to a sliced read. It is a NOTE
   * about the file, and colouring it would paint the last line of a truncated `Read` as if it were
   * source (keywords and all) — so it is put back as text, after the tokens.
   */
  const TRUNCATED_TRAILER = /\n\n\[Truncated: lines \d+-\d+ of \d+\]$/;

  /**
   * The language an OUTPUT may be coloured with: the file it came from, or — when there is no file —
   * the only other thing that can be PROVED rather than guessed: the text parses as JSON.
   */
  function langHintOf(el: HTMLElement, text: string): string | undefined {
    const path = extractPath(el);
    const byFile = path ? langIdForPath(path) : undefined;
    if (byFile) return byFile;
    return looksLikeJson(text) ? "json" : undefined;
  }

  /**
   * Fills a tool-result <pre> — PLAIN TEXT, exactly like before: the tool bubble
   * keeps its Input/Output structure and no line-prefix heuristics are applied
   * (a `ls -la` listing is never colored as a diff). The only exception: an
   * explicit ```diff fence is the signal for a file change — it is REMOVED from
   * the output and rendered instead as the Diff section of the tool bubble
   * (green + / red −).
   *
   * The one addition since: an output whose FILE has a language the bundle knows is tokenized
   * (`highlightToHtml`) — same text, editor-style colours. Everything else stays plain, on purpose.
   */
  function renderToolOutput(el: HTMLElement, text: string): void {
    el.textContent = "";
    const found = splitDiffFence(text);
    if (found) {
      // Defensive: a degenerate fence with no body must NOT create an empty
      // Diff section — show the raw text instead.
      if (!found.body.trim()) {
        el.textContent = text;
        return;
      }
      el.textContent = found.rest;
      populateToolDiff(el, found.body, found.stat);
    } else {
      // Coloured only when the language is DEMONSTRABLE, and the file the tool touched is the only
      // hint worth trusting: `ls`, `grep` and a shell's stdout are not a language, and tokenizing
      // them invents keywords that read as a bug. No path (or an extension with no grammar) → plain
      // text, exactly as before. The `path` comes from the Input of this same bubble.
      const trailer = TRUNCATED_TRAILER.exec(text)?.[0] ?? "";
      const body = trailer ? text.slice(0, text.length - trailer.length) : text;
      const html = highlightToHtml(body, langHintOf(el, body));
      if (html === null) el.textContent = text;
      else el.innerHTML = html + (trailer ? escapeHtml(trailer) : "");
    }
  }

  return { extractPath, populateToolDiff, langHintOf, looksLikeJson, renderToolOutput, TRUNCATED_TRAILER };
}
