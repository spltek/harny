import { escapeHtml } from "./bubble-chrome";

/** What the hero may say about the build: the version, the brand mark and its credit. */
interface HomeBrand {
  version?: string;
  logoUri?: string;
  brand?: { name: string; url?: string };
}

export interface HomeShellDeps {
  /** The transcript box the hero is written into (the only one there is). */
  messages: HTMLElement;
  /** The init payload: read, never written — the hero cannot change what the build is. */
  init: HomeBrand;
  /** The window's folders, as the HOST reported them last. Read on every call: they move. */
  workspace: () => { folder?: string; count: number };
  /** A message to the host (open a folder, start a session). */
  post: (msg: { type: string }) => void;
  /** The transcript's own action row follows the shell that just replaced the transcript. */
  afterPaint: () => void;
  /** The sessions list is the second path to act: the shell keeps it open. */
  expandSessions: () => void;
}

/**
 * THE TWO SHELLS and the greeting: what the panel says when there is nothing to stream.
 *
 * Three situations share one screen and the user does not experience them the same way — no session
 * open, no single workspace folder (HOME), and a workspace folder that was DELETED (the window still
 * shows it, the panel says "no folder is open" like a bug). Each one is named here, with the action
 * that fixes it, and the hero is the only thing on screen that carries them.
 */
export function createHomeShell(deps: HomeShellDeps) {
  const { messages, init, workspace, post, afterPaint, expandSessions } = deps;

  /** Empty-session greeting. The brand mark is the REAL media/icons/harny.svg (served
   * through state.logoUri), not an emoji or an inlined copy. */
  function addWelcome(): HTMLDivElement {
    const div = document.createElement("div");
    div.className = "msg welcome";
    const mark = init.logoUri
      ? '<img class="welcome-logo" src="' + escapeHtml(init.logoUri) + '" alt="" draggable="false"> '
      : "";
    div.innerHTML = "<b>" + mark + "Harny</b><br><small>Write a message and press Enter</small>";
    messages.appendChild(div);
    return div;
  }

  /**
   * NO single workspace folder: the HOME state.
   *
   * Sessions are bucketed centrally per workspace, so nothing can be CREATED until one
   * folder is the workspace. Harny's HISTORY does not need a folder, though, and the old
   * shell hid it behind "go to File → Open Folder": the panel's first screen threw away
   * the only thing that made it worth opening. So the sessions card STAYS (with no root,
   * `sessionsForView` returns every folder's sessions, most recent first) and becomes a
   * WORKSPACE picker — each row opens the folder its session lives in. The control stack
   * stays hidden: there is no session to talk to.
   */
  function renderWorkspaceShell(): void {
    document.body.classList.add("no-workspace");
    document.body.classList.remove("no-session");
    messages.innerHTML = "";
    const hero = document.createElement("div");
    hero.className = "empty-hero";
    const copy = homeCopy();
    hero.innerHTML =
      '<div class="empty-icon empty-logo">' +
      (init.logoUri ? '<img src="' + escapeHtml(init.logoUri) + '" alt="Harny" draggable="false">' : "") +
      "</div>" +
      "<h2>Harny</h2>" +
      heroMetaLine() +
      "<p>" +
      copy.reason +
      "</p>" +
      '<p class="empty-hint">' +
      copy.hint +
      "</p>" +
      '<button id="home-open-folder" class="empty-cta" data-tip="home.openFolder">' +
      copy.cta +
      "</button>";
    messages.appendChild(hero);
    hero.querySelector("#home-open-folder")?.addEventListener("click", () => {
      post({ type: "openWorkspace" });
    });
    afterPaint();
    // The list is the second path to act — and the only one that already shows
    // something useful: it must be open whenever this shell is on screen.
    expandSessions();
  }

  /**
   * The three sentences of the home hero, chosen by WHY it is home.
   *
   * Three situations the host refuses for the same reason but the user does not experience
   * the same way: no folder, several folders, and a workspace folder that was DELETED (the
   * window still shows it, the panel says "not usable"). Reporting the last one as "no folder
   * is open" reads like a bug and hides the one action that fixes it — so it is named, with
   * its path, and the answer is "open another folder".
   */
  function homeCopy(): { reason: string; hint: string; cta: string } {
    const { folder, count } = workspace();
    if (count === 1 && folder) {
      return {
        reason: 'The workspace folder <span class="folder-path">' + escapeHtml(folder) + "</span> no longer exists.",
        hint: "Your sessions are safe. Choose another folder to keep working.",
        cta: "Open another folder…",
      };
    }
    if (count > 1) {
      return {
        reason: escapeHtml(String(count)) + " folders are open — Harny needs exactly one.",
        hint: "Harny works in one folder at a time: open the one you want to use.",
        cta: "Open folder…",
      };
    }
    return {
      reason: "No folder is open.",
      hint: "Pick a session above to open its folder,<br>or choose another folder.",
      cta: "Open folder…",
    };
  }

  /** "v0.2.1 · by SPLTek" — version and publisher credit share one muted line.
   * The credit is a plain <a href>: VS Code opens http(s) webview links in the
   * system browser on its own, so no host round-trip is needed. */
  function heroMetaLine(): string {
    const version = init.version ? "v" + escapeHtml(init.version) : "";
    const name = init.brand?.name ? escapeHtml(init.brand.name) : "";
    const credit = !name
      ? ""
      : init.brand!.url
        ? '<a class="brand-link" href="' + escapeHtml(init.brand!.url) + '">by ' + name + "</a>"
        : "by " + name;
    const parts = [version, credit].filter(Boolean);
    return parts.length ? '<div class="empty-version">' + parts.join(" · ") + "</div>" : "";
  }

  /**
   * Empty shell: NO open session. The control stack (input, status, metrics)
   * is hidden via the `no-session` body class and a hero takes over the chat
   * area, pushing the user to pick a session from the list or create a new one.
   */
  function renderEmptyShell(): void {
    document.body.classList.add("no-session");
    messages.innerHTML = "";
    afterPaint();
    const hero = document.createElement("div");
    hero.className = "empty-hero";
    hero.innerHTML =
      '<div class="empty-icon empty-logo">' +
      (init.logoUri ? '<img src="' + escapeHtml(init.logoUri) + '" alt="Harny" draggable="false">' : "") +
      "</div>" +
      "<h2>Harny</h2>" +
      heroMetaLine() +
      "<p>No session is open right now.</p>" +
      '<p class="empty-hint">Pick one from the list above,<br>start a new conversation,<br>or branch an existing session.</p>' +
      '<button id="empty-new-session" class="empty-cta" data-tip="home.newSession">New session</button>';
    messages.appendChild(hero);
    hero.querySelector("#empty-new-session")?.addEventListener("click", () => {
      post({ type: "newSession" });
    });
    // The sessions list is the second path to act: make sure it stays visible.
    expandSessions();
  }

  /** Confirm a workspace folder is present before touching the transcript. */
  function workspaceLocked(config: { workspaceReady?: boolean }): boolean {
    return config.workspaceReady === false;
  }

  return { addWelcome, renderWorkspaceShell, homeCopy, heroMetaLine, renderEmptyShell, workspaceLocked };
}
