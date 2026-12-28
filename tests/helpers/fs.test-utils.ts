import type { FileSystem } from "../../src/core/tools/file-system";

/**
 * A FileSystem that reports NOTHING and writes NOWHERE.
 *
 * It is what a suite needs when the file system is a passenger and not the subject: the session
 * store, for one, touches it only to annotate `folderMissing` at list time. It lives in the TEST
 * tree on purpose — no shipped code ever constructs one, and a fake sitting in `src/` is
 * indistinguishable from a feature nobody wired (see static-config-provider.test-utils.ts).
 */
export const emptyFs: FileSystem = {
  readText: () => "",
  readBytes: () => Buffer.alloc(0),
  writeText: () => {},
  exists: () => false,
  isDirectory: () => false,
  realpath: (p) => p,
  list: () => [],
  size: () => 0,
  mtimeMs: () => 0,
  mkdirRecursive: () => {},
  delete: () => {},
};
