import { randomUUID } from "node:crypto";

/**
 * Minimal Feishu Open Platform REST client for the chat channel.
 *
 * The inbound transport is the Open Platform WebSocket long connection
 * (receiver.ts); everything here is outbound API surface: credential
 * verification, replies, and new messages. Token caching, the invalid-token
 * retry, and the per-send idempotency UUID mirror the behaviors cc-connect
 * relies on in production (error code 99991663 refresh + one replay).
 */

export const FEISHU_BASE_URL = "https://open.feishu.cn";

/** Feishu wraps every API result in { code, msg, data }; code 0 is success. */
export class FeishuApiError extends Error {
  readonly code: number;
  constructor(code: number, msg: string) {
    super(`Feishu API error ${code}: ${msg}`);
    this.code = code;
  }
}

export function isTenantAccessTokenInvalid(error: unknown): boolean {
  return (
    error instanceof FeishuApiError &&
    (error.code === 99991663 ||
      /invalid access token/i.test(error.message) ||
      /token.*(过期|失效)/i.test(error.message))
  );
}

type TenantTokenResponse = {
  code?: number;
  msg?: string;
  tenant_access_token?: string;
  expire?: number;
};

type BotInfoResponse = {
  code?: number;
  msg?: string;
  bot?: { activate_status?: number; open_id?: string; app_name?: string };
};

type MessageResponse = {
  code?: number;
  msg?: string;
  data?: { message_id?: string; root_id?: string; parent_id?: string };
};

export type FeishuSendResult = {
  providerMessageId: string | null;
};

export class FeishuClient {
  private cachedToken?: { value: string; expiresAt: number };
  private tokenPromise?: Promise<string>;

  constructor(
    readonly appId: string,
    readonly appSecret: string,
    private readonly fetchImpl: typeof fetch = globalThis.fetch,
  ) {}

  /** Cached tenant_access_token; refreshed five minutes before expiry. */
  async tenantAccessToken(forceRefresh = false): Promise<string> {
    if (
      !forceRefresh &&
      this.cachedToken &&
      this.cachedToken.expiresAt > Date.now()
    )
      return this.cachedToken.value;
    // Concurrent callers share one in-flight fetch instead of stampeding.
    this.tokenPromise ??= this.fetchTenantAccessToken();
    try {
      return await this.tokenPromise;
    } finally {
      this.tokenPromise = undefined;
    }
  }

  private async fetchTenantAccessToken(): Promise<string> {
    const response = await this.fetchImpl(
      `${FEISHU_BASE_URL}/open-apis/auth/v3/tenant_access_token/internal`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          app_id: this.appId,
          app_secret: this.appSecret,
        }),
      },
    );
    const result = (await response.json()) as TenantTokenResponse;
    if (
      !response.ok ||
      result.code !== 0 ||
      typeof result.tenant_access_token !== "string" ||
      !result.tenant_access_token
    )
      throw new FeishuApiError(
        result.code ?? response.status,
        result.msg ?? "tenant_access_token request failed",
      );
    // Feishu returns the lifetime in seconds; keep a five-minute margin.
    this.cachedToken = {
      value: result.tenant_access_token,
      expiresAt: Date.now() + Math.max((result.expire ?? 7200) - 300, 60) * 1000,
    };
    return result.tenant_access_token;
  }

  /**
   * Authenticated API call with Feishu envelope unwrapping. An invalid
   * tenant token is refreshed once and the request replayed; every other
   * failure surfaces as FeishuApiError for the publication classifier.
   */
  private async request<T>(
    path: string,
    init: { method?: string; body?: unknown } = {},
    retriedToken = false,
  ): Promise<T> {
    const token = await this.tenantAccessToken();
    let response: Response;
    try {
      response = await this.fetchImpl(`${FEISHU_BASE_URL}${path}`, {
        method: init.method ?? "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json; charset=utf-8",
        },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
      });
    } catch (error) {
      // Network-level failures stay transport errors; a lost token cache is
      // not the reason and replaying would not help.
      throw error;
    }
    const result = (await response.json().catch(() => ({}))) as {
      code?: number;
      msg?: string;
    };
    const code = result.code ?? (response.ok ? 0 : response.status);
    if (code !== 0) {
      const error = new FeishuApiError(
        code,
        result.msg ?? `HTTP ${response.status}`,
      );
      if (!retriedToken && isTenantAccessTokenInvalid(error)) {
        await this.tenantAccessToken(true);
        return await this.request<T>(path, init, true);
      }
      throw error;
    }
    return result as T;
  }

  async verifyCredentials(): Promise<{ botOpenId: string | null; botName: string | null }> {
    const result = await this.request<BotInfoResponse>("/open-apis/bot/v3/info", {
      method: "GET",
    });
    return {
      botOpenId: result.bot?.open_id ?? null,
      botName: result.bot?.app_name ?? null,
    };
  }

  /**
   * Reply in place under the trigger message. The UUID makes a timed-out send
   * safe to retry: Feishu deduplicates it for one hour.
   */
  async replyMessage(
    triggerMessageId: string,
    msgType: "text" | "interactive",
    content: string,
  ): Promise<FeishuSendResult> {
    const result = await this.request<MessageResponse>(
      `/open-apis/im/v1/messages/${encodeURIComponent(triggerMessageId)}/reply`,
      { body: { msg_type: msgType, content, uuid: randomUUID() } },
    );
    return { providerMessageId: result.data?.message_id ?? null };
  }

  async createMessage(
    receiveIdType: "chat_id" | "open_id",
    receiveId: string,
    msgType: "text" | "interactive",
    content: string,
  ): Promise<FeishuSendResult> {
    const result = await this.request<MessageResponse>(
      `/open-apis/im/v1/messages?receive_id_type=${receiveIdType}`,
      {
        body: {
          receive_id: receiveId,
          msg_type: msgType,
          content,
          uuid: randomUUID(),
        },
      },
    );
    return { providerMessageId: result.data?.message_id ?? null };
  }
}
