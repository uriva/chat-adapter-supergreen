import {
  bufferToDataUri,
  downloadAttachment,
  extractFiles,
  extractPostableAttachments,
  toBuffer,
  ValidationError,
} from "@chat-adapter/shared";
import {
  ConsoleLogger,
  defaultEmojiResolver,
  Message,
  type Adapter,
  type AdapterPostableMessage,
  type Attachment,
  type Author,
  type ChannelInfo,
  type ChatInstance,
  type EmojiValue,
  type FetchOptions,
  type FetchResult,
  type FormattedContent,
  type Logger,
  type RawMessage,
  type ThreadInfo,
  type WebhookOptions,
} from "chat";
import { SupergreenApiClient } from "./client";
import { SupergreenFormatConverter } from "./format-converter";
import {
  resolveCredential,
  type CredentialValue,
  type SupergreenAdapterConfig,
  type SupergreenGroupMember,
  type SupergreenGroupSummary,
  type SupergreenHistoryMessage,
  type SupergreenLifecycleEvent,
  type SupergreenMediaAttachment,
  type SupergreenNetwork,
  type SupergreenRawMessage,
  type SupergreenSentMessageRaw,
  type SupergreenThreadId,
  type SupergreenWebhookUpdate,
} from "./types";
import {
  SUPERGREEN_SIGNATURE_HEADER,
  verifySupergreenWebhookSignature,
} from "./webhook";

const SENT_MESSAGE_TTL_MS = 10 * 60 * 1000;
const MAX_LOCAL_SENT_IDS = 1000;

const inferAttachmentType = (
  mimeType?: string,
  filename?: string,
): Attachment["type"] => {
  const mime = mimeType?.toLowerCase() ?? "";
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";

  const ext = filename?.split(".").pop()?.toLowerCase() ?? "";
  if (["jpg", "jpeg", "png", "gif", "webp", "bmp"].includes(ext)) {
    return "image";
  }
  if (["mp4", "mov", "webm", "mkv", "avi"].includes(ext)) {
    return "video";
  }
  if (["mp3", "ogg", "wav", "m4a", "opus", "aac"].includes(ext)) {
    return "audio";
  }
  return "file";
};

const toSupergreenMediaType = (
  attachmentType: Attachment["type"],
): "image" | "video" | "audio" | "document" =>
  attachmentType === "file" ? "document" : attachmentType;

const inferMimeType = (filename?: string): string => {
  const ext = filename?.split(".").pop()?.toLowerCase() ?? "";
  const map: Record<string, string> = {
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    gif: "image/gif",
    webp: "image/webp",
    mp4: "video/mp4",
    mov: "video/quicktime",
    webm: "video/webm",
    mp3: "audio/mpeg",
    ogg: "audio/ogg",
    wav: "audio/wav",
    m4a: "audio/mp4",
    pdf: "application/pdf",
    txt: "text/plain",
    json: "application/json",
    csv: "text/csv",
    zip: "application/zip",
  };
  return map[ext] ?? "application/octet-stream";
};

const normalizePhoneDigits = (value: string): string =>
  value.replace(/[^\d]/g, "");

const escapeRegExp = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const isWhatsAppNumberMention = (
  text: string,
  accountNumber: string,
): boolean => {
  const digits = normalizePhoneDigits(accountNumber);
  if (!digits) return false;
  const pattern = new RegExp(
    `(?:^|[\\s(])@${escapeRegExp(digits)}(?=$|[\\s.,!?:;)])`,
  );
  return pattern.test(text);
};

const normalizeWhatsAppChatId = (userId: string): string => {
  const trimmed = userId.trim();
  if (trimmed.includes("@")) return trimmed;
  return `${normalizePhoneDigits(trimmed)}@c.us`;
};

const isWebhookUpdate = (
  raw: SupergreenRawMessage,
): raw is SupergreenWebhookUpdate => "event" in raw;

const isHistoryMessage = (
  raw: SupergreenRawMessage,
): raw is SupergreenHistoryMessage => "authorId" in raw;

const isLifecycleEvent = (
  update: SupergreenWebhookUpdate,
): update is SupergreenLifecycleEvent =>
  update.event === "connected" ||
  update.event === "disconnected" ||
  update.event === "banned" ||
  update.event === "vote" ||
  update.event === "participant_joined" ||
  update.event === "participant_left";

