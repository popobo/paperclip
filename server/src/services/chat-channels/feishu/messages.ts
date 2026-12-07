/**
 * Feishu message normalization for the chat channel.
 *
 * The Open Platform delivers `im.message.receive_v1` events over the
 * WebSocket long connection. This module owns the platform-specific shapes:
 * thread identity, mention handling, and text extraction from the event's
 * JSON-string `content` field. Everything downstream consumes the normalized
 * chat SDK Message.
 */

/** The closed subset of the Feishu event payload Paperclip consumes. */
export type FeishuRawMessage = {
  chatId: string;
  chatType: "p2p" | "group";
  messageId: string;
  messageType: string;
  /** Raw JSON string per Feishu's im.message payload contract. */
  content: string;
  /** Milliseconds since epoch, as a string. */
  createTime: string;
  mentions?: Array<{
    key?: string;
    name?: string;
    id?: { open_id?: string; union_id?: string; user_id?: string };
  }>;
  rootId?: string;
  parentId?: string;
  threadId?: string;
  senderId: string;
  senderType: string;
};

export function feishuThreadId(chatId: string): string {
  return `feishu:${chatId}`;
}

export function parseFeishuThreadId(threadId: string): { chatId: string } {
  const match = /^feishu:([a-zA-Z0-9_-]+)$/.exec(threadId);
  if (!match) throw new Error("Invalid Feishu conversation identity");
  return { chatId: match[1]! };
}

/** Feishu create_time is millisecond precision; events deliver it as a string. */
export function feishuMessageSentAt(raw: FeishuRawMessage): Date | null {
  const value = Number(raw.createTime);
  return Number.isFinite(value) && value > 0 ? new Date(value) : null;
}

export function feishuMentionsBot(
  raw: FeishuRawMessage,
  botOpenId: string | null | undefined,
): boolean {
  if (raw.chatType !== "group") return false;
  if (!botOpenId) return false;
  return (raw.mentions ?? []).some(
    (mention) => mention.id?.open_id === botOpenId,
  );
}

/**
 * Resolve the event's JSON content into display text. Only `text` messages
 * carry prose; every other v1 type is filtered upstream by the receiver.
 * The bot's own mention placeholder is stripped; other members' keys render
 * as their display names.
 */
export function feishuMessageText(raw: FeishuRawMessage): string {
  if (raw.messageType !== "text") return "";
  let parsed: { text?: unknown };
  try {
    parsed = JSON.parse(raw.content) as { text?: unknown };
  } catch {
    return "";
  }
  if (typeof parsed.text !== "string") return "";
  let text = parsed.text;
  const mentions = raw.mentions ?? [];
  if (mentions.length) {
    const replacements = mentions
      .filter((mention) => typeof mention.key === "string")
      .map((mention) => ({
        key: mention.key!,
        name:
          mention.id?.open_id != null && mention.name
            ? `@${mention.name}`
            : "@member",
      }));
    // Order matters only for identical keys, which Feishu never repeats.
    for (const { key, name } of replacements) {
      text = text.split(key).join(name);
    }
  }
  return text.trim();
}

/**
 * Static intake filter. Feishu redelivers the bot's own sends, and v1 only
 * accepts text messages. Addressing (requireAtMention) is evaluated against
 * the live endpoint row in the events layer, not here.
 */
export function feishuIgnoresInboundMessage(raw: FeishuRawMessage): boolean {
  if (raw.senderType === "app") return true; // The bot's own messages echo back.
  if (raw.messageType !== "text") return true; // v1: text only.
  return false;
}
