import { createDecipheriv, createHmac, timingSafeEqual } from "node:crypto";
import { getMediaKeys, getUrlFromDirectPath } from "@whiskeysockets/baileys";

/** WhatsApp ends a media file with the first 10 bytes of HMAC-SHA256(macKey, iv + ciphertext). */
const MAC_LENGTH = 10;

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
  const [name, content] = Object.entries(message.message ?? {}).find(([key]) =>
    key.endsWith("Message"),
  ) ?? ["", undefined];
  const { mediaKey, directPath, url } = (content ?? {}) as MediaContent;
  if (!mediaKey || !(directPath || url)) throw new Error("Message has no downloadable media");

  const from = directPath
    ? getUrlFromDirectPath(directPath, url ? new URL(url).host : undefined)
    : (url as string);
  const response = await fetch(from, { headers: { Origin: "https://web.whatsapp.com" } });
  if (!response.ok) {
    await response.body?.cancel();
    // Same shape as the errors of Baileys, so callers read the status in one place.
    throw Object.assign(new Error(`WhatsApp refused the media file: HTTP ${response.status}`), {
      output: { statusCode: response.status },
    });
  }
  const file = Buffer.from(await response.arrayBuffer());

  const type = name.replace("Message", "") as Parameters<typeof getMediaKeys>[1];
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
