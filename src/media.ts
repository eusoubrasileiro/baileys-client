import { getUrlFromDirectPath } from "@whiskeysockets/baileys";
import type { Logger } from "pino";
import { downloadMessageMedia } from "./media-download.js";
import { defaultMediaRefreshAdapter, isMediaGoneError } from "./media-refresh.js";
import type {
  DownloadMediaParams,
  MediaRefreshAdapter,
  MediaType,
  WhatsAppSocket,
} from "./types.js";

function mediaTypeToMessageKey(mediaType: MediaType): string {
  switch (mediaType) {
    case "image":
      return "imageMessage";
    case "video":
      return "videoMessage";
    case "audio":
    case "ptt":
      return "audioMessage";
    case "document":
      return "documentMessage";
    case "sticker":
      return "stickerMessage";
    default: {
      const _exhaustive: never = mediaType;
      throw new Error(`Unknown media type: ${_exhaustive}`);
    }
  }
}

/**
 * Download media from WhatsApp using stored metadata.
 *
 * When the download fails (expired link, dropped connection, …) the
 * {@link MediaRefreshAdapter} seam takes over. The default adapter asks the
 * phone once for a fresh copy (`socket.updateMediaMessage`) and downloads that;
 * consumers may inject another, for example one that never asks the phone.
 *
 * It does not run once the phone answered that it no longer has the file
 * (see {@link isMediaGoneError}).
 */
export async function downloadMedia(
  socket: WhatsAppSocket,
  params: DownloadMediaParams,
  logger: Logger,
  adapter: MediaRefreshAdapter = defaultMediaRefreshAdapter(),
): Promise<Buffer> {
  const { mediaKey, directPath, mediaUrl, mediaType, messageId, chatJid, fromMe, participant } =
    params;
  const mediaKeyBuffer = new Uint8Array(Buffer.from(mediaKey, "base64"));

  const messageKey = mediaTypeToMessageKey(mediaType);
  const msg = {
    key: { remoteJid: chatJid, id: messageId, fromMe, ...(participant ? { participant } : {}) },
    message: {
      [messageKey]: {
        mediaKey: mediaKeyBuffer,
        directPath,
        url: mediaUrl || getUrlFromDirectPath(directPath),
      },
    },
  };

  try {
    return await downloadMessageMedia(msg);
  } catch (error) {
    if (isMediaGoneError(error)) throw error;
    return adapter.refreshAndRetry(msg, {
      socket,
      logger,
      messageId,
      originalError: error,
    });
  }
}
