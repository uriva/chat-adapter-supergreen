import { createMemoryState } from "@chat-adapter/state-memory";
import {
  Chat,
  type Message,
  type MessageDeletedEvent,
  type ReactionEvent,
  type Thread,
} from "chat";
import { describe, expect, it, vi } from "vitest";
import { createSupergreenAdapter } from "./factory";
import type {
  SupergreenLifecycleEvent,
  SupergreenWebhookUpdate,
} from "./types";
import {
  signSupergreenWebhook,
  SUPERGREEN_SIGNATURE_HEADER,
} from "./webhook";

const SECRET_TOKEN = "sg_integration_secret_token";

const createWaitUntilTracker = () => {
  const tasks: Promise<unknown>[] = [];
  return {
    waitUntil: (task: Promise<unknown>) => {
      tasks.push(task);
    },
    waitForAll: async () => {
      await Promise.all(tasks);
      tasks.length = 0;
    },
  };
};

const createSignedRequest = async (
  payload: SupergreenWebhookUpdate,
  token = SECRET_TOKEN,
): Promise<Request> => {
  const body = JSON.stringify(payload);
  const signature = await signSupergreenWebhook(token, body);
  return new Request("https://example.com/api/webhooks/supergreen", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      [SUPERGREEN_SIGNATURE_HEADER]: signature,
    },
    body,
  });
};

