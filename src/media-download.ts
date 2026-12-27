import { createDecipheriv, createHmac, timingSafeEqual } from "node:crypto";
import {
  getMediaKeys,
  getUrlFromDirectPath,
  normalizeMessageContent,
  type WAMessageContent,
} from "@whiskeysockets/baileys";

/** WhatsApp ends a media file with the first 10 bytes of HMAC-SHA256(macKey, iv + ciphertext). */
const MAC_LENGTH = 10;

/** Time limit for the whole download, so a stalled connection cannot hold the caller forever. */
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;

/** The content types that are media, with the name each has in WhatsApp's key derivation. */
const MEDIA_CONTENT = [
  ["imageMessage", "image"],
  ["videoMessage", "video"],
  ["ptvMessage", "ptv"],
  ["audioMessage", "audio"],
  ["documentMessage", "document"],
  ["stickerMessage", "sticker"],
] as const;

interface MediaContent {
  mediaKey: Uint8Array;
  directPath?: string | null;
  url?: string | null;
}

/**
 * Download and decrypt the media of a message.
 *
 * Used instead of Baileys' `downloadMediaMessage`, which pipes the response without listening for
 * its errors: when WhatsApp drops the connection halfway, that error is thrown outside any promise
 * and ends the process. It also does not check the file's signature, so a cut file could pass.
 *
 * @throws an error with `output.statusCode` when WhatsApp's file server refuses the file.
 */
export async function downloadMessageMedia(message: {
  message?: Record<string, unknown> | null;
}): Promise<Buffer> {
  const inner = normalizeMessageContent(message.message as WAMessageContent | null | undefined);
  const [name, type] = MEDIA_CONTENT.find(([key]) => inner?.[key]) ?? [];
  const { mediaKey, directPath, url } = ((name && inner?.[name]) || {}) as MediaContent;
  if (!type || !mediaKey || !(directPath || url)) {
    throw new Error("Message has no downloadable media");
  }

  const from = directPath
    ? getUrlFromDirectPath(directPath, url ? new URL(url).host : undefined)
    : (url as string);
  const file = await fetchFile(from);

  const { iv, cipherKey, macKey } = await getMediaKeys(mediaKey, type);
  const body = file.subarray(0, -MAC_LENGTH);
  const mac = createHmac("sha256", macKey as Uint8Array)
    .update(iv)
    .update(body)
    .digest();
  if (
    file.length <= MAC_LENGTH ||
    !timingSafeEqual(mac.subarray(0, MAC_LENGTH), file.subarray(-MAC_LENGTH))
  ) {
    throw new Error("Media file does not match its signature (cut short, or another key)");
  }
  const aes = createDecipheriv("aes-256-cbc", cipherKey, iv);
  return Buffer.concat([aes.update(body), aes.final()]);
}

/** The whole body of the file, or a rejection; never a part of it. */
async function fetchFile(from: string): Promise<Buffer> {
  const abort = new AbortController();
  const timer = setTimeout(
    () => abort.abort(new Error("Media download timed out")),
    DOWNLOAD_TIMEOUT_MS,
  );
  try {
    const response = await fetch(from, {
      headers: { Origin: "https://web.whatsapp.com" },
      signal: abort.signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      // Same shape as the errors of Baileys, so callers read the status in one place.
      throw Object.assign(new Error(`WhatsApp refused the media file: HTTP ${response.status}`), {
        output: { statusCode: response.status },
      });
    }
    return Buffer.from(await response.arrayBuffer());
  } finally {
    clearTimeout(timer);
  }
}
