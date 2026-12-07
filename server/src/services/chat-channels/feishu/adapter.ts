import {
  Message,
  parseMarkdown,
  stringifyMarkdown,
  type Adapter,
  type AdapterPostableMessage,
  type ChannelInfo,
  type FetchOptions,
  type FetchResult,
  type FormattedContent,
  type RawMessage,
  type ThreadInfo,
  type UserInfo,
  type WebhookOptions,
} from "chat";

import { FeishuClient } from "./client.js";
import {
  feishuMessageSentAt,
  feishuMessageText,
  feishuThreadId,
  parseFeishuThreadId,
  type FeishuRawMessage,
} from "./messages.js";

export type FeishuThread = { chatId: string; isGroup: boolean };

export function feishuEncodeThreadId(value: FeishuThread): string {
  // Feishu chat ids carry no p2p/group distinction, so Paperclip encodes it
  // for the SDK's isDM contract; a given chat id never changes type.
  return `${feishuThreadId(value.chatId)}:${value.isGroup ? "g" : "d"}`;
}

export function parseFeishuThreadIdFull(threadId: string): FeishuThread {
  const match = /^feishu:([a-zA-Z0-9_-]+):(d|g)$/.exec(threadId);
  if (!match) throw new Error("Invalid Feishu conversation identity");
  return { chatId: match[1]!, isGroup: match[2] === "g" };
}

/**
 * Feishu card 2.0 markdown indicators (from cc-connect's production rules).
 * Plain prose without any of these renders as msg_type text.
 */
