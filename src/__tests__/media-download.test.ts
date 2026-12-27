import { createCipheriv, createHmac } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { getMediaKeys } from "@whiskeysockets/baileys";
import pino from "pino";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { downloadMedia } from "../media.js";
import { downloadMessageMedia } from "../media-download.js";

// A real HTTP server stands in for WhatsApp's file server; the encryption is the real one.
const mediaKey = new Uint8Array(32).fill(7);
const plain = Buffer.from("a voice note".repeat(5000));
const realFetch = globalThis.fetch;
let server: http.Server;
let answer: (res: http.ServerResponse) => void;
let askedFor: string;

async function encrypted(type: "audio" | "document" | "video" = "audio"): Promise<Buffer> {
  const { iv, cipherKey, macKey } = await getMediaKeys(mediaKey, type);
  const aes = createCipheriv("aes-256-cbc", cipherKey, iv);
  const body = Buffer.concat([aes.update(plain), aes.final()]);
  const mac = createHmac("sha256", macKey!).update(iv).update(body).digest().subarray(0, 10);
  return Buffer.concat([body, mac]);
}
const message = (url?: string) => ({
  message: { audioMessage: { mediaKey, directPath: "/v/x?oe=1", url } },
});

beforeEach(async () => {
  server = http.createServer((_req, res) => answer(res));
  await new Promise<void>((done) => server.listen(0, done));
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    askedFor = url;
    return realFetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, init);
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  server.close();
});

it("downloads and decrypts a file", async () => {
  const file = await encrypted();
  answer = (res) => res.end(file);
  expect(await downloadMessageMedia(message())).toEqual(plain);
  expect(askedFor).toBe("https://mmg.whatsapp.net/v/x?oe=1");
  await downloadMessageMedia(message("https://media.other.net/old"));
  expect(askedFor).toBe("https://media.other.net/v/x?oe=1");
});

it("rejects when the connection drops halfway, instead of ending the process", async () => {
  const file = await encrypted();
  answer = (res) => {
    res.writeHead(200, { "content-length": file.length });
    res.write(file.subarray(0, 20_000));
    setTimeout(() => res.socket?.destroy(), 20);
  };
  await expect(downloadMessageMedia(message())).rejects.toThrow();
});

it("rejects a file that was cut or changed", async () => {
  const file = await encrypted();
  answer = (res) => res.end(file.subarray(0, 16_010));
  await expect(downloadMessageMedia(message())).rejects.toThrow(/signature/);
});

it("downloads media that follows a key-distribution entry", async () => {
  const file = await encrypted();
  answer = (res) => res.end(file);
  const { audioMessage } = message().message;
  const inGroup = { senderKeyDistributionMessage: { groupId: "1@g.us" }, audioMessage };
  expect(await downloadMessageMedia({ message: inGroup })).toEqual(plain);
});

it("downloads a document wrapped with a caption", async () => {
  const file = await encrypted("document");
  answer = (res) => res.end(file);
  const documentMessage = { mediaKey, directPath: "/v/x?oe=1", caption: "the contract" };
  const wrapped = { documentWithCaptionMessage: { message: { documentMessage } } };
  expect(await downloadMessageMedia({ message: wrapped })).toEqual(plain);
});

it("downloads a video note with the video keys", async () => {
  const file = await encrypted("video");
  answer = (res) => res.end(file);
  const ptvMessage = { mediaKey, directPath: "/v/x?oe=1" };
  expect(await downloadMessageMedia({ message: { ptvMessage } })).toEqual(plain);
});

it.each([
  ["no content", null],
  ["text", { conversation: "hi" }],
  ["a wrapper around text", { ephemeralMessage: { message: { conversation: "hi" } } }],
  [
    "a type that is not media, even with a key",
    { productMessage: { mediaKey, directPath: "/v/x" } },
  ],
])("rejects a message with %s", async (_name, content) => {
  await expect(downloadMessageMedia({ message: content })).rejects.toThrow(
    "Message has no downloadable media",
  );
});

it("a stalled download fails at the time limit", async () => {
  const file = await encrypted();
  const stalled = new Promise<void>((done) => {
    answer = (res) => {
      res.writeHead(200, { "content-length": file.length });
      res.write(file.subarray(0, 20_000));
      done();
    };
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const failure = expect(downloadMessageMedia(message())).rejects.toThrow(/timed out/);
    await stalled;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await failure;
  } finally {
    vi.useRealTimers();
    server.closeAllConnections();
  }
});

it("passes the phone's answer that the file is gone to the caller unchanged", async () => {
  answer = (res) => res.writeHead(410).end();
  const gone = Object.assign(new Error("Failed to re-upload media (2)"), { data: { code: "2" } });
  const socket = { updateMediaMessage: vi.fn().mockRejectedValue(gone) } as any;
  const download = downloadMedia(
    socket,
    {
      mediaKey: Buffer.from(mediaKey).toString("base64"),
      directPath: "/v/x?oe=1",
      mediaType: "audio",
      messageId: "m1",
      chatJid: "1@s.whatsapp.net",
      fromMe: false,
    },
    pino({ level: "silent" }),
  );
  await expect(download).rejects.toBe(gone);
});

it("reports the status of an expired file", async () => {
  answer = (res) => res.writeHead(410).end();
  await expect(downloadMessageMedia(message())).rejects.toMatchObject({
    output: { statusCode: 410 },
  });
});
