/**
 * The attachment caps, written ONCE for both sides of the same pipe.
 *
 * A pasted file is read in the panel and cut in the host, one message apart, and the two ends have
 * to agree: the panel stops READING where the host stops KEEPING, or it spends the webview's memory
 * decoding bytes that are thrown away before the prompt is built (which is how a big log became a
 * refusal instead of an attachment). They were two literals — `MAX_PASTE_TEXT_CHARS` in the panel,
 * `MAX_ATTACHMENT_CHARS` in the host — kept in step by a comment that said "must stay equal", which
 * is a contract no compiler checks and no test can fail on.
 *
 * This module is deliberate about being nothing else: no imports, no logic, two numbers. Both the
 * extension bundle and the webview bundle pull it, and the webview is a browser context — anything
 * heavier here would be paid for by both.
 */

/** How much of one attachment reaches the model, in CHARACTERS. The host truncates a file here and
 *  says so in the prompt; the panel reads no further than here. */
export const MAX_ATTACHMENT_CHARS = 30000;

/** The largest image that may travel at all, in BYTES. An image preview goes inline, so this is the
 *  host's cap on what it will embed and the panel's own refusal before it even asks. */
export const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
