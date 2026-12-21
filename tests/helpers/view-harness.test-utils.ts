/**
 * The panel's test harness: one DOM fixture, one module loader, one outbox.
 *
 * It lived at the top of `view.test.ts` — 400 lines in front of 17 000 more — and the
 * helpers it needs (the host message, the frame, the fake transcript geometry) sat
 * another 11 000 lines further down, in the middle of a describe. The suite is now
 * split by concern, and every one of those files drives the SAME panel: the fixture
 * and the loader are a fixture, not a copy per file.
 *
 * What is shared is only what must be: `posted` and `persistedState` are exported as
 * LIVE bindings, because `setupDom` reassigns them and every importing file reads the
 * one the current module instance writes to.
 */
import { vi } from "vitest";

/** Everything the module under test has posted, in order.
 *
 * A FRESH array per test, and the sink is BOUND to the one that was current when the module was
 * imported. That binding is the point: a module instance can leave a throttled post behind (the
 * sampler writes its slider through `requestAnimationFrame`, jsdom never cancels a queued frame),
 * and an unbound sink would deliver that stale message into the NEXT test's array — where a
 * "nothing was sent yet" assertion would then fail for a reason that has nothing to do with it. */
export let posted: unknown[] = [];

/** Config push that turns the "Parallel" toggle ON (sub-agents available). */
export const PARALLEL_ON = {
  type: "config",
  config: {
    provider: "openai",
    model: "gpt-4o",
    hasKey: true,
    parallel: true,
    models: [],
    providerModels: [],
    contextWindow: 128000,
  },
};

/**
 * The webview state, as VS Code keeps it across reloads.
 *
 * `setState` USED to be a no-op here, which made the whole persistence path untestable:
 * a test could seed a state but never observe what the view wrote. Now it stores, so a
 * reload is simulated honestly — call `loadView()` twice and the second instance starts
 * from exactly what the first one persisted. That is the difference between testing the
 * save function and testing that the save/restore ROUND TRIP works.
 */
export let persistedState: Record<string, unknown> = {};

