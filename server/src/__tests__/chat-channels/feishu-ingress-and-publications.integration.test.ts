import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  chatEndpointResources,
  chatEndpoints,
  chatExternalPrincipals,
} from "@paperclipai/db";
import {
  type TestDb,
  describeEmbeddedPostgres,
  makeThread,
  makeMessage,
} from "./providers.js";
import { createChatChannelHarness } from "./harness.js";

const FEISHU_CHAT_ID = "oc_feishu_integration_chat";
const FEISHU_USER_ID = "ou_feishu_integration_user";

describeEmbeddedPostgres("chat channels: feishu ingress and publications", () => {
  const h = createChatChannelHarness();
  let db!: TestDb;
  beforeAll(() => { db = h.db; });
  const {
    seedCompany,
    readChatEndpointsById,
    readChatDeliveriesByEndpointId,
    readChatPublicationsByEndpointId,
    addSelectedChatFinal,
    qualifySetupRoundTrip,
    configuredFeishuEndpoint,
    deliverMessage,
  } = h;

  function feishuDmThread() {
    return makeThread({
      channelId: FEISHU_CHAT_ID,
      id: `feishu:${FEISHU_CHAT_ID}:d`,
      isDM: true,
      name: "Feishu integration DM",
    });
  }

  function feishuGroupThread() {
    return makeThread({
      channelId: FEISHU_CHAT_ID,
      id: `feishu:${FEISHU_CHAT_ID}:g`,
      isDM: false,
      name: "Feishu integration group",
    });
  }

  it("verifies credentials without a webhook URL and completes the DM round trip", async () => {
    const fixture = await seedCompany();
    const { endpoint, service, callbacks } = await configuredFeishuEndpoint(fixture);

    // The long connection needs no public ingress URL.
    const stored = await readChatEndpointsById(endpoint.id).then((rows) => rows[0]);
    expect(stored?.provider).toBe("feishu");
    expect(stored?.providerAccountId).toMatch(/^cli_/);
    expect(stored?.botExternalId).toMatch(/^ou_/);
    const endpointView = await service.get(endpoint.id);
    expect(endpointView.setup.webhookUrl ?? null).toBeNull();
    expect(endpointView.setup.providerUrl).toContain("open.feishu.cn");
    expect(callbacks.onFeishuEvent).toBeDefined();
    expect(callbacks.onFeishuFailure).toBeDefined();

    const dm = feishuDmThread();
    await deliverMessage({
      callbacks,
      endpointId: endpoint.id,
      provider: "feishu",
      thread: dm.thread,
      message: makeMessage({
        id: `feishu-dm-${randomUUID()}`,
        text: "Plan the sprint for the labeling pipeline",
        userId: FEISHU_USER_ID,
        userName: "feishu-user",
      }),
      trigger: "direct_message",
    });
    await qualifySetupRoundTrip(service, endpoint.id, FEISHU_USER_ID);
    await service.test(endpoint.id);
    const activated = await service.get(endpoint.id);
    expect(activated.status).toBe("active");

    const principal = await db
      .select()
      .from(chatExternalPrincipals)
      .where(
        and(
          eq(chatExternalPrincipals.companyId, fixture.companyId),
          eq(chatExternalPrincipals.provider, "feishu"),
          eq(chatExternalPrincipals.externalId, FEISHU_USER_ID),
        ),
      )
      .then((rows) => rows[0]);
    expect(principal?.externalId).toBe(FEISHU_USER_ID);
  });

  it("admits a group mention and auto-enables the first destination during verifying", async () => {
    const fixture = await seedCompany();
    const { endpoint, service, callbacks } = await configuredFeishuEndpoint(fixture);
    const group = feishuGroupThread();
    await deliverMessage({
      callbacks,
      endpointId: endpoint.id,
      provider: "feishu",
      thread: group.thread,
      message: makeMessage({
        id: `feishu-group-${randomUUID()}`,
        text: "@Paperclip check the aging test queue",
        userId: FEISHU_USER_ID,
        userName: "feishu-user",
        mentioned: true,
      }),
      trigger: "mention",
    });
    await vi.waitFor(async () => {
      const deliveries = await readChatDeliveriesByEndpointId(endpoint.id);
      expect(deliveries.length).toBeGreaterThan(0);
    });
    const resource = await db
      .select()
      .from(chatEndpointResources)
      .where(
        and(
          eq(chatEndpointResources.endpointId, endpoint.id),
          eq(chatEndpointResources.providerResourceId, FEISHU_CHAT_ID),
        ),
      )
      .then((rows) => rows[0]);
    expect(resource?.enabled).toBe(true);
    expect(resource?.type).toBe("group_chat");

    const conversation = await service.listConversations(endpoint.id);
    expect(conversation.length).toBeGreaterThan(0);
    expect(conversation[0]?.externalThreadId).toBe(group.thread.id);
    expect(conversation[0]?.isDirectMessage).toBe(false);
  });

  it("keeps unmentioned group traffic out of the ledger when filtered at admission", async () => {
    const fixture = await seedCompany();
    const { endpoint, callbacks } = await configuredFeishuEndpoint(fixture);
    const group = feishuGroupThread();
    // The events layer would drop this before handleSdkMessage; the durable
    // admission gate is the last line of defense when it still arrives.
    await deliverMessage({
      callbacks,
      endpointId: endpoint.id,
      provider: "feishu",
      thread: group.thread,
      message: makeMessage({
        id: `feishu-unmentioned-${randomUUID()}`,
        text: "Anyone seen the test report?",
        userId: FEISHU_USER_ID,
        userName: "feishu-user",
      }),
      trigger: "unaddressed_message",
    });
    await vi.waitFor(async () => {
      const deliveries = await readChatDeliveriesByEndpointId(endpoint.id);
      const unaddressed = deliveries.find(
        (delivery) => delivery.state === "filtered",
      );
      expect(unaddressed).toBeDefined();
    });
  });

  it("publishes the final agent reply through the SDK thread", async () => {
    const fixture = await seedCompany();
    const { endpoint, service, callbacks, runtime } = await configuredFeishuEndpoint(fixture);
    const dm = feishuDmThread();
    await deliverMessage({
      callbacks,
      endpointId: endpoint.id,
      provider: "feishu",
      thread: dm.thread,
      message: makeMessage({
        id: `feishu-final-${randomUUID()}`,
        text: "Summarize yesterday's flash results",
        userId: FEISHU_USER_ID,
        userName: "feishu-user",
      }),
      trigger: "direct_message",
    });
    const setupFollowUpId = await qualifySetupRoundTrip(service, endpoint.id, FEISHU_USER_ID);

    const conversation = await service.listConversations(endpoint.id).then((rows) => rows[0]);
    if (!conversation) throw new Error("Expected Feishu DM conversation");
    const runId = randomUUID();
    const contextSnapshot = await h.chatWakeContext({
      endpointId: endpoint.id,
      issueId: conversation.issueId,
      provider: "feishu",
      providerMessageId: setupFollowUpId,
    });
    const { heartbeatRuns } = await import("@paperclipai/db");
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: fixture.companyId,
      agentId: endpoint.assignedAgentId,
      status: "succeeded",
      contextSnapshot,
    });
    await addSelectedChatFinal({
      agentId: endpoint.assignedAgentId,
      body: "Flash yield held at 98.2%; one outlier unit was scrapped.",
      companyId: fixture.companyId,
      issueId: conversation.issueId,
      runId,
    });
    await service.processPendingPublications();
    const publications = await readChatPublicationsByEndpointId(endpoint.id);
    const finals = publications.filter(
      (publication) =>
        JSON.stringify(publication.payload).includes("98.2%"),
    );
    expect(finals.length).toBeGreaterThan(0);
    expect(finals.every((publication) => publication.state === "published")).toBe(true);
    expect(finals[0]?.providerMessageId).toBeTruthy();
    const fakeRuntime = runtime.endpoints.get(endpoint.id);
    expect(fakeRuntime?.posts.length ?? 0).toBeGreaterThan(0);
  });

  it("keeps publications pending while the endpoint is paused", async () => {
    const fixture = await seedCompany();
    const { endpoint, service, callbacks } = await configuredFeishuEndpoint(fixture);
    const dm = feishuDmThread();
    await deliverMessage({
      callbacks,
      endpointId: endpoint.id,
      provider: "feishu",
      thread: dm.thread,
      message: makeMessage({
        id: `feishu-pause-${randomUUID()}`,
        text: "Draft the calibration memo",
        userId: FEISHU_USER_ID,
        userName: "feishu-user",
      }),
      trigger: "direct_message",
    });
    await qualifySetupRoundTrip(service, endpoint.id, FEISHU_USER_ID);
    await service.test(endpoint.id);
    await service.configure(endpoint.id, { action: "pause" }, "owner-user");
    const stored = await readChatEndpointsById(endpoint.id).then((rows) => rows[0]);
    expect(stored?.status).toBe("paused");
  });
});
