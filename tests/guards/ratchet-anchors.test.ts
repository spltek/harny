import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * Guards the SURGICAL ratchets — the two configs that mutate a line RANGE instead of a whole
 * file (`src/chat/webview/view.ts`, `src/chat/chat-view.ts`), because both files are far too
 * large to mutate whole and the two hunks under them are the ones a field report paid for.
 *
 * A range is the one thing a config cannot verify on its own: Stryker mutates whatever sits
 * between `start` and `end`, so if lines are inserted above the hunk the range slides onto
 * SOMETHING ELSE, finds no mutable code, reports "no mutants found" and **exits 0**. That is
 * the silent pass this file exists to make loud — the anchors below are the exact statements
 * the floors were measured on, so a slide fails the suite instead of quietly ratcheting
 * nothing.
 */
const ROOT = process.cwd();
/** The matrices live in `tests/mutation/` — one folder, so the root stays a manifest and not a config dump. */
const CONFIGS = join(ROOT, "tests", "mutation");

/** The statements each measured range must still cover. */
const ANCHORS: Record<string, string[]> = {
  "src/chat/webview/view.ts": [
    // the streaming block (the deltas, the surfaces they paint into) MOVED WHOLE to live-turn.ts.
    // It needs no anchor: `live-turn.conf.json` mutates the whole FILE, so there is no range that
    // can slide — and its floor is the file's 100%, re-measured on every run.
    // (the STATIC switch-to-Build banner and the bubbles it sits among moved out whole: see
    // bubbles.ts, whose own tests pin it — "Prepared as previews" vs "needs Build" and the early
    // return that keeps it off the screen while the switch is pending)
    // the follow engine moved out (the switch, the ledger, the enforcement: see follow.ts below),
    // and what stays here is the every-moment half of its position rule: the way back from another
    // tab (position read on the way OUT, before the layout goes away) and the turn closing. The
    // run-end rebuild — position read before the wipe, restored after — moved WHOLE to
    // session-show.ts (`refresh`), whose own config mutates the file and pins it at 100%.
    "const wasAtEnd = follow.resumeFromHidden();",
    "follow.recoverPosition(wasAtEnd, follow.syncLedger);",
    // the state is DERIVED, and every message that ends the turn releases the session it was
    // working on: the two sentences that keep the Follow from outliving its own run
    "function endTurn(): void {",
    // …and the CLOSE takes the end BEFORE it stops the clock: the pin is the statement the whole
    // half-track repair is, so a range that slides off it must fail here, not ratchet nothing
    "follow.recoverPosition(follow.following());",
    "function releaseActive(): void {",
    // the release is the CLOCK's now (session-clock.ts, tested at 100%): the panel still says WHO
    // ended, and the range must keep covering the sentence that says it
    "clock.release();",
    // (the `status` handler that used to sit in this range — the busy list the host sends, the
    // release when it says this session stopped, the patch and the flag — moved WHOLE to
    // host-routes.ts, whose own config mutates the file and pins it at 100%: no range, no anchor)
  ],
  // THE TRANSCRIPT'S RENDERERS (transcript-render.ts), lifted out of view.ts whole: the ORDER a
  // rebuild must keep (answer, then its tool bubbles — the live stream paints them that way), the
  // marker that says where the context window opens, the collapse of the checkpoints already
  // folded into the newest summary, and the one block a rebuild replays quiet.
  "src/chat/webview/transcript-render.ts": [
    "export const THINKING_LABEL = icon(",
    "function makeThinkingBlock(",
    "asDisclosureButton(header);",
    "function toolCall(name: string, args: unknown, beforeEl?: HTMLElement | null): HTMLDivElement {",
    'if (!isToolName(name)) div.dataset.toolInvalid = "1";',
    "function addWindowDivider(outOfWindow: number): HTMLDivElement {",
    "function addOldSummariesLine(count: number): HTMLDivElement {",
    "const boundary = checkpointStart(msgs);",
    'deps.bubbleActions.attach(el, i, text, "cut");',
    'const el = tc.name === "Delegate" ? deps.subAgents.add(tc.arguments) : toolCall(tc.name, tc.arguments);',
    "deps.turn.noteHistory(msgs.length);",
  ],
  // THE COPY KEY AND THE PILL (bubble-actions.ts), lifted out of view.ts whole: what a bubble's
  // copy key copies, what it answers, how long for — and the two keys that ask the HOST.
  "src/chat/webview/bubble-actions.ts": [
    "const COPIED_MS = 1200;",
    "function copyKey(text: string): HTMLButtonElement {",
    "window.clearTimeout(timer);",
    'function attach(el: HTMLElement, index: number, text: string, kind: "branch" | "cut"): void {',
    'setTip(b, kind === "branch" ? "message.branch" : "message.cut");',
    'b.innerHTML = icon(kind === "branch" ? "branch" : "scissors", 12);',
  ],
  // THE LOCK TABLE, lifted out of view.ts whole: what is inert while a run works, on the two axes.
  // What is measured here is the MODE's padlock — the verdict is handed over, never re-derived, and
  // the two faces of one slot are the whole visible answer to "why can I not switch mode". The row
  // is NAMED so the face can be reconciled on every pass whatever the table does.
  "src/chat/webview/locks.ts": [
    "const modeLock: LockRule = {",
    "showModeLock(modeLock.lock(snap));",
    "function showModeLock(locked: boolean): void {",
    'controls.mode.classList.toggle("is-locked", locked);',
  ],
  // THE TOOL BUBBLE'S OUTPUT, lifted out of view.ts whole: the language hint that decides whether an
  // output is coloured at all, the proof that replaces the guess, and the trailer that must not be
  // tokenized. The module names its ledger dependency, which is why the anchors spell it that way.
  "src/chat/webview/tool-output.ts": [
    "function langHintOf(el: HTMLElement, text: string): string | undefined {",
    'return looksLikeJson(text) ? "json" : undefined;',
    "function looksLikeJson(text: string): boolean {",
    "JSON.parse(text);",
    "const TRUNCATED_TRAILER = /\\n\\n\\[Truncated: lines \\d+-\\d+ of \\d+\\]$/;",
  ],
  // THE RUN'S CHROME, lifted out of view.ts: the flag "a run is live" and the ONE beat every
  // pulsing surface shares. What is measured here is the beat itself — the sweep that ADOPTS the
  // page onto the absolute origin (and clears the offsets that would shift it again) and the
  // write-only phase lock that places a surface the moment it is born.
  "src/chat/webview/run-chrome.ts": [
    "export function rebasePulse(): void {",
    'if ((anim as CSSAnimation).animationName !== "harny-pulse") continue;',
    'target.style.removeProperty("--pulse-delay");',
    "anim.startTime = pulseClockStart;",
    "export function phaseLockPulse(el: HTMLElement): void {",
    'el.style.setProperty("--pulse-delay", "-" + elapsed + "ms");',
  ],
  // THE TWO BEHAVIOUR PILLS, lifted out of view.ts whole: the choice on screen, the policy the run
  // in flight enforces, and the gap between them. What is measured here is that ONE predicate —
  // what policy a live run is pinned to — and the pending mark + tooltip sentence that read it:
  // the grey pill and the card must never explain two different runs.
  "src/chat/webview/policy.ts": [
    "function pinned(): boolean {",
    "return runParallelAtStart ?? parallelOn;",
    "const modePending = runMode !== null && currentMode !== runMode;",
    'els.modeBtn.classList.toggle("is-pending", modePending);',
    "const modePinned = pinned();",
  ],
  // FOLLOWING THE LIVE EDGE, lifted out of view.ts whole: the switch and the reader's own hand,
  // the ledger that is the only thing allowed to tell a hand from a reflow, the enforcement that
  // obeys it, and the geometry net that answers the position rule off the clock. The MODULE names
  // what it drives (`box`, `pill`, `deps.busy()`), which is why the anchors spell them that way.
  "src/chat/webview/follow.ts": [
    // the SWITCH and the reader's own hand — what decides whether the end is taken at all
    "function setFollowState(lit: boolean): void {",
    "followChoice = busy ? on : null;",
    "function setFollow(on: boolean): void {",
    "setFollowState(on && busy);",
    "deps.pulseLock(pill);",
    "if (!autoScroll || !deps.busy()) return;",
    "const max = Math.max(0, height - box.clientHeight);",
    // the LEDGER: the two numbers that are the only thing allowed to tell a hand from a reflow
    "let lastOffset = box.scrollTop;",
    // …and OUR own restructures re-read it: a node that moves is not a hand either
    "function syncLedger(): void {",
    "let back = lastOffset - offset > BOTTOM_EPS;",
    "back = lastMax - max <= BOTTOM_EPS;",
    "if (e.deltaY < 0) setFollow(false);",
    // the rule, in three parts: the switch is the only author, the enforcement obeys it, and a HOLD
    // is the one thing it must not fight
    "function gapFromEnd(): number {",
    // the ONE position rule the panel's every moment asks (the call sites stayed in view.ts, and
    // are anchored there): written once so no caller can have the guard missing — a run-end
    // rebuild did, and dropped a reader at the top of the chat.
    "function recoverPosition(atEnd: boolean, otherwise?: () => void): void {",
    "if (atEnd && !handHeld) landOnEnd();",
    "else otherwise?.();",
    "settle(back);",
    "if (handHeld) return;",
    "function releaseHand(): void {",
    'window.addEventListener("pointerup", releaseHand, PASSIVE);',
    // the state is DERIVED, and every message that ends the turn releases the session it was
    // working on: the two sentences that keep the Follow from outliving its own run
    "function syncToWork(busy: boolean): void {",
    "if (!busy) followChoice = null;",
    "if (autoScroll && !wasLit) pinToBottom();",
    // the geometry net — what decides whether the end is taken at all
    "const geometry = new ResizeObserver(() => {",
    "new MutationObserver(watchTranscript).observe(box, { childList: true });",
  ],
  // the copy itself, moved out of view.ts with the payload rules it shares with ⌘C: what may be
  // copied, and the three ways a browser says no
  "src/chat/webview/clipboard.ts": [
    "async function copyBubbleText(text: string): Promise<boolean> {",
    "if (!text.trim()) return false;",
    'holder.style.cssText = "position:fixed;top:-1000px;left:-1000px;opacity:0";',
    "holder.select();",
  ],
  // THE INTERACTIVE-HELP SWITCH, lifted out of view.ts with the two neighbours the page owns
  // (the switch veil, the queued-message ids): what is measured here is the sentence the switch is
  // — the mirror of the host's answer in `aria-pressed`, the panel's explanations turned with it,
  // and the click that must NOT reach the head designed to collapse the list.
  "src/chat/webview/page-gestures.ts": [
    "helpOn = on;",
    'deps.helpToggle.setAttribute("aria-pressed", String(on));',
    "deps.setHelpEnabled(on);",
    "event.stopPropagation();",
    "gestures.applyHelp(!helpOn);",
    'deps.post({ type: "setInteractiveHelp", on: helpOn });',
  ],
  "src/chat/message-handlers/run-control-messages.ts": [
    'case "setPendingMode":',
    "this.deps.pendingQueue.setMode(rt, msg.id, msg.mode);",
  ],
  "src/chat/message-handlers/workspace-messages.ts": [
    "function resolvePastedPath(input: string, root: string | undefined): string {",
    "return root ? join(root, local) : local;",
    'case "attachPath": {',
    "this.deps.attachments.refusalReason(local)",
    '...(msg.gesture === "text" ? { gesture: "text", text: raw } : {}),',
  ],
  "src/chat/chat-view.ts": [
    "private refreshTranscript(rt: SessionRuntime",
    "const live = rt.engine.projection();",
    "streaming: rt.agent.streaming,",
    "liveThinking: live.thinking",
  ],
  "src/chat/webview/find.ts": [
    "function blocks(): SearchBlock[] {",
    "const el = n.parentElement?.closest(SEARCH_BLOCK) ?? els.transcript;",
    "current.text += text;",
    "function nodeAt(block: SearchBlock, offset: number)",
    "range.setEnd(to.node, to.offset + 1);",
  ],
  // the attach gesture, split out of view.ts: the pure rules (what counts as a place, what a refusal
  // says, what counts as text) and the chips + the three gestures that drive them.
  "src/chat/webview/attach-files.ts": [
    "export function attachRefusalText(path: string, reason: unknown): string {",
    "export function folderAsTextText(path: string): string {",
    "export async function looksLikeTextFile(file: File): Promise<boolean> {",
    "if (isTextLikeFile(file.type, file.name)) return true;",
    "for (let i = 0; i < head.length; i++) if (head[i] === 0) return false;",
  ],
  "src/chat/webview/model-controls.ts": [
    // the request-envelope widgets, lifted out of view.ts: what is still measured here is the drag
    // itself — one message per frame while the thumb moves, one at once when it lands
    "const sendContextThrottled = rafThrottle(() => sendContextWindow(Number(ctxRange.value)));",
    'ctxRange.addEventListener("input", () => {',
    "ctxField.render(Number(ctxRange.value));",
    'ctxRange.addEventListener("change", () => sendContextWindow(Number(ctxRange.value)));',
    "outField.render(Number(outRange.value));",
    'outRange.addEventListener("change", () => sendOutputTokens(Number(outRange.value)));',
  ],
  "src/chat/webview/attachments.ts": [
    "let attachNoticeTimer: number | undefined;",
    "function uniqueClipboardImageName(): string {",
    "while (used.has(`${base} ${n}`)) n++;",
    'async function attachPastedFile(file: File, source: "clipboard" | "drop"): Promise<boolean> {',
    "if (file.size > MAX_IMAGE_BYTES) {",
    'attachedFiles.push({ name: file.name || "file", path: "", size: file.size, isImage: false, content });',
    "void handleDrop(e);",
    'const fileItems = items.filter((i) => i.kind === "file");',
    'const rawText = data && typeof data.getData === "function" ? data.getData("text/plain") : "";',
  ],
  // the transcript bubbles, lifted out of view.ts: the Analyze→Build note is the one the ratchet
  // measured there (its range moved with the function, not with the file)
  "src/chat/webview/bubbles.ts": [
    'function addSwitchToBuildBanner(reason: "preview" | "blocked"): void {',
    'if (mode() === "agent") return;',
    'el.className = "build-cta build-cta-static";',
    '? "This step needs Build — Analyze can only read. Switch to Build and send the request again."',
    "el.appendChild(text);",
  ],
  // THE REFUSED ACTION, lifted out of view.ts into the stream table: the paint the panel undoes is
  // the mark of the prompt it SENT, and only a refused send takes it back. The range moved with
  // the handler, not with the file — and it must keep covering the two sentences that say it.
  "src/chat/webview/stream-messages.ts": [
    'const taken = msg.action === "send" ? turn.takeOptimistic() : null;',
    "const live = taken !== null;",
    "if (taken) {",
    "turn.reset(); // …and the reset puts the Working bar out with the rest of the run",
    'const whyEl = bubbles.addMessage("assistant", "❌ " + (msg.reason || "The action was refused."));',
    "if (live) ui.endTurn();",
  ],
};

