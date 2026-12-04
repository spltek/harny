import { describe, it, expect } from "vitest";
import {
  isSecretKey,
  maskUrlCredentials,
  REDACTED,
  redactConfigRecord,
  redactConfigValue,
  redactRemotes,
  redactSettings,
} from "./git-redact";

/**
 * The two shapes are tested differently on purpose: a URL is a REWRITE (its rule is the shape of the
 * text, so the assertion is about the text), a key is a LIST (its rule is a name, so the assertion is
 * about the names the list claims to cover AND about the ones it must not — a redactor that ate
 * `user.name` would look perfect in a test written only from the list of secrets).
 */
describe("git-redact", () => {
  it("masks the password in a URL and keeps the host, the path and the username", () => {
    expect(maskUrlCredentials("https://ada:ghp_secret@example.com/org/repo.git")).toBe(
      "https://***@example.com/org/repo.git",
    );
    // A userinfo with no `:` is a USERNAME, which is in every published clone URL and is not a
    // secret: masking it would make the answer worse for no gain.
    expect(maskUrlCredentials("ssh://git@example.com/org/repo.git")).toBe("ssh://git@example.com/org/repo.git");
    // The scp form has no userinfo at all, and a plain string has no URL in it.
    expect(maskUrlCredentials("git@example.com:org/repo.git")).toBe("git@example.com:org/repo.git");
    expect(maskUrlCredentials("no url here")).toBe("no url here");
    // Any scheme, and every occurrence: the rule is the shape, not a list of hosts.
    expect(maskUrlCredentials("x=https://a:b@h/1 y=ftp://c:d@h/2")).toBe("x=https://***@h/1 y=ftp://***@h/2");
    // Idempotent: masking an already-masked URL does not stack stars.
    expect(maskUrlCredentials(maskUrlCredentials("https://a:b@h/x"))).toBe("https://***@h/x");
  });

  it("masks past an `@` inside the secret, and does not invent userinfo where there is none", () => {
    // A password may CONTAIN an `@` (legal in a URL, and what a hand-edited `.git/config` gives).
    // Stopping at the first `@` would publish the tail of the secret as `https://***@ss@host` — the
    // leak that looks like a redaction.
    expect(maskUrlCredentials("https://ada:p@ss@example.com/x")).toBe("https://***@example.com/x");
    expect(maskUrlCredentials("https://ada:p@ss@example.com/x")).not.toContain("ss@");
    // An `@` AFTER a `/` is in the path, not in the userinfo: the class cannot cross a slash, so a
    // path that contains an email address is left alone.
    expect(maskUrlCredentials("https://example.com/~user/a@b.txt")).toBe("https://example.com/~user/a@b.txt");
    // An empty userinfo is not a credential either.
    expect(maskUrlCredentials("https://@example.com/x")).toBe("https://@example.com/x");
    // ...but a BARE userinfo over http(s) IS one: the token-as-username clone URL is a form people
    // actually use, and "no colon" is not "not a secret" — over ssh it is the login name, which is
    // why the two schemes are treated differently and the ssh case above is still left alone.
    expect(maskUrlCredentials("https://ghp_token@example.com/x.git")).toBe("https://***@example.com/x.git");
    expect(maskUrlCredentials("https://ghp_token@example.com/x.git")).not.toContain("ghp_token");
    // Both http schemes: a self-hosted git over plain http is exactly where a token is pasted.
    expect(maskUrlCredentials("http://ghp_token@example.com/x.git")).toBe("http://***@example.com/x.git");
    expect(maskUrlCredentials("git://git@example.com/x.git")).toBe("git://git@example.com/x.git");
    // The scheme's own text is kept as it was written — git is case-insensitive, a caller is not.
    expect(maskUrlCredentials("HTTPS://ada:p@example.com/x")).toBe("HTTPS://***@example.com/x");
    // Passwords are not ASCII: the class is "anything but `/` and whitespace", not `\w`.
    expect(maskUrlCredentials("https://usér:pàss@example.com/x")).toBe("https://***@example.com/x");
  });

  it("masks a URL in the KEY of a setting, where a token also ends up", () => {
    // `url.<base>.insteadOf` is how a token is wired into every https git command, and the token sits
    // in the NAME: a redactor that only rewrites the right-hand side of the separator prints it.
    expect(redactConfigRecord("url.https://ghp_secret@example.com/.insteadOf\nhttps://example.com/")).toBe(
      "url.https://***@example.com/.insteadOf=https://example.com/",
    );
    expect(redactConfigRecord("url.https://ghp_secret@example.com/.insteadOf\nhttps://example.com/")).not.toContain(
      "ghp_secret",
    );
    // Both halves at once, and the secret key is decided on the RAW name, not on the masked one.
    expect(redactConfigRecord("http.https://ghp_x@example.com/.extraheader\nAUTHORIZATION: basic c2VjcmV0")).toBe(
      `http.https://***@example.com/.extraheader=${REDACTED}`,
    );
  });

  it("names the settings whose VALUE is a credential, case-insensitively", () => {
    for (const key of [
      "credential.helper",
      "credential.https://example.com.username",
      "http.https://example.com/.extraheader",
      "http.extraheader",
      "HTTP.https://example.com/.EXTRAHEADER",
      "remote.origin.password",
      "auth.token",
      "api.key.apikey",
      "some.secret",
      "x.accesstoken",
      "  credential.helper  ",
    ]) {
      expect(isSecretKey(key), key).toBe(true);
    }
    // The ordinary settings an answer is MADE of must survive.
    for (const key of [
      "user.name",
      "user.email",
      "core.repositoryformatversion",
      "branch.main.remote",
      "remote.origin.url",
      "core.fsmonitor",
    ]) {
      expect(isSecretKey(key), key).toBe(false);
    }
  });

  it("matches a NAME, not a substring — the anchors are the whole meaning of the list", () => {
    // Each key below CONTAINS a word from the list and is NOT a credential setting: `extraheaders`
    // (plural) is not `extraheader`, a `password` in the middle of a name is not the password
    // setting, and `credential.` is anchored to the START of the key. Dropping an anchor is the
    // classic way a name list starts eating settings it was never meant to see — and the opposite
    // mistake is the one that leaks: the prefix `(?:.*\.)?` has to stay OPTIONAL, or a key that is
    // exactly `password` (git honours it) stops being redacted.
    expect(isSecretKey("http.https://example.com/.extraheaders")).toBe(false);
    expect(isSecretKey("password.hint")).toBe(false);
    expect(isSecretKey("user.credential.note")).toBe(false);
    expect(isSecretKey("password")).toBe(true);
    expect(isSecretKey("token")).toBe(true);
  });

  it("redacts a setting's value but not its key, and masks URLs in ordinary settings", () => {
    expect(redactConfigRecord("user.name\nAda")).toBe("user.name=Ada");
    expect(redactConfigRecord("http.https://example.com/.extraheader\nAUTHORIZATION: basic c2VjcmV0")).toBe(
      `http.https://example.com/.extraheader=${REDACTED}`,
    );
    expect(redactConfigRecord("credential.helper\n!echo password=ghp_secret")).toBe(`credential.helper=${REDACTED}`);
    // A URL lives in an ORDINARY key: that is the half a key list cannot cover and the shape can.
    expect(redactConfigRecord("remote.origin.url\nhttps://ada:ghp_secret@example.com/x.git")).toBe(
      "remote.origin.url=https://***@example.com/x.git",
    );
    // A key with NO value keeps its shape (git means `true`, and `=""` would be a different claim)
    // and still loses a password if its name is a URL carrying one.
    expect(redactConfigRecord("harny.bare")).toBe("harny.bare");
    expect(redactConfigRecord("url.https://a:b@h/.insteadOf")).toBe("url.https://***@h/.insteadOf");
  });

  it("keeps ONE record on ONE line, so a value with a newline cannot pass for a setting", () => {
    // The leak the line-shaped `--list` had: a second line arrives bare (no `=`, no URL) and is
    // published. With `-z` the record is the boundary, and the separator is the FIRST newline only.
    expect(redactConfigRecord("http.https://h/.extraheader\nauth: a\nLEAKPART")).toBe(
      `http.https://h/.extraheader=${REDACTED}`,
    );
    // A non-secret value keeps its characters, escaped: the page counts records, so a value that
    // spilled onto a second line would count as a setting that does not exist. A Windows checkout
    // gives `\r\n` inside the VALUE (git's `-z` separates with a bare `\n` whatever the platform),
    // and the escaped form must be the same one.
    expect(redactConfigRecord("harny.multi\na\nb")).toBe("harny.multi=a\\nb");
    expect(redactConfigRecord("harny.multi\na\r\nb")).toBe("harny.multi=a\\nb");
    expect(redactConfigRecord("remote.origin.url\nhttps://a:b@h/x\nnote")).toBe(
      "remote.origin.url=https://***@h/x\\nnote",
    );
  });

  it("redacts a whole `-z` STREAM, one line per record, in git's order", () => {
    // The count the page reports is the length of this array, so the redactor must give back exactly
    // one line per record — including the secret whose value has a newline in it, which is ONE record.
    const raw = "user.name\nAda\0credential.helper\n!echo ghp_x\0harny.multi\na\nb\0";
    expect(redactSettings(raw)).toEqual(["user.name=Ada", `credential.helper=${REDACTED}`, "harny.multi=a\\nb"]);
    expect(redactSettings("user.name\nAda\0")).toHaveLength(1);
    expect(redactSettings("")).toEqual([]);
    // An empty trailing record is git's terminator, not a setting.
    expect(redactSettings("user.name\nAda\0\0")).toEqual(["user.name=Ada"]);
    // CRLF inside a value (a Windows checkout) changes no count and leaks nothing.
    const crlf = "user.name\nAda\0credential.helper\n!echo ghp_x\r\nsecond\0";
    expect(redactSettings(crlf)).toHaveLength(2);
    expect(redactSettings(crlf).join("\n")).not.toContain("ghp_x");
  });

  it("redacts a single key's value, and leaves an UNSET key unset", () => {
    expect(redactConfigValue("credential.helper", "!echo ghp_secret\n")).toBe(REDACTED);
    expect(redactConfigValue("user.name", "Ada\n")).toBe("Ada\n");
    expect(redactConfigValue("remote.origin.url", "https://a:b@h/x\n")).toBe("https://***@h/x\n");
    // "" must stay "": the renderer turns it into "not set in this repository's local config", and a
    // redaction there would report a credential that does not exist — sending the model looking.
    expect(redactConfigValue("credential.helper", "")).toBe("");
    expect(redactConfigValue("credential.helper", "\n")).toBe("\n");
  });

  it("masks the credentials of `remote -v`, one line per remote and direction", () => {
    const raw =
      "origin\thttps://ada:ghp_secret@example.com/org/repo.git (fetch)\n" +
      "origin\thttps://ada:ghp_secret@example.com/org/repo.git (push)\n" +
      "upstream\tgit@example.com:other/repo.git (push)\n";
    const out = redactRemotes(raw);
    expect(out).not.toContain("ghp_secret");
    expect(out).toContain("https://***@example.com/org/repo.git (fetch)");
    expect(out).toContain("https://***@example.com/org/repo.git (push)");
    expect(out).toContain("git@example.com:other/repo.git (push)");
  });
});
