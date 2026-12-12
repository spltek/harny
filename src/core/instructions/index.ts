/**
 * Instruction files (`AGENTS.md`): what the USER and the REPOSITORY ship as rules for working here.
 *
 * Split in three so each part is testable on its own: `roots` (WHICH paths, in which order),
 * `loader` (WHICH file a root really holds — by listing, not by lookup — and how ONE file is read,
 * capped and skipped), `registry` (the per-turn snapshot plus the catalog of sub-folder files) and
 * `section` (the prompt text).
 */
export { INSTRUCTIONS_FILE, defaultInstructionRoots, type InstructionRoot, type InstructionScope } from "./roots";
export {
  INSTRUCTIONS_MAX_BYTES,
  instructionIssue,
  instructionStamp,
  readInstruction,
  resolveInstructionFile,
  type InstructionIssue,
  type InstructionIssueReason,
  type InstructionPath,
  type LoadedInstruction,
  type LoadResult,
} from "./loader";
export { InstructionsRegistry, type InstructionsSnapshot, type NestedInstruction } from "./registry";
export { formatInstructionsSection } from "./section";
