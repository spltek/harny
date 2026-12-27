# Verifying the `Git` tool

How the read-only git tool is proven, what each number means, and which mutants are still alive
and why. The tool itself is documented in `CHANGELOG.md`; this file is about the **evidence**.

One idea runs through all of it: a number is a **search tool**, not a result. The mutation score
says where to look; a hole is closed only after the mutant has been applied to the source and the
suite run, because a mutant that cannot change behaviour and a hole are the same reading on a
report.

---

## The surface

Seven modules, no shell, no passthrough:

| Module          | Lines | Owns                                                                                                                                                                                   |
| --------------- | ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `git-tool.ts`   | 476   | the tool: one `execute`, the sandbox, the error contract, `runArgv`                                                                                                                    |
| `git-args.ts`   | 671   | validation (typed parameters, path shape, ref shape) and the **exact argv** per operation                                                                                              |
| `git-format.ts` | 656   | the parsers and the `RENDERERS` table: git's output → a page                                                                                                                           |
| `git-redact.ts` | 130   | the one place that decides what a caller may not read back: a URL's userinfo over `http(s)` (by shape, greedy to the last `@`) and a setting's value or its URL-bearing name (by name) |
| `git-paths.ts`  | 77    | the two directions of root ↔ workspace translation                                                                                                                                     |
| `git-patch.ts`  | 37    | rewriting a patch's paths, never its body                                                                                                                                              |
| `paging.ts`     | 186   | the page arithmetic, which knows nothing about git                                                                                                                                     |

**15 operations** (`info`, `status`, `diff`, `log`, `show`, `blame`, `branches`, `tags`, `files`,
`grep`, `mergeBase`, `object`, `remotes`, `config`, `reflog`) with a fixed argv each. The model
supplies `rev`, `path`, `pattern` and the page; a value starting with `-` is refused as an option,
a path that resolves outside the repository is refused with the root it measured.

`Git` is a READ tool, so the redaction is the one place where it lies on purpose — and only about
credentials. The rule is shape-and-scheme, not a keyword list: an `http(s)` URL's userinfo is masked
(`https://***@host`, which also covers the token-as-username clone URL) while an `ssh`/`git` one
keeps its login name, the password class runs to the LAST `@` so a password containing `@` is not
half published, and a setting is masked by the name of its KEY (`extraheader`, `credential.*`) _and_
by a URL sitting in that name (`url.https://tok@host/.insteadOf`). Everything else — `user.name=Ada`,
a path with an `@` in it, an unset key — comes back as it is, because a redactor that eats ordinary
output is a redactor the model learns to distrust.

---

## What the tests lock (380 tests, 9 files)

| File                        | Tests | Locks                                                                                    |
| --------------------------- | ----- | ---------------------------------------------------------------------------------------- |
| `git-tool.test.ts`          | 95    | every operation against a **real repository**: no NUL, no write, stable across two calls |
| `git-format.test.ts`        | 94    | the parsers row by row: `--stat` columns, ref/status/tag tables, the page footer         |
| `git-args.test.ts`          | 110   | the argv of every operation, the refusals, `ANSWER_EXIT_CODES`, the sentinel `limit + 1` |
| `git-tool-failures.test.ts` | 44    | every failure branch through the injected runner, and which parameter it blames          |
| `paging.test.ts`            | 18    | page arithmetic: total, range, next hint, "at least", plural, the budget                 |
| `git-redact.test.ts`        | 9     | the shapes and the names, and that the fact around a secret survives it                  |
| `git-patch.test.ts`         | 3     | a rewrite that touches headers and not bodies                                            |
| `git-paths.test.ts`         | 2     | both directions, on a monorepo layout                                                    |

Six contracts are pinned as **behaviour**, not prose:

1. **argv.** One template per operation, asserted as an array — `mergeBase { a, b }` is
   `git merge-base a b`, and no test asserts a description.
2. **Read-only.** After the whole harness has run, the index, `HEAD` and the worktree are
   byte-identical. `GIT_OPTIONAL_LOCKS=0`, `GIT_PAGER=cat`, `GIT_TERMINAL_PROMPT=0`.
3. **Paths.** The model speaks workspace-relative, git answers repository-relative; the sandbox
   refuses a path outside the root and `--no-index`, and the refusal names the root it measured.
4. **Pages.** The footer is the line a reader trusts about what was lost, so it is never the line
   that gets cut: a page shrinks (row by row, block by block) until the footer fits, and stops at
   **one** row. A page that is the whole history says neither `at least` nor `use offset`.
5. **Errors.** One sentence, naming the parameter **the caller sent** — never `fatal:` leaking
   from stderr, and never a name git complained about that the caller did not type. Exit codes
   0/1 are answers (`grep` found nothing, `mergeBase --is-ancestor` no), listed in
   `ANSWER_EXIT_CODES`.
6. **Redaction.** `remotes` and `config` are asserted on both halves at once — the secret is gone
   **and** the fact around it survives (`https://***@example.com/org/repo.git`,
   `http…extraheader=[redacted]`, `user.name=Ada`) — because a redactor that eats ordinary settings
   passes a suite written only from the list of secrets. The name list is short on purpose and says
   so: it is accident control, not a boundary. The `config` argv carries `-z`, and a test asserts it:
   a value may contain a **newline**, and with the line-shaped `--list` the continuation of a
   `extraheader` arrived as a bare line — no `=`, no URL — and was published. NUL records make the
   boundary git's statement, so the redactor reads `key\nvalue` and never guesses; the page counts
   records, which is why a two-line value is one setting in the footer and not two.

