import type { FileSystem } from "../tools/file-system";

/**
 * An in-memory FileSystem: the whole feature is "read two small files, cache them by stamp", so it
 * must be testable without touching a disk — and without the real `homedir()` sneaking into a walk.
 */
export function memFs(): FileSystem & { touch(path: string, mtimeMs: number): void } {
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

  const fs: FileSystem & { touch(path: string, mtimeMs: number): void } = {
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
