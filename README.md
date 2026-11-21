# chat-adapter-supergreen

[Supergreen](https://supergreen.cc) adapter for [Chat SDK](https://chat-sdk.dev). Connect Chat SDK bots and AI agents to **WhatsApp (personal numbers & group chats)** and **Telegram** over signed HTTP webhooks — works natively in serverless runtimes (Vercel Functions, Next.js, Cloudflare Workers) with no persistent WebSocket worker required.

> **Warning:** Supergreen automates WhatsApp Web and Telegram MTProto sessions rather than Meta's official WhatsApp Business Cloud API. It may break when WhatsApp or Telegram changes its protocols, and WhatsApp may suspend or ban numbers that use unofficial automation. Evaluate your compliance requirements before using it in production. For official APIs, use `@chat-adapter/whatsapp` or `@chat-adapter/telegram`.

## Install

```bash
npm install chat-adapter-supergreen chat @chat-adapter/state-memory
```

Use `chat` 4.45 or later. For production serverless deployments, swap `@chat-adapter/state-memory` for `@chat-adapter/state-redis` or `@chat-adapter/state-pg`.

## Quick start

`createSupergreenAdapter()` reads `SUPERGREEN_TOKEN` and (optionally) `SUPERGREEN_PHONE_NUMBER` from the environment:

```typescript
import { Chat } from "chat";
import { createMemoryState } from "@chat-adapter/state-memory";
import { createSupergreenAdapter } from "chat-adapter-supergreen";

export const bot = new Chat({
  userName: "mybot",
  state: createMemoryState(),
  adapters: {
    supergreen: createSupergreenAdapter({
      ignoreFromMe: true,
      userName: "mybot",
    }),
  },
});

// Direct messages (1:1 WhatsApp or Telegram chats)
bot.onDirectMessage(async (thread, message) => {
  await thread.startTyping();
  await thread.post(`You said: ${message.text}`);
});

// Group chats: respond when @-mentioned, then subscribe to follow-ups
bot.onNewMention(async (thread, message) => {
  await thread.subscribe();
  await thread.reply(message, "Got it — I'm listening to this group.");
});

bot.onSubscribedMessage(async (thread, message) => {
  await thread.post(`Follow-up: ${message.text}`);
});
```

`onNewMention` fires on native WhatsApp `@<accountNumber>` mentions and on `@` followed by the adapter's `userName` (default `"supergreen-bot"`, or `SUPERGREEN_BOT_USERNAME`) in the message text. The `userName` passed to `Chat` isn't used, so set the adapter's `userName` to the name group members type.

### Webhook route (Next.js App Router / Vercel Functions)

```typescript
import { after } from "next/server";
import { bot } from "@/lib/bot";

export async function POST(request: Request) {
  return bot.webhooks.supergreen(request, {
    waitUntil: (task) => after(() => task),
  });
}
```

## Platform setup

1. Sign in at [supergreen.cc](https://supergreen.cc) and connect a WhatsApp or Telegram account.
2. Copy your account's secret token into `SUPERGREEN_TOKEN` (and optionally your connected phone number digits into `SUPERGREEN_PHONE_NUMBER` for proactive `openDM()` / `getGroups()` calls).
3. Point your Supergreen webhook URL to your deployed `/api/webhooks/supergreen` route in the dashboard, or with `setWebhook` / `addWebhook` for WhatsApp accounts and `setTelegramWebhook` / `addTelegramWebhook` for Telegram accounts.

## Configuration

| Option | Env fallback | Default | Description |
| --- | --- | --- | --- |
| `token` | `SUPERGREEN_TOKEN` | Required | Supergreen account secret token (string or async resolver). |
| `fromNumber` | `SUPERGREEN_PHONE_NUMBER` | — | Connected phone number (E.164 digits, e.g. `"15551234567"`). Required for proactive `openDM()` / `getGroups()`. |
| `defaultNetwork` | — | `"whatsapp"` | Default network for `openDM()` when no `whatsapp:` / `telegram:` prefix is supplied. |
| `baseUrl` | `SUPERGREEN_BASE_URL` | `"https://api.supergreen.cc"` | Supergreen API base URL. |
| `adapterName` | — | `"supergreen"` | Adapter name and thread-ID prefix (must not contain `":"`). |
| `userName` | `SUPERGREEN_BOT_USERNAME` | `"supergreen-bot"` | Bot username for `@mention` detection and logs. |
| `linkPreview` | — | `false` | Whether to enable link previews on outbound WhatsApp text messages. |
| `ignoreFromMe` | — | `false` | If `false`, only echoes of bot-sent messages are marked `isMe: true` (human messages typed from the phone remain observable). Set `true` to ignore all `fromMe: true` events. |
| `onLifecycleEvent` | — | — | Callback for `connected`, `disconnected`, `banned`, `vote`, `participant_joined`, and `participant_left` webhooks. |
| `fetch` | — | `globalThis.fetch` | Custom `fetch` implementation for outbound API requests and attachment downloads. |
| `logger` | — | `ConsoleLogger("info")` | Logger used before `Chat` initializes the adapter. After initialization, the adapter uses the `Chat` instance's logger. |

### Dynamic credentials

`token` accepts an async resolver that the adapter calls, without caching, on every outbound API request and webhook verification. `fromNumber` also accepts a resolver, which the adapter calls for proactive calls such as `openDM()` and `getGroups()` and for webhooks without a `phoneNumber`. Messages to an existing thread use the account number encoded in its thread ID.

```typescript
import { createSupergreenAdapter } from "chat-adapter-supergreen";

const supergreen = createSupergreenAdapter({
  token: async () => fetchSecretFromVault("SUPERGREEN_TOKEN"),
  fromNumber: async () => fetchSecretFromVault("SUPERGREEN_PHONE_NUMBER"),
});
```

## Webhooks

Supergreen signs every webhook with `x-supergreen-signature: sha256=<hmac-sha256-hex>`. The adapter verifies the signature in constant time before processing any payload and returns `401` if missing or invalid.

## Echo handling (`fromMe`)

Because Supergreen runs on a user-owned WhatsApp or Telegram account, messages sent from the phone and echoes of bot replies both arrive with `fromMe: true`. By default, the adapter records every message ID returned by `postMessage()`, `reply()`, and `editMessage()` in Chat SDK's `StateAdapter` and marks only those echoes as `author.isMe = true` (preventing feedback loops across serverless instances when using a shared state adapter, while still letting handlers see manual phone messages). Set `ignoreFromMe: true` to ignore all `fromMe: true` events. With the default `ignoreFromMe: false`, messages you type on the phone reach your handlers, so a bot that answers every direct message also answers your own messages to contacts. Echo detection relies on the state adapter, so with `@chat-adapter/state-memory` on serverless, an echo handled by a different instance is processed as a new message.

## Feature support

| Feature | WhatsApp | Telegram |
| --- | --- | --- |
| Receive messages (signed HTTP webhooks) | Yes | Yes |
| Direct messages (`onDirectMessage`, `openDM`) | Yes | Yes |
| Group chats | Yes | Yes |
| Post text & Markdown formatting | Yes | Yes |
| Quoted replies (`thread.reply`, outbound) | Yes | — |
| Media & file uploads (`files`, `attachments`) | Yes | — |
| Edit messages (`editMessage`, `onMessageUpdated`) | Yes | — |
| Delete messages (`deleteMessage`, `onMessageDeleted`) | Yes | — |
| Reactions (`addReaction`, `removeReaction`, `onReaction`) | Yes | — |
| Typing indicator (`startTyping`, `endTyping`) | Yes | — |
| Message history (`fetchMessages` — 7-day buffer) | Yes | — |
| Cards (formatted plain-text fallback) | Yes | Yes |
| Polls, vCards, group metadata (extension methods) | Yes | Groups list |

## Thread IDs

```
supergreen:<network>:<base64url(accountNumber)>:<base64url(chatId)>
```

For example, WhatsApp account `15551234567` chatting with `15559876543@c.us`:

```
supergreen:whatsapp:MTU1NTEyMzQ1Njc:MTU1NTk4NzY1NDNAYy51cw
```

Use `adapter.encodeThreadId()` and `adapter.decodeThreadId()` instead of constructing IDs manually.

## WhatsApp extensions

Narrow `thread.adapter` with `isSupergreenAdapter()` to access WhatsApp/Telegram-specific helpers:

```typescript
import { isSupergreenAdapter } from "chat-adapter-supergreen";

bot.onSubscribedMessage(async (thread) => {
  if (isSupergreenAdapter(thread.adapter)) {
    await thread.adapter.sendPoll(thread.id, {
      name: "Lunch?",
      choices: ["Sushi", "Pizza", "Tacos"],
    });
  }
});
```

Available extensions: `sendPoll`, `sendContact`, `getGroups`, `getTelegramGroups`, `getGroupMembers`, `checkWhatsAppNumber`, and `adapter.client` for calling any Supergreen REST endpoint directly.

## License

MIT
