import {
  AdapterRateLimitError,
  AuthenticationError,
  NetworkError,
  ResourceNotFoundError,
  ValidationError,
} from "@chat-adapter/shared";
import { emoji } from "chat";
import { describe, expect, it, vi } from "vitest";
import { isSupergreenAdapter, SupergreenAdapter } from "./adapter";
import type { SupergreenMessageWebhook } from "./types";

interface RecordedRequest {
  url: string;
  body: Record<string, unknown>;
}

const createMockFetch = (
  handler: (
    endpoint: string,
    body: Record<string, unknown>,
  ) => Response | Promise<Response>,
) => {
  const requests: RecordedRequest[] = [];
  const fetchMock: typeof globalThis.fetch = vi.fn(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const body = init?.body
        ? (JSON.parse(String(init.body)) as Record<string, unknown>)
        : {};
      requests.push({ url, body });
      const endpoint = url.split("/").pop() ?? "";
      return handler(endpoint, body);
    },
  );
  return { fetchMock, requests };
};

const jsonResponse = (data: unknown, status = 200, headers?: HeadersInit) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });

describe("SupergreenAdapter", () => {
  describe("thread ID encoding and DM detection", () => {
    const adapter = new SupergreenAdapter({
      token: "sg_token",
      fromNumber: "15551234567",
    });

    it("roundtrips WhatsApp DM and group thread IDs", () => {
      const dm = {
        network: "whatsapp" as const,
        accountNumber: "15551234567",
        chatId: "972509876543@c.us",
      };
      const encodedDm = adapter.encodeThreadId(dm);
      expect(encodedDm).toMatch(/^supergreen:whatsapp:/);
      expect(adapter.decodeThreadId(encodedDm)).toEqual(dm);
      expect(adapter.channelIdFromThreadId(encodedDm)).toBe(encodedDm);
      expect(adapter.isDM(encodedDm)).toBe(true);

      const group = {
        network: "whatsapp" as const,
        accountNumber: "15551234567",
        chatId: "120363123456789012@g.us",
      };
      const encodedGroup = adapter.encodeThreadId(group);
      expect(adapter.decodeThreadId(encodedGroup)).toEqual(group);
      expect(adapter.isDM(encodedGroup)).toBe(false);
    });

    it("roundtrips Telegram DM and group thread IDs", () => {
      const dmId = adapter.encodeThreadId({
        network: "telegram",
        accountNumber: "15551234567",
        chatId: "987654321",
      });
      expect(adapter.isDM(dmId)).toBe(true);

      const groupId = adapter.encodeThreadId({
        network: "telegram",
        accountNumber: "15551234567",
        chatId: "-1001234567890",
      });
      expect(adapter.isDM(groupId)).toBe(false);
    });

    it("rejects malformed thread IDs", () => {
      expect(() => adapter.decodeThreadId("invalid")).toThrow(ValidationError);
      expect(() => adapter.decodeThreadId("slack:whatsapp:a:b")).toThrow(
        ValidationError,
      );
      expect(() => adapter.decodeThreadId("supergreen:signal:a:b")).toThrow(
        ValidationError,
      );
    });

    it("opens DM threads for WhatsApp and Telegram", async () => {
      const waBare = await adapter.openDM("+972 50-987-6543");
      expect(adapter.decodeThreadId(waBare)).toEqual({
        network: "whatsapp",
        accountNumber: "15551234567",
        chatId: "972509876543@c.us",
      });

      const tg = await adapter.openDM("telegram:123456789");
      expect(adapter.decodeThreadId(tg)).toEqual({
        network: "telegram",
        accountNumber: "15551234567",
        chatId: "123456789",
      });
    });

    it("throws ValidationError on openDM when fromNumber is not configured", async () => {
      const noPhone = new SupergreenAdapter({ token: "sg_token" });
      await expect(noPhone.openDM("972509876543")).rejects.toThrow(
        ValidationError,
      );
    });

    it("narrows adapter instances with isSupergreenAdapter", () => {
      expect(isSupergreenAdapter(adapter)).toBe(true);
    });
  });

  describe("outbound WhatsApp & Telegram operations", () => {
    it("posts text, quoted replies, media files, edits, deletes, reactions, and typing", async () => {
      let tokenCounter = 0;
      const { fetchMock, requests } = createMockFetch((endpoint) => {
        if (
          endpoint === "sendMessage" ||
          endpoint === "sendMedia" ||
          endpoint === "sendTelegramMessage" ||
          endpoint === "sendPoll" ||
          endpoint === "sendContact"
        ) {
          return jsonResponse({ success: true, messageId: `msg_${endpoint}` });
        }
        return jsonResponse({ success: true });
      });

      const adapter = new SupergreenAdapter({
        token: async () => `tok_${++tokenCounter}`,
        fromNumber: "15551234567",
        baseUrl: "https://api.supergreen.test",
        fetch: fetchMock,
      });

      const waThread = adapter.encodeThreadId({
        network: "whatsapp",
        accountNumber: "15551234567",
        chatId: "972509876543@c.us",
      });

      const posted = await adapter.postMessage(waThread, {
        markdown: "**Hello** from Chat SDK",
      });
      expect(posted.id).toBe("msg_sendMessage");
      expect(requests[0].url).toBe("https://api.supergreen.test/sendMessage");
      expect(requests[0].body).toMatchObject({
        fromNumber: "15551234567",
        toNumber: "972509876543@c.us",
        message: "*Hello* from Chat SDK",
        linkPreview: false,
        token: "tok_1",
      });

      const replied = await adapter.reply(waThread, "orig_123", "Replying!");
      expect(replied.id).toBe("msg_sendMessage");
      expect(requests[1].body).toMatchObject({
        quotedMessageId: "orig_123",
        message: "Replying!",
        token: "tok_2",
      });

      const mediaRes = await adapter.postMessage(waThread, {
        markdown: "Receipt attached",
        files: [
          {
            filename: "receipt.pdf",
            mimeType: "application/pdf",
            data: Buffer.from("pdf-bytes"),
          },
        ],
      });
      expect(mediaRes.id).toBe("msg_sendMedia");
      expect(requests[2].url).toBe("https://api.supergreen.test/sendMedia");
      expect(requests[2].body).toMatchObject({
        type: "document",
        filename: "receipt.pdf",
        mimeType: "application/pdf",
        caption: "Receipt attached",
        base64: `data:application/pdf;base64,${Buffer.from("pdf-bytes").toString("base64")}`,
      });

      await adapter.editMessage(waThread, "msg_1", "Updated text");
      expect(requests[3].url).toBe("https://api.supergreen.test/editMessage");
      expect(requests[3].body).toMatchObject({
        fromNumber: "15551234567",
        messageId: "msg_1",
        newText: "Updated text",
      });

      await adapter.deleteMessage(waThread, "msg_1");
      expect(requests[4].url).toBe("https://api.supergreen.test/deleteMessage");
      expect(requests[4].body).toMatchObject({
        chatId: "972509876543@c.us",
        messageId: "msg_1",
      });

      await adapter.addReaction(waThread, "msg_1", emoji.thumbs_up);
      expect(requests[5].body).toMatchObject({
        messageId: "msg_1",
        reaction: "👍",
      });

      await adapter.removeReaction(waThread, "msg_1", emoji.thumbs_up);
      expect(requests[6].body).toMatchObject({
        messageId: "msg_1",
        reaction: "",
      });

      await adapter.startTyping(waThread);
      expect(requests[7].url).toBe(
        "https://api.supergreen.test/sendTypingIndication",
      );

      await adapter.endTyping(waThread);
      expect(requests[8].url).toBe(
        "https://api.supergreen.test/stopTypingIndication",
      );

      const tgThread = adapter.encodeThreadId({
        network: "telegram",
        accountNumber: "15551234567",
        chatId: "-1001234567890",
      });
      const tgPosted = await adapter.postMessage(tgThread, "Hello Telegram!");
      expect(tgPosted.id).toBe("msg_sendTelegramMessage");
      expect(requests[9].url).toBe(
        "https://api.supergreen.test/sendTelegramMessage",
      );
      expect(requests[9].body).toMatchObject({
        phoneNumber: "15551234567",
        chatId: "-1001234567890",
        text: "Hello Telegram!",
      });

      // Verify token resolver was called fresh on every outbound API call
      expect(tokenCounter).toBe(10);
    });

    it("fetches history in chronological order with cursor pagination", async () => {
      const { fetchMock, requests } = createMockFetch(() =>
        jsonResponse({
          success: true,
          messages: [
            {
              id: "m2",
              chatId: "972509876543@c.us",
              authorId: "972509876543@c.us",
              authorName: "Alice",
              text: "Second",
              time: 1700000002000,
              fromMe: false,
              type: "chat",
            },
            {
              id: "m1",
              chatId: "972509876543@c.us",
              authorId: "972509876543@c.us",
              authorName: "Alice",
              text: "First",
              time: 1700000001000,
              fromMe: false,
              type: "chat",
            },
          ],
        }),
      );

      const adapter = new SupergreenAdapter({
        token: "sg_token",
        fetch: fetchMock,
      });

      const threadId = adapter.encodeThreadId({
        network: "whatsapp",
        accountNumber: "15551234567",
        chatId: "972509876543@c.us",
      });

      const page = await adapter.fetchMessages(threadId, { limit: 2 });
      expect(page.messages.map((m) => m.id)).toEqual(["m1", "m2"]);
      expect(page.messages.map((m) => m.text)).toEqual(["First", "Second"]);
      expect(page.nextCursor).toBe("m1");
      expect(requests[0].body).toMatchObject({
        count: 2,
        direction: "before",
      });
    });

    it("fetches group details for fetchThread and fetchChannelInfo", async () => {
      const { fetchMock } = createMockFetch(() =>
        jsonResponse({
          success: true,
          id: "120363123456789012@g.us",
          name: "Engineering",
          description: "Team chat",
          participantsCount: 12,
          isAdmin: true,
        }),
      );

      const adapter = new SupergreenAdapter({
        token: "sg_token",
        fetch: fetchMock,
      });

      const groupThread = adapter.encodeThreadId({
        network: "whatsapp",
        accountNumber: "15551234567",
        chatId: "120363123456789012@g.us",
      });

      const info = await adapter.fetchChannelInfo(groupThread);
      expect(info.name).toBe("Engineering");
      expect(info.isDM).toBe(false);
      expect(info.memberCount).toBe(12);
    });

    it("supports Supergreen WhatsApp extension methods", async () => {
      const { fetchMock } = createMockFetch((endpoint) => {
        if (endpoint === "sendPoll") {
          return jsonResponse({ success: true, messageId: "poll_1" });
        }
        if (endpoint === "sendContact") {
          return jsonResponse({ success: true, messageId: "vcard_1" });
        }
        if (endpoint === "getGroups") {
          return jsonResponse({
            success: true,
            groups: [{ id: "g1@g.us", name: "Ops", isAdmin: true }],
          });
        }
        if (endpoint === "getGroupMembers") {
          return jsonResponse({
            success: true,
            members: [{ id: "972501234567@c.us", isAdmin: true }],
          });
        }
        if (endpoint === "checkWhatsappNumber") {
          return jsonResponse({
            success: true,
            exists: true,
            jid: "972501234567@c.us",
          });
        }
        return jsonResponse({ success: true });
      });

      const adapter = new SupergreenAdapter({
        token: "sg_token",
        fromNumber: "15551234567",
        fetch: fetchMock,
      });

      const groupThread = adapter.encodeThreadId({
        network: "whatsapp",
        accountNumber: "15551234567",
        chatId: "g1@g.us",
      });

      const poll = await adapter.sendPoll(groupThread, {
        name: "Lunch?",
        choices: ["Sushi", "Pizza"],
      });
      expect(poll.id).toBe("poll_1");

      const contact = await adapter.sendContact(groupThread, {
        contactId: "972501234567@c.us",
        name: "Jane Doe",
      });
      expect(contact.id).toBe("vcard_1");

      const groups = await adapter.getGroups();
      expect(groups).toEqual([{ id: "g1@g.us", name: "Ops", isAdmin: true }]);

      const members = await adapter.getGroupMembers(groupThread);
      expect(members).toHaveLength(1);

      const check = await adapter.checkWhatsAppNumber("+972-50-123-4567");
      expect(check).toEqual({ exists: true, jid: "972501234567@c.us" });
    });
  });

  describe("error mapping and attachment rehydration", () => {
    it("maps HTTP and API errors to @chat-adapter/shared error classes", async () => {
      const makeAdapter = (response: Response | Error) =>
        new SupergreenAdapter({
          token: "sg_token",
          fetch: async () => {
            if (response instanceof Error) throw response;
            return response;
          },
        });

      const thread = makeAdapter(jsonResponse({})).encodeThreadId({
        network: "whatsapp",
        accountNumber: "15551234567",
        chatId: "972509876543@c.us",
      });

      await expect(
        makeAdapter(
          jsonResponse({ error: "slow down" }, 429, { "Retry-After": "15" }),
        ).postMessage(thread, "hi"),
      ).rejects.toThrow(AdapterRateLimitError);

      await expect(
        makeAdapter(jsonResponse({ error: "Invalid token" }, 401)).postMessage(
          thread,
          "hi",
        ),
      ).rejects.toThrow(AuthenticationError);

      await expect(
        makeAdapter(
          jsonResponse({ success: false, error: "Message not found" }, 200),
        ).deleteMessage(thread, "missing"),
      ).rejects.toThrow(ResourceNotFoundError);

      await expect(
        makeAdapter(jsonResponse({ error: "bad payload" }, 400)).postMessage(
          thread,
          "hi",
        ),
      ).rejects.toThrow(ValidationError);

      await expect(
        makeAdapter(new Error("ECONNRESET")).postMessage(thread, "hi"),
      ).rejects.toThrow(NetworkError);
    });

    it("parses and rehydrates inline and remote file attachments", async () => {
      const fetchMock: typeof globalThis.fetch = vi.fn(
        async () => new Response(Buffer.from("remote-image-bytes")),
      );
      const adapter = new SupergreenAdapter({
        token: "sg_token",
        fetch: fetchMock,
      });

      const webhook: SupergreenMessageWebhook = {
        event: "message",
        network: "whatsapp",
        phoneNumber: "15551234567",
        messageId: "m_att",
        fromMe: false,
        chat: { id: "972509876543@c.us" },
        author: { id: "972509876543@c.us", username: "Alice" },
        text: "Look at these",
        time: 1700000000000,
        attachments: [
          {
            kind: "inline",
            mimeType: "audio/ogg",
            dataBase64: Buffer.from("voice-bytes").toString("base64"),
          },
          {
            kind: "file",
            mimeType: "image/jpeg",
            fileUri: "https://storage.googleapis.com/supergreen-media/a.jpg",
          },
        ],
      };

      const parsed = adapter.parseMessage(webhook);
      expect(parsed.attachments).toHaveLength(2);
      expect(parsed.attachments[0].type).toBe("audio");
      expect(parsed.attachments[1].type).toBe("image");

      const rehydratedInline = adapter.rehydrateAttachment({
        ...parsed.attachments[0],
        data: undefined,
        fetchData: undefined,
      });
      const inlineData = await rehydratedInline.fetchData?.();
      expect(Buffer.from(inlineData as Buffer).toString()).toBe("voice-bytes");

      const rehydratedFile = adapter.rehydrateAttachment({
        ...parsed.attachments[1],
        fetchData: undefined,
      });
      const fileData = await rehydratedFile.fetchData?.();
      expect(Buffer.from(fileData as Buffer).toString()).toBe(
        "remote-image-bytes",
      );
    });

    it("detects native WhatsApp @<accountNumber> mentions without breaking userName fallback", () => {
      const adapter = new SupergreenAdapter({
        token: "sg_token",
        fromNumber: "15551234567",
      });

      const base: SupergreenMessageWebhook = {
        event: "message",
        network: "whatsapp",
        phoneNumber: "15551234567",
        messageId: "m_mention",
        fromMe: false,
        chat: { id: "120363123456789012@g.us" },
        author: { id: "972509876543@c.us", username: "Alice" },
        text: "Hey @15551234567, what's up?",
        time: 1700000000000,
      };

      expect(adapter.parseMessage(base).isMention).toBe(true);
      expect(
        adapter.parseMessage({ ...base, text: "@15551234567 hi" }).isMention,
      ).toBe(true);
      expect(
        adapter.parseMessage({ ...base, text: "Hey @155512345670" }).isMention,
      ).toBeUndefined();
      expect(
        adapter.parseMessage({ ...base, text: "Hey @mybot" }).isMention,
      ).toBeUndefined();
      expect(
        adapter.parseMessage({
          ...base,
          network: "telegram",
          text: "@15551234567 hi",
        }).isMention,
      ).toBeUndefined();

      const ignoreFromMeAdapter = new SupergreenAdapter({
        token: "sg_token",
        fromNumber: "15551234567",
        ignoreFromMe: true,
      });
      expect(
        ignoreFromMeAdapter.parseMessage({ ...base, fromMe: true }).isMention,
      ).toBeUndefined();
    });
  });
});
