import type { AttachmentInfo, AttachmentPart } from "./attachment-types";
import type { AttachmentContext } from "./attachment-service";
import type { LoadedSkill } from "../core/skills/types";
import type { SessionRuntime } from "./session-registry";
import type { PreparedPrompt, SendIntent } from "./session-engine";
import {
  skillCatalogReply,
  skillCommand,
  skillInjection,
  unknownSkillReply,
  withAttachmentText,
  withInjection,
} from "./prompt-prep";

/**
 * What the MODEL receives from one send: the text, the images, the attachment chips, and the
 * local answers that end a send before it starts.
 *
 * The provider keeps the SERVICES (the attachment store, the skill registry, the store, the
 * view); the shape of the prompt — what gets inlined, what the bubble shows, what a `/skill`
 * command does to the text — is decided here, where it can be read in one go and tested without
 * vscode. The grammar and the replies themselves live in `prompt-prep`.
 */

/** The skill registry, as this module reads it: installed list + lookup by name. */
export interface SkillCatalogPort {
  list(): LoadedSkill[];
  get(name: string): LoadedSkill | undefined;
}

export interface SendPromptDeps {
  /** Inline the attached files into the text (and their images, when they are pictures). */
  attachments: { buildContext(attached: AttachmentInfo[]): Promise<AttachmentContext> };
  skills?: SkillCatalogPort;
  /** Post one message to the view (absent when the panel is closed). */
  post: (message: unknown) => void;
  /**
   * A local command answered IN the transcript: persist what the agent now holds and re-render
   * it. The run itself must not start — the answer was the whole turn.
   */
  onLocalCommand: (rt: SessionRuntime) => void;
}

/** Turn what the user typed into what the MODEL receives. `undefined` = already handled. */
export async function preparePrompt(
  rt: SessionRuntime,
  intent: SendIntent,
  deps: SendPromptDeps,
): Promise<PreparedPrompt | undefined> {
  const rawText = typeof intent.text === "string" ? intent.text : "";
  const attached = intent.attachments ?? [];
  let text = rawText;
  let images: string[] | undefined;
  let displayText: string | undefined;
  let attachmentMeta: { name: string; path: string; size: number; isImage: boolean }[] | undefined;
  let attachmentParts: AttachmentPart[] | undefined;
  if (attached.length > 0) {
    // A clipboard paste stays IN MEMORY, and that is enough: its bytes travel as a data URI inside
    // the message, which `sessions.db` keeps. Writing a second copy under the home only duplicated
    // what the transcript already holds, and made "delete the session" depend on a folder.
    const ctx = await deps.attachments.buildContext(attached);
    text = withAttachmentText(ctx.text, rawText);
    images = ctx.images.length > 0 ? ctx.images : undefined;
    // Keep the files as metadata for the bubble, and show ONLY the typed
    // prompt (possibly empty) — never the inlined file contents.
    attachmentMeta = attached.map((a) => ({ name: a.name, path: a.path, size: a.size, isImage: a.isImage }));
    attachmentParts = ctx.parts;
    displayText = rawText;
  }
  // NO refusal for a text-only model. Refusing here threw away the prompt the user typed and
  // made a property of the CURRENT MODEL look like a property of the message — while the image
  // itself was already attached and stored. The decision travels with the REQUEST instead: the
  // agent withholds the pixels and leaves a note naming the model and the file (see
  // core/agent/image-eligibility.ts), so the text still arrives and the reason is in the
  // transcript the model reads. Switching model later needs nothing re-sent.
  // MANUAL SKILL ACTIVATION (bypasses the model's own activation decision). The grammar, the
  // replies and the injection are the module's (see `prompt-prep`); what is left here is the
  // local command: it answers in the transcript and sends nothing.
  const cmd = skillCommand(rawText);
  if (cmd.kind !== "none") {
    const installed = deps.skills?.list() ?? [];
    if (cmd.kind === "list") return answerLocally(rt, deps, rawText, skillCatalogReply(installed));
    const skill = deps.skills?.get(cmd.name);
    if (!skill) return answerLocally(rt, deps, rawText, unknownSkillReply(cmd.name, installed));
    // Keep any inlined attachment context, but make the skill the leading task.
    text = withInjection(skillInjection(skill, cmd.task), text, rawText);
    displayText = rawText.trim();
  }
  return { text, images, attachments: attachmentMeta, displayText, attachmentParts };
}

/** A local command IS the turn: the exchange lands in the transcript, re-rendered by the view. */
function answerLocally(
  rt: SessionRuntime,
  deps: Pick<SendPromptDeps, "onLocalCommand">,
  rawText: string,
  content: string,
): undefined {
  rt.history.add({ role: "user", content: rawText.trim(), timestamp: Date.now() });
  rt.history.add({ role: "assistant", content, timestamp: Date.now() });
  deps.onLocalCommand(rt);
  return undefined;
}

/**
 * Tell the user — IN the history, so a rebuild still shows it — that the session has no model
 * yet. Keeping BOTH the message and the error matters: otherwise the follow-up "now do it"
 * reaches the agent with an EMPTY history.
 */
export function rejectMissingModel(rt: SessionRuntime, intent: SendIntent, deps: Pick<SendPromptDeps, "post">): void {
  const rawText = typeof intent.text === "string" ? intent.text : "";
  const names = intent.attachments?.map((a) => a.name).join(", ");
  const userContent = rawText.trim() ? rawText : `📎 ${names ?? ""}`;
  rt.history.add({ role: "user", content: userContent, timestamp: Date.now() });
  const errorMsg = "Select a model for this session first (dropdown in the header).";
  rt.history.add({ role: "assistant", content: `❌ ${errorMsg}`, timestamp: Date.now() });
  deps.post({ type: "error", error: errorMsg, sessionId: rt.sessionId });
}
