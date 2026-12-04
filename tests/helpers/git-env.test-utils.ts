/**
 * The environment a git FIXTURE runs under — one owner, so its Windows trap is documented once.
 *
 * The suite builds real repositories (`git init`, commits, worktrees) and asks the tool to
 * describe them. What must NOT reach those fixtures is the machine's own git configuration: a
 * `user.name` or a `commit.gpgsign` inherited from the developer's dotfiles makes a repository
 * the suite does not describe. Every `GIT_*` variable is therefore dropped and the global config
 * file is pointed at something empty.
 *
 * "Something empty" is the part that has a wrong answer which looks right: `os.devNull`.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const EMPTY_CONFIG = path.join(mkdtempSync(path.join(tmpdir(), "harny-gitcfg-")), "gitconfig");
writeFileSync(EMPTY_CONFIG, "");
process.once("exit", () => rmSync(path.dirname(EMPTY_CONFIG), { recursive: true, force: true }));

/**
 * An empty file to hand git as `GIT_CONFIG_GLOBAL`.
 *
 * `os.devNull` is the obvious spelling and it is Windows-red: there it is `\\.\nul`, a
 * device-namespace path whose `access()` answers EINVAL, so git dies with
 * `fatal: unable to access '\\.\nul': Invalid argument` before it has opened a single object — and
 * EVERY fixture in the file dies with it, unread, on the one runner nobody develops on. A real,
 * empty file says "no global config" in a spelling all three platforms agree on, and the test in
 * `git-tool.test.ts` pins it as a FILE rather than a device.
 */
export const emptyGitConfig = (): string => EMPTY_CONFIG;

/** A clean env for the fixtures: no inherited `GIT_*`, no system config, a fixed identity. */
export function fixtureGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = emptyGitConfig();
  // Pinned, not inherited: an identity is part of what a commit IS, so the fixtures must not
  // change shape with whoever runs them.
  env.GIT_AUTHOR_NAME = "Ada Lovelace";
  env.GIT_AUTHOR_EMAIL = "ada@example.com";
  env.GIT_COMMITTER_NAME = "Ada Lovelace";
  env.GIT_COMMITTER_EMAIL = "ada@example.com";
  return env;
}
