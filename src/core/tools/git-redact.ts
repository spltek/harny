/**
 * The credentials a REPOSITORY keeps, and the two operations that would hand them to the model.
 *
 * `remote -v` prints the remote URL exactly as `.git/config` stores it, userinfo included
 * (`https://user:ghp_…@github.com/org/repo.git`), and `config --local --list` prints every setting
 * — of which `http.<url>.extraheader` holds a whole `Authorization:` line (the CI pattern) and
 * `credential.*` may hold a helper whose command embeds a token. Reading a repository is what this
 * tool is FOR; photographing a live token on the way out is not part of the answer, and the answer
 * leaves the machine: it goes to the provider, and it is kept in the session file.
 *
 * Two mechanisms, and the difference between them is deliberate:
 *
 * - a URL is rewritten by SHAPE — scheme, userinfo, `@` — so a host or a scheme nobody thought of
 *   is still masked, and the answer keeps what the model actually needs (host and path, i.e. "the
 *   remote is GitHub"). A userinfo with NO password in it is a username (`ssh://git@…`) and is left
 *   alone — EXCEPT over http(s), where a bare userinfo is the token-as-username form
 *   (`https://ghp_…@github.com/org/repo.git`) and is masked like a password. The scp form
 *   `git@host:org/repo` has no userinfo at all.
 * - a KEY is recognised by NAME, which is a list, and a list can miss. It is short, and it is not a
 *   boundary any guarantee rests on: this tool's promise is that it cannot WRITE, and the README
 *   states the key file's plaintext as plainly as this comment does. What a short list buys is the
 *   ACCIDENT — the common case, which is a token pasted into a clone URL and an `extraheader` line
 *   from CI.
 *
 * One hole is LEFT OPEN on purpose and named so it is not mistaken for a closed one: a config value
 * may contain an escaped newline, and a value broken across two lines is masked by NAME on its first
 * line only (URL masking still reaches the rest, because a URL is a shape). Closing it means switching
 * the operation to `--null` and re-parsing the whole stream — an argv change, not a regex — and the
 * leak it leaves is not the accidental one: a token pasted in by hand sits on one line. Same for
 * anything a repository COMMITS: `Git` is not where a secret is read from, `Read` is, and `Read` shows
 * a file as it is because a viewer that redacts is a viewer that lies about what is on disk. The
 * honest version of that sentence belongs in the README, and it is there.
 */

/** `scheme://user:secret@host` → `scheme://***@host`, anywhere in the text.
 *
 * The userinfo class is GREEDY to the LAST `@` before a `/`, not the first: a password may contain
 * an `@` (`https://user:p@ss@host`), which is legal in a URL and is what a hand-edited
 * `.git/config` produces, and stopping at the first `@` would publish the tail of the secret as
 * `https://***@ss@host`. `/` and whitespace still fence it, so an `@` inside a PATH
 * (`https://host/a@b`) is not userinfo at all: the class cannot cross the slash.
 *
 * This rule leaves NO survivor in the mutation matrix, and that is the point of the greedy class: the
 * ONE survivor recorded in `tests/mutation/survivors-baseline.json` from this module is the `$` of
 * `HTTP_SCHEME` below, with the reason written next to it. */
const URL_USERINFO = /([a-z][a-z0-9+.-]*:\/\/)([^/\s]*)@/gi;

/** Over http(s) a userinfo is a credential even when it has no `:` in it (the token-as-username
 * clone URL), while over ssh it is the login name. Tested on the TAIL of the scheme group, because
 * git keys put the URL after a prefix (`url.https://…`) and the class happily eats that dot.
 *
 * The `$` is an EQUIVALENT mutant (it is in the baseline): the group this is applied to always ends
 * with `://` by construction — `[a-z][a-z0-9+.-]*:\/\/` — so there is nothing an unanchored match
 * could find that the anchored one misses. The `?` is NOT equivalent and is pinned by a test: without
 * it a plain `http://token@host` clone URL stops being masked. */
const HTTP_SCHEME = /https?:\/\/$/i;

