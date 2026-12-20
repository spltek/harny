/**
 * Attachment data understood by the agent domain.
 *
 * This type deliberately lives in core: the chat/webview DTOs may describe where an
 * attachment came from, but the agent must not depend on a UI layer to receive one.
 */
export interface AttachmentPart {
  name: string;
  isImage: boolean;
  /** Inline data URI (images). */
  dataUri?: string;
  /** Inline text (text files). */
  text?: string;
}
