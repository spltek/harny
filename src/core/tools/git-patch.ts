/**
 * Rewriting a patch's PATHS without touching its content.
 *
 * A patch is two kinds of line, and only one of them may be edited: the metadata block
 * (`diff --git`, `---`/`+++`, `rename`/`copy`, `Binary files`) carries paths, while the hunk
 * body carries the code the model is being asked to reason about. Editing one byte of the body
 * would corrupt the very evidence the tool returned.
 *
 * The ambiguity is real, not theoretical: content lines are prefixed with "+" or "-", so a
 * REMOVED line whose text reads `-- a/foo` arrives as `--- a/foo` — indistinguishable from a
 * header by shape alone. Only the hunk boundary tells them apart, which is why this is a small
 * state machine rather than a set of `replace` calls.
 */

import type { PathMapper } from "./git-paths";

export function rebasePatch(raw: string, map: PathMapper): string {
  let inHunk = false;
  return raw
    .split("\n")
    .map((line) => {
      if (line.startsWith("diff --git "))
        inHunk = false; // a new file's header block starts
      else if (line.startsWith("@@")) inHunk = true;
      if (inHunk) return line; // patch BODY: content, never a path
      const pair = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
      if (pair) return `diff --git a/${map(pair[1])} b/${map(pair[2])}`;
      const from = /^(---|\+\+\+) ([ab])\/(.+)$/.exec(line);
      if (from) return `${from[1]} ${from[2]}/${map(from[3])}`;
      const one = /^(rename from|rename to|copy from|copy to) (.+)$/.exec(line);
      if (one) return `${one[1]} ${map(one[2])}`;
      const binary = /^Binary files a\/(.+) and b\/(.+) differ$/.exec(line);
      if (binary) return `Binary files a/${map(binary[1])} and b/${map(binary[2])} differ`;
      return line;
    })
    .join("\n");
}
