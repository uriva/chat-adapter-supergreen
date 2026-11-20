import type { Logger } from "chat";

/**
 * Credential value that can be either a static string or a resolver function
 * called on every outbound API request (compatible with rotating secrets and
 * Vercel Connect).
 */
export type CredentialValue = string | (() => string | Promise<string>);

/** Messaging networks supported by Supergreen webhooks and messaging APIs. */
export type SupergreenNetwork = "whatsapp" | "telegram";

/** Decoded components of a Supergreen Chat SDK thread ID. */
export interface SupergreenThreadId {
  /** Supergreen network ("whatsapp" or "telegram"). */
  network: SupergreenNetwork;
  /** Connected Supergreen account phone number (E.164 digits without "+"). */
  accountNumber: string;
  /** Platform chat ID (e.g. "972501234567@c.us", "120363...@g.us", or Telegram chat ID). */
  chatId: string;
}

/** Incoming media attachment delivered in a Supergreen webhook payload. */
export type SupergreenMediaAttachment =
  | {
      kind: "inline";
      mimeType: string;
      dataBase64: string;
      caption?: string;
    }
  | {
      kind: "file";
      mimeType: string;
      fileUri: string;
      caption?: string;
    };

export interface SupergreenWebhookBase {
  network: SupergreenNetwork;
  chat: {
    id: string;
    username?: string;
    title?: string;
  };
  author: {
    id: string;
    username?: string;
  };
  text: string;
  time: number;
  fromMe?: boolean;
  phoneNumber?: string;
}

export type SupergreenMessageWebhook = SupergreenWebhookBase & {
  event: "message";
  messageId: string;
  quotedMsgId?: string;
  attachments?: SupergreenMediaAttachment[];
};

export type SupergreenEditWebhook = SupergreenWebhookBase & {
  event: "edit";
  messageId: string;
  quotedMsgId?: string;
  attachments?: SupergreenMediaAttachment[];
};

export type SupergreenDeleteWebhook = SupergreenWebhookBase & {
  event: "delete";
  messageId: string;
};

export type SupergreenReactionWebhook = SupergreenWebhookBase & {
  event: "reaction";
  messageId: string;
  reactionEmoji?: string;
};

export type SupergreenVoteWebhook = SupergreenWebhookBase & {
  event: "vote";
  messageId: string;
  vote: {
    pollName: string;
    selectedOptionIndices: number[];
  };
};

export type SupergreenParticipantJoinedWebhook = SupergreenWebhookBase & {
  event: "participant_joined";
  participants: string[];
};

export type SupergreenParticipantLeftWebhook = SupergreenWebhookBase & {
  event: "participant_left";
  participants: string[];
};

export type SupergreenConnectionWebhook = SupergreenWebhookBase & {
  event: "connected" | "disconnected" | "banned";
};

/** Discriminated union of all Supergreen webhook payloads. */
export type SupergreenWebhookUpdate =
  | SupergreenMessageWebhook
  | SupergreenEditWebhook
  | SupergreenDeleteWebhook
  | SupergreenReactionWebhook
  | SupergreenVoteWebhook
  | SupergreenParticipantJoinedWebhook
  | SupergreenParticipantLeftWebhook
  | SupergreenConnectionWebhook;

/** Non-message lifecycle webhook events forwarded to `onLifecycleEvent`. */
export type SupergreenLifecycleEvent =
  | SupergreenVoteWebhook
  | SupergreenParticipantJoinedWebhook
  | SupergreenParticipantLeftWebhook
  | SupergreenConnectionWebhook;

/** Message record returned by Supergreen's `/getMessages` endpoint. */
export interface SupergreenHistoryMessage {
  id: string;
  chatId: string;
  authorId: string;
  authorName?: string;
  text: string;
  time: number;
  fromMe: boolean;
  type: string;
  quotedMessageId?: string;
  /** Enriched by the adapter so `parseMessage` can build a full threadId. */
  network?: SupergreenNetwork;
  /** Enriched by the adapter so `parseMessage` can build a full threadId. */
  accountNumber?: string;
}

