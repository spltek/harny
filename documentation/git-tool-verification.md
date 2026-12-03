# Verifying the `Git` tool

How the read-only git tool is proven, what each number means, and which mutants are still alive
and why. The tool itself is documented in `CHANGELOG.md`; this file is about the **evidence**.

One idea runs through all of it: a number is a **search tool**, not a result. The mutation score
says where to look; a hole is closed only after the mutant has been applied to the source and the
suite run, because a mutant that cannot change behaviour and a hole are the same reading on a
report.

---

## The surface

Six modules, no shell, no passthrough:

| Module          | Lines | Owns                                                                                      |
| --------------- | ----- | ----------------------------------------------------------------------------------------- |
| `git-tool.ts`   | 430   | the tool: one `execute`, the sandbox, the error contract, `runArgv`                       |
| `git-args.ts`   | 671   | validation (typed parameters, path shape, ref shape) and the **exact argv** per operation |
| `git-format.ts` | 650   | the parsers and the `RENDERERS` table: git's output → a page                              |
| `git-paths.ts`  | 60    | the two directions of root ↔ workspace translation                                        |
| `git-patch.ts`  | 37    | rewriting a patch's paths, never its body                                                 |
| `paging.ts`     | 186   | the page arithmetic, which knows nothing about git                                        |

**15 operations** (`info`, `status`, `diff`, `log`, `show`, `blame`, `branches`, `tags`, `files`,
`grep`, `mergeBase`, `object`, `remotes`, `config`, `reflog`) with a fixed argv each. The model
supplies `rev`, `path`, `pattern` and the page; a value starting with `-` is refused as an option,
a path that resolves outside the repository is refused with the root it measured.

---

## What the tests lock (359 tests, 7 files)

| File                        | Tests | Locks                                                                                    |
| --------------------------- | ----- | ---------------------------------------------------------------------------------------- |
| `git-tool.test.ts`          | 103   | every operation against a **real repository**: no NUL, no write, stable across two calls |
| `git-format.test.ts`        | 98    | the parsers row by row: `--stat` columns, ref/status/tag tables, the page footer         |
| `git-args.test.ts`          | 84    | the argv of every operation, the refusals, `ANSWER_EXIT_CODES`, the sentinel `limit + 1` |
| `git-tool-failures.test.ts` | 40    | every failure branch through the injected runner, and which parameter it blames          |
| `paging.test.ts`            | 18    | page arithmetic: total, range, next hint, "at least", plural, the budget                 |
| `git-patch.test.ts`         | 6     | a rewrite that touches headers and not bodies                                            |
| `git-paths.test.ts`         | 2     | both directions, on a monorepo layout                                                    |

Five contracts are pinned as **behaviour**, not prose:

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

---

## Mutation testing

The six modules are mutated by `tests/mutation/git.conf.json` (vitest runner, `concurrency: 4`,
`timeoutMS: 60000`). The `Git` tool's own `definition` prose — 164 mutants of English the model
reads and no code observes — is excluded with `Stryker disable all` instead of being pinned by a
schema snapshot; the structural claims that matter are asserted where a rewording cannot break
them.

```
npx stryker run tests/mutation/git.conf.json     # 4 minutes, writes .cache/mutation/mutation.json
node build/scripts/mutation-gate.mjs git         # fails on a survivor the baseline does not know
```

### Measured

| File            | Score       | Mutants | Killed | Timeout | Survived | No cov. |
| --------------- | ----------- | ------- | ------ | ------- | -------- | ------- |
| **all six**     | **97.02 %** | 1 911   | 1 854  | 13      | 53       | 4       |
| `git-args.ts`   | 99.86 %     | 739     | 738    | 0       | 1        | 0       |
| `paging.ts`     | 99.07 %     | 107     | 104    | 2       | 1        | 0       |
| `git-paths.ts`  | 100 %       | 43      | 43     | 0       | 0        | 0       |
| `git-tool.ts`   | 96.65 %     | 239     | 231    | 0       | 7        | 1       |
| `git-format.ts` | 94.05 %     | 739     | 684    | 11      | 41       | 3       |
| `git-patch.ts`  | 93.18 %     | 44      | 41     | 0       | 3        | 0       |

`git-tool.ts` is scored on 239 of its 403 mutants (164 ignored, see above).

**Timeouts count as detected**, and they are a kind of kill: the shrunk-budget loops
(`windowed`, `blobRegion`, `pagedBlocks`) mutate into loops that never terminate, so the 60 s
timeout is the machine confirming the loop no longer converges. The gate deliberately ignores them
as _holes_ — a slow machine turns a killed loop into a timeout and back, and a gate that trips on
that is a coin flip.

### The gate

`thresholds` are a floor, not the contract: `break: 96.5` fails a run that loses a point, which
in practice means "a module was refactored and nothing tests it". The real gate is
`build/scripts/mutation-gate.mjs`, which compares the **survivors** (identity = file + mutator +
replacement, never a position, so a `git mv` cannot red-light it) against
`tests/mutation/survivors-baseline.json`. Today: **32 known hole groups, 0 new**.

---

## The residue, and why it stays

53 survivors + 4 no-coverage collapse into 32 identities. Each was checked the only way that
settles it: applied to the source, suite run.

**Equivalent — the mutant cannot change the answer (24):**

- `git-patch.ts` 26/28/30 — dropping the `$` anchor. `.+` is greedy to the end of the line and
  every input is one line; `.` does not cross `\n`.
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
2. `npx stryker run tests/mutation/git.conf.json` — check the timestamp of
   `.cache/mutation/mutation.json` before reading it: a `--mutate`-scoped run does not always
   rewrite it.
3. For every survivor: **apply it**, run the tests, then decide. A survivor that survives the
   suite is a hole; one that fails a test is instrumentation noise.
4. `node build/scripts/mutation-gate.mjs git --update` once today's holes are understood, so the
   next run reports only what is **new**.
