/**
 * Attachment size/count limits — SHARED between the renderer and the main process.
 *
 * WHY THESE LIVE IN `shared/`: the limits are enforced in two places on purpose,
 * and they have to be the same two numbers.
 *
 *  - `main/backend/attachmentFirewall.ts` is AUTHORITATIVE. It runs at the IPC
 *    boundary and cannot be bypassed, because a renderer is not trusted.
 *  - `renderer/main/components/Composer.tsx` applies the same limits at STAGING
 *    time. Not as a security control — it is not one — but because the renderer
 *    holds each attachment three times over (the `File`, an object-URL blob, and a
 *    base64 string ~33% larger than the original) and the boundary check happens
 *    only after all of that has been allocated and shipped. Dropping a folder of
 *    photos onto the composer therefore cost hundreds of megabytes and then had the
 *    over-limit items dropped SILENTLY at the far end.
 *
 * The renderer previously had no limits at all, and the firewall's constants were
 * declared inside a main-process module the renderer must not import. Putting them
 * here is what lets both sides enforce one policy without a layering violation and
 * without a second copy of the numbers to drift.
 */

/** Max attachments accepted on ONE message. */
export const MAX_ATTACHMENTS = 12

/**
 * Max length of an image data URL. Generous: the provider gateway downscales every
 * image up front, so a large source photo is normal input, not abuse.
 */
export const MAX_IMAGE_DATA_URL = 16 * 1024 * 1024

/** Max length of a non-image (PDF / audio / binary) data URL. */
export const MAX_FILE_DATA_URL = 17 * 1024 * 1024

/** Max characters of inlined text (a large paste, a text file). */
export const MAX_TEXT_CHARS = 200_000

/**
 * Total attachment bytes permitted in ONE message, measured BEFORE base64 encoding.
 *
 * The per-file caps bound a single huge file; nothing bounded the SUM, so twelve
 * files each just under the per-file limit was ~200 MB of base64 inside one IPC
 * invoke. This is the same budget the `chat:send` payload cap expresses at the
 * boundary, stated in pre-encode bytes so the composer can apply it before
 * allocating anything — and explain the refusal instead of silently dropping.
 */
export const MAX_TOTAL_ATTACHMENT_BYTES = 18 * 1024 * 1024
