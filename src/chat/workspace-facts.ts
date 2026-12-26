/**
 * The workspace section of the config payload: is there a folder to work in, how many, is it
 * TRUSTED, and which path is it.
 *
 * One module because the panel asks all of these at once and the answers must not disagree: a
 * window with three folders open and a window with none are the same refusal but a different
 * sentence, and the "no folder" home hero has to be able to NAME a folder that no longer exists
 * (that is the whole difference between "no folder" and "your folder is gone").
 *
 * Every reporter is OPTIONAL — tests and other embedders hand none — and the defaults are part of
 * the rule: no verdict is not the same as a bad verdict, so a missing reporter means "one folder,
 * trusted".
 */

/** The host's reporters. All optional: a missing one falls back to the default below. */
export interface WorkspaceReporters {
  /** True when exactly one workspace folder is open (sessions are bucketed centrally). */
  workspaceReady?(): boolean;
  /** Is this window's folder TRUSTED (VS Code Workspace Trust)? */
  workspaceTrusted?(): boolean;
  /** How many folders are open (0 = none, >1 = multi-root: both unusable). */
  workspaceFolderCount?(): number;
  /** The window's root path, EVEN when it no longer exists. */
  currentFolder?(): string | undefined;
}

export interface WorkspaceFactsInputs {
  reporters: WorkspaceReporters;
  /** Interactive help: are the panel's controls explaining themselves? */
  interactiveHelp: boolean;
  /** Extension data folder, for the panel's error hints pointing at config.json. */
  configHome?: string;
}

export interface WorkspaceFacts {
  workspaceReady: boolean;
  /** Folders open in the window (0 = none, >1 = multi-root: both unusable). */
  workspaceFolderCount: number;
  /** Is the window's folder TRUSTED? False = Restricted Mode (Analyze only). */
  workspaceTrusted: boolean;
  /** Interactive help, carried with the config instead of a message that could race the view. */
  interactiveHelp: boolean;
  /** The window's root path, EVEN when it no longer exists (the UI names it). Absent = no folder. */
  workspaceFolder?: string;
  configHome: string;
}

/** Is there a folder to work in? Absent reporter = true (no verdict is not a bad verdict). */
export function workspaceReady(reporters: WorkspaceReporters): boolean {
  return reporters.workspaceReady ? reporters.workspaceReady() : true;
}

/** Is the folder trusted? Absent reporter = true, for the same reason as {@link workspaceReady}. */
export function workspaceTrusted(reporters: WorkspaceReporters): boolean {
  return reporters.workspaceTrusted ? reporters.workspaceTrusted() : true;
}

/**
 * How many folders the window has open. With no reporter the count is DERIVED from the verdict, so
 * the two can never contradict each other.
 */
export function workspaceFolderCount(reporters: WorkspaceReporters): number {
  if (reporters.workspaceFolderCount) return reporters.workspaceFolderCount();
  return workspaceReady(reporters) ? 1 : 0;
}

/**
 * The whole workspace section of the config payload.
 *
 * `workspaceFolder` is spread in ONLY when there is a path: the panel distinguishes "no folder"
 * (the key is absent) from "your folder" — and the path is reported as it is, not filtered by
 * existence, because the home hero has to be able to name a folder that is gone.
 */
export function workspaceFacts({ reporters, interactiveHelp, configHome }: WorkspaceFactsInputs): WorkspaceFacts {
  const rootPath = reporters.currentFolder ? reporters.currentFolder() : undefined;
  return {
    workspaceReady: workspaceReady(reporters),
    workspaceFolderCount: workspaceFolderCount(reporters),
    workspaceTrusted: workspaceTrusted(reporters),
    // Interactive help is a UI preference that must OUTLIVE the webview but never touch disk: VS
    // Code destroys the page whenever the panel is hidden, so a module-level flag in the view would
    // silently flip back on every time the side bar was reopened. It rides with the config the panel
    // already receives (like `workspaceTrusted`) instead of a message that could race the switch view.
    interactiveHelp,
    ...(rootPath ? { workspaceFolder: rootPath } : {}),
    configHome: configHome ?? "",
  };
}
