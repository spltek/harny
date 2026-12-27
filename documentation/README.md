# documentation/

Written for humans: how this tree is released, upgraded and measured. Nothing here is loaded at
runtime — the extension reads its settings from the editor, not from this folder. `README.md` at the
repo root is the guide; these files are the reference it links to.

| File                                                 | What it is                                                                                                                                                      |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [RELEASE.md](RELEASE.md)                             | The release guide: versioning, the `vX.Y.Z` tag, trusted publishing to Open VSX, the opt-in Marketplace step, pre-releases, troubleshooting.                    |
| [MIGRATIONS.md](MIGRATIONS.md)                       | The session-store schema: each `PRAGMA user_version` step, what it rewrites, and what an interrupted upgrade leaves behind.                                     |
| [git-tool-verification.md](git-tool-verification.md) | The measurement record behind the `Git` tool: the mutation score per module and how to re-measure it.                                                           |
| [config.example.jsonc](config.example.jsonc)         | A full settings file, annotated — the starting point for a machine you script.                                                                                  |
| [REFERENCE_TOOLS.json](REFERENCE_TOOLS.json)         | Tool definitions copied from the editor for schema reference. Not shipped, not read at runtime: `tests/guards/tool-inventory.test.ts` uses its name lists only. |

The list above is exact, and `tests/guards/documentation-index.test.ts` keeps it so: a file dropped
in this folder without a row here fails the suite, and so does a row for a file that is gone. The
point is not tidiness — a reference nobody can find is a reference that gets re-derived wrongly, and
this folder once carried a 574-line plan (`SLICING-PLAN.md`) whose Phase 0 was still unticked months
after the code had moved past it.
