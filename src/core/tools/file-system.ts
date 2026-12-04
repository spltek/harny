import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";

/** Synchronous sleep (used only for the short atomic-rename retries). */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Apply `mode` (POSIX bits) to a file and FORGET the failure: on a filesystem without modes —
 * Windows, where `chmod` only toggles the read-only bit and the ACL decides, a FAT/exFAT stick, an
 * SMB share — there is nothing to set and nothing to report, and a save must never be lost to a
 * permission bit it could not change. `mode === undefined` means "whatever the platform defaults
 * to", which is what every call site but the config file wants.
 */
function applyMode(path: string, mode: number | undefined): void {
  if (mode === undefined) return;
  try {
    chmodSync(path, mode);
  } catch {
    /* no POSIX modes here: the platform's own access control is the answer */
  }
}

export interface FileSystem {
  readText(path: string): string;
  /** Read up to `maxBytes` bytes of a file (default 8192) starting at `offset`. Used to sniff
   * the content TYPE (magic bytes) without loading a huge binary, and for the hex view of a
   * window a text read cannot reach. */
  readBytes(path: string, maxBytes?: number, offset?: number): Buffer;
  /**
   * Write the whole file. `mode` is applied to the RESULT, in POSIX bits: a file that holds a
   * credential (the config with the API key) is written `0o600`, because the default a fresh file
   * gets — `0644` under a usual umask — hands it to every other account on the machine. Applied on
   * the atomic path too, AFTER the rename, so a file created by an older version is repaired by the
   * next save and not only by a fresh install. Ignored where modes do not exist.
   */
  writeText(path: string, content: string, mode?: number): void;
  exists(path: string): boolean;
  /** True when the path is an existing directory (false for files/missing). */
  isDirectory(path: string): boolean;
  /** Canonical absolute path (resolves symlinks); falls back to the input. */
  realpath(path: string): string;
  /** List the entries (files + dirs) in a directory (returns [] if missing). */
  list(dir: string): string[];
  size(path: string): number;
  mtimeMs(path: string): number;
  mkdirRecursive(path: string): void;
  delete(path: string): void;
}

export const nodeFileSystem: FileSystem = {
  readText: (p) => readFileSync(p, "utf-8"),
  readBytes: (p, maxBytes = 8192, offset = 0) => {
    const fd = openSync(p, "r");
    try {
      // The window is clamped to what the file HAS past `offset`: a hex view at the last byte must
      // come back one byte long, not padded with nulls that were never in the file.
      const size = Math.max(0, Math.min(maxBytes, statSync(p).size - offset));
      const buf = Buffer.alloc(size);
      const read = readSync(fd, buf, 0, size, offset);
      return buf.subarray(0, read);
    } finally {
      closeSync(fd);
    }
  },
  // ATOMIC write: write a sibling temp file then rename over the target, so a
  // crash/power-loss never leaves a half-written session/config file. On
  // Windows the rename can be refused while the target is briefly locked (AV,
  // indexer, another reader): retry, then fall back to a plain overwrite so a
  // save never fails.
  writeText: (p, c, mode) => {
    const tmp = `${p}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
    // The mode is set on the TEMP file as it is created (`writeFileSync`'s `mode` is still masked by
    // the umask, so it is not the only word on the subject) and repaired on the target after the
    // rename: the temp file is new, the target may be old, and one `applyMode` covers both.
    writeFileSync(tmp, c, mode === undefined ? "utf-8" : { encoding: "utf-8", mode });
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(tmp, p);
        applyMode(p, mode);
        return;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        const transient = code === "EPERM" || code === "EBUSY" || code === "EACCES";
        if (!transient || attempt >= 5) {
          try {
            unlinkSync(tmp);
          } catch {
            /* ignore */
          }
          if (transient) {
            writeFileSync(p, c, "utf-8"); // last resort: never lose the save
            applyMode(p, mode);
            return;
          }
          throw e;
        }
        sleepSync(15 * (attempt + 1));
      }
    }
  },
  exists: (p) => existsSync(p),
  isDirectory: (p) => {
    try {
      return statSync(p).isDirectory();
    } catch {
      return false;
    }
  },
  realpath: (p) => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  },
  list: (d) => (existsSync(d) ? readdirSync(d) : []),
  size: (p) => statSync(p).size,
  mtimeMs: (p) => statSync(p).mtimeMs,
  mkdirRecursive: (p) => mkdirSync(p, { recursive: true }),
  delete: (p) => unlinkSync(p),
};
