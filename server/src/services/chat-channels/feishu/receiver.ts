import { EventDispatcher, WSClient } from "@larksuiteoapi/node-sdk";

import { feishuIgnoresInboundMessage, type FeishuRawMessage } from "./messages.js";

type FeishuReceiverOptions = {
  appId: string;
  appSecret: string;
  /** Durable admission of one normalized message event. */
  onMessage: (raw: FeishuRawMessage) => Promise<void>;
  /** Connection ended or fatally failed; the runtime marks endpoint health. */
  onFailure: (message: string, fatal: boolean) => Promise<void>;
  logger: Pick<Console, "error" | "warn" | "info">;
};

type ReceiverStatus = "starting" | "connected" | "reconnecting" | "failed" | "stopped";

/**
 * Owns the Feishu Open Platform WebSocket long connection for one endpoint.
 *
 * The SDK client keeps the session alive and reconnects internally (with a
 * liveness watchdog); `start()` resolves once session setup finishes while
 * the SDK's internal loop holds the socket, so this class must create exactly
 * one client per receiver — building another while the previous internal loop
 * still runs leaks live sockets against Feishu's per-app connection limit.
 * Runtime teardown calls `stop()`, which force-closes the client. Events
 * deduplicate through Paperclip's durable chat_deliveries ledger, so
 * at-least-once redelivery across reconnects is safe.
 */
export class FeishuReceiver {
  private client: WSClient | null = null;
  private task: Promise<void> | null = null;
  private abort: AbortController | null = null;
  private stopped = false;
  private statusValue: ReceiverStatus = "starting";

  constructor(private readonly options: FeishuReceiverOptions) {}

  status(): ReceiverStatus {
    return this.statusValue;
  }

  start(): void {
    if (this.task) return;
    this.stopped = false;
    this.abort = new AbortController();
    this.task = this.run().catch(() => undefined);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.statusValue = "stopped";
    this.abort?.abort();
    this.client?.close({ force: true });
    this.client = null;
    await this.task?.catch(() => undefined);
    this.task = null;
  }

  private async run(): Promise<void> {
    const options = this.options;
    const abort = this.abort;
    if (!abort) return;
    this.statusValue = "starting";
    const dispatcher = new EventDispatcher({}).register({
      "im.message.receive_v1": async (data) => {
        const raw: FeishuRawMessage = {
          chatId: data.message.chat_id,
          chatType: data.message.chat_type === "group" ? "group" : "p2p",
          messageId: data.message.message_id,
          messageType: data.message.message_type,
          content: data.message.content,
          createTime: data.message.create_time,
          mentions: data.message.mentions,
          rootId: data.message.root_id,
          parentId: data.message.parent_id,
          threadId: data.message.thread_id,
          senderId: data.sender.sender_id?.open_id ?? "",
          senderType: data.sender.sender_type,
        };
        if (!raw.chatId || !raw.messageId) return;
        if (feishuIgnoresInboundMessage(raw)) return;
        // A handler throw would be swallowed by the SDK dispatch loop; the
        // durable admission path records its own failures in the ledger.
        await options.onMessage(raw).catch((error) => {
          options.logger.error(`Feishu message admission failed: ${error instanceof Error ? error.message : String(error)}`);
        });
      },
    });
    const client = new WSClient({
      appId: options.appId,
      appSecret: options.appSecret,
      // The SDK's internal loop holds the socket for the session's lifetime
      // and reconnects on drops; rebuilding clients here would leak live
      // sockets against Feishu's per-app connection limit.
      autoReconnect: true,
      // Watchdog: a silent socket is presumed dead and force-reconnected.
      wsConfig: { pingTimeout: 60 },
      onReady: () => {
        this.statusValue = "connected";
        options.logger.info("Feishu long connection established");
      },
      onReconnecting: () => {
        this.statusValue = "reconnecting";
      },
      onReconnected: () => {
        this.statusValue = "connected";
      },
      onError: (error) => {
        void options.onFailure(
          `Feishu long connection error: ${error.message}`,
          true,
        ).catch(() => undefined);
      },
    });
    this.client = client;
    try {
      await client.start({ eventDispatcher: dispatcher });
      // start() resolves once session setup finishes; the SDK's internal loop
      // stays connected from here. A stop() while that loop runs closes it.
      if (!this.stopped && !abort.signal.aborted) this.statusValue = "connected";
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.statusValue = "failed";
      options.logger.warn(`Feishu long connection failed to start: ${message}`);
      await options
        .onFailure(`Feishu long connection failed to start: ${message}`, true)
        .catch(() => undefined);
    }
  }
}
