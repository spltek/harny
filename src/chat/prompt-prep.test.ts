import { describe, expect, it } from "vitest";
import type { LoadedSkill } from "../core/skills/types";
import {
  DEFAULT_SKILL_TASK,
  skillCatalogReply,
  skillCommand,
  skillInjection,
  unknownSkillReply,
  withAttachmentText,
  withInjection,
} from "./prompt-prep";

const skill = (name: string, description = "does things"): LoadedSkill => ({
  name,
  description,
  dir: `/skills/${name}`,
  path: `/skills/${name}/SKILL.md`,
  body: `body of ${name}`,
});

describe("skillCommand", () => {
  it("reads a plain prompt as no command", () => {
    expect(skillCommand("fix the build")).toEqual({ kind: "none" });
    expect(skillCommand("please /skill use this")).toEqual({ kind: "none" });
    expect(skillCommand("/skillful thing")).toEqual({ kind: "none" });
    expect(skillCommand("")).toEqual({ kind: "none" });
  });

  it("lists on /skills, with or without words after it, and in any case", () => {
    expect(skillCommand("/skills")).toEqual({ kind: "list" });
    expect(skillCommand("/skills please")).toEqual({ kind: "list" });
    expect(skillCommand("  /SKILLS  ")).toEqual({ kind: "list" });
  });

  it("lists on a bare /skill: there is no name to use", () => {
    expect(skillCommand("/skill")).toEqual({ kind: "list" });
    expect(skillCommand("/skill   ")).toEqual({ kind: "list" });
  });

  it("applies a named skill with its task, keeping the words as typed", () => {
    expect(skillCommand("/skill review check the diff")).toEqual({
      kind: "apply",
      name: "review",
      task: "check the diff",
    });
    // The task keeps its internal spacing: it is the user's sentence, not a token list.
    expect(skillCommand("/skill review a  b")).toEqual({ kind: "apply", name: "review", task: "a  b" });
    // Blanks between the name and the task are separators, not part of the task.
    expect(skillCommand("/skill review    a  b")).toEqual({ kind: "apply", name: "review", task: "a  b" });
    // The whole name, not just its first letter.
    expect(skillCommand("/skill ab task")).toEqual({ kind: "apply", name: "ab", task: "task" });
  });

  it("applies a named skill with the default task when none is given", () => {
    expect(skillCommand("/skill review")).toEqual({
      kind: "apply",
      name: "review",
      task: DEFAULT_SKILL_TASK,
    });
    expect(skillCommand("/skill review   ")).toEqual({
      kind: "apply",
      name: "review",
      task: DEFAULT_SKILL_TASK,
    });
    expect(DEFAULT_SKILL_TASK).toBe("Apply this skill to the current task.");
  });
});

describe("skillCatalogReply", () => {
  it("lists the installed skills with their descriptions", () => {
    expect(skillCatalogReply([skill("review", "reviews code"), skill("test", "writes tests")])).toBe(
      "🧩 **Skills**\n- `review`: reviews code\n- `test`: writes tests",
    );
  });

  it("tells how to install one when there is none", () => {
    expect(skillCatalogReply([])).toBe(
      "🧩 **Skills**\nNo skills installed. Install one with `npx skills add <repo> --skill <name> -a universal`.",
    );
  });
});

describe("unknownSkillReply", () => {
  it("names the missing skill and the installed ones", () => {
    expect(unknownSkillReply("nope", [skill("review"), skill("test")])).toBe(
      "❌ Unknown skill `nope`. Installed: review, test.",
    );
  });

  it("says (none) when nothing is installed", () => {
    expect(unknownSkillReply("nope", [])).toBe("❌ Unknown skill `nope`. Installed: (none).");
  });
});

describe("skillInjection", () => {
  it("inlines the instructions with the directory and the task below them", () => {
    expect(skillInjection(skill("review"), "check the diff")).toBe(
      'Use the following skill instructions.\n\n<skill name="review" dir="/skills/review">\nbody of review\n</skill>\n\ncheck the diff',
    );
  });
});

describe("withInjection", () => {
  it("puts the skill ABOVE text that already carries an attachment context", () => {
    expect(withInjection("SKILL", "FILE CONTEXT\n\nthe prompt", "the prompt")).toBe(
      "SKILL\n\nFILE CONTEXT\n\nthe prompt",
    );
  });

  it("becomes the text itself when there is nothing but what was typed", () => {
    expect(withInjection("SKILL", "the prompt", "the prompt")).toBe("SKILL");
  });

  it("also becomes the text itself when the text is empty", () => {
    expect(withInjection("SKILL", "", "")).toBe("SKILL");
  });
});

describe("withAttachmentText", () => {
  it("inlines the attachment context in front of the prompt", () => {
    expect(withAttachmentText("FILE", "the prompt")).toBe("FILE\n\nthe prompt");
  });

  it("keeps the raw text when there is no attachment context", () => {
    expect(withAttachmentText(undefined, "the prompt")).toBe("the prompt");
    expect(withAttachmentText("", "the prompt")).toBe("the prompt");
  });
});
