# Security policy

Harny runs an AI agent with your files and your shell. Its security posture is written down rather
than implied — the table **What is guaranteed, and what is not** in the [README](README.md#what-is-guaranteed-and-what-is-not)
is the contract, and this file is how to report a hole in it.

## What is a vulnerability here

Something that breaks a row of that table, or that a user could not have known from the documentation:

- a file written, deleted or moved **in Analyze**, or a command executed there;
- a credential reaching the model (or the transcript) despite the redaction — a git `remote`, an
  `extraheader`, a `credential.*` value, a URL in a setting's name, a value carrying a newline;
- code from the repository executing during a read (a hook, a diff/textconv driver, a fsmonitor
  binary, a config picked up from the workspace instead of the pinned environment);
- `config.json`, `sessions.db` or its `-wal`/`-shm` readable by another account on the machine when
  Harny could have prevented it (the `0600` / `0700` bits, an install repaired on upgrade);
- a repository owned by another user being trusted instead of refused;
- a webview message that reaches something it should not (a route an attacker can drive from the
  rendered content), or a secret rendered into the panel/log where a screenshot would carry it;
- a documented guarantee that the code does not keep — a false claim in the README, in the docs site
  or in `docs/llms.txt` is a security report, because the whole posture is "stated, not implied".

## What is not

- **Harny is not a sandbox.** In Build the agent writes files and runs commands with your account's
  rights, and `Read` opens anything your account can open — including `config.json`, which holds the
  API key in plaintext. That is documented, and documented is not a bug.
- **Prompt injection from repository content.** A committed file can contain instructions; Harny
  hands content to a model and the model decides. Analyze exists because of this, not as a defence
  against it — switch modes deliberately.
- Anything that requires an attacker who already has your account (they can read the same files
  Harny can), your API key, or a malicious VS Code extension running with the same privileges.
- A model provider handling data you send it; that is between you and the provider.

## How to report

**Privately, through GitHub** — open a draft advisory at
<https://github.com/spltek/harny/security/advisories/new> ("Report a vulnerability" on the repository's
Security tab). Please do not open a public issue for a live vulnerability.

A useful report has: the version — the `Harny: …` line in the panel, the `.vsix` filename, or
`code --list-extensions --show-versions` — your OS, the mode you were in (Analyze or Build), the exact
steps, and what you expected instead; a row of the README table is the ideal reference.

## What happens next

This is a single-maintainer project, so there is no service-level promise: you get an
acknowledgement as soon as I see the report, an assessment once it is reproduced, and a fix released
as a patch version with an entry in [CHANGELOG.md](CHANGELOG.md) — with credit in the advisory unless
you prefer otherwise. If the report is a documentation claim that does not hold, the fix is the same
size of release: the claim changes, or the code does.

## Supported versions

Only the latest published release (Marketplace / Open VSX, or the newest `.vsix` on
[Releases](https://github.com/spltek/harny/releases)) gets fixes. Older versions are not patched —
upgrade before reporting if you can, and say so in the report if you cannot.
