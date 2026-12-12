export const HARNY_HOME_ENV = "HARNY_HOME";

interface ResolvedHome {
  /** Base directory for extension data (env override or VS Code globalStorage). */
  home: string;
  /**
   * WHOSE folder it is. `default` is the extension's own globalStorage, created by the host on our
   * behalf: its mode is ours to set. `env` is a folder the user pointed `HARNY_HOME` at, which may
   * be shared, may already hold other things, and whose permissions are then their business — see
   * `hardenHome` in `extension.ts`.
   */
  source: "default" | "env";
}

interface ResolveHomeOptions {
  /** Absolute path of the extension's VS Code globalStorage directory. */
  globalStorageFsPath: string;
  /** Process environment, used for the HARNY_HOME override. */
  env?: Record<string, string | undefined>;
}

/**
 * Resolve the cross-platform data directory for the extension, following the
 * VS Code convention:
 *
 * - default: `context.globalStorageUri.fsPath` (the extension's own folder:
 *   `~/Library/Application Support/Code/User/globalStorage/spltek.harny` on
 *   macOS, `%APPDATA%\Code\User\globalStorage\spltek.harny` on Windows,
 *   `~/.config/Code/User/globalStorage/spltek.harny` on Linux)
 * - override: `HARNY_HOME` env var (portable/backup setups)
 *
 * This home hosts the dedicated `config.json` AND the SESSIONS (`sessions.db`,
 * a single SQLite database): centralized — outside the tool/agent folder scope
 * — with each session tagged by its workspace `folder`.
 *
 * When these files are created:
 *
 * - the FOLDER: `activate()`'s `mkdirSync`, every launch (`0700` when it is ours);
 * - `sessions.db`: `hardenHome()`'s `appendFileSync` at `0600`, BEFORE SQLite opens it —
 *   that order is what gives `-wal`/`-shm` the same mode;
 * - `config.json`: the first SAVE, never at startup.
 *
 * READING creates nothing: the config provider returns `undefined` when neither
 * `config.json` nor `config.jsonc` exists. A file added here later follows the same rule:
 * the user action that asks for it creates it, never a read.
 *
 * Nothing else lives here. A message carries its own bytes (an image is a data
 * URI inside `sessions.db`), so there is no folder of payloads to keep in step
 * with the rows; what a tool downloads is a CACHE and belongs to the system's
 * temp directory, which already has a janitor.
 */
export function resolveHome(opts: ResolveHomeOptions): ResolvedHome {
  const envOverride = opts.env?.[HARNY_HOME_ENV]?.trim();
  return envOverride ? { home: envOverride, source: "env" } : { home: opts.globalStorageFsPath, source: "default" };
}
