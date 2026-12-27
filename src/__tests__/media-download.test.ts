import { createCipheriv, createHmac } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { getMediaKeys } from "@whiskeysockets/baileys";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { downloadMessageMedia } from "../media-download.js";

// A real HTTP server stands in for WhatsApp's file server; the encryption is the real one.
const mediaKey = new Uint8Array(32).fill(7);
const plain = Buffer.from("a voice note".repeat(5000));
const realFetch = globalThis.fetch;
let server: http.Server;
let answer: (res: http.ServerResponse) => void;
let askedFor: string;

async function encrypted(): Promise<Buffer> {
  const { iv, cipherKey, macKey } = await getMediaKeys(mediaKey, "audio");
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

it("reports the status of an expired file", async () => {
  answer = (res) => res.writeHead(410).end();
  await expect(downloadMessageMedia(message())).rejects.toMatchObject({
    output: { statusCode: 410 },
  });
});
