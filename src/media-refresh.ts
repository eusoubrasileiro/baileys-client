import type { Readable } from "node:stream";
import { downloadMediaMessage, toBuffer } from "@whiskeysockets/baileys";
import type { MediaRefreshAdapter, MediaRefreshContext } from "./types.js";

/** `proto.MediaRetryNotification.ResultType.NOT_FOUND` */
const RETRY_NOT_FOUND = 2;

/**
 * True when the phone answered a re-upload request with "not found": it no
 * longer has the file, so asking again cannot help. An HTTP 404 from the CDN is
 * not this; it only means the link expired.
 */
export function isMediaGoneError(error: unknown): boolean {
  const data = (error as { data?: { code?: unknown; result?: unknown } } | undefined)?.data;
  return Number(data?.code) === RETRY_NOT_FOUND || data?.result === RETRY_NOT_FOUND;
}

/**
 * Default {@link MediaRefreshAdapter} — preserves historic behaviour:
 *
 * 1. Call `socket.updateMediaMessage(message)` to ask WhatsApp to re-upload
 *    the media and hand back a freshly-signed URL.
 * 2. Re-issue `downloadMediaMessage` against the refreshed message exactly
 *    once. If that still fails, the error propagates.
 *
 * Returned as a factory (rather than a const) to mirror the rest of the
 * library's DI-friendly style and to leave room for future per-instance
 * configuration without breaking the public type.
 */
export function defaultMediaRefreshAdapter(): MediaRefreshAdapter {
  return {
    async refreshAndRetry(message: unknown, ctx: MediaRefreshContext): Promise<Buffer> {
      const { socket, logger, messageId, originalError } = ctx;
      logger.info(
        { messageId, err: originalError },
        "Download failed, requesting fresh URL and retrying",
      );
      const refreshed = await socket.updateMediaMessage(message as any);
      const result: Buffer | Readable = await downloadMediaMessage(
        refreshed as any,
        "buffer",
        {},
        { logger, reuploadRequest: socket.updateMediaMessage },
      );
      return Buffer.isBuffer(result) ? result : await toBuffer(result as any);
    },
  };
}