/**
 * Supergreen adapter for Vercel's Chat SDK.
 *
 * Connects Chat SDK bots to WhatsApp (personal accounts and group chats) and
 * Telegram through Supergreen's signed HTTP webhooks and REST API — works in
 * serverless runtimes (Vercel Functions, Next.js, Cloudflare Workers) with no
 * persistent WebSocket worker required.
 */
export class SupergreenAdapter
  implements Adapter<SupergreenThreadId, SupergreenRawMessage>
{
  readonly name: string;
  readonly userName: string;
  readonly lockScope = "channel" as const;

  readonly client: SupergreenApiClient;

  private chat: ChatInstance | null = null;
  private logger: Logger;
  private readonly converter = new SupergreenFormatConverter();
  private readonly fromNumber?: CredentialValue;
  private readonly defaultNetwork: SupergreenNetwork;
  private readonly linkPreview: boolean;
  private readonly ignoreFromMe: boolean;
  private readonly onLifecycleEvent?: (
    event: SupergreenLifecycleEvent,
  ) => void | Promise<void>;
  private readonly customFetch?: typeof globalThis.fetch;
  private readonly localSentIds = new Set<string>();

  constructor(config: SupergreenAdapterConfig) {
    const adapterName = config.adapterName ?? "supergreen";
    if (!adapterName || adapterName.includes(":")) {
      throw new ValidationError(
        "supergreen",
        `Invalid adapterName "${adapterName}": must be non-empty and must not contain ":"`,
      );
    }

    this.name = adapterName;
    this.userName = config.userName ?? "supergreen-bot";
    this.logger = config.logger ?? new ConsoleLogger("info", this.name);
    this.fromNumber = config.fromNumber;
    this.defaultNetwork = config.defaultNetwork ?? "whatsapp";
    this.linkPreview = config.linkPreview ?? false;
    this.ignoreFromMe = config.ignoreFromMe ?? false;
    this.onLifecycleEvent = config.onLifecycleEvent;
    this.customFetch = config.fetch;

    this.client = new SupergreenApiClient({
      adapterName: this.name,
      token: config.token,
      baseUrl: config.baseUrl,
      fetch: config.fetch,
    });
  }

  async initialize(chat: ChatInstance): Promise<void> {
    this.chat = chat;
    this.logger = chat.getLogger(this.name);
  }

  encodeThreadId(data: SupergreenThreadId): string {
    if (data.network !== "whatsapp" && data.network !== "telegram") {
      throw new ValidationError(
        this.name,
        `Unsupported Supergreen network: ${String(data.network)}`,
      );
    }
    if (!data.accountNumber || !data.chatId) {
      throw new ValidationError(
        this.name,
        "Supergreen thread ID requires both accountNumber and chatId",
      );
    }
    const accountSegment = Buffer.from(data.accountNumber).toString(
      "base64url",
    );
    const chatSegment = Buffer.from(data.chatId).toString("base64url");
    return `${this.name}:${data.network}:${accountSegment}:${chatSegment}`;
  }

  decodeThreadId(threadId: string): SupergreenThreadId {
    const parts = threadId.split(":");
    if (parts.length !== 4 || parts[0] !== this.name) {
      throw new ValidationError(
        this.name,
        `Invalid Supergreen thread ID: ${threadId}`,
      );
    }
    const [, network, accountSegment, chatSegment] = parts;
    if (network !== "whatsapp" && network !== "telegram") {
      throw new ValidationError(
        this.name,
        `Invalid Supergreen network in thread ID: ${threadId}`,
      );
    }
    const accountNumber = Buffer.from(accountSegment, "base64url").toString(
      "utf8",
    );
    const chatId = Buffer.from(chatSegment, "base64url").toString("utf8");
    if (!accountNumber || !chatId) {
      throw new ValidationError(
        this.name,
        `Invalid Supergreen thread ID segments: ${threadId}`,
      );
    }
    return { network, accountNumber, chatId };
  }

  channelIdFromThreadId(threadId: string): string {
    // WhatsApp and Telegram conversations are flat (1 thread = 1 chat).
    this.decodeThreadId(threadId);
    return threadId;
  }

  isDM(threadId: string): boolean {
    const { network, chatId } = this.decodeThreadId(threadId);
    if (network === "whatsapp") {
      return !chatId.endsWith("@g.us");
    }
    // Telegram group/supergroup/channel IDs are negative integers.
    return !chatId.startsWith("-");
  }

  async openDM(userId: string): Promise<string> {
    const trimmed = userId.trim();
    if (!trimmed) {
      throw new ValidationError(this.name, "openDM requires a non-empty userId");
    }

    let network: SupergreenNetwork = this.defaultNetwork;
    let target = trimmed;

    if (trimmed.startsWith("whatsapp:")) {
      network = "whatsapp";
      target = trimmed.slice("whatsapp:".length);
    } else if (trimmed.startsWith("telegram:")) {
      network = "telegram";
      target = trimmed.slice("telegram:".length);
    }

    const accountNumber = await this.requireFromNumber("openDM");
    const chatId =
      network === "whatsapp" ? normalizeWhatsAppChatId(target) : target;

    return this.encodeThreadId({ network, accountNumber, chatId });
  }

  async handleWebhook(
    request: Request,
    options?: WebhookOptions,
  ): Promise<Response> {
    const signature = request.headers.get(SUPERGREEN_SIGNATURE_HEADER);
    if (!signature) {
      return new Response("Missing Supergreen signature", { status: 401 });
    }

    const body = await request.text();
    const secretToken = await this.client.getToken();
    const valid = await verifySupergreenWebhookSignature({
      secretToken,
      payload: body,
      signature,
    });
    if (!valid) {
      return new Response("Invalid Supergreen signature", { status: 401 });
    }

    let update: SupergreenWebhookUpdate;
    try {
      update = JSON.parse(body) as SupergreenWebhookUpdate;
    } catch {
      return new Response("Invalid JSON payload", { status: 400 });
    }

    if (!update || typeof update !== "object" || typeof update.event !== "string") {
      return new Response("Invalid Supergreen webhook payload", { status: 400 });
    }

    if (isLifecycleEvent(update)) {
      if (this.onLifecycleEvent) {
        const task = Promise.resolve(this.onLifecycleEvent(update)).catch(
          (err) => {
            this.logger.error("Supergreen lifecycle event handler failed", err);
          },
        );
        if (options?.waitUntil) {
          options.waitUntil(task);
        } else {
          await task;
        }
      }
      return new Response("OK", { status: 200 });
    }

    if (!this.chat) {
      return new Response("OK", { status: 200 });
    }

    const accountNumber = await this.resolveWebhookAccountNumber(update);
    const chatId = update.chat?.id;
    if (!accountNumber || !chatId) {
      this.logger.warn("Skipping Supergreen webhook missing account or chat ID");
      return new Response("OK", { status: 200 });
    }

    const threadId = this.encodeThreadId({
      network: update.network,
      accountNumber,
      chatId,
    });

    switch (update.event) {
      case "message": {
        const factory = async (): Promise<Message<SupergreenRawMessage>> => {
          const isBotEcho = await this.resolveIsBotEcho(
            update.messageId,
            update.fromMe,
          );
          return this.buildMessageFromWebhook(update, threadId, isBotEcho);
        };
        this.chat.processMessage(this, threadId, factory, options);
        break;
      }

      case "edit": {
        const factory = async (): Promise<Message<SupergreenRawMessage>> => {
          const isBotEcho = await this.resolveIsBotEcho(
            update.messageId,
            update.fromMe,
          );
          return this.buildMessageFromWebhook(update, threadId, isBotEcho);
        };
        this.chat.processMessageUpdated(
          { adapter: this, threadId, message: factory },
          options,
        );
        break;
      }

      case "delete": {
        if (this.ignoreFromMe && update.fromMe) {
          break;
        }
        this.chat.processMessageDeleted(
          {
            adapter: this,
            threadId,
            channelId: threadId,
            messageId: update.messageId,
            deletedAt: new Date(update.time),
            raw: update,
          },
          options,
        );
        break;
      }

      case "reaction": {
        const rawEmoji = update.reactionEmoji ?? "";
        const added = rawEmoji.length > 0;
        const emoji = defaultEmojiResolver.fromGChat(rawEmoji || "unknown");
        const isMe = this.ignoreFromMe && Boolean(update.fromMe);
        this.chat.processReaction(
          {
            adapter: this,
            threadId,
            messageId: update.messageId,
            emoji,
            rawEmoji,
            added,
            user: this.buildAuthor(
              update.author.id,
              update.author.username,
              isMe,
              isMe,
            ),
            raw: update,
          },
          options,
        );
        break;
      }
    }

    return new Response("OK", { status: 200 });
  }

  parseMessage(raw: SupergreenRawMessage): Message<SupergreenRawMessage> {
    if (isWebhookUpdate(raw)) {
      const accountNumber = raw.phoneNumber ?? "unknown";
      const threadId = this.encodeThreadId({
        network: raw.network,
        accountNumber,
        chatId: raw.chat.id,
      });
      const isMe = this.ignoreFromMe
        ? Boolean(raw.fromMe)
        : Boolean(
            "messageId" in raw && this.localSentIds.has(raw.messageId),
          );
      return this.buildMessageFromWebhook(raw, threadId, isMe);
    }

    if (isHistoryMessage(raw)) {
      const threadId = this.encodeThreadId({
        network: raw.network ?? "whatsapp",
        accountNumber: raw.accountNumber ?? "unknown",
        chatId: raw.chatId,
      });
      const isMe = this.ignoreFromMe
        ? raw.fromMe
        : this.localSentIds.has(raw.id);
      return new Message({
        id: raw.id,
        threadId,
        ...this.converter.parseIncoming(raw.text ?? ""),
        raw,
        author: this.buildAuthor(raw.authorId, raw.authorName, isMe, isMe),
        metadata: {
          dateSent: new Date(raw.time),
          edited: false,
        },
        attachments: [],
      });
    }

    const threadId = this.encodeThreadId({
      network: raw.network,
      accountNumber: raw.accountNumber,
      chatId: raw.chatId,
    });
    return new Message({
      id: raw.messageId,
      threadId,
      ...this.converter.parseIncoming(raw.text ?? ""),
      raw,
      author: this.buildAuthor(raw.accountNumber, this.userName, true, true),
      metadata: {
        dateSent: new Date(),
        edited: false,
      },
      attachments: [],
    });
  }

  async postMessage(
    threadId: string,
    message: AdapterPostableMessage,
  ): Promise<RawMessage<SupergreenRawMessage>> {
    return this.sendMessageInternal(threadId, message);
  }

  async reply(
    threadId: string,
    messageId: string,
    message: AdapterPostableMessage,
  ): Promise<RawMessage<SupergreenRawMessage>> {
    return this.sendMessageInternal(threadId, message, messageId);
  }

  async postChannelMessage(
    channelId: string,
    message: AdapterPostableMessage,
  ): Promise<RawMessage<SupergreenRawMessage>> {
    return this.postMessage(channelId, message);
  }

  async editMessage(
    threadId: string,
    messageId: string,
    message: AdapterPostableMessage,
  ): Promise<RawMessage<SupergreenRawMessage>> {
    const { network, accountNumber, chatId } = this.decodeThreadId(threadId);
    if (network !== "whatsapp") {
      throw new ValidationError(
        this.name,
        `Editing messages is currently only supported on WhatsApp (got "${network}")`,
      );
    }

    const newText = this.converter.renderPostable(message);
    await this.client.editMessage({
      fromNumber: accountNumber,
      messageId,
      newText,
    });

    await this.recordBotSentMessage(messageId);

    const raw: SupergreenSentMessageRaw = {
      messageId,
      network,
      accountNumber,
      chatId,
      text: newText,
    };
    return { id: messageId, threadId, raw };
  }

  async deleteMessage(threadId: string, messageId: string): Promise<void> {
    const { network, accountNumber, chatId } = this.decodeThreadId(threadId);
    if (network !== "whatsapp") {
      throw new ValidationError(
        this.name,
        `Deleting messages is currently only supported on WhatsApp (got "${network}")`,
      );
    }

    await this.client.deleteMessage({
      fromNumber: accountNumber,
      chatId,
      messageId,
    });
  }

  async addReaction(
    threadId: string,
    messageId: string,
    emoji: EmojiValue | string,
  ): Promise<void> {
    const { network, accountNumber } = this.decodeThreadId(threadId);
    if (network !== "whatsapp") {
      throw new ValidationError(
        this.name,
        `Reactions are currently only supported on WhatsApp (got "${network}")`,
      );
    }

    const reaction = defaultEmojiResolver.toGChat(emoji);
    await this.client.sendReaction({
      fromNumber: accountNumber,
      messageId,
      reaction,
    });
  }

  async removeReaction(
    threadId: string,
    messageId: string,
    _emoji: EmojiValue | string,
  ): Promise<void> {
    const { network, accountNumber } = this.decodeThreadId(threadId);
    if (network !== "whatsapp") {
      throw new ValidationError(
        this.name,
        `Reactions are currently only supported on WhatsApp (got "${network}")`,
      );
    }

    await this.client.sendReaction({
      fromNumber: accountNumber,
      messageId,
      reaction: "",
    });
  }

  async startTyping(threadId: string): Promise<void> {
    const { network, accountNumber, chatId } = this.decodeThreadId(threadId);
    if (network !== "whatsapp") {
      return;
    }
    await this.client.sendTypingIndication({
      fromNumber: accountNumber,
      chatId,
    });
  }

  async endTyping(threadId: string): Promise<void> {
    const { network, accountNumber, chatId } = this.decodeThreadId(threadId);
    if (network !== "whatsapp") {
      return;
    }
    await this.client.stopTypingIndication({
      fromNumber: accountNumber,
      chatId,
    });
  }

  async fetchMessages(
    threadId: string,
    options?: FetchOptions,
  ): Promise<FetchResult<SupergreenRawMessage>> {
    const { network, accountNumber, chatId } = this.decodeThreadId(threadId);
    if (network !== "whatsapp") {
      return { messages: [], nextCursor: undefined };
    }

    const limit = Math.min(Math.max(options?.limit ?? 20, 1), 200);
    const direction = options?.direction === "forward" ? "after" : "before";

    const response = await this.client.getMessages({
      fromNumber: accountNumber,
      chatId,
      count: limit,
      ...(options?.cursor ? { id: options.cursor } : {}),
      direction,
    });

    const sorted = [...(response.messages ?? [])].sort(
      (a, b) => a.time - b.time,
    );

    const messages = sorted.map((item) =>
      this.parseMessage({
        ...item,
        network,
        accountNumber,
      }),
    );

    const nextCursor =
      messages.length >= limit
        ? direction === "after"
          ? messages[messages.length - 1]?.id
          : messages[0]?.id
        : undefined;

    return { messages, nextCursor };
  }

  async fetchChannelMessages(
    channelId: string,
    options?: FetchOptions,
  ): Promise<FetchResult<SupergreenRawMessage>> {
    return this.fetchMessages(channelId, options);
  }

  async fetchThread(threadId: string): Promise<ThreadInfo> {
    const { network, accountNumber, chatId } = this.decodeThreadId(threadId);
    const dm = this.isDM(threadId);

    if (network === "whatsapp" && !dm) {
      try {
        const details = await this.client.getWhatsappGroupDetails({
          fromNumber: accountNumber,
          groupId: chatId,
        });
        return {
          id: threadId,
          channelId: threadId,
          channelName: details.name,
          isDM: false,
          metadata: {
            network,
            accountNumber,
            chatId,
            description: details.description,
            participantsCount: details.participantsCount,
            isAdmin: details.isAdmin,
          },
        };
      } catch (err) {
        this.logger.warn("Failed to fetch WhatsApp group details", err);
      }
    }

    return {
      id: threadId,
      channelId: threadId,
      isDM: dm,
      metadata: {
        network,
        accountNumber,
        chatId,
      },
    };
  }

  async fetchChannelInfo(channelId: string): Promise<ChannelInfo> {
    const info = await this.fetchThread(channelId);
    const participantsCount =
      typeof info.metadata.participantsCount === "number"
        ? info.metadata.participantsCount
        : undefined;
    return {
      id: channelId,
      name: info.channelName,
      isDM: info.isDM,
      memberCount: participantsCount,
      metadata: info.metadata,
    };
  }

  renderFormatted(content: FormattedContent): string {
    return this.converter.fromAst(content);
  }

  rehydrateAttachment(attachment: Attachment): Attachment {
    const meta = attachment.fetchMetadata;
    if (!meta) return attachment;

    if (meta.kind === "inline" && meta.base64) {
      const buffer = Buffer.from(meta.base64, "base64");
      return {
        ...attachment,
        data: buffer,
        fetchData: async () => buffer,
      };
    }

    if (meta.kind === "file" && meta.url) {
      const url = meta.url;
      return {
        ...attachment,
        url,
        fetchData: () => this.fetchMediaBuffer(url),
      };
    }

    return attachment;
  }

  // ---------------------------------------------------------------------------
  // Supergreen platform extension methods (WhatsApp & Telegram extras)
  // ---------------------------------------------------------------------------

  /** Send a native WhatsApp poll to a group thread. */
  async sendPoll(
    threadId: string,
    poll: { name: string; choices: string[]; selectableCount?: number },
  ): Promise<RawMessage<SupergreenRawMessage>> {
    const { network, accountNumber, chatId } = this.decodeThreadId(threadId);
    if (network !== "whatsapp") {
      throw new ValidationError(
        this.name,
        "Polls are only supported on WhatsApp threads",
      );
    }
    const result = await this.client.sendPoll({
      fromNumber: accountNumber,
      toNumber: chatId,
      name: poll.name,
      choices: poll.choices,
      selectableCount: poll.selectableCount,
    });
    await this.recordBotSentMessage(result.messageId);
    const raw: SupergreenSentMessageRaw = {
      messageId: result.messageId,
      network,
      accountNumber,
      chatId,
      text: poll.name,
    };
    return { id: result.messageId, threadId, raw };
  }

  /** Send a WhatsApp vCard contact card to a thread. */
  async sendContact(
    threadId: string,
    contact: { contactId: string; name: string },
  ): Promise<RawMessage<SupergreenRawMessage>> {
    const { network, accountNumber, chatId } = this.decodeThreadId(threadId);
    if (network !== "whatsapp") {
      throw new ValidationError(
        this.name,
        "Contact cards are only supported on WhatsApp threads",
      );
    }
    const result = await this.client.sendContact({
      fromNumber: accountNumber,
      toNumber: chatId,
      contactId: contact.contactId,
      name: contact.name,
    });
    await this.recordBotSentMessage(result.messageId);
    const raw: SupergreenSentMessageRaw = {
      messageId: result.messageId,
      network,
      accountNumber,
      chatId,
    };
    return { id: result.messageId, threadId, raw };
  }

  /** List WhatsApp groups for the connected account. */
  async getGroups(options?: {
    accountNumber?: string;
    useCache?: boolean;
  }): Promise<SupergreenGroupSummary[]> {
    const fromNumber =
      options?.accountNumber ?? (await this.requireFromNumber("getGroups"));
    const result = await this.client.getGroups({
      fromNumber,
      useCache: options?.useCache,
    });
    return result.groups ?? [];
  }

  /** List Telegram groups/channels for the connected account. */
  async getTelegramGroups(options?: {
    accountNumber?: string;
  }): Promise<SupergreenGroupSummary[]> {
    const phoneNumber =
      options?.accountNumber ??
      (await this.requireFromNumber("getTelegramGroups"));
    const result = await this.client.getTelegramGroups({ phoneNumber });
    return result.groups ?? [];
  }

  /** List members of a WhatsApp group thread. */
  async getGroupMembers(threadId: string): Promise<SupergreenGroupMember[]> {
    const { network, accountNumber, chatId } = this.decodeThreadId(threadId);
    if (network !== "whatsapp") {
      throw new ValidationError(
        this.name,
        "getGroupMembers is only supported on WhatsApp group threads",
      );
    }
    const result = await this.client.getGroupMembers({
      fromNumber: accountNumber,
      groupId: chatId,
    });
    return result.members ?? [];
  }

  /** Check whether a phone number is registered on WhatsApp. */
  async checkWhatsAppNumber(
    targetNumber: string,
    accountNumber?: string,
  ): Promise<{ exists: boolean; jid?: string }> {
    const fromNumber =
      accountNumber ?? (await this.requireFromNumber("checkWhatsAppNumber"));
    const result = await this.client.checkWhatsappNumber({
      fromNumber,
      targetNumber: normalizePhoneDigits(targetNumber),
    });
    return {
      exists: Boolean(result.exists),
      ...(result.jid ? { jid: result.jid } : {}),
    };
  }

  // ---------------------------------------------------------------------------
  // Internal helpers
  // ---------------------------------------------------------------------------

  private async sendMessageInternal(
    threadId: string,
    message: AdapterPostableMessage,
    quotedMessageId?: string,
  ): Promise<RawMessage<SupergreenRawMessage>> {
    const { network, accountNumber, chatId } = this.decodeThreadId(threadId);
    const text = this.converter.renderPostable(message);
    const files = extractFiles(message);
    const attachments = extractPostableAttachments(message);

    if (network === "telegram") {
      if (!text && (files.length > 0 || attachments.length > 0)) {
        throw new ValidationError(
          this.name,
          "Media-only uploads are not yet supported on Supergreen Telegram threads",
        );
      }
      const res = await this.client.sendTelegramMessage({
        phoneNumber: accountNumber,
        chatId,
        text,
      });
      await this.recordBotSentMessage(res.messageId);
      const raw: SupergreenSentMessageRaw = {
        messageId: res.messageId,
        network,
        accountNumber,
        chatId,
        text,
      };
      return { id: res.messageId, threadId, raw };
    }

    const mediaPayloads: Array<{
      type: "image" | "video" | "audio" | "document";
      base64?: string;
      url?: string;
      mimeType?: string;
      filename?: string;
    }> = [];

    for (const file of files) {
      const buffer = await toBuffer(file.data, { platform: this.name });
      if (!buffer) continue;
      const mimeType = file.mimeType ?? inferMimeType(file.filename);
      const attachmentType = inferAttachmentType(mimeType, file.filename);
      mediaPayloads.push({
        type: toSupergreenMediaType(attachmentType),
        base64: bufferToDataUri(buffer, mimeType),
        mimeType,
        filename: file.filename,
      });
    }

    for (const attachment of attachments) {
      const mimeType = attachment.mimeType ?? inferMimeType(attachment.name);
      const mediaType = toSupergreenMediaType(
        attachment.type ?? inferAttachmentType(mimeType, attachment.name),
      );
      if (attachment.data) {
        const buffer = await toBuffer(attachment.data, { platform: this.name });
        if (!buffer) continue;
        mediaPayloads.push({
          type: mediaType,
          base64: bufferToDataUri(buffer, mimeType),
          mimeType,
          filename: attachment.name,
        });
      } else if (attachment.url) {
        mediaPayloads.push({
          type: mediaType,
          url: attachment.url,
          mimeType,
          filename: attachment.name,
        });
      }
    }

    if (mediaPayloads.length > 0) {
      let lastMessageId = "";
      for (let i = 0; i < mediaPayloads.length; i += 1) {
        const media = mediaPayloads[i];
        const caption = i === 0 && text ? text : undefined;
        const res = await this.client.sendMedia({
          fromNumber: accountNumber,
          toNumber: chatId,
          ...media,
          ...(caption ? { caption } : {}),
        });
        lastMessageId = res.messageId;
        await this.recordBotSentMessage(res.messageId);
      }

      const raw: SupergreenSentMessageRaw = {
        messageId: lastMessageId,
        network,
        accountNumber,
        chatId,
        text: text || undefined,
      };
      return { id: lastMessageId, threadId, raw };
    }

    const res = await this.client.sendMessage({
      fromNumber: accountNumber,
      toNumber: chatId,
      message: text,
      linkPreview: this.linkPreview,
      ...(quotedMessageId ? { quotedMessageId } : {}),
    });

    await this.recordBotSentMessage(res.messageId);

    const raw: SupergreenSentMessageRaw = {
      messageId: res.messageId,
      network,
      accountNumber,
      chatId,
      text,
      ...(quotedMessageId ? { quotedMessageId } : {}),
    };
    return { id: res.messageId, threadId, raw };
  }

  private buildMessageFromWebhook(
    update: SupergreenWebhookUpdate,
    threadId: string,
    isBotEcho: boolean,
  ): Message<SupergreenRawMessage> {
    const messageId =
      "messageId" in update ? update.messageId : `sg-${update.time}`;
    const rawAttachments =
      "attachments" in update && Array.isArray(update.attachments)
        ? update.attachments
        : [];
    const attachments = rawAttachments.map((att) => this.mapAttachment(att));
    const { accountNumber } = this.decodeThreadId(threadId);
    const isMention =
      !isBotEcho &&
      update.network === "whatsapp" &&
      isWhatsAppNumberMention(update.text ?? "", accountNumber)
        ? true
        : undefined;

    return new Message({
      id: messageId,
      threadId,
      ...this.converter.parseIncoming(update.text ?? ""),
      ...(isMention ? { isMention } : {}),
      raw: update,
      author: this.buildAuthor(
        update.author.id,
        update.author.username,
        isBotEcho,
        isBotEcho,
      ),
      metadata: {
        dateSent: new Date(update.time),
        edited: update.event === "edit",
        ...(update.event === "edit" ? { editedAt: new Date(update.time) } : {}),
      },
      attachments,
    });
  }

  private buildAuthor(
    userId: string,
    username: string | undefined,
    isBot: boolean,
    isMe: boolean,
  ): Author {
    const display = username || userId;
    return {
      userId,
      userName: display,
      fullName: display,
      isBot,
      isMe,
    };
  }

  private mapAttachment(att: SupergreenMediaAttachment): Attachment {
    const type = inferAttachmentType(att.mimeType);
    if (att.kind === "inline") {
      const buffer = Buffer.from(att.dataBase64, "base64");
      return {
        type,
        mimeType: att.mimeType,
        size: buffer.byteLength,
        data: buffer,
        fetchData: async () => buffer,
        fetchMetadata: {
          kind: "inline",
          base64: att.dataBase64,
          mimeType: att.mimeType,
        },
      };
    }

    return {
      type,
      mimeType: att.mimeType,
      url: att.fileUri,
      fetchData: () => this.fetchMediaBuffer(att.fileUri),
      fetchMetadata: {
        kind: "file",
        url: att.fileUri,
        mimeType: att.mimeType,
      },
    };
  }

  private async fetchMediaBuffer(url: string): Promise<Buffer> {
    if (this.customFetch) {
      const response = await this.customFetch(url);
      if (!response.ok) {
        throw new ValidationError(
          this.name,
          `Failed to download attachment (${response.status})`,
        );
      }
      return Buffer.from(await response.arrayBuffer());
    }
    return downloadAttachment(url, { adapter: this.name });
  }

  private sentMessageKey(messageId: string): string {
    return `${this.name}:sent:${messageId}`;
  }

  private async recordBotSentMessage(messageId: string): Promise<void> {
    if (!messageId) return;
    this.localSentIds.add(messageId);
    if (this.localSentIds.size > MAX_LOCAL_SENT_IDS) {
      const oldest = this.localSentIds.values().next().value;
      if (oldest !== undefined) {
        this.localSentIds.delete(oldest);
      }
    }
    if (this.chat) {
      try {
        await this.chat
          .getState()
          .set(this.sentMessageKey(messageId), true, SENT_MESSAGE_TTL_MS);
      } catch (err) {
        this.logger.warn("Failed to persist sent message ID in state", err);
      }
    }
  }

  private async resolveIsBotEcho(
    messageId: string,
    fromMe?: boolean,
  ): Promise<boolean> {
    if (!fromMe) return false;
    if (this.ignoreFromMe) return true;
    if (this.localSentIds.has(messageId)) return true;
    if (this.chat) {
      try {
        const stored = await this.chat
          .getState()
          .get<boolean>(this.sentMessageKey(messageId));
        if (stored) return true;
      } catch (err) {
        this.logger.warn("Failed to read sent message ID from state", err);
      }
    }
    return false;
  }

  private async resolveWebhookAccountNumber(
    update: SupergreenWebhookUpdate,
  ): Promise<string | undefined> {
    if (update.phoneNumber) {
      return normalizePhoneDigits(update.phoneNumber) || update.phoneNumber;
    }
    if (this.fromNumber) {
      const resolved = await resolveCredential(this.fromNumber);
      return normalizePhoneDigits(resolved) || resolved;
    }
    return undefined;
  }

  private async requireFromNumber(operation: string): Promise<string> {
    if (!this.fromNumber) {
      throw new ValidationError(
        this.name,
        `${operation} requires fromNumber to be configured (pass fromNumber or set SUPERGREEN_PHONE_NUMBER)`,
      );
    }
    const resolved = await resolveCredential(this.fromNumber);
    const digits = normalizePhoneDigits(resolved);
    if (!digits) {
      throw new ValidationError(
        this.name,
        `${operation} received an invalid fromNumber`,
      );
    }
    return digits;
  }
}

/** Type guard to narrow a Chat SDK `Adapter` to `SupergreenAdapter`. */
export const isSupergreenAdapter = (
  adapter: Adapter,
): adapter is SupergreenAdapter => adapter instanceof SupergreenAdapter;