type Hunk = { file: string; start: number; end: number; config: string };

/** Every `<file>:<start>-<end>` entry of every Stryker config in `tests/mutation/`. */
function rangedHunks(): Hunk[] {
  const hunks: Hunk[] = [];
  for (const name of readdirSync(CONFIGS).filter((f) => f.endsWith(".conf.json"))) {
    const conf = JSON.parse(readFileSync(join(CONFIGS, name), "utf8")) as { mutate?: string[] };
    for (const entry of conf.mutate ?? []) {
      const m = /^(.+):(\d+)-(\d+)$/.exec(entry);
      if (!m) continue;
      hunks.push({ file: m[1], start: Number(m[2]), end: Number(m[3]), config: join("tests", "mutation", name) });
    }
  }
  return hunks;
}

describe("mutation ratchet anchors", () => {
  const hunks = rangedHunks();

  it("finds the surgical ratchets (a config deleted is a ratchet lost)", () => {
    // A FILE may carry more than one range (view.ts has the streaming block and the tool-output
    // language hint), so the list is per FILE: what must never happen is a mutated file with no
    // anchors, i.e. a floor nobody declared.
    expect([...new Set(hunks.map((h) => h.file))].sort()).toEqual(Object.keys(ANCHORS).sort());
  });

  it("every range still points at CODE, not at blank lines or comments", () => {
    // An empty range is the silent pass: Stryker finds no mutant and exits 0, so the floor
    // stops being a floor without a single red test.
    for (const hunk of hunks) {
      const lines = readFileSync(join(ROOT, hunk.file), "utf8")
        .split("\n")
        .slice(hunk.start - 1, hunk.end);
      const code = lines.filter((l) => l.trim() && !l.trim().startsWith("//"));
      expect(code.length, `${hunk.config} → ${hunk.file}:${hunk.start}-${hunk.end}`).toBeGreaterThan(3);
    }
  });

  it("every range still covers the statements its floor was measured on", () => {
    // A file may carry MORE than one measured range (view.ts: the streaming block, and the
    // tool-output language hint), and an anchor belongs to one of them, not to all: what must hold
    // is that every anchor still sits inside SOME range of that file. A range that slides off the
    // statements it was measured on therefore still fails here, which is the point.
    for (const file of [...new Set(hunks.map((h) => h.file))]) {
      const source = readFileSync(join(ROOT, file), "utf8").split("\n");
      const covered = hunks
        .filter((h) => h.file === file)
        .map((h) => source.slice(h.start - 1, h.end).join("\n"))
        .join("\n");
      for (const anchor of ANCHORS[file] ?? []) {
        expect(covered, `${file}: no measured range covers \`${anchor}\` — move it, do not delete it`).toContain(
          anchor,
        );
      }
    }
  });

  it("no ratchet config is born disarmed", () => {
    // `break: 0` MEASURES (that is `npm run mutate`, on purpose). A range config exists to
    // fail, so a floor of 0 there is a config whose result nobody will ever read.
    for (const hunk of hunks) {
      const conf = JSON.parse(readFileSync(join(ROOT, hunk.config), "utf8")) as {
        thresholds?: { break?: number };
      };
      expect(conf.thresholds?.break ?? 0, hunk.config).toBeGreaterThan(0);
    }
  });
});
