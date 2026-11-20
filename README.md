# chat-adapter-supergreen

[Supergreen](https://supergreen.cc) adapter for [Chat SDK](https://chat-sdk.dev). Connect Chat SDK bots and AI agents to **WhatsApp (personal numbers & group chats)** and **Telegram** over signed HTTP webhooks — works natively in serverless runtimes (Vercel Functions, Next.js, Cloudflare Workers) with no persistent WebSocket worker required.

> **Note:** Supergreen automates WhatsApp Web and Telegram MTProto sessions rather than Meta's WhatsApp Business Cloud API. Evaluate your compliance requirements and platform terms before using unofficial automation in production.

## Install

```bash
npm install chat-adapter-supergreen chat @chat-adapter/state-memory
```

For production serverless deployments, swap `@chat-adapter/state-memory` for `@chat-adapter/state-redis` or `@chat-adapter/state-pg`.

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
    supergreen: createSupergreenAdapter(),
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
3. Point your Supergreen webhook URL (`setWebhook` / `addWebhook` or via the dashboard) to your deployed HTTPS endpoint (e.g. `https://your-app.vercel.app/api/webhooks/supergreen`).

Supergreen signs every webhook with `x-supergreen-signature: sha256=<hmac-sha256-hex>`. The adapter verifies the signature in constant time before processing any payload.

## Dynamic credentials (rotating secrets / Vercel Connect)

Both `token` and `fromNumber` accept async resolver functions that are evaluated on every outbound API call and webhook verification without caching:

```typescript
import { createSupergreenAdapter } from "chat-adapter-supergreen";

const supergreen = createSupergreenAdapter({
  token: async () => fetchSecretFromVault("SUPERGREEN_TOKEN"),
  fromNumber: async () => fetchSecretFromVault("SUPERGREEN_PHONE_NUMBER"),
});
```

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

## Feature support

| Feature | WhatsApp | Telegram |
| --- | --- | --- |
| Receive messages (signed HTTP webhooks) | Yes | Yes |
| Direct messages (`onDirectMessage`, `openDM`) | Yes | Yes |
| Group chats | Yes | Yes |
| Post text & Markdown formatting | Yes | Yes |
| Quoted replies (`thread.reply`) | Yes | — |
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

Use `adapter.encodeThreadId()` and `adapter.decodeThreadId()` instead of constructing IDs manually.

## Supergreen extension methods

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