export function setupDom(initOverrides: Record<string, unknown> = {}, savedState: Record<string, unknown> = {}): void {
  const init = {
    sessions: [
      { id: "a", name: "Refactor", createdAt: 1, updatedAt: 2, messageCount: 3 },
      { id: "b", name: "Debug", createdAt: 2, updatedAt: 1, messageCount: 1 },
    ],
    openIds: ["a", "b"],
    activeId: "a",
    messages: [{ role: "user", content: "hello", timestamp: 1 }],
    config: {
      provider: "openai",
      model: "gpt-4o",
      hasKey: true,
      models: [],
      providerModels: [],
      contextWindow: 128000,
    },
    ...initOverrides,
  };
  document.body.innerHTML = `
    <div id="session-head"><span class="toggle is-open"><svg class="toggle-chevron"></svg></span><span>Sessions</span><span class="spacer"></span><button id="help-toggle" class="help-toggle" aria-pressed="false" data-tip="help.toggle" data-tip-always>?</button><button id="new-session">＋</button><button id="sessions-gear-btn">⚙</button></div>
    <div id="session-search-row"><input id="session-search" type="search" placeholder="Search sessions" /></div>
    <div id="sessions"></div>
    <div id="tabs"></div>
    <div id="running" class="hidden"></div>
    <div id="messages-wrap">
      <div id="messages"></div>
      <div id="switch-veil" role="status" aria-live="polite">
        <div class="switch-card">
          <span class="switch-spinner" aria-hidden="true"></span>
          <span class="switch-label">Opening session…</span>
        </div>
      </div>
    </div>
    <div id="pending-section" class="hidden">
      <div id="pending-head" role="button" tabindex="0" aria-expanded="true"><span class="toggle is-open"><svg class="toggle-chevron"></svg></span><span id="pending-head-text"></span></div>
      <div id="pending-area" class="hidden"></div>
    </div>
    <div id="working-bar" class="hidden">● Working...</div>
    <div id="input-area">
      <div id="input-main">
        <button id="attach-btn">+</button>
        <textarea id="user-input" rows="1"></textarea>
        <button id="send-btn">▶</button>
        <button id="abort-btn" disabled>⏹</button>
      </div>
      <div id="mode-select">
        <button type="button" id="mode-btn" aria-haspopup="listbox" aria-expanded="false">
          <svg id="mode-btn-icon-analyze" width="12" height="12"></svg>
          <svg id="mode-btn-icon-agent" class="hidden" width="12" height="12"></svg>
          <span id="mode-btn-label">Analyze</span>
          <span class="mode-btn-tail">
            <svg class="mode-btn-chevron" width="10" height="10"></svg>
            <span id="mode-btn-lock" class="mode-btn-lock hidden"><svg width="10" height="10"></svg></span>
          </span>
        </button>
        <div id="mode-menu" class="hidden" role="listbox">
          <button type="button" class="mode-item is-active" data-mode="analyze" role="option" aria-selected="true">Analyze</button>
          <button type="button" class="mode-item" data-mode="agent" role="option" aria-selected="false">Build</button>
        </div>
      </div>
      <button type="button" id="parallel-btn" aria-pressed="false">Parallel</button>
      <div id="attach-row">
        <div id="attachment-chips" class="hidden"></div>
      </div>
      <div id="attach-notice" class="hidden" role="status"></div>
    </div>
    <div id="status">AI Model: <button id="model-btn"><span id="model-btn-label">Select a model</span><span id="model-warn" class="hidden"></span></button><button id="gear-btn">⚙</button><input type="range" id="ctx-range" min="1000" max="2000000" step="1000"><input type="text" id="ctx-value"><span id="ctx-range-label"></span><input type="range" id="out-range" min="256" max="262144" step="256"><input type="text" id="out-value"><span id="out-range-label"></span><input id="sampler-temp" type="radio" name="sampler" checked><input id="sampler-topp" type="radio" name="sampler"><input type="range" id="samp-range" min="0" max="2" step="0.1"><input type="text" id="samp-value" placeholder="Auto" /><span id="samp-range-label"></span><button id="samp-auto">Auto</button><input type="range" id="presence-range" min="0" max="2" step="0.1"><input type="text" id="presence-value" placeholder="Auto" /><button id="presence-auto">Auto</button><input type="range" id="freq-range" min="0" max="2" step="0.1"><input type="text" id="freq-value" placeholder="Auto" /><button id="freq-auto">Auto</button></div>
    <div id="ctl-cards"><input type="range" id="par-range" min="1" max="100" step="1" /><input type="text" id="par-value" placeholder="∞" /><button id="lg-reset"></button><div id="lg-head"><div id="lg-toggle" class="sampler-toggle"><input type="radio" name="lg-level" id="lg-off" value="off" /><input type="radio" name="lg-level" id="lg-low" value="low" /><input type="radio" name="lg-level" id="lg-medium" value="medium" checked /><input type="radio" name="lg-level" id="lg-high" value="high" /><input type="checkbox" id="lg-response" /></div><button id="lg-collapse"></button></div><div id="lg-params-field"><div id="lg-fields"></div></div><div id="skills-card" class="hidden"><div id="skills-list"></div></div><div id="mcp-card" class="hidden"><div id="mcp-list"></div><button id="mcp-configure"></button></div></div>
    <div id="metrics"><input type="radio" name="thinking-level" id="thinking-off" value="off" /><input type="radio" name="thinking-level" id="thinking-low" value="low" /><input type="radio" name="thinking-level" id="thinking-medium" value="medium" /><input type="radio" name="thinking-level" id="thinking-high" value="high" /><input type="radio" name="thinking-level" id="thinking-xhigh" value="xhigh" /><input type="radio" name="thinking-level" id="thinking-max" value="max" /><span id="met-tokens"></span><span id="met-ctx"></span><span id="met-pct"></span><span id="met-window"></span><span id="met-cache"></span><div id="ctx-bar-wrap"><div id="ctx-bar"></div></div><button id="compact-btn">Compact</button><span id="compact-threshold-label"></span><button id="compact-settings-btn">⚙</button></div>
    <div id="compact-settings-modal" class="hidden">
      <div class="cs-backdrop"></div>
      <div class="cs-card">
        <h3>Compaction settings</h3>
        <div class="cs-field">
          <label for="compact-threshold-input">Compaction threshold (%)</label>
          <div class="cs-inline">
            <input id="compact-threshold-input" type="range" min="1" max="100" />
            <input class="num-input" id="compact-threshold-value" type="text" />
          </div>
        </div>
        <div class="cs-field">
          <label for="compact-target-input">Land at (%)</label>
          <div class="cs-inline">
            <input id="compact-target-input" type="range" min="0" max="100" />
            <input class="num-input" id="compact-target-value" type="text" />
            <button id="compact-target-auto" class="secondary cs-mini" type="button">Auto</button>
          </div>
        </div>
        <p id="compact-note" class="cs-hint cs-note"></p>
        <pre id="compact-preview" class="cs-preview"></pre>
        <div class="cs-field">
          <label class="sampler-opt"><input type="checkbox" class="harny-switch" id="compact-keep-transcript" role="switch" />Keep the whole transcript</label>
        </div>
        <div class="cs-actions">
          <button id="compact-settings-cancel" class="secondary">Cancel</button>
          <button id="compact-settings-save">Save</button>
        </div>
      </div>
    </div>
    <div id="model-warn"></div>
    <div id="providers-modal" class="hidden">
      <div class="providers-backdrop"></div>
      <div class="providers-card">
        <h3>Providers</h3>
        <select id="provider-select"></select>
        <input id="pe-name" type="text" />
        <input id="pe-baseurl" type="text" />
        <input id="pe-apikey" type="password" />
        <button id="pe-apikey-reveal">eye</button>
        <select id="pe-thinking"><option value="effort">Effort</option><option value="bool">Bool</option><option value="unspecified">Unspecified</option></select>
        <input id="pe-session-header" type="text" />
        <button id="provider-test" class="secondary">Test</button>
        <button id="provider-delete" class="secondary">Delete</button>
        <button id="provider-add" class="secondary">+ New</button>
        <div id="provider-test-result" class="hidden"></div>
        <button id="providers-export" class="secondary">Export models configuration</button>
        <button id="providers-import" class="secondary">Import models configuration</button>
        <span id="providers-io-result" class="providers-io"></span>
        <button id="providers-save">Save</button>
        <button id="providers-cancel" class="secondary">Cancel</button>
      </div>
    </div>
    <div id="ctl-toggle"><span id="insert-hint">Insert in <span id="insert-hint-word"><span class="mode-pill-sizer" aria-hidden="true"><span>Queue</span><span>Steer</span></span><span class="mode-pill-label">Queue</span></span></span><button id="ctl-toggle-btn"></button><div id="transcript-actions"><button id="focus-mode" aria-pressed="false"></button><button id="collapse-all" disabled></button><button id="autoscroll" aria-pressed="false"></button></div></div>
    <div id="mcp-modal" class="hidden">
      <div class="mcp-backdrop"></div>
      <select id="mcp-select"></select>
      <input id="mcp-name" type="text" />
      <input id="mcp-url" type="text" />
      <input id="mcp-command" type="text" />
      <textarea id="mcp-args"></textarea>
      <textarea id="mcp-env"></textarea>
      <textarea id="mcp-headers"></textarea>
      <label class="mcp-enabled-row"><input type="checkbox" id="mcp-enabled" role="switch" /> Enabled</label>
      <button id="mcp-test"></button><span id="mcp-test-result"></span>
      <button id="mcp-add"></button><button id="mcp-delete"></button>
      <button id="mcp-save"></button><button id="mcp-cancel"></button>
    </div>
    <div id="mcp-tools-popover" class="hidden"></div>
    <div id="find-bar" class="hidden" role="search"><input id="find-input" type="search" /><span id="find-count"></span><button id="find-prev"></button><button id="find-next"></button><button id="find-close"></button></div>
    <div id="ctx-menu" class="hidden" role="menu"></div>
    <div id="tip" class="tip hidden"></div>
    <div id="slash-menu" class="hidden"></div>
    <div id="name-modal" class="hidden">
      <div class="name-modal-backdrop"></div>
      <div class="name-modal-card">
        <h3 id="name-modal-title">Name the new session</h3>
        <input id="name-input" type="text" />
        <div id="name-error"></div>
        <div class="name-modal-actions">
          <button id="name-cancel" class="secondary">Cancel</button>
          <button id="name-ok">Create</button>
        </div>
      </div>
    </div>
    <div id="alert-modal" class="hidden">
      <div class="alert-backdrop"></div>
      <div class="alert-card">
        <h3 id="alert-title"></h3>
        <div id="alert-message" class="alert-message"></div>
        <div id="alert-fields" class="alert-fields hidden"></div>
        <div class="alert-actions">
          <button id="alert-cancel" class="secondary">Cancel</button>
          <button id="alert-ok">OK</button>
        </div>
      </div>
    </div>
    <div id="openwhere-modal" class="hidden">
      <div class="ow-backdrop"></div>
      <div class="ow-card">
        <h3 id="ow-title"></h3>
        <div id="ow-message" class="ow-message"></div>
        <div class="ow-actions">
          <button id="ow-cancel" class="secondary">Cancel</button>
          <button id="ow-here" class="secondary">Here</button>
          <button id="ow-new">New window</button>
        </div>
      </div>
    </div>
    <div id="sessions-modal" class="hidden">
      <div class="sm-backdrop"></div>
      <div class="sm-card">
        <div class="sm-head">
          <h3>All sessions</h3>
          <span class="sm-hint">hint</span>
        </div>
        <div class="sm-search"><input id="sessions-search" type="search" placeholder="Search sessions" /></div>
        <div id="sessions-manager-list"></div>
        <div id="sm-vacuum">
          <input id="sm-vacuum-threshold" type="range" />
          <input class="num-input" id="sm-vacuum-threshold-val" type="text" />
          <input id="sm-vacuum-min" type="range" />
          <input class="num-input" id="sm-vacuum-min-val" type="text" />
          <button id="sm-vacuum-btn">Compact now…</button>
          <div id="sm-vacuum-stats"></div>
        </div>
        <div class="sm-footer">
          <button id="sessions-close" class="secondary">Close</button>
        </div>
      </div>
    </div>
    <div id="db-vacuum-modal" class="hidden">
      <div class="dv-backdrop"></div>
      <div class="dv-card">
        <h3>Compact sessions database</h3>
        <p id="db-vacuum-msg"></p>
        <div id="db-vacuum-stats"></div>
        <div id="db-vacuum-info"></div>
        <button id="db-vacuum-close">Close</button>
        <button id="db-vacuum-run">Compact now</button>
      </div>
    </div>
    <div id="model-modal" class="hidden">
      <div class="mm-backdrop"></div>
      <div class="mm-card">
        <div class="mm-head"><h3>Select model</h3></div>
        <div class="mm-footer"><button id="model-close">Cancel</button></div>
        <div class="mm-search"><input id="model-search" type="search" placeholder="Search models" /><div id="mm-modelsdev-warn" class="hidden"></div></div>
        <div id="model-list"></div>
      </div>
    </div>
    <script id="harny-view-init" type="application/json">${JSON.stringify(init)}</script>
  `;
  persistedState = { ...savedState };
  const sink = posted; // bound: a stale instance can only write to ITS OWN array
  (globalThis as Record<string, unknown>).acquireVsCodeApi = () => ({
    postMessage: (m: unknown) => sink.push(m),
    getState: () => persistedState,
    setState: (state: unknown) => {
      persistedState = state as Record<string, unknown>;
    },
  });
}