/** Raw message payload returned from outbound `postMessage` / `editMessage` / `reply`. */
export interface SupergreenSentMessageRaw {
  messageId: string;
  network: SupergreenNetwork;
  accountNumber: string;
  chatId: string;
  text?: string;
  quotedMessageId?: string;
}

/** Platform-specific raw message union exposed on `Message.raw`. */
export type SupergreenRawMessage =
  | SupergreenWebhookUpdate
  | SupergreenHistoryMessage
  | SupergreenSentMessageRaw;

/** Supergreen WhatsApp group summary from `/getGroups`. */
export interface SupergreenGroupSummary {
  id: string;
  name: string;
  isAdmin: boolean;
}

/** Supergreen WhatsApp group member from `/getGroupMembers`. */
export interface SupergreenGroupMember {
  id: string;
  phoneNumber?: string;
  isAdmin: boolean;
  isSuperAdmin?: boolean;
}

/** Supergreen WhatsApp group details from `/getWhatsappGroupDetails`. */
export interface SupergreenGroupDetails {
  id: string;
  name?: string;
  description?: string;
  participantsCount?: number;
  isAdmin?: boolean;
}

/** Configuration for the Supergreen Chat SDK adapter. */
export interface SupergreenAdapterConfig {
  /**
   * Supergreen account secret token.
   * Accepts a static string or a resolver function called on every API call and webhook verification.
   * Falls back to `SUPERGREEN_TOKEN`.
   */
  token: CredentialValue;
  /**
   * Connected WhatsApp or Telegram account phone number (digits only, e.g. `"15551234567"`).
   * Required for proactive calls like `openDM()` or `getGroups()` when not inferred from a thread ID.
   * Accepts a static string or a resolver function.
   * Falls back to `SUPERGREEN_PHONE_NUMBER`.
   */
  fromNumber?: CredentialValue;
  /**
   * Default network used by `openDM()` when no explicit network prefix is supplied.
   * Defaults to `"whatsapp"`.
   */
  defaultNetwork?: SupergreenNetwork;
  /**
   * Supergreen API base URL.
   * Defaults to `"https://api.supergreen.cc"` (or `SUPERGREEN_BASE_URL`).
   */
  baseUrl?: string;
  /**
   * Unique adapter name and thread-ID prefix (must not contain `":"`).
   * Defaults to `"supergreen"`.
   */
  adapterName?: string;
  /**
   * Bot username used for @-mention detection and logs.
   * Defaults to `"supergreen-bot"` (or `SUPERGREEN_BOT_USERNAME`).
   */
  userName?: string;
  /**
   * Whether to render link previews on outbound WhatsApp text messages.
   * Defaults to `false`.
   */
  linkPreview?: boolean;
  /**
   * Controls how `fromMe: true` webhooks from a user-owned account are handled.
   * - `false` (default): Only echoes of messages posted by this adapter are marked
   *   `author.isMe = true` (preventing bot feedback loops while letting handlers observe
   *   messages sent manually from the phone).
   * - `true`: All `fromMe: true` messages are marked `author.isMe = true` and ignored by Chat SDK.
   */
  ignoreFromMe?: boolean;
  /**
   * Optional callback for Supergreen lifecycle webhooks (`connected`, `disconnected`, `banned`,
   * `vote`, `participant_joined`, `participant_left`).
   */
  onLifecycleEvent?: (event: SupergreenLifecycleEvent) => void | Promise<void>;
  /** Optional custom `fetch` implementation (useful for testing or custom runtimes). */
  fetch?: typeof globalThis.fetch;
  /** Optional Chat SDK logger. */
  logger?: Logger;
}

/** Resolve a static or dynamic credential value without caching. */
export const resolveCredential = async (
  value: CredentialValue,
): Promise<string> => (typeof value === "function" ? await value() : value);
