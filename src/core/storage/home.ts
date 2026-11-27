export const HARNY_HOME_ENV = "HARNY_HOME";

interface ResolvedHome {
  /** Base directory for extension data (env override or VS Code globalStorage). */
  home: string;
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
 */
export function resolveHome(opts: ResolveHomeOptions): ResolvedHome {
  const envOverride = opts.env?.[HARNY_HOME_ENV]?.trim();
  const home = envOverride || opts.globalStorageFsPath;
  return { home };
}

/** Session ids are `randomUUID()`, so their SHAPE is known — this is that shape, exactly. */
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A value that may become ONE path segment, or `undefined` when it may not.
 *
 * The refusal is the point: this is the gate between an id that comes from DATA (a session
 * id read from a database, a value a future caller passes along) and a `join()` that would
 * let it climb out of the folder it is going into. Refused, never SANITISED — a sanitised
 * `../x` is a valid name that silently points at a different folder than the one asked for,
 * which is the failure nobody can see in a log.
 */
export function safePathSegment(id: string | undefined): string | undefined {
  if (typeof id !== "string") return undefined;
  const trimmed = id.trim();
  return SESSION_ID.test(trimmed) ? trimmed : undefined;
}