export function feishuTextNeedsMarkdownCard(text: string): boolean {
  return (
    text.includes("```") ||
    text.includes("**") ||
    text.includes("~~") ||
    /(?:^|\n)(?:\d+\.|[-*#]|\|)/.test(text) ||
    text.includes("---") ||
    /`[^`]+`/.test(text)
  );
}

function feishuCardJson(markdown: string): string {
  return JSON.stringify({
    schema: "2.0",
    config: { width_mode: "fill" },
    body: { elements: [{ tag: "markdown", content: markdown }] },
  });
}

function postableTextOf(message: AdapterPostableMessage): string {
  if (typeof message === "string") return message;
  if ("markdown" in message) return message.markdown;
  if ("raw" in message) return message.raw;
  if ("ast" in message) return stringifyMarkdown(message.ast);
  if ("fallbackText" in message) return message.fallbackText ?? "";
  return "";
}

/**
 * The Feishu chat SDK adapter. Inbound events bypass this class (the
 * receiver admits them durably; events.ts normalizes via parseMessage);
 * outbound publications flow through the SDK Thread API into postMessage.
 */
export class FeishuChatAdapter implements Adapter<FeishuThread, FeishuRawMessage> {
  readonly name = "feishu";
  readonly lockScope = "channel" as const;
  readonly botUserId: string | undefined;
  readonly client: FeishuClient;

  constructor(
    readonly userName: string,
    credentials: { appId: string; appSecret: string; botOpenId?: string },
    fetchImpl: typeof fetch = globalThis.fetch,
  ) {
    this.botUserId = credentials.botOpenId;
    this.client = new FeishuClient(credentials.appId, credentials.appSecret, fetchImpl);
  }

  async initialize(): Promise<void> {
    // No SDK-side session setup; the receiver owns the connection.
  }

  async disconnect(): Promise<void> {
    // No persistent resources; the receiver stop is owned by the runtime.
  }

  encodeThreadId(value: FeishuThread): string {
    return feishuEncodeThreadId(value);
  }

  decodeThreadId(threadId: string): FeishuThread {
    return parseFeishuThreadIdFull(threadId);
  }

  channelIdFromThreadId(threadId: string): string {
    return feishuThreadId(this.decodeThreadId(threadId).chatId);
  }

  isDM(threadId: string): boolean {
    return !this.decodeThreadId(threadId).isGroup;
  }

  async chatInfo(threadId: string): Promise<FeishuThread> {
    return this.decodeThreadId(threadId);
  }

  async fetchThread(threadId: string): Promise<ThreadInfo> {
    const chat = this.decodeThreadId(threadId);
    return {
      id: threadId,
      channelId: feishuThreadId(chat.chatId),
      channelName: chat.chatId,
      isDM: !chat.isGroup,
      metadata: {},
    };
  }

  async fetchChannelInfo(threadId: string): Promise<ChannelInfo> {
    const chat = this.decodeThreadId(threadId);
    return {
      id: threadId,
      name: chat.chatId,
      isDM: !chat.isGroup,
      metadata: {},
    };
  }

  parseMessage(raw: FeishuRawMessage): Message<FeishuRawMessage> {
    const threadId = feishuEncodeThreadId({
      chatId: raw.chatId,
      isGroup: raw.chatType === "group",
    });
    const text = feishuMessageText(raw);
    const mentionedBot =
      raw.chatType === "group" &&
      this.botUserId != null &&
      (raw.mentions ?? []).some((mention) => mention.id?.open_id === this.botUserId);
    const displayName =
      (raw.mentions ?? []).find((mention) => mention.id?.open_id === raw.senderId)?.name ??
      raw.senderId;
    return new Message({
      id: raw.messageId,
      threadId,
      text,
      formatted: text ? parseMarkdown(text) : parseMarkdown(""),
      raw,
      attachments: [],
      author: {
        userId: raw.senderId,
        userName: displayName,
        fullName: displayName,
        isBot: raw.senderType === "app",
        isMe: raw.senderType === "app" || raw.senderId === this.botUserId,
      },
      metadata: {
        dateSent: feishuMessageSentAt(raw) ?? new Date(),
        edited: false,
      },
      ...(raw.chatType === "group" ? { isMention: mentionedBot } : {}),
    });
  }

  async fetchMessage(threadId: string, _messageId: string): Promise<Message<FeishuRawMessage> | null> {
    // History reads need im:message:readonly plus quote-context machinery;
    // v1 inbound never requires them (quoted context is v2).
    this.decodeThreadId(threadId);
    return null;
  }

  async fetchMessages(threadId: string, _options?: FetchOptions): Promise<FetchResult<FeishuRawMessage>> {
    this.decodeThreadId(threadId);
    return { messages: [], nextCursor: undefined };
  }

  async getUser(userId: string): Promise<UserInfo | null> {
    return { userId, userName: userId, fullName: userId, isBot: false };
  }

  async handleWebhook(_request: Request, _options?: WebhookOptions): Promise<Response> {
    return new Response("Feishu uses the WebSocket long connection", { status: 405 });
  }

  renderFormatted(content: FormattedContent): string {
    return stringifyMarkdown(content);
  }

  async startTyping(): Promise<void> {
    // Feishu bots have no typing indicator API.
  }

  async endTyping(): Promise<void> {
    // Feishu bots have no typing indicator API.
  }

  async addReaction(): Promise<void> {
    /* Receipt reactions are not published in v1. */
  }

  async removeReaction(): Promise<void> {
    /* Receipt reactions are not published in v1. */
  }

  async postMessage(
    threadId: string,
    message: AdapterPostableMessage,
  ): Promise<RawMessage<FeishuRawMessage>> {
    const chat = this.decodeThreadId(threadId);
    const text = postableTextOf(message);
    if (!text.trim()) throw new Error("Feishu publication is empty");
    const needsCard = feishuTextNeedsMarkdownCard(text);
    const content = needsCard
      ? feishuCardJson(text)
      : JSON.stringify({ text });
    const result = await this.client.createMessage(
      "chat_id",
      chat.chatId,
      needsCard ? "interactive" : "text",
      content,
    );
    if (!result.providerMessageId)
      throw new Error("Feishu send receipt is missing its message_id");
    return {
      id: result.providerMessageId,
      raw: {
        chatId: chat.chatId,
        chatType: chat.isGroup ? "group" : "p2p",
        messageId: result.providerMessageId,
        messageType: needsCard ? "interactive" : "text",
        content,
        createTime: String(Date.now()),
        senderId: this.botUserId ?? "",
        senderType: "app",
      },
      threadId,
    };
  }

  async editMessage(): Promise<RawMessage<FeishuRawMessage>> {
    // Feishu can patch interactive cards only; v1 publishes finals once.
    throw new Error("Feishu message edits are not supported in v1");
  }

  async deleteMessage(): Promise<void> {
    throw new Error("Feishu message deletion is not supported in v1");
  }
}
