import { describe, expect, it } from "vitest";
import { parseMessage, parseMessageEdit } from "../utils.js";

const GROUP = "123456789@g.us";
const ALICE = "11122233344455@lid";

const upsert = (message: unknown, key: Record<string, unknown> = {}) =>
  ({
    key: { id: "m1", remoteJid: GROUP, participant: ALICE, fromMe: false, ...key },
    message,
    messageTimestamp: 1700000000,
  }) as any;

describe("parseMessage — quoted replies", () => {
  it("carries the quoted message's id, author and text", () => {
    const parsed = parseMessage(
      upsert({
        extendedTextMessage: {
          text: "yes",
          contextInfo: {
            stanzaId: "q1",
            participant: "99988877766655:4@lid",
            quotedMessage: { conversation: "Can you deliver on Friday?" },
          },
        },
      }),
    );

    expect(parsed).toMatchObject({
      content: "yes",
      quoted_id: "q1",
      quoted_sender: "99988877766655@lid",
      quoted_text: "Can you deliver on Friday?",
    });
  });

  it("reads the quote of a media reply and labels quoted media", () => {
    const parsed = parseMessage(
      upsert({
        imageMessage: {
          caption: "this one",
          contextInfo: { stanzaId: "q2", quotedMessage: { audioMessage: { ptt: true } } },
        },
      }),
    );

    expect(parsed).toMatchObject({ quoted_id: "q2", quoted_sender: null, quoted_text: "[Audio]" });
  });

  it("cuts a long quoted text to 200 characters without splitting an emoji", () => {
    const parsed = parseMessage(
      upsert({
        extendedTextMessage: {
          text: "ok",
          contextInfo: { stanzaId: "q3", quotedMessage: { conversation: "👍".repeat(300) } },
        },
      }),
    );

    expect(parsed!.quoted_text).toBe(`${"👍".repeat(200)}…`);
  });

  it("leaves the quote null for a plain message and for one that only mentions someone", () => {
    const none = { quoted_id: null, quoted_sender: null, quoted_text: null };
    expect(parseMessage(upsert({ conversation: "hi" }))).toMatchObject(none);
    expect(
      parseMessage(
        upsert({ extendedTextMessage: { text: "@a", contextInfo: { mentionedJid: [ALICE] } } }),
      ),
    ).toMatchObject(none);
  });
});

describe("parseMessage — original key and merged edits", () => {
  it("keeps the participant exactly as WhatsApp sent it", () => {
    const parsed = parseMessage(upsert({ conversation: "hi" }, { participant: "111:7@lid" }));

    expect(parsed).toMatchObject({ sender: "111@lid", key_participant: "111:7@lid" });
  });

  it("has no participant for a 1:1 message", () => {
    const parsed = parseMessage(
      upsert({ conversation: "hi" }, { remoteJid: ALICE, participant: undefined }),
    );

    expect(parsed).toMatchObject({ sender: ALICE, key_participant: null, edited: false });
  });

  it("flags a message whose edit Baileys merged into it before delivery", () => {
    const parsed = parseMessage(upsert({ editedMessage: { message: { conversation: "R$ 90" } } }));

    expect(parsed).toMatchObject({ id: "m1", content: "R$ 90", edited: true });
  });
});

describe("parseMessageEdit", () => {
  const edit = (update: unknown, key: Record<string, unknown> = {}) =>
    parseMessageEdit({
      key: { id: "m1", remoteJid: GROUP, participant: "111:7@lid", fromMe: false, ...key },
      update,
    } as any);

  it("returns the new text, the author and the time of the edit", () => {
    expect(
      edit({
        message: { editedMessage: { message: { conversation: "R$ 90" } } },
        messageTimestamp: 1700000060,
      }),
    ).toEqual({
      id: "m1",
      chat_jid: GROUP,
      sender: "111@lid",
      sender_alt: null,
      is_from_me: false,
      content: "R$ 90",
      edited_at: new Date(1700000060_000),
    });
  });

  it("an edit carries the author's other address", () => {
    const update = { message: { editedMessage: { message: { conversation: "x" } } } };
    const pn = "5531991234567:3@s.whatsapp.net";
    const bare = "5531991234567@s.whatsapp.net";
    const direct = { remoteJid: ALICE, participant: undefined, remoteJidAlt: pn };

    expect(edit(update, { participantAlt: pn })!.sender_alt).toBe(bare);
    expect(edit(update, direct)!.sender_alt).toBe(bare);
    // In a group the chat's twin is not the author; in our own 1:1 edit it is the other person.
    expect(edit(update, { remoteJidAlt: pn })!.sender_alt).toBeNull();
    expect(edit(update, { ...direct, fromMe: true })!.sender_alt).toBeNull();
  });

  it("renders an edited caption the way the original is rendered", () => {
    const result = edit({
      message: { editedMessage: { message: { imageMessage: { caption: "new" } } } },
    });

    expect(result!.content).toBe("[Image] new");
  });

  it("uses the chat as the author of a 1:1 edit and no author for our own", () => {
    const update = { message: { editedMessage: { message: { conversation: "x" } } } };

    expect(edit(update, { remoteJid: ALICE, participant: undefined })!.sender).toBe(ALICE);
    expect(edit(update, { remoteJid: ALICE, participant: undefined, fromMe: true })).toMatchObject({
      sender: null,
      is_from_me: true,
    });
  });

  it("ignores updates that are not edits", () => {
    // Baileys emits this one after the phone re-uploads media.
    expect(edit({ message: { imageMessage: { caption: "c", url: "https://fresh" } } })).toBeNull();
    expect(edit({ message: null, messageStubType: 1 })).toBeNull();
    expect(edit({ status: 3 })).toBeNull();
  });

  it("ignores an edit it cannot attribute or read", () => {
    const update = { message: { editedMessage: { message: { conversation: "x" } } } };

    expect(edit(update, { id: undefined })).toBeNull();
    expect(edit(update, { remoteJid: undefined })).toBeNull();
    expect(edit({ message: { editedMessage: { message: {} } } })).toBeNull();
  });
});