/** Listeners the view module registered on the SHARED `window`/`document`.
 *
 * Every test re-imports the module (`vi.resetModules()`), but `window` is the same
 * object for the whole file: without detaching, each test adds one more `message`
 * listener and EVERY host message is handled once per test run SO FAR. By the end
 * of the file that is ~300 handlers, each rendering markdown into its own detached
 * transcript: the suite got slower the longer it ran (37 s in CI against 16 s
 * locally) and a late test's timing became a function of the whole file. */
let globalListeners: {
  target: Window | Document;
  type: string;
  fn: EventListener;
  options?: AddEventListenerOptions | boolean;
}[] = [];

function detachGlobalListeners(): void {
  for (const { target, type, fn, options } of globalListeners) {
    target.removeEventListener(type, fn, options);
  }
  globalListeners = [];
}

/**
 * Reload the panel the way VS Code does: a FRESH DOM, a re-imported module, and the
 * state carrying over.
 *
 * The fresh DOM is not cosmetic. Re-importing alone leaves the previous instance's
 * click listeners on the SAME buttons, so one click runs two views and the assertions
 * measure the wrong one (that is exactly how the first version of these tests failed).
 */
export async function reloadView(initOverrides: Record<string, unknown> = {}): Promise<void> {
  setupDom(initOverrides, persistedState);
  await loadView();
}

