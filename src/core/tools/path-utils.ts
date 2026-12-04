import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { isAbsoluteAnyPlatform } from "../platform";

/** Resolve a possibly-relative path against the workspace root. Accepts
 * absolute paths in ANY platform style (POSIX `/…`, Windows `C:\` / `C:/`,
 * UNC `\\server\share`) and `~` home shorthand, so model-emitted paths work
 * everywhere. */
export function resolvePath(input: string | undefined, cwd: string): string {
  if (!input) return cwd;
  const trimmed = input.trim();
  if (trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return resolve(homedir(), trimmed.slice(2));
  }
  if (isAbsoluteAnyPlatform(trimmed)) return trimmed;
  return resolve(cwd, trimmed);
}

/**
 * The ONE spelling of a directory on this machine.
 *
 * Two paths can name the same directory and still compare unequal, and the case that bites is
 * routine on Windows: the environment hands the editor the 8.3 SHORT name
 * (`C:\Users\RUNNER~1\AppData\Local\Temp\x`) while git answers `rev-parse --show-toplevel` with
 * the LONG one (`C:/Users/runneradmin/AppData/Local/Temp/x`). Compared as strings the workspace is
 * not the repository root but a directory beside it, so every path the git tool printed came back
 * as `../../../../../runneradmin/…` and every path the model asked for was refused as "outside the
 * repository": twenty-one tests red on Windows, and a tool unusable for any user whose home has a
 * long name or a space in it. Case is the same lie in smaller letters, and a symlinked workspace
 * (`/tmp` → `/private/tmp`) is the same lie on POSIX.
 *
 * `realpathSync.native` is the spelling that repairs it: it asks the OS
 * (`GetFinalPathNameByHandle` on Windows), which expands 8.3 names and returns the on-disk case,
 * while JavaScript's `realpathSync` only walks symlinks and leaves them alone. A path that does
 * not exist yet is returned as it came: canonicalising is an improvement, never a requirement.
 */
export function canonicalPath(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return p;
  }
}

export function isImagePath(path: string): boolean {
  return /\.(jpe?g|png|gif|webp|bmp)$/i.test(path);
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}
