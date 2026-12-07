import { describe, expect, it, vi } from "vitest";

import {
  FeishuChatAdapter,
  feishuEncodeThreadId,
  feishuTextNeedsMarkdownCard,
  parseFeishuThreadIdFull,
} from "./adapter.js";
import { makeFeishuRaw } from "./messages.test.js";

describe("feishu thread identity", () => {
  it("encodes chat type into the thread id", () => {
    expect(feishuEncodeThreadId({ chatId: "oc_1", isGroup: true })).toBe(
      "feishu:oc_1:g",
    );
    expect(feishuEncodeThreadId({ chatId: "oc_1", isGroup: false })).toBe(
      "feishu:oc_1:d",
    );
  });

  it("round-trips group and direct threads", () => {
    expect(parseFeishuThreadIdFull("feishu:oc_1:g")).toEqual({
      chatId: "oc_1",
      isGroup: true,
    });
    expect(parseFeishuThreadIdFull("feishu:oc_1:d")).toEqual({
      chatId: "oc_1",
      isGroup: false,
    });
  });

  it("rejects malformed full thread ids", () => {
    expect(() => parseFeishuThreadIdFull("feishu:oc_1")).toThrow();
    expect(() => parseFeishuThreadIdFull("telegram:1:g")).toThrow();
  });
});

function fakeFetch(body: unknown): typeof fetch {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("tenant_access_token")) {
      return new Response(
        JSON.stringify({ code: 0, tenant_access_token: "t-test", expire: 7200 }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify(body), { status: 200 });
  }) as unknown as typeof fetch;
}

function makeAdapter(fetchImpl = fakeFetch({ code: 0, data: { message_id: "om_reply1" } })) {
  return new FeishuChatAdapter(
    "paperclip",
    { appId: "cli_app", appSecret: "secret", botOpenId: "ou_bot" },
    fetchImpl,
  );
}

describe("feishuTextNeedsMarkdownCard", () => {
  it("keeps plain prose as text", () => {
    expect(feishuTextNeedsMarkdownCard("hello world")).toBe(false);
  });

  it("detects common markdown constructs", () => {
    expect(feishuTextNeedsMarkdownCard("**bold**")).toBe(true);
    expect(feishuTextNeedsMarkdownCard("```code```")).toBe(true);
    expect(feishuTextNeedsMarkdownCard("- item")).toBe(true);
    expect(feishuTextNeedsMarkdownCard("1. first")).toBe(true);
    expect(feishuTextNeedsMarkdownCard("# heading")).toBe(true);
    expect(feishuTextNeedsMarkdownCard("---")).toBe(true);
    expect(feishuTextNeedsMarkdownCard("`inline`")).toBe(true);
    expect(feishuTextNeedsMarkdownCard("~~strike~~")).toBe(true);
    expect(feishuTextNeedsMarkdownCard("| a | b |\n|---|---|")).toBe(true);
  });
});

