import { describe, expect, it } from "vitest";

import {
  feishuIgnoresInboundMessage,
  feishuMentionsBot,
  feishuMessageSentAt,
  feishuMessageText,
  feishuThreadId,
  parseFeishuThreadId,
  type FeishuRawMessage,
} from "./messages.js";

export function makeFeishuRaw(
  overrides: Partial<FeishuRawMessage> = {},
): FeishuRawMessage {
  return {
    chatId: "oc_a111111111111111111111111",
    chatType: "p2p",
    messageId: "om_v1234567890abcdef",
    messageType: "text",
    content: JSON.stringify({ text: "hello" }),
    createTime: "1700000000000",
    senderId: "ou_sender1",
    senderType: "user",
    ...overrides,
  };
}

describe("feishu thread identity", () => {
  it("keeps the channel id free of the type suffix", () => {
    expect(feishuThreadId("oc_1")).toBe("feishu:oc_1");
    expect(parseFeishuThreadId("feishu:oc_1")).toEqual({ chatId: "oc_1" });
  });

  it("rejects malformed channel thread ids", () => {
    expect(() => parseFeishuThreadId("feishu:oc_1:g")).toThrow();
    expect(() => parseFeishuThreadId("telegram:1")).toThrow();
  });
});

describe("feishuMessageText", () => {
  it("extracts plain text content", () => {
    expect(feishuMessageText(makeFeishuRaw())).toBe("hello");
  });

  it("strips the bot mention placeholder and keeps other members", () => {
    const raw = makeFeishuRaw({
      chatType: "group",
      content: JSON.stringify({ text: "@_user_1 ping @_user_2" }),
      mentions: [
        { key: "@_user_1", name: "Paperclip Bot", id: { open_id: "ou_bot" } },
        { key: "@_user_2", name: "Alice", id: { open_id: "ou_alice" } },
      ],
    });
    expect(feishuMessageText(raw)).toBe("@Paperclip Bot ping @Alice");
  });

  it("returns empty for non-text message types", () => {
    expect(
      feishuMessageText(
        makeFeishuRaw({ messageType: "image", content: '{"image_key":"img_v2"}' }),
      ),
    ).toBe("");
  });

  it("survives malformed content JSON", () => {
    expect(
      feishuMessageText(makeFeishuRaw({ content: "not-json" })),
    ).toBe("");
  });
});

describe("feishuMentionsBot", () => {
  it("matches the bot open id among mentions", () => {
    const raw = makeFeishuRaw({
      chatType: "group",
      mentions: [{ key: "@_user_1", name: "Bot", id: { open_id: "ou_bot" } }],
    });
    expect(feishuMentionsBot(raw, "ou_bot")).toBe(true);
    expect(feishuMentionsBot(raw, "ou_other")).toBe(false);
  });

  it("never reports mentions for direct messages", () => {
    const raw = makeFeishuRaw({
      mentions: [{ key: "@_user_1", name: "Bot", id: { open_id: "ou_bot" } }],
    });
    expect(feishuMentionsBot(raw, "ou_bot")).toBe(false);
  });

  it("fails closed without a known bot identity", () => {
    const raw = makeFeishuRaw({
      chatType: "group",
      mentions: [{ key: "@_user_1", name: "Bot", id: { open_id: "ou_bot" } }],
    });
    expect(feishuMentionsBot(raw, null)).toBe(false);
  });
});

describe("feishuIgnoresInboundMessage", () => {
  it("drops the bot's own echoed sends", () => {
    expect(
      feishuIgnoresInboundMessage(makeFeishuRaw({ senderType: "app" })),
    ).toBe(true);
  });

  it("drops non-text message types in v1", () => {
    expect(
      feishuIgnoresInboundMessage(
        makeFeishuRaw({ messageType: "post", content: "{}" }),
      ),
    ).toBe(true);
  });

  it("keeps ordinary user text messages", () => {
    expect(feishuIgnoresInboundMessage(makeFeishuRaw())).toBe(false);
  });
});

describe("feishuMessageSentAt", () => {
  it("parses millisecond create_time strings", () => {
    expect(feishuMessageSentAt(makeFeishuRaw())?.getTime()).toBe(1700000000000);
  });

  it("rejects non-numeric create_time", () => {
    expect(
      feishuMessageSentAt(makeFeishuRaw({ createTime: "soon" })),
    ).toBeNull();
  });
});
