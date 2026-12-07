import { eq } from "drizzle-orm";
import { chatEndpoints } from "@paperclipai/db";
import type { Db } from "@paperclipai/db";

import { FeishuChatAdapter, feishuEncodeThreadId } from "./adapter.js";
import { feishuMentionsBot, type FeishuRawMessage } from "./messages.js";

import { notifyChatReceiver } from "../runtime/receiver-work-notifications.js";

import type { EndpointRow, RuntimeContext } from "../runtime-types.js";
import type { ChatSdkMessageCallbackEvent } from "../../chat-sdk-runtime.js";

type FeishuEventsOptions = {
  runtimeCallbackRecord: (
    endpointId: string,
    context: RuntimeContext,
    statuses: EndpointRow["status"][],
  ) => Promise<unknown>;
  handleSdkMessage: (
    event: ChatSdkMessageCallbackEvent,
    runtimeContext?: RuntimeContext,
  ) => Promise<void>;
};

export function createFeishuEvents(db: Db, options: FeishuEventsOptions) {
  const { runtimeCallbackRecord, handleSdkMessage } = options;

  async function handleFeishuFailure(
    endpointId: string,
    failure: { message: string; fatal: boolean },
    context: RuntimeContext,
  ) {
    await db.transaction(async (tx) => {
      const endpoint = await tx
        .select()
        .from(chatEndpoints)
        .where(eq(chatEndpoints.id, endpointId))
        .for("update")
        .then((rows) => rows[0] ?? null);
      if (
        !endpoint ||
        !["verifying", "active", "attention"].includes(endpoint.status)
      )
        return;
      await notifyChatReceiver(tx, endpoint);
      await tx
        .update(chatEndpoints)
        .set({
          status: "attention",
          healthMessage: failure.message,
          lastError: failure.message,
          updatedAt: new Date(),
        })
        .where(eq(chatEndpoints.id, endpointId));
    });
  }

  function feishuThreadIdentity(raw: FeishuRawMessage): string {
    return feishuEncodeThreadId({
      chatId: raw.chatId,
      isGroup: raw.chatType === "group",
    });
  }

  async function handleFeishuEvent(
    endpointId: string,
    raw: FeishuRawMessage,
    context: RuntimeContext,
  ) {
    const record = await runtimeCallbackRecord(endpointId, context, [
      "verifying",
      "active",
      "attention",
    ]);
    if (!record) return;
    const adapter = context.endpointRuntime!.getProviderAdapter();
    if (!(adapter instanceof FeishuChatAdapter))
      throw new Error("Feishu adapter unavailable");
    const isGroup = raw.chatType === "group";
    // Feishu delivers every group message to the long connection. Paperclip's
    // v1 contract keeps requireAtMention always enforced for groups (matching
    // cc-connect's default): without a provable bot mention, never wake.
    if (isGroup && !feishuMentionsBot(raw, adapter.botUserId)) return;
    await handleSdkMessage(
      {
        provider: "feishu",
        endpointId,
        thread: context.endpointRuntime!.thread(feishuThreadIdentity(raw)),
        message: adapter.parseMessage(raw),
        trigger: isGroup ? "mention" : "direct_message",
      },
      context,
    );
  }

  return { handleFeishuFailure, handleFeishuEvent };
}