describe("SupergreenAdapter Chat SDK integration", () => {
  it("verifies webhook signatures and rejects unsigned or tampered requests", async () => {
    const adapter = createSupergreenAdapter({ token: SECRET_TOKEN });
    const chat = new Chat({
      userName: "sgbot",
      adapters: { supergreen: adapter },
      state: createMemoryState(),
      logger: "silent",
    });

    const unsigned = new Request("https://example.com/webhook", {
      method: "POST",
      body: "{}",
    });
    expect((await chat.webhooks.supergreen(unsigned)).status).toBe(401);

    const badSig = new Request("https://example.com/webhook", {
      method: "POST",
      headers: { [SUPERGREEN_SIGNATURE_HEADER]: "sha256=deadbeef" },
      body: "{}",
    });
    expect((await chat.webhooks.supergreen(badSig)).status).toBe(401);

    const invalidJsonBody = "{not-json";
    const badJsonSig = await signSupergreenWebhook(
      SECRET_TOKEN,
      invalidJsonBody,
    );
    const badJson = new Request("https://example.com/webhook", {
      method: "POST",
      headers: { [SUPERGREEN_SIGNATURE_HEADER]: badJsonSig },
      body: invalidJsonBody,
    });
    expect((await chat.webhooks.supergreen(badJson)).status).toBe(400);
  });

  it("handles group mention -> subscribe -> follow-up and suppresses bot echoes", async () => {
    const outbound: Array<{ endpoint: string; body: Record<string, unknown> }> =
      [];
    let sentCounter = 0;

    const fetchMock: typeof globalThis.fetch = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const endpoint = url.split("/").pop() ?? "";
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        outbound.push({ endpoint, body });
        sentCounter += 1;
        return new Response(
          JSON.stringify({ success: true, messageId: `bot_msg_${sentCounter}` }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    );

    const adapter = createSupergreenAdapter({
      token: SECRET_TOKEN,
      fromNumber: "15551234567",
      userName: "sgbot",
      fetch: fetchMock,
    });

    const chat = new Chat({
      userName: "sgbot",
      adapters: { supergreen: adapter },
      state: createMemoryState(),
      logger: "silent",
    });

    const mentions: Message[] = [];
    const followUps: Message[] = [];

    chat.onNewMention(async (thread: Thread, message: Message) => {
      mentions.push(message);
      await thread.subscribe();
      await thread.post("I am listening!");
    });

    chat.onSubscribedMessage(async (thread: Thread, message: Message) => {
      followUps.push(message);
      await thread.post(`Echo: ${message.text}`);
    });

    const tracker = createWaitUntilTracker();
    const send = async (payload: SupergreenWebhookUpdate) => {
      const req = await createSignedRequest(payload);
      const res = await chat.webhooks.supergreen(req, {
        waitUntil: tracker.waitUntil,
      });
      expect(res.status).toBe(200);
      await tracker.waitForAll();
    };

    // 1. Mention in WhatsApp group triggers onNewMention + thread.subscribe()
    await send({
      event: "message",
      network: "whatsapp",
      phoneNumber: "15551234567",
      messageId: "wa_1",
      fromMe: false,
      chat: { id: "120363123456789012@g.us", title: "Founders" },
      author: { id: "972509876543@c.us", username: "Uri" },
      text: "@sgbot help me",
      time: 1700000001000,
    });

    expect(mentions).toHaveLength(1);
    expect(mentions[0].text).toBe("@sgbot help me");
    expect(outbound[0].body).toMatchObject({ message: "I am listening!" });

    // 2. Echo of the bot's own reply ("bot_msg_1", fromMe: true) MUST be ignored
    await send({
      event: "message",
      network: "whatsapp",
      phoneNumber: "15551234567",
      messageId: "bot_msg_1",
      fromMe: true,
      chat: { id: "120363123456789012@g.us", title: "Founders" },
      author: { id: "15551234567@c.us", username: "Me" },
      text: "I am listening!",
      time: 1700000002000,
    });

    expect(followUps).toHaveLength(0);

    // 3. Follow-up from another user triggers onSubscribedMessage
    await send({
      event: "message",
      network: "whatsapp",
      phoneNumber: "15551234567",
      messageId: "wa_2",
      fromMe: false,
      chat: { id: "120363123456789012@g.us", title: "Founders" },
      author: { id: "972509876543@c.us", username: "Uri" },
      text: "What's the status?",
      time: 1700000003000,
    });

    expect(followUps).toHaveLength(1);
    expect(followUps[0].text).toBe("What's the status?");
    expect(outbound[1].body).toMatchObject({
      message: "Echo: What's the status?",
    });

    // 4. Manual message typed on the user's phone (fromMe: true, unknown messageId)
    // is NOT dropped when ignoreFromMe is false (default)
    await send({
      event: "message",
      network: "whatsapp",
      phoneNumber: "15551234567",
      messageId: "human_phone_msg",
      fromMe: true,
      chat: { id: "120363123456789012@g.us", title: "Founders" },
      author: { id: "15551234567@c.us", username: "Owner" },
      text: "Manual note from phone",
      time: 1700000004000,
    });

    expect(followUps).toHaveLength(2);
    expect(followUps[1].author.isMe).toBe(false);
  });

  it("routes direct messages, edits, deletes, reactions, and lifecycle events", async () => {
    const lifecycleEvents: SupergreenLifecycleEvent[] = [];
    const fetchMock: typeof globalThis.fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ success: true, messageId: "reply_1" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );

    const adapter = createSupergreenAdapter({
      token: SECRET_TOKEN,
      userName: "sgbot",
      onLifecycleEvent: (event) => {
        lifecycleEvents.push(event);
      },
      fetch: fetchMock,
    });

    const chat = new Chat({
      userName: "sgbot",
      adapters: { supergreen: adapter },
      state: createMemoryState(),
      logger: "silent",
    });

    const dmMessages: Message[] = [];
    const updatedMessages: Message[] = [];
    const deletedEvents: MessageDeletedEvent[] = [];
    const reactions: ReactionEvent[] = [];

    chat.onDirectMessage(async (thread, message) => {
      dmMessages.push(message);
      await thread.post("DM reply");
    });
    chat.onMessageUpdated(async (_thread, message) => {
      updatedMessages.push(message);
    });
    chat.onMessageDeleted(async (event) => {
      deletedEvents.push(event);
    });
    chat.onReaction(async (event) => {
      reactions.push(event);
    });

    const tracker = createWaitUntilTracker();
    const send = async (payload: SupergreenWebhookUpdate) => {
      const req = await createSignedRequest(payload);
      await chat.webhooks.supergreen(req, { waitUntil: tracker.waitUntil });
      await tracker.waitForAll();
    };

    // DM message on Telegram
    await send({
      event: "message",
      network: "telegram",
      phoneNumber: "15551234567",
      messageId: "tg_1",
      fromMe: false,
      chat: { id: "987654321", username: "alice" },
      author: { id: "987654321", username: "alice" },
      text: "Hey via Telegram",
      time: 1700000010000,
    });
    expect(dmMessages).toHaveLength(1);
    expect(dmMessages[0].text).toBe("Hey via Telegram");

    // Edit event
    await send({
      event: "edit",
      network: "whatsapp",
      phoneNumber: "15551234567",
      messageId: "wa_edit_1",
      fromMe: false,
      chat: { id: "972509876543@c.us" },
      author: { id: "972509876543@c.us", username: "Bob" },
      text: "Edited content",
      time: 1700000020000,
    });
    expect(updatedMessages).toHaveLength(1);
    expect(updatedMessages[0].metadata.edited).toBe(true);
    expect(updatedMessages[0].text).toBe("Edited content");

    // Delete event
    await send({
      event: "delete",
      network: "whatsapp",
      phoneNumber: "15551234567",
      messageId: "wa_edit_1",
      fromMe: false,
      chat: { id: "972509876543@c.us" },
      author: { id: "972509876543@c.us" },
      text: "",
      time: 1700000030000,
    });
    expect(deletedEvents).toHaveLength(1);
    expect(deletedEvents[0].messageId).toBe("wa_edit_1");

    // Reaction added & removed
    await send({
      event: "reaction",
      network: "whatsapp",
      phoneNumber: "15551234567",
      messageId: "wa_edit_1",
      fromMe: false,
      chat: { id: "972509876543@c.us" },
      author: { id: "972509876543@c.us", username: "Bob" },
      text: "",
      reactionEmoji: "👍",
      time: 1700000040000,
    });
    await send({
      event: "reaction",
      network: "whatsapp",
      phoneNumber: "15551234567",
      messageId: "wa_edit_1",
      fromMe: false,
      chat: { id: "972509876543@c.us" },
      author: { id: "972509876543@c.us", username: "Bob" },
      text: "",
      reactionEmoji: "",
      time: 1700000045000,
    });
    expect(reactions).toHaveLength(2);
    expect(reactions[0].added).toBe(true);
    expect(reactions[0].rawEmoji).toBe("👍");
    expect(reactions[1].added).toBe(false);

    // Lifecycle event (disconnected)
    await send({
      event: "disconnected",
      network: "whatsapp",
      phoneNumber: "15551234567",
      chat: { id: "15551234567" },
      author: { id: "15551234567" },
      text: "",
      time: 1700000050000,
    });
    expect(lifecycleEvents).toHaveLength(1);
    expect(lifecycleEvents[0].event).toBe("disconnected");
  });

  it("ignores fromMe deletes alongside messages, edits, and reactions when ignoreFromMe is true", async () => {
    const adapter = createSupergreenAdapter({
      token: SECRET_TOKEN,
      ignoreFromMe: true,
    });
    const chat = new Chat({
      userName: "sgbot",
      adapters: { supergreen: adapter },
      state: createMemoryState(),
      logger: "silent",
    });

    const deletedEvents: MessageDeletedEvent[] = [];
    chat.onMessageDeleted(async (event) => {
      deletedEvents.push(event);
    });

    const tracker = createWaitUntilTracker();
    const send = async (payload: SupergreenWebhookUpdate) => {
      const req = await createSignedRequest(payload);
      await chat.webhooks.supergreen(req, { waitUntil: tracker.waitUntil });
      await tracker.waitForAll();
    };

    await send({
      event: "delete",
      network: "whatsapp",
      phoneNumber: "15551234567",
      messageId: "wa_self_del",
      fromMe: true,
      chat: { id: "972509876543@c.us" },
      author: { id: "15551234567@c.us" },
      text: "",
      time: 1700000060000,
    });
    expect(deletedEvents).toHaveLength(0);

    await send({
      event: "delete",
      network: "whatsapp",
      phoneNumber: "15551234567",
      messageId: "wa_other_del",
      fromMe: false,
      chat: { id: "972509876543@c.us" },
      author: { id: "972509876543@c.us" },
      text: "",
      time: 1700000061000,
    });
    expect(deletedEvents).toHaveLength(1);
    expect(deletedEvents[0].messageId).toBe("wa_other_del");
  });
});
