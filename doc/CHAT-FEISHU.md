# Feishu chat channel

Feishu (飞书) is a first-class chat provider for Agent Chat. Unlike Slack,
Teams, and Telegram, it connects over the **Feishu Open Platform WebSocket
long connection**, so the Paperclip instance does **not** need a public
webhook URL. Inbound messages arrive through a durable admission path that
mirrors the webhook providers; outbound replies publish as plain text or a
Feishu interactive markdown card (card schema 2.0).

## Setup

1. On the [Feishu Open Platform](https://open.feishu.cn/app), create a custom
   app (企业自建应用) for the agent.
2. Under **App Capability**, enable the bot capability (机器人).
3. Under **Events**, choose **长连接 (WebSocket long connection)** as the
   receive mode, then subscribe to `im.message.receive_v1`.
4. Under **Permissions**, grant:
   - `im:message.p2p_msg:readonly` — receive direct messages
   - `im:message.group_at_msg:readonly` — receive group @mentions
   - `im:message:send_as_bot` — send messages as the bot
5. Publish a version of the app, then paste the **App ID** and **App Secret**
   into Paperclip's Connect wizard.

## Behavior contract (v1)

- Direct messages wake the agent; group messages require an @mention of the
  bot. Unmentioned group traffic never reaches the ledger (the events layer
  drops it before durable admission, and admission filters as a second gate).
- The first group reached during setup verification is auto-enabled, matching
  Telegram's setup contract; additional groups are enabled in Access.
- Text messages only. Other message types are filtered at intake in v1.
- Markdown-bearing replies render as an interactive card with a single
  markdown element (schema `2.0`); plain prose renders as `msg_type: text`.
  Interactive SafeExternalChatCard actions (buttons) are disabled in v1
  because the card action callback surface is not wired yet.
- Sends carry a random `uuid` so provider retries are idempotent (Feishu
  deduplicates per uuid for one hour). An invalid `tenant_access_token`
  (error 99991663) is refreshed once and the request replayed.
- The WebSocket client reconnects internally with a liveness watchdog; the
  supervisor rebuilds the client with 1s→30s backoff when a session dies.

## Threading model

Thread identity is `feishu:<chatId>:<g|d>`; the whole chat advances through
Paperclip task generations (linear group semantics, like a Telegram group
without topics). Threaded replies are deferred to a later milestone.

## Known v1 limitations

- **Single-instance receiver**: unlike Discord/Photon, the Feishu long
  connection does not participate in the receiver lease yet. On a
  multi-instance deployment, Feishu load-balances events across connections,
  so instances would each admit a share of the traffic (the durable delivery
  ledger keeps admission correct; ordering is best-effort). Run one web
  instance per Feishu app for now.
- No file/image transfers, reactions, message edits/deletes, card actions,
  slash commands, or streaming progress (capability matrix in
  `provider-catalog.ts` documents the truth).

## Architecture map

- `server/src/services/chat-channels/feishu/` — platform module:
  `client.ts` (REST + token cache), `credentials.ts` (verification),
  `receiver.ts` (WS long connection), `adapter.ts` (chat SDK Adapter +
  outbound rendering), `messages.ts` (normalization), `events.ts`
  (durable admission glue), `destination-admission.ts` (group gating).
- `server/src/services/chat-sdk-runtime.ts` — receiver lifecycle, custom
  adapter construction, `onFeishuEvent`/`onFeishuFailure` callbacks.
- Protocol reference: cc-connect's Go implementation
  (`platform/feishu/feishu.go` in the vendored source) documents the same
  Open Platform surface and error handling.