/** Where a value is a secret rather than a setting. */
const SECRET_KEY =
  /^(?:credential\.|.*extraheader$|(?:.*\.)?(?:password|passwd|token|secret|apikey|api_key|accesstoken)$)/i;

/** What a hidden value is replaced with: a word, not an empty string, so the model can tell "this
 * repository HAS one" from "this setting is not set". */
export const REDACTED = "[redacted]";

/** Mask the password in every URL of `text`, and leave every other character where it was. An
 * EMPTY userinfo (`https://@host`) is masked into nothing — there is no secret in it, and inventing
 * a redaction where nothing was hidden is the same mistake as leaking one. */
export function maskUrlCredentials(text: string): string {
  return text.replace(URL_USERINFO, (all, scheme: string, userinfo: string) =>
    userinfo && (userinfo.includes(":") || HTTP_SCHEME.test(scheme)) ? `${scheme}***@` : all,
  );
}

/** True when the VALUE of this key is a credential. Case-insensitive: git's keys are, and an
 * `HTTP.https://…/.EXTRAHEADER` would be honoured by git. */
export function isSecretKey(key: string): boolean {
  return SECRET_KEY.test(key.trim());
}

/** `remote -v`: one `name<TAB>url (fetch|push)` per remote and direction. The rewrite is
 * separator-agnostic (a regex over the text), so it does not need to know where lines end. */
export function redactRemotes(raw: string): string {
  return maskUrlCredentials(raw);
}

/** ONE record of `config --local --list -z`: `key\nvalue`, NUL-separated on the stream. The split is
 * at the FIRST `\n`, so a value that CONTAINS newlines never moves the boundary between the key and
 * its value. That boundary is the whole reason the argv carries `-z`: see `redactSettings`.
 *
 * The key is KEPT — "this repository has an `extraheader`" is a fact the model may need, the value is
 * not. The KEY is masked too, and for the same reason the value is: `url.https://ghp_…@host/.insteadOf`
 * puts the token in the NAME, and a redactor that only looks past the separator would print it. The
 * decision is taken on the RAW key, so a secret stays secret however its own text was rewritten. */
export function redactConfigRecord(record: string): string {
  const [rawKey, ...value] = record.split("\n");
  // No separator: git printed a KEY with no value (`[section]` + a bare name is a real setting, and
  // `true` is not the same claim as `""`). Keep its shape — adding an `=` would invent a value.
  if (value.length === 0) return maskUrlCredentials(rawKey);
  const key = maskUrlCredentials(rawKey);
  if (isSecretKey(rawKey)) return `${key}=${REDACTED}`;
  // A non-secret value may still CONTAIN newlines (git stores them verbatim): show them escaped, so
  // one record stays one line for the page arithmetic and for the reader who counts settings.
  return `${key}=${maskUrlCredentials(value.join("\n")).replace(/\r?\n/g, "\\n")}`;
}

/** `config --local --list -z`: the whole stream → one line per record, in git's order.
 *
 * The records are NUL-separated because a VALUE may contain a newline — `http.<url>.extraheader`
 * holding a multi-line credential is the real case — and git's line-shaped `--list` cannot say where
 * one ends: the second line of that secret arrived as a bare line (no `=`, no URL) and was published,
 * a leak wearing the costume of a setting. With `-z` the record is the boundary, so the redactor never
 * has to guess, and the page count is the number of entries git printed. */
export function redactSettings(raw: string): string[] {
  return raw
    .split("\0")
    .filter((record) => record !== "")
    .map(redactConfigRecord);
}

/** `config --local <key>`: the bare value. An unset key stays unset — `""` in, `""` out — so the
 * renderer's "not set in this repository's local config" is still the answer and not a redaction.
 *
 * `key` is `unknown` because the caller passes an argv field: when neither `list` nor `get` was asked
 * for there is no name to test, and a key-less call must mask URLs and NOT turn the value into a
 * redaction — "I have no name" is not "this is a secret". */
export function redactConfigValue(key: unknown, raw: string): string {
  if (!raw.trim()) return raw;
  return typeof key === "string" && isSecretKey(key) ? REDACTED : maskUrlCredentials(raw);
}
