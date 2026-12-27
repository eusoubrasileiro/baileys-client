import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockDownloadMediaMessage, mockGetUrlFromDirectPath, mockToBuffer } = vi.hoisted(() => ({
  mockDownloadMediaMessage: vi.fn(),
  mockGetUrlFromDirectPath: vi.fn(),
  mockToBuffer: vi.fn(),
}));

vi.mock("@whiskeysockets/baileys", () => ({
  downloadMediaMessage: mockDownloadMediaMessage,
  getUrlFromDirectPath: mockGetUrlFromDirectPath,
  toBuffer: mockToBuffer,
}));

import { downloadMedia } from "../media.js";
import { isMediaGoneError } from "../media-refresh.js";
import type { DownloadMediaParams, MediaRefreshAdapter, MediaType } from "../types.js";

function createMockSocket(overrides: any = {}) {
  return {
    user: { id: "5511999999999@s.whatsapp.net", name: "Test" },
    updateMediaMessage: vi.fn(),
    ...overrides,
  } as any;
}

const mockLogger = {
  error: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
  trace: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn().mockReturnThis(),
  level: "info",
} as any;

const baseParams: DownloadMediaParams = {
  mediaKey: Buffer.from("test-key").toString("base64"),
  directPath: "/v/t62/test-path",
  mediaUrl: "https://mmg.whatsapp.net/test-url",
  mediaType: "image",
  messageId: "msg-123",
  chatJid: "5511999999999@s.whatsapp.net",
  fromMe: false,
};

