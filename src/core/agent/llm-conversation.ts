import type { ConfigProvider } from "../config/types";
import type { ChatHistory } from "../history/chat-history";
import type { ChatMessage } from "../history/types";
import { maskKeepTokens, maskOldToolResults } from "../history/observation-masking";
import { estimateTokens } from "../sessions/compactor";
import { resolvePath } from "../tools/path-utils";
import { materializePasted } from "../tools/scratch";
import { visionCapability, withImageEligibility } from "./image-eligibility";
import { withToolImagePixels, type ImageFacts } from "./tool-images";
import { DELEGATE_TOOL_NAME } from "./orchestration";

export interface LlmConversationDeps {
  config: ConfigProvider;
  history: Pick<ChatHistory, "conversation">;
  contextBudget?: () => number;
  cwd?: () => string;
  toolImages?: {
    facts: (path: string) => ImageFacts | undefined;
    pixels: (path: string) => string | undefined;
  };
  log?: (message: string) => void;
}

/**
 * Build the request view without changing the stored transcript.
 *
 * Delegation history is hidden when Parallel is off, image eligibility is recalculated for every
 * model/request, old tool observations are masked only in this projection, and current Read pixels
 * are appended last. The same function feeds the request and its token estimate, so those two views
 * cannot drift apart.
 */
export function projectLlmConversation(deps: LlmConversationDeps, runDelegation: boolean): ChatMessage[] {
  const all = deps.history.conversation();
  const kept = runDelegation
    ? all
    : (() => {
        const droppedIds = new Set<string>();
        const out: ChatMessage[] = [];
        for (const m of all) {
          if (m.role === "assistant" && m.toolCalls?.some((tc) => tc.name === DELEGATE_TOOL_NAME)) {
            for (const tc of m.toolCalls) droppedIds.add(tc.id);
            continue;
          }
          if (m.role === "tool" && m.toolCallId && droppedIds.has(m.toolCallId)) continue;
          out.push(m);
        }
        return out;
      })();

  const cfg = deps.config.get();
  const eligible = withImageEligibility(kept, {
    capability: visionCapability(cfg.modelModalities, cfg.model),
    model: cfg.model,
    materialize: materializePasted,
  });
  const { earlierTurn, textOnly } = eligible.withheld;
  if (earlierTurn + textOnly > 0) {
    deps.log?.(
      `images withheld (earlier turn: ${earlierTurn}, text-only model: ${textOnly})` +
        " — the reason travels in the message itself",
    );
  }

  const usable = deps.contextBudget?.() ?? 0;
  let view = eligible.messages;
  if (usable > 0) {
    const { messages, masked, savedTokens } = maskOldToolResults(
      eligible.messages,
      maskKeepTokens(usable),
      estimateTokens,
    );
    if (masked > 0) deps.log?.(`masked ${masked} old tool result(s), ~${savedTokens} tokens saved`);
    view = messages;
  }

  const pixels = deps.toolImages
    ? withToolImagePixels(view, {
        capability: visionCapability(cfg.modelModalities, cfg.model),
        model: cfg.model,
        resolve: (p) => (deps.cwd ? resolvePath(p, deps.cwd()) : p),
        facts: deps.toolImages.facts,
        pixels: deps.toolImages.pixels,
        budget: deps.contextBudget?.() ?? 0,
      })
    : { messages: view, injected: 0, withheld: 0 };
  if (pixels.injected > 0) deps.log?.(`sent ${pixels.injected} image(s) read by the Read tool`);
  if (pixels.withheld > 0) {
    deps.log?.(
      `${pixels.withheld} image(s) read by the Read tool NOT sent — the result says which reason ` +
        "(text-only model, window, request size) instead of leaving the model guessing",
    );
  }
  return pixels.messages;
}