describe("FeishuChatAdapter.postMessage", () => {
  function messageCall(fetchImpl: ReturnType<typeof vi.fn>) {
    const call = fetchImpl.mock.calls.find((call) =>
      String(call[0]).includes("/im/v1/messages"),
    );
    expect(call).toBeDefined();
    return call!;
  }

  it("sends plain prose as msg_type text", async () => {
    const fetchImpl = fakeFetch({ code: 0, data: { message_id: "om_t1" } });
    const adapter = makeAdapter(fetchImpl);
    const sent = await adapter.postMessage("feishu:oc_1:d", {
      markdown: "hello world",
    });
    expect(sent.id).toBe("om_t1");
    const call = messageCall(fetchImpl);
    expect(call[0]).toContain("/open-apis/im/v1/messages?receive_id_type=chat_id");
    const body = JSON.parse(call[1].body as string);
    expect(body.msg_type).toBe("text");
    expect(body.receive_id).toBe("oc_1");
    expect(JSON.parse(body.content)).toEqual({ text: "hello world" });
    expect(body.uuid).toBeTruthy();
  });

  it("sends markdown prose as an interactive card 2.0", async () => {
    const fetchImpl = fakeFetch({ code: 0, data: { message_id: "om_c1" } });
    const adapter = makeAdapter(fetchImpl);
    const sent = await adapter.postMessage("feishu:oc_1:g", {
      markdown: "# Title\n\n- item **one**",
    });
    expect(sent.id).toBe("om_c1");
    const call = messageCall(fetchImpl);
    const body = JSON.parse(call[1].body as string);
    expect(body.msg_type).toBe("interactive");
    const card = JSON.parse(body.content);
    expect(card.schema).toBe("2.0");
    expect(card.body.elements[0].tag).toBe("markdown");
    expect(card.body.elements[0].content).toContain("**one**");
  });

  it("uses fallbackText for card publications", async () => {
    const fetchImpl = fakeFetch({ code: 0, data: { message_id: "om_f1" } });
    const adapter = makeAdapter(fetchImpl);
    await adapter.postMessage("feishu:oc_1:d", {
      card: {} as never,
      fallbackText: "Question? (yes/no)",
    });
    const call = messageCall(fetchImpl);
    const body = JSON.parse(call[1].body as string);
    expect(JSON.parse(body.content)).toEqual({ text: "Question? (yes/no)" });
  });

  it("rejects empty publications", async () => {
    const adapter = makeAdapter();
    await expect(
      adapter.postMessage("feishu:oc_1:d", { markdown: "  " }),
    ).rejects.toThrow("empty");
  });

  it("retries once after an invalid tenant token", async () => {
    let calls = 0;
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(_input);
      if (url.includes("tenant_access_token")) {
        return new Response(
          JSON.stringify({ code: 0, tenant_access_token: `t-${calls}`, expire: 7200 }),
          { status: 200 },
        );
      }
      calls += 1;
      if (calls === 1) {
        return new Response(
          JSON.stringify({ code: 99991663, msg: "invalid access token" }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({ code: 0, data: { message_id: "om_retry" } }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const adapter = makeAdapter(fetchImpl);
    const sent = await adapter.postMessage("feishu:oc_1:d", "hello");
    expect(sent.id).toBe("om_retry");
    expect(calls).toBe(2);
  });
});

describe("FeishuChatAdapter.parseMessage", () => {
  it("normalizes an inbound group mention", () => {
    const adapter = makeAdapter();
    const message = adapter.parseMessage(
      makeFeishuRaw({
        chatType: "group",
        content: JSON.stringify({ text: "@_user_1 what is the status?" }),
        mentions: [
          { key: "@_user_1", name: "Paperclip", id: { open_id: "ou_bot" } },
        ],
      }),
    );
    expect(message.threadId).toBe("feishu:oc_a111111111111111111111111:g");
    expect(message.text).toBe("@Paperclip what is the status?");
    expect(message.isMention).toBe(true);
    expect(message.author.userId).toBe("ou_sender1");
    expect(message.metadata.dateSent.getTime()).toBe(1700000000000);
    expect(message.attachments).toEqual([]);
  });

  it("marks direct messages as unmentioned", () => {
    const adapter = makeAdapter();
    const message = adapter.parseMessage(makeFeishuRaw());
    expect(message.threadId).toBe("feishu:oc_a111111111111111111111111:d");
    expect(message.isMention).toBeUndefined();
    expect(message.author.isMe).toBe(false);
  });

  it("flags bot echoes as self", () => {
    const adapter = makeAdapter();
    const message = adapter.parseMessage(
      makeFeishuRaw({ senderType: "app" }),
    );
    expect(message.author.isMe).toBe(true);
  });
});

describe("FeishuChatAdapter.editMessage", () => {
  it("is not supported in v1", async () => {
    const adapter = makeAdapter();
    await expect(
      adapter.editMessage("feishu:oc_1:d", "om_1", "x"),
    ).rejects.toThrow("not supported");
  });
});