/**
 * The prerequisites EVERY test in this file shares, in ONE place.
 *
 * They used to be repeated as `posted.length = 0; setupDom();` inside thirty-one `describe`s —
 * and the tests outside any `describe` got neither, so they only passed because another block had
 * run first (a shuffled order turned that into `acquireVsCodeApi is not defined`). A prerequisite
 * is a fixture, not a copy per block: one top-level `beforeEach` installs it for all of them, and
 * a test that needs more calls this with its own overrides.
 */
/**
 * The platform every test runs on unless it says otherwise.
 *
 * jsdom derives its default UA from the HOST (`darwin` here, `linux`/`win32` on CI), so anything
 * reading `navigator.userAgent` — the ⌘ vs Ctrl matrix, the Chrome-only context-menu suppression —
 * used to behave differently on the maintainer's Mac and on the build machines. Pinned, exactly like
 * the clock would be: the platform is an INPUT of these tests, never an accident of where they run.
 */
const MAC_USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko)";

export function setupFixture(
  initOverrides: Record<string, unknown> = {},
  savedState: Record<string, unknown> = {},
): void {
  posted = [];
  detachGlobalListeners();
  // THE PLATFORM IS PINNED, and for a real reason.
  //
  // This used to `delete navigator.userAgent`, which is a NO-OP: `userAgent` is a getter on the
  // prototype, so the deletion left jsdom's own value in place — and that value mirrors the HOST OS
  // (`darwin` here, `linux`/`win32` on CI). Every test that depends on the ⌘/Ctrl matrix was
  // therefore green on a Mac and red on Ubuntu and Windows, silently, while the non-macOS branch of
  // `isMacPlatform()` was never exercised at all.
  //
  // So it is set explicitly: a test that wants another platform stubs it with `setUa(...)` (see the
  // platform tests), and the rest run on ONE known OS wherever the suite happens to run.
  Object.defineProperty(window.navigator, "userAgent", { value: MAC_USER_AGENT, configurable: true });
  setupDom(initOverrides, savedState);
}