---

## Mutation testing

The seven modules are mutated by `tests/mutation/git.conf.json` (vitest runner, `concurrency: 4`,
`timeoutMS: 60000`). The `Git` tool's own `definition` prose — 167 mutants of English the model
reads and no code observes — is excluded with `Stryker disable all` instead of being pinned by a
schema snapshot; the structural claims that matter are asserted where a rewording cannot break
them.

```
npm run mutate -- git          # 4 minutes: Stryker, then the gate over .cache/mutation/mutation.json
```

### Measured

| File            | Score       | Mutants | Killed | Timeout | Survived | No cov. |
| --------------- | ----------- | ------- | ------ | ------- | -------- | ------- |
| **all seven**   | **97.07 %** | 1 982   | 1 911  | 13      | 54       | 4       |
| `git-args.ts`   | 99.86 %     | 740     | 739    | 0       | 1        | 0       |
| `paging.ts`     | 99.07 %     | 107     | 104    | 2       | 1        | 0       |
| `git-paths.ts`  | 100 %       | 44      | 44     | 0       | 0        | 0       |
| `git-tool.ts`   | 96.79 %     | 249     | 241    | 0       | 7        | 1       |
| `git-format.ts` | 94.05 %     | 740     | 685    | 11      | 41       | 3       |
| `git-redact.ts` | 98.28 %     | 58      | 57     | 0       | 1        | 0       |
| `git-patch.ts`  | 93.18 %     | 44      | 41     | 0       | 3        | 0       |

`git-tool.ts` is scored on 249 of its 416 mutants (167 ignored, see above).

**Timeouts count as detected**, and they are a kind of kill: the shrunk-budget loops
(`windowed`, `blobRegion`, `pagedBlocks`) mutate into loops that never terminate, so the 60 s
timeout is the machine confirming the loop no longer converges. The gate deliberately ignores them
as _holes_ — a slow machine turns a killed loop into a timeout and back, and a gate that trips on
that is a coin flip.

### The gate

`thresholds` are a floor, not the contract: `break: 96.6` fails a run that loses a point, which
in practice means "a module was refactored and nothing tests it". The real gate is
`build/scripts/mutation-gate.mjs`, which compares the **survivors** (identity = file + mutator +
replacement, never a position, so a `git mv` cannot red-light it) against
`tests/mutation/survivors-baseline.json`. Today: **33 known hole groups, 0 new**.

---

## The residue, and why it stays

54 survivors + 4 no-coverage collapse into 33 identities. Each was checked the only way that
settles it: applied to the source, suite run.

**Equivalent — the mutant cannot change the answer (25):**

- `git-patch.ts` 26/28/30 — dropping the `$` anchor. `.+` is greedy to the end of the line and
  every input is one line; `.` does not cross `\n`.
- `git-redact.ts` 56 — dropping the `$` of the http(s) test. It is applied to the scheme group the
  URL regex just matched, and that group ends with `://` by construction, so an unanchored match has
  nothing extra to find.
- Loop bounds read one past the end (`i <= records.length`, `end <= lines.length`,
  `size >= 1`, `out.length >= max`, `slice.length >= 1`): the extra iteration reads `undefined`,
  which the body skips, or annotates a string of **exactly** `cap` characters — pinning it means
  pinning the cap.
- `?? ""` / `?? []` on values that are only ever `join`ed or spread into an empty list, and one
  `refTable` arm whose empty cells the caller already prints for a real stream.
- `unresolved[1].trim()` — the value is looked up with `includes`, so a padded capture and a
  trimmed one produce the same sentence.
- `git-format.ts` 351 — the `next` hint. Not equivalent but **pinned in both directions** from
  outside: with `next = ""` forced, three tests fail; the survivors on that line are positional
  noise from the instrumentation of the same ternary.

**Real gaps, deliberately left (8):** regex microloops that no real git output reaches
(`\s*` vs `\s` at `git-tool.ts` 78/82, `^\s\d+ files` at 265, the graph anchor at 268,
`COMMIT_HEADER`'s `^` at 487), `splitPatch`'s trailing-blank trim when a single block already
ends clean, and the `(no output)` net for a renderer that returns nothing.

Closing any of them is a test that feeds git output which cannot occur — which is why they are
listed here instead of being chased: a test for impossible input pins an accident.

---

## Doing this again

1. `npx vitest run --config tests/vitest.config.mts` — the suite must be green first.
2. `npm run mutate -- git` — it runs Stryker and then the no-new-survivor gate, and it refuses to
   start while `tests/mutation/git.conf.json` is not what `tests/mutation/configs.json` renders.
   Check the timestamp of `.cache/mutation/mutation.json` before reading it: a `--mutate`-scoped
   run does not always rewrite it, and a hand-run `npx stryker` skips the gate.
3. For every survivor: **apply it**, run the tests, then decide. A survivor that survives the
   suite is a hole; one that fails a test is instrumentation noise.
4. `npm run mutate -- git --update` once today's holes are understood, so the next run reports
   only what is **new**.
