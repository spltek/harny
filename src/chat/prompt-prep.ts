import type { LoadedSkill } from "../core/skills/types";

/**
 * Preparing the prompt the user typed: the `/skill` grammar, the reply it produces, and the two
 * small merges that decide what the MODEL reads versus what the BUBBLE shows.
 *
 * Nothing here touches a registry, a history or the view: the parse and the wording are pure, and
 * the provider only applies the result. That separation is the point — `/skill` is the one place
 * where the text the user typed is NOT what the model receives, and the difference is easy to get
 * wrong by exactly one newline, or by one skill name.
 */

/** What the text says to do with skills. */
export type SkillCommand = { kind: "none" } | { kind: "list" } | { kind: "apply"; name: string; task: string };

/** No task given: the instructions still apply to what the user is about to ask. */
export const DEFAULT_SKILL_TASK = "Apply this skill to the current task.";

/**
 * The manual skill activation grammar (it BYPASSES the model's own activation decision):
 *   `/skill <name> [task]` → inject that skill's instructions into the request
 *   `/skills` (or a bare `/skill`) → list the installed skills
 * Anything else — including a `/skill` in the middle of a sentence — is a normal prompt.
 */
export function skillCommand(text: string): SkillCommand {
  // `[\s\S]*` swallows the rest of the line, so the pattern needs no `$`.
  const m = /^\/(skill|skills)\b([\s\S]*)/i.exec(text.trim());
  if (!m) return { kind: "none" };
  const rest = m[2].trim();
  // `/skills` lists even with words after it; a bare `/skill` lists too (there is no name to use).
  if (m[1].toLowerCase() === "skills" || rest === "") return { kind: "list" };
  // The name ends at the first blank; the rest is the task, verbatim. Splitting on a single blank
  // and joining it back keeps the task's own spacing (the text is already trimmed, so the leading
  // blanks of the remainder are separators, not content).
  const [name, ...words] = rest.split(" ");
  return { kind: "apply", name, task: words.join(" ").trim() || DEFAULT_SKILL_TASK };
}

/** The catalog reply: what is installed, or how to install one. */
export function skillCatalogReply(installed: readonly LoadedSkill[]): string {
  return `🧩 **Skills**\n${
    installed.length
      ? installed.map((s) => `- \`${s.name}\`: ${s.description}`).join("\n")
      : "No skills installed. Install one with `npx skills add <repo> --skill <name> -a universal`."
  }`;
}

/** The reply for a name that is not installed: says which ones are. */
export function unknownSkillReply(name: string, installed: readonly LoadedSkill[]): string {
  return `❌ Unknown skill \`${name}\`. Installed: ${installed.map((s) => s.name).join(", ") || "(none)"}.`;
}

/**
 * The request with the skill's instructions inlined: the skill becomes the LEADING task, and the
 * user's own words follow it. The `<skill>` tag carries the directory, because the instructions
 * name their own resources by relative path.
 */
export function skillInjection(skill: LoadedSkill, task: string): string {
  return `Use the following skill instructions.\n\n<skill name="${skill.name}" dir="${skill.dir}">\n${skill.body}\n</skill>\n\n${task}`;
}

/**
 * Where the injection lands relative to the text the request already carries: the attachment context
 * inlined BEFORE the prompt is still part of it, so the skill goes above everything and the typed
 * text stays below. When there is nothing but the raw text, the injection IS the text.
 */
export function withInjection(injected: string, text: string, rawText: string): string {
  return text && text !== rawText ? `${injected}\n\n${text}` : injected;
}

/** The inlined attachment context in front of what the user typed (or the raw text alone). */
export function withAttachmentText(contextText: string | undefined, rawText: string): string {
  return contextText ? `${contextText}\n\n${rawText}` : rawText;
}