export async function loadView(): Promise<void> {
  detachGlobalListeners();
  vi.resetModules();
  // The bootstrap module calls `acquireVsCodeApi()` at import time: `setupDom` installs it, and this guard
  // keeps a direct `loadView()` honest even before the fixture has run.
  if (typeof (globalThis as Record<string, unknown>).acquireVsCodeApi !== "function") {
    const sink = posted;
    (globalThis as Record<string, unknown>).acquireVsCodeApi = () => ({
      postMessage: (m: unknown) => sink.push(m),
      getState: () => persistedState,
      setState: (state: unknown) => {
        persistedState = state as Record<string, unknown>;
      },
    });
  }
  const targets: (Window | Document)[] = [window, document];
  const realAdd = targets.map((t) => t.addEventListener);
  try {
    targets.forEach((target, i) => {
      // Record, then register normally: the NEXT test detaches everything this
      // instance subscribed to on the shared globals.
      target.addEventListener = function (
        type: string,
        fn: EventListener,
        options?: AddEventListenerOptions | boolean,
      ) {
        globalListeners.push({ target, type, fn, options });
        return (realAdd[i] as typeof target.addEventListener).call(target, type, fn, options);
      } as typeof target.addEventListener;
    });
    await import("../../src/chat/webview/view");
  } finally {
    targets.forEach((target, i) => {
      target.addEventListener = realAdd[i] as typeof target.addEventListener;
    });
  }
}

export function messagesElLastContent(): string {
  const els = document.querySelectorAll("#messages > *");
  const last = els[els.length - 1];
  // Strip the branch-from-this-point key (⎇) from the bubble text.
  return last ? (last.textContent || "").replace(/⎇/g, "") : "";
}

export function hostMessage(data: unknown): void {
  window.dispatchEvent(new MessageEvent("message", { data }));
}

/** Delivers a geometry notification to the observers watching `el` (all of them when it is omitted).
 * The stub in tests/helpers/prism.test-setup.ts records every observer and never fires by itself. */
export const fireResize = (el?: Element): void =>
  (globalThis as unknown as { __fireResize: (target?: Element) => void }).__fireResize(el);

/** The browser's frame, for the tests. Nothing in the panel pins synchronously any more: the Follow
 * is a GEOMETRY notification, delivered after layout and before paint (see the net in view.ts), so a
 * test that adds content and then asserts the position is the one that says "the box has now been
 * laid out". Nothing pins before this — which is why every assertion about the end goes after it. */
export const nextFrame = (): void => fireResize(document.getElementById("messages") as HTMLElement);