describe("downloadMedia", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns buffer on successful download", async () => {
    const expectedBuffer = Buffer.from("image-data");
    mockDownloadMediaMessage.mockResolvedValue(expectedBuffer);

    const result = await downloadMedia(createMockSocket(), baseParams, mockLogger);

    expect(result).toEqual(expectedBuffer);
    expect(mockDownloadMediaMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        key: { remoteJid: baseParams.chatJid, id: baseParams.messageId, fromMe: false },
      }),
      "buffer",
      {},
      expect.objectContaining({ logger: mockLogger }),
    );
  });

  it.each<[MediaType, string]>([
    ["image", "imageMessage"],
    ["video", "videoMessage"],
    ["audio", "audioMessage"],
    ["ptt", "audioMessage"],
    ["document", "documentMessage"],
    ["sticker", "stickerMessage"],
  ])("maps media type '%s' to message key '%s'", async (mediaType, expectedKey) => {
    mockDownloadMediaMessage.mockResolvedValue(Buffer.from("data"));

    await downloadMedia(createMockSocket(), { ...baseParams, mediaType }, mockLogger);

    const call = mockDownloadMediaMessage.mock.calls.at(-1);
    const msg = call?.[0];
    expect(msg.message).toHaveProperty(expectedKey);
  });

  it("falls back to getUrlFromDirectPath when mediaUrl is null", async () => {
    mockGetUrlFromDirectPath.mockReturnValue("https://fallback-url.com/media");
    mockDownloadMediaMessage.mockResolvedValue(Buffer.from("data"));

    await downloadMedia(createMockSocket(), { ...baseParams, mediaUrl: null }, mockLogger);

    expect(mockGetUrlFromDirectPath).toHaveBeenCalledWith(baseParams.directPath);
    const call = mockDownloadMediaMessage.mock.calls.at(-1);
    const msg = call?.[0];
    expect(msg.message.imageMessage.url).toBe("https://fallback-url.com/media");
  });

  it("uses provided mediaUrl when available", async () => {
    mockDownloadMediaMessage.mockResolvedValue(Buffer.from("data"));

    await downloadMedia(createMockSocket(), baseParams, mockLogger);

    const call = mockDownloadMediaMessage.mock.calls.at(-1);
    const msg = call?.[0];
    expect(msg.message.imageMessage.url).toBe(baseParams.mediaUrl);
    expect(mockGetUrlFromDirectPath).not.toHaveBeenCalled();
  });

  it("retries with refreshed URL on initial failure", async () => {
    const refreshedMsg = { key: {}, message: { imageMessage: { url: "https://refreshed-url" } } };
    const socket = createMockSocket();
    socket.updateMediaMessage.mockResolvedValue(refreshedMsg);
    mockDownloadMediaMessage
      .mockRejectedValueOnce(new Error("ETIMEDOUT"))
      .mockResolvedValueOnce(Buffer.from("refreshed-data"));

    const result = await downloadMedia(socket, baseParams, mockLogger);

    expect(result).toEqual(Buffer.from("refreshed-data"));
    expect(socket.updateMediaMessage).toHaveBeenCalledOnce();
    expect(mockDownloadMediaMessage).toHaveBeenCalledTimes(2);
    // Second call should use the refreshed message
    expect(mockDownloadMediaMessage.mock.calls[1][0]).toBe(refreshedMsg);
  });

  it("propagates error when retry also fails", async () => {
    const socket = createMockSocket();
    socket.updateMediaMessage.mockResolvedValue({ key: {}, message: {} });
    mockDownloadMediaMessage
      .mockRejectedValueOnce(new Error("ECONNREFUSED"))
      .mockRejectedValueOnce(new Error("Retry also failed"));

    await expect(downloadMedia(socket, baseParams, mockLogger)).rejects.toThrow(
      "Retry also failed",
    );
  });

  it("does not call updateMediaMessage on success", async () => {
    const socket = createMockSocket();
    mockDownloadMediaMessage.mockResolvedValue(Buffer.from("data"));

    await downloadMedia(socket, baseParams, mockLogger);

    expect(socket.updateMediaMessage).not.toHaveBeenCalled();
    expect(mockDownloadMediaMessage).toHaveBeenCalledOnce();
  });

  it("delegates retry to a custom MediaRefreshAdapter when supplied", async () => {
    const socket = createMockSocket();
    const downloadError = new Error("ETIMEDOUT");
    mockDownloadMediaMessage.mockRejectedValueOnce(downloadError);

    const customAdapter: MediaRefreshAdapter = {
      refreshAndRetry: vi.fn().mockResolvedValue(Buffer.from("from-adapter")),
    };

    const result = await downloadMedia(socket, baseParams, mockLogger, customAdapter);

    expect(result).toEqual(Buffer.from("from-adapter"));
    // The default inline retry path must NOT fire — adapter owns it.
    expect(socket.updateMediaMessage).not.toHaveBeenCalled();
    expect(customAdapter.refreshAndRetry).toHaveBeenCalledOnce();
    const [msg, ctx] = (customAdapter.refreshAndRetry as any).mock.calls[0];
    expect(msg.key.id).toBe(baseParams.messageId);
    expect(ctx).toMatchObject({
      socket,
      logger: mockLogger,
      messageId: baseParams.messageId,
      originalError: downloadError,
    });
  });

  it("does not invoke the custom adapter on a successful first download", async () => {
    const socket = createMockSocket();
    mockDownloadMediaMessage.mockResolvedValue(Buffer.from("ok"));

    const customAdapter: MediaRefreshAdapter = {
      refreshAndRetry: vi.fn(),
    };

    const result = await downloadMedia(socket, baseParams, mockLogger, customAdapter);

    expect(result).toEqual(Buffer.from("ok"));
    expect(customAdapter.refreshAndRetry).not.toHaveBeenCalled();
  });

  it("sends the group participant in the key, so the phone can find the message", async () => {
    mockDownloadMediaMessage.mockResolvedValue(Buffer.from("ok"));

    await downloadMedia(
      createMockSocket(),
      { ...baseParams, chatJid: "123@g.us", participant: "111@lid" },
      mockLogger,
    );

    expect(mockDownloadMediaMessage.mock.calls[0][0].key).toStrictEqual({
      remoteJid: "123@g.us",
      id: "msg-123",
      fromMe: false,
      participant: "111@lid",
    });
  });

  it("does not ask the phone again after it answered that the file is gone", async () => {
    const socket = createMockSocket();
    // Baileys' own reuploadRequest already asked, and the phone answered NOT_FOUND.
    const gone = Object.assign(new Error("Failed to re-upload media (2)"), { data: { code: "2" } });
    mockDownloadMediaMessage.mockRejectedValue(gone);

    await expect(downloadMedia(socket, baseParams, mockLogger)).rejects.toBe(gone);
    expect(socket.updateMediaMessage).not.toHaveBeenCalled();
  });
});

describe("isMediaGoneError", () => {
  it.each([
    ["the error node of a refused re-upload", { data: { code: "2" } }, true],
    ["a decrypted NOT_FOUND notification", { data: { result: 2 } }, true],
    ["another re-upload failure", { data: { code: "1" } }, false],
    ["an HTTP 404 from the CDN", { status: 404, data: { url: "https://mmg" } }, false],
    ["an error without data", new Error("ETIMEDOUT"), false],
    ["no error", undefined, false],
  ])("%s", (_name, error, expected) => {
    expect(isMediaGoneError(error)).toBe(expected);
  });
});
