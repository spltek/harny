import type { ChatMessage } from "./types";

/**
 * Where a message's attachments live, as ADDRESSES a model can name.
 *
 * Two forms, one answer:
 *
 * - a file the user PICKED has a path, and that path is the address. Copying it would duplicate
 *   somebody else's bytes and let the copy disagree with the original after the first edit;
 * - a PASTE has none: its bytes live in the transcript, so the address is derived from the content
 *   (see `scratch.ts`), and `resolvePaste` reports where the copy is.
 *
 * Attachments win when the message has them; among them, images are preferred when the metadata
 * says which is which, and EVERY attachment is used when it does not — a message written before
 * `isImage` existed must not lose its provenance over a missing flag.
 *
 * The resolver is INJECTED rather than imported: this module stays a pure derivation over a
 * message, which is what lets one function answer the same question for the note that withholds
 * pixels and for the span a summarizer reads — two places that must never disagree about where a
 * picture is.
 */
export function assetPaths(m: ChatMessage, resolvePaste?: (dataUri: string) => string | undefined): string[] {
  const withPath = (m.attachments ?? []).filter((a) => typeof a.path === "string" && a.path !== "");
  if (withPath.length > 0) {
    const images = withPath.filter((a) => a.isImage === true);
    return (images.length > 0 ? images : withPath).map((a) => a.path as string);
  }
  if (!resolvePaste) return [];
  return (m.images ?? [])
    .map((dataUri) => resolvePaste(dataUri))
    .filter((p): p is string => typeof p === "string" && p !== "");
}