/** The tab going away and coming back, as far as a retained webview's document can tell: VS Code
 * keeps the DOM, hides the frame (so the box collapses) and flips `visibilityState` at both ends of
 * the trip. */
export function setVisibility(state: "hidden" | "visible"): void {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  Object.defineProperty(document, "hidden", { configurable: true, get: () => state === "hidden" });
  document.dispatchEvent(new Event("visibilitychange"));
}

/** The transcript box as the BROWSER treats it across a tab switch. jsdom's own `scrollTop` is a
 * plain field with no range, which lets a pin taken while the view is HIDDEN "succeed" — the one
 * thing a collapsed box never allows: no layout means the offset reads 0 and every write is dropped.
 * Back from the tab the offset returns where the reader left it, and every write clamps. */
export function stubTranscriptBox(initialHeight = 500, clientHeight = 300) {
  const msgs = document.getElementById("messages") as HTMLElement;
  let height = initialHeight;
  let client = clientHeight;
  let top = 0;
  let parked = 0;
  // While the box is empty after a wipe it has no content to scroll: the height is gone with the
  // children and comes back with them (read lazily below, because the rebuild appends before
  // anything asks again — and a WRITE asks too: a browser lays the box out before it clamps).
  let wiped = false;
  let savedHeight = initialHeight;
  const contentHeight = (): number => {
    if (wiped && msgs.children.length > 0) {
      wiped = false;
      height = savedHeight;
    }
    return height;
  };
  Object.defineProperty(msgs, "scrollHeight", {
    configurable: true,
    get: () => contentHeight(),
  });
  Object.defineProperty(msgs, "clientHeight", { configurable: true, get: () => client });
  Object.defineProperty(msgs, "scrollTop", {
    configurable: true,
    get: () => (client === 0 ? 0 : top),
    set: (v: number) => {
      if (client === 0) return; // no layout: the write goes nowhere
      top = Math.max(0, Math.min(v, contentHeight() - client));
    },
  });
  // The WIPE, modelled where the browser does it: `innerHTML = ""` leaves the box empty for a
  // moment, its content height goes with the children, and the offset is clamped to 0 — the rebuild
  // that follows in the same handler grows the content again, and that new end is nobody's unless
  // somebody takes it. Swallowing the assignment would leave the real children in place and the
  // transcript doubled, so the real setter runs first and the clamp comes after.
  let real = msgs.innerHTML;
  const proto = Object.getOwnPropertyDescriptor(Element.prototype, "innerHTML")!;
  Object.defineProperty(msgs, "innerHTML", {
    configurable: true,
    get: () => real,
    set: (v: string) => {
      proto.set!.call(msgs, v);
      real = v;
      if (v === "") {
        top = 0;
        savedHeight = height;
        wiped = true;
        height = 0;
      }
    },
  });
  return {
    scrollTo(v: number): void {
      top = Math.max(0, Math.min(v, height - client));
    },
    hide(): void {
      parked = top;
      client = 0;
    },
    show(): void {
      client = clientHeight;
      top = Math.min(parked, Math.max(0, height - client));
    },
    grow(to: number): void {
      height = to;
    },
    get top(): number {
      return top;
    },
  };
}

/** A vertical LAYOUT for the transcript, in exactly the terms `captureScrollAnchor` reads.
 *
 * jsdom has none: every `getBoundingClientRect` is a zeroed rect, so the anchor loop finds no child
 * spanning the edge and "is the END on screen?" is answered by zeros — the position rules are
 * invisible there, and a regression in them cannot be caught. This stacks the box's children from
 * the box's top edge, `contentHeight` split evenly between them, moving with the offset. Anything
 * outside #messages keeps the zeroed rect jsdom gives it. */
export function fakeTranscriptLayout(contentHeight = 900, boxHeight = 300, boxTop = 0): void {
  const msgs = document.getElementById("messages") as HTMLElement;
  const rect = (top: number, height: number): DOMRect =>
    ({ top, height, bottom: top + height, left: 0, right: 0, width: 0, x: 0, y: top }) as DOMRect;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if (this === msgs) return rect(boxTop, boxHeight);
    if (this.parentElement !== msgs) return rect(0, 0);
    const slice = contentHeight / Math.max(1, msgs.children.length);
    const index = Array.prototype.indexOf.call(msgs.children, this);
    return rect(boxTop + index * slice - msgs.scrollTop, slice);
  });
}
