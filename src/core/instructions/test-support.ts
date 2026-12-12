import type { FileSystem } from "../tools/file-system";

/** The in-memory store plus the knob the tests need: move an mtime without changing the content. */
export type MemFs = FileSystem & { touch(path: string, mtimeMs: number): void };

/**
 * An in-memory FileSystem: the whole feature is "read two small files, cache them by stamp", so it
 * must be testable without touching a disk — and without the real `homedir()` sneaking into a walk.
 */
export function memFs(): MemFs {
  const files = new Map<string, { text: string; mtimeMs: number }>();
  const dirs = new Set<string>(["/"]);

  const addDir = (path: string): void => {
    const parts = path.split("/").filter(Boolean);
    let cur = "";
    for (const part of parts) {
      cur += `/${part}`;
      dirs.add(cur);
    }
  };
  const parentOf = (p: string): string => p.slice(0, p.lastIndexOf("/")) || "/";

  const fs: MemFs = {
    readText: (p) => {
      const f = files.get(p);
      if (f === undefined) throw new Error(`ENOENT: ${p}`);
      return f.text;
    },
    readBytes: (p, maxBytes = 8192, offset = 0) => {
      const f = files.get(p);
      if (f === undefined) throw new Error(`ENOENT: ${p}`);
      return Buffer.from(f.text, "utf-8").subarray(offset, offset + maxBytes);
    },
    writeText: (p, content) => {
      addDir(parentOf(p));
      const prev = files.get(p);
      // A write always moves the mtime forward: that is what invalidates the cache.
      files.set(p, { text: content, mtimeMs: prev === undefined ? 1000 : prev.mtimeMs + 1 });
    },
    exists: (p) => files.has(p) || dirs.has(p),
    isDirectory: (p) => dirs.has(p),
    realpath: (p) => p,
    list: (d) => {
      const prefix = d.endsWith("/") ? d : `${d}/`;
      const out = new Set<string>();
      for (const p of [...files.keys(), ...dirs]) {
        if (!p.startsWith(prefix) || p === d) continue;
        const rest = p.slice(prefix.length);
        out.add(rest.split("/")[0]!);
      }
      return [...out];
    },
    size: (p) => {
      const f = files.get(p);
      if (f === undefined) throw new Error(`ENOENT: ${p}`);
      return Buffer.byteLength(f.text, "utf-8");
    },
    mtimeMs: (p) => {
      const f = files.get(p);
      if (f === undefined) throw new Error(`ENOENT: ${p}`);
      return f.mtimeMs;
    },
    mkdirRecursive: (p) => addDir(p),
    delete: (p) => {
      files.delete(p);
    },
    touch: (p, mtimeMs) => {
      const f = files.get(p);
      if (f !== undefined) f.mtimeMs = mtimeMs;
    },
  };
  return fs;
}

/**
 * The SAME store seen through a case-INSENSITIVE volume — APFS as macOS ships it, NTFS.
 *
 * The asymmetry is the whole point: a LOOKUP for a name the volume folds finds the file, while a
 * LISTING still reports the name on disk. That is what makes `exists(join(dir, "AGENTS.md"))` a
 * lie, and it is the only way to prove on a Linux CI that a repo whose rules file is `agents.md`
 * behaves the same on every machine. Writes and deletions stay EXACT: creating `AGENTS.md` on such
 * a volume creates the name you asked for, and the two never collide in the store.
 */
export function ignoreCase(fs: MemFs): MemFs {
  /** The real path behind a name the volume folds, or the name itself. */
  const real = (p: string): string => {
    if (fs.exists(p)) return p;
    const cut = p.lastIndexOf("/");
    const dir = cut <= 0 ? "/" : p.slice(0, cut);
    const base = p.slice(cut + 1).toLowerCase();
    const found = fs.list(dir).find((e) => e.toLowerCase() === base);
    return found === undefined ? p : `${cut <= 0 ? "" : dir}/${found}`;
  };
  return {
    ...fs,
    readText: (p) => fs.readText(real(p)),
    readBytes: (p, maxBytes, offset) => fs.readBytes(real(p), maxBytes, offset),
    exists: (p) => fs.exists(real(p)),
    isDirectory: (p) => fs.isDirectory(real(p)),
    size: (p) => fs.size(real(p)),
    mtimeMs: (p) => fs.mtimeMs(real(p)),
    delete: (p) => fs.delete(real(p)),
    touch: (p, mtimeMs) => fs.touch(real(p), mtimeMs),
  };
}
