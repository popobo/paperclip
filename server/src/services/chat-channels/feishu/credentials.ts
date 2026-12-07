import { unprocessable } from "../../../errors.js";
import { FeishuClient } from "./client.js";

import type { VerifiedProviderIdentity } from "../runtime-types.js";

export async function verifyFeishuCredentials(
  credentials: Record<string, string>,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<VerifiedProviderIdentity> {
  const appId = credentials.appId?.trim();
  const appSecret = credentials.appSecret?.trim();
  if (!appId || !appSecret)
    throw unprocessable("Feishu requires both an App ID and an App Secret");
  const client = new FeishuClient(appId, appSecret, fetchImpl);
  try {
    // AbortSignal applies to the credential-check calls only; the runtime
    // client built later owns its own request lifetime.
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    const boundFetch: typeof fetch = (input, init) =>
      fetchImpl(input, { ...init, signal: controller.signal });
    const checked = new FeishuClient(appId, appSecret, boundFetch);
    try {
      const bot = await checked.verifyCredentials();
      if (!bot.botOpenId)
        throw unprocessable(
          "Feishu bot info is missing its open_id; make sure the bot capability is enabled for the app",
        );
      return {
        providerAccountId: appId,
        botExternalId: bot.botOpenId,
        botUsername: appId,
        botLabel: bot.botName ?? "Feishu bot",
      };
    } finally {
      clearTimeout(timeout);
    }
  } catch (error) {
    if (error && typeof error === "object" && "status" in error) throw error;
    throw unprocessable(
      `Feishu rejected the app credentials: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
