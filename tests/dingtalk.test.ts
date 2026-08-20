import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DingTalkAdapter,
  type DingTalkStreamClient,
  type DingTalkStreamFrame,
} from "../src/channels/dingtalk/adapter.ts";
import {
  DingTalkOpenApi,
  DingTalkDeliveryError,
  type DingTalkOpenApiPort,
  type RobotClient,
} from "../src/channels/dingtalk/openapi.ts";
import { ChannelSendError } from "../src/channels/contracts.ts";
import { normalizeDingTalkCallback } from "../src/channels/dingtalk/payload.ts";
import type { ChannelConnection } from "../src/domain.ts";
import { Registry } from "../src/storage/registry.ts";
import rich from "./fixtures/dingtalk/rich-text.json";
import mentioned from "./fixtures/dingtalk/text-mentioned.json";

test("normalizes a verified group mention without retaining reply capability", () => {
  const result = normalizeDingTalkCallback(
    "c1",
    JSON.stringify(mentioned),
    1_787_155_201_000,
  );

  expect(result.event.mentioned).toBe(true);
  expect(result.event.text).toBe("帮我总结一下");
  expect(result.event.senderId).toBe("staff-1");
  expect(JSON.stringify(result.event)).not.toContain("sessionWebhook");
  expect(result.replyCapability?.url).toStartWith("https://api.dingtalk.com/");
});

test("collects rich-text text and ignores attachments", () => {
  const result = normalizeDingTalkCallback(
    "c1",
    JSON.stringify(rich),
    1_787_155_201_000,
  );

  expect(result.event.text).toBe("第一段\n第二段");
  expect(result.event.messageType).toBe("rich_text");
  expect(result.replyCapability).toBeNull();
});

test("rejects an untrusted reply capability URL", () => {
  expect(() =>
    normalizeDingTalkCallback(
      "c1",
      JSON.stringify({
        ...mentioned,
        sessionWebhook: "https://api.dingtalk.com.attacker.example/reply",
      }),
      1_787_155_201_000,
    ),
  ).toThrow("untrusted DingTalk sessionWebhook");
});

test("rejects a callback without a conversation type", () => {
  const { conversationType: _conversationType, ...invalid } = mentioned;
  expect(() =>
    normalizeDingTalkCallback(
      "c1",
      JSON.stringify(invalid),
      1_787_155_201_000,
    ),
  ).toThrow("conversationType");
});

class FakeStreamClient implements DingTalkStreamClient {
  connected = false;
  reconnecting = false;
  callback: ((frame: DingTalkStreamFrame) => void | Promise<void>) | null = null;
  callbackResponses: Array<{ messageId: string; body: unknown }> = [];
  tokenReads = 0;

  registerCallbackListener(
    _topic: string,
    callback: (frame: DingTalkStreamFrame) => void | Promise<void>,
  ): this {
    this.callback = callback;
    return this;
  }

  registerAllEventListener(): this {
    return this;
  }

  async connect(): Promise<void> {
    this.connected = true;
  }

  disconnect(): void {
    this.connected = false;
  }

  socketCallBackResponse(messageId: string, body: unknown): void {
    this.callbackResponses.push({ messageId, body });
  }

  async getAccessToken(): Promise<string> {
    this.tokenReads += 1;
    return "access-token";
  }
}

const connection: ChannelConnection = {
  connectionId: "c1",
  provider: "dingtalk",
  displayName: "DingTalk A",
  clientId: "client-id",
  robotCode: "robot-1",
  secretRef: "dingtalk/c1",
  secretGeneration: 1,
  enabled: true,
  revision: 1,
  healthState: "stopped",
  healthDetail: "",
  defaultAgentId: null,
  streamingCardTemplateId: null,
  streamingCardContentKey: "content",
  reactionEmotionId: "tenant-eye-emotion",
  reactionBackgroundId: "tenant-eye-background",
};

function fakeOpenApi(
  overrides: Partial<DingTalkOpenApiPort> = {},
): DingTalkOpenApiPort {
  return {
    sendGroup: async () => "group-message",
    sendDirect: async () => "direct-message",
    replyEmotion: async () => {},
    recallEmotion: async () => {},
    createStream: async () => {},
    updateStream: async () => {},
    ...overrides,
  };
}

function fakeRobotClient(overrides: Partial<RobotClient>): RobotClient {
  return {
    orgGroupSendWithOptions: async () => ({
      statusCode: 200,
      body: { processQueryKey: "group-message" },
    }),
    batchSendOTOWithOptions: async () => ({
      statusCode: 200,
      body: { processQueryKey: "direct-message" },
    }),
    robotReplyEmotionWithOptions: async () => ({
      statusCode: 200,
      body: { success: true },
    }),
    robotRecallEmotionWithOptions: async () => ({
      statusCode: 200,
      body: { success: true },
    }),
    ...overrides,
  };
}

test("persists a callback before ACK and uses durable proactive delivery", async () => {
  const order: string[] = [];
  const client = new FakeStreamClient();
  const proactive: unknown[] = [];
  const adapter = new DingTalkAdapter({
    credentials: {
      getDingTalkSecret: () => ({ value: "client-secret", generation: 1 }),
    },
    acceptInbound: async () => {
      order.push("persist");
      return { inboxId: "inbox-1", duplicate: false };
    },
    openApi: fakeOpenApi({
      sendGroup: async (input) => {
        proactive.push(input);
        return "proactive-id";
      },
    }),
    clientFactory: () => client,
    now: () => 1_787_155_201_000,
  });

  const originalAck = client.socketCallBackResponse.bind(client);
  client.socketCallBackResponse = (messageId, body) => {
    order.push("ack");
    originalAck(messageId, body);
  };
  await adapter.connect(connection);
  await client.callback?.({
    headers: { messageId: "stream-frame-1" },
    data: JSON.stringify(mentioned),
  });

  expect(order).toEqual(["persist", "ack"]);
  expect(client.callbackResponses[0]).toEqual({
    messageId: "stream-frame-1",
    body: { accepted: true, duplicate: false },
  });
  const receipt = await adapter.send(
    {
      connectionId: "c1",
      conversationId: "cid-group-1",
      conversationKind: "group",
      senderId: "staff-1",
      inboundTransportEventId: "msg-1",
    },
    { format: "text", text: "处理好了" },
  );
  expect(receipt.mode).toBe("proactive");
  expect(proactive).toHaveLength(1);
});

test("falls back to proactive delivery and caches access tokens", async () => {
  const client = new FakeStreamClient();
  const proactive: unknown[] = [];
  const direct: unknown[] = [];
  const adapter = new DingTalkAdapter({
    credentials: {
      getDingTalkSecret: () => ({ value: "client-secret", generation: 1 }),
    },
    acceptInbound: async () => ({ inboxId: "inbox-1", duplicate: true }),
    openApi: fakeOpenApi({
      sendGroup: async (input) => {
        proactive.push(input);
        return `query-${proactive.length}`;
      },
      sendDirect: async (input) => {
        direct.push(input);
        return "direct-query";
      },
    }),
    clientFactory: () => client,
    now: () => 1_787_159_000_000,
  });
  await adapter.connect(connection);

  const target = {
    connectionId: "c1",
    conversationId: "cid-group-1",
    conversationKind: "group" as const,
    senderId: "staff-1",
    inboundTransportEventId: "missing-capability",
  };
  expect((await adapter.send(target, { format: "markdown", text: "**完成**" })).mode).toBe(
    "proactive",
  );
  await adapter.send(
    { ...target, inboundTransportEventId: "another-message" },
    { format: "text", text: "完成" },
  );
  await adapter.send(
    {
      ...target,
      conversationId: "cid-direct-1",
      conversationKind: "direct",
      inboundTransportEventId: "direct-message",
    },
    { format: "text", text: "单聊完成" },
  );

  expect(client.tokenReads).toBe(1);
  expect(proactive).toHaveLength(2);
  expect(direct).toHaveLength(1);
  expect(direct[0]).toMatchObject({ senderId: "staff-1" });
  expect(JSON.stringify(proactive)).not.toContain("client-secret");
});

test("builds the official proactive group request and checks its receipt", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const api = new DingTalkOpenApi(fakeRobotClient({
    orgGroupSendWithOptions: async (request, headers, runtime) => {
      calls.push({ request, headers, runtime });
      return { statusCode: 200, body: { processQueryKey: "query-key" } };
    },
  }));

  const receipt = await api.sendGroup({
    accessToken: "access-token",
    robotCode: "robot-1",
    conversationId: "cid-group-1",
    message: { format: "markdown", text: "**完成**" },
  });

  expect(receipt).toBe("query-key");
  expect(JSON.stringify(calls[0]?.request)).toContain("sampleMarkdown");
  expect(JSON.stringify(calls[0]?.request)).toContain("cid-group-1");
  expect(calls[0]?.request).not.toHaveProperty("token");
});

test("builds official reaction, direct, and streaming card requests", async () => {
  const robotCalls: Array<{ operation: string; request: unknown; headers: unknown }> = [];
  const cardCalls: Array<{ operation: string; request: unknown; headers: unknown }> = [];
  const api = new DingTalkOpenApi(
    {
      orgGroupSendWithOptions: async () => ({
        statusCode: 200,
        body: { processQueryKey: "group-query" },
      }),
      batchSendOTOWithOptions: async (request, headers) => {
        robotCalls.push({ operation: "direct", request, headers });
        return {
          statusCode: 200,
          body: {
            processQueryKey: "direct-query",
            filteredStaffIdList: [],
            flowControlledStaffIdList: [],
            invalidStaffIdList: [],
          },
        };
      },
      robotReplyEmotionWithOptions: async (request, headers) => {
        robotCalls.push({ operation: "react", request, headers });
        return { statusCode: 200, body: { success: true } };
      },
      robotRecallEmotionWithOptions: async (request, headers) => {
        robotCalls.push({ operation: "remove", request, headers });
        return { statusCode: 200, body: { success: true } };
      },
    },
    {
      createAndDeliverWithOptions: async (request, headers) => {
        cardCalls.push({ operation: "create", request, headers });
        return {
          statusCode: 200,
          body: {
            success: true,
            result: {
              outTrackId: String((request as { outTrackId?: string }).outTrackId),
              deliverResults: [{ success: true }],
            },
          },
        };
      },
      streamingUpdateWithOptions: async (request, headers) => {
        cardCalls.push({ operation: "update", request, headers });
        return { statusCode: 200, body: { success: true, result: true } };
      },
    },
  );

  const reaction = {
    accessToken: "access-token",
    robotCode: "robot-1",
    conversationId: "cid-direct-1",
    messageId: "msg-direct-1",
    reaction: "👀" as const,
    emotionId: "tenant-eye-emotion",
    backgroundId: "tenant-eye-background",
  };
  await api.replyEmotion(reaction);
  await api.recallEmotion(reaction);
  expect(
    robotCalls.filter((call) => call.operation !== "direct").map((call) => call.request),
  ).toEqual([
    {
      emotionName: "👀",
      emotionType: 2,
      openConversationId: "cid-direct-1",
      openMsgId: "msg-direct-1",
      robotCode: "robot-1",
      textEmotion: {
        backgroundId: "tenant-eye-background",
        emotionId: "tenant-eye-emotion",
        emotionName: "👀",
        text: "👀",
      },
    },
    {
      emotionName: "👀",
      emotionType: 2,
      openConversationId: "cid-direct-1",
      openMsgId: "msg-direct-1",
      robotCode: "robot-1",
      textEmotion: {
        backgroundId: "tenant-eye-background",
        emotionId: "tenant-eye-emotion",
        emotionName: "👀",
        text: "👀",
      },
    },
  ]);

  expect(
    await api.sendDirect({
      accessToken: "access-token",
      robotCode: "robot-1",
      senderId: "staff-1",
      message: { format: "text", text: "完成" },
    }),
  ).toBe("direct-query");
  expect(robotCalls.at(-1)?.request).toEqual({
    msgKey: "sampleText",
    msgParam: JSON.stringify({ content: "完成" }),
    robotCode: "robot-1",
    userIds: ["staff-1"],
  });

  await api.createStream({
    accessToken: "access-token",
    robotCode: "robot-1",
    conversationId: "cid-group-1",
    conversationKind: "group",
    senderId: "staff-1",
    streamId: "stream-group-1",
    templateId: "template-1",
    contentKey: "content",
    content: "第一段",
  });
  await api.createStream({
    accessToken: "access-token",
    robotCode: "robot-1",
    conversationId: "cid-direct-1",
    conversationKind: "direct",
    senderId: "staff-1",
    streamId: "stream-direct-1",
    templateId: "template-1",
    contentKey: "content",
    content: "第一段",
  });
  expect(cardCalls[0]?.request).toEqual({
    callbackType: "STREAM",
    cardData: { cardParamMap: { content: "第一段" } },
    cardTemplateId: "template-1",
    imGroupOpenDeliverModel: { robotCode: "robot-1" },
    openSpaceId: "dtv1.card//IM_GROUP.cid-group-1",
    outTrackId: "stream-group-1",
  });
  expect(cardCalls[1]?.request).toEqual({
    callbackType: "STREAM",
    cardData: { cardParamMap: { content: "第一段" } },
    cardTemplateId: "template-1",
    imRobotOpenDeliverModel: { spaceType: "IM_ROBOT" },
    openSpaceId: "dtv1.card//IM_ROBOT.staff-1",
    outTrackId: "stream-direct-1",
  });

  await api.updateStream({
    accessToken: "access-token",
    streamId: "stream-direct-1",
    operationId: "update-7",
    contentKey: "content",
    content: "第一段第二段",
    full: true,
    final: false,
    error: false,
  });
  expect(cardCalls[2]?.request).toEqual({
    content: "第一段第二段",
    guid: "update-7",
    isError: false,
    isFinalize: false,
    isFull: true,
    key: "content",
    outTrackId: "stream-direct-1",
  });
  for (const call of [...robotCalls, ...cardCalls]) {
    expect(call.headers).toEqual({ xAcsDingtalkAccessToken: "access-token" });
    expect(call.request).not.toHaveProperty("token");
  }
});

test("classifies an invalid proactive direct recipient as permanent", async () => {
  const api = new DingTalkOpenApi(fakeRobotClient({
    batchSendOTOWithOptions: async () => ({
      statusCode: 200,
      body: {
        processQueryKey: "direct-query",
        filteredStaffIdList: [],
        flowControlledStaffIdList: [],
        invalidStaffIdList: ["staff-1"],
      },
    }),
  }));

  let failure: unknown;
  try {
    await api.sendDirect({
      accessToken: "access-token",
      robotCode: "robot-1",
      senderId: "staff-1",
      message: { format: "text", text: "完成" },
    });
  } catch (error) {
    failure = error;
  }

  expect(failure).toBeInstanceOf(DingTalkDeliveryError);
  expect(failure).toMatchObject({ classification: "permanent" });
});

test("preserves permanent direct-send classification through the adapter", async () => {
  const client = new FakeStreamClient();
  const adapter = new DingTalkAdapter({
    credentials: {
      getDingTalkSecret: () => ({ value: "client-secret", generation: 1 }),
    },
    acceptInbound: async () => ({ inboxId: "inbox", duplicate: false }),
    openApi: fakeOpenApi({
      sendDirect: async () => {
        throw new DingTalkDeliveryError("permanent", "recipient unavailable");
      },
    }),
    clientFactory: () => client,
  });
  await adapter.connect(connection);

  let failure: unknown;
  try {
    await adapter.send(
      {
        connectionId: "c1",
        conversationId: "cid-direct-1",
        conversationKind: "direct",
        senderId: "staff-1",
        inboundTransportEventId: "msg-direct-1",
      },
      { format: "text", text: "完成" },
    );
  } catch (error) {
    failure = error;
  }

  expect(failure).toBeInstanceOf(ChannelSendError);
  expect(failure).toMatchObject({ classification: "permanent" });
});

test("fails closed when DingTalk returns no card delivery result", async () => {
  const api = new DingTalkOpenApi(
    {
      orgGroupSendWithOptions: async () => ({ statusCode: 200 }),
      batchSendOTOWithOptions: async () => ({ statusCode: 200 }),
      robotReplyEmotionWithOptions: async () => ({ statusCode: 200 }),
      robotRecallEmotionWithOptions: async () => ({ statusCode: 200 }),
    },
    {
      createAndDeliverWithOptions: async (request) => ({
        statusCode: 200,
        body: {
          success: true,
          result: {
            outTrackId: String(request.outTrackId),
            deliverResults: [],
          },
        },
      }),
      streamingUpdateWithOptions: async () => ({ statusCode: 200 }),
    },
  );

  await expect(
    api.createStream({
      accessToken: "access-token",
      robotCode: "robot-1",
      conversationId: "cid-direct-1",
      conversationKind: "direct",
      senderId: "staff-1",
      streamId: "stream-direct-1",
      templateId: "template-1",
      contentKey: "content",
      content: "第一段",
    }),
  ).rejects.toThrow("streaming card creation failed");
});

test("advertises lifecycle capabilities and shares one access token", async () => {
  const client = new FakeStreamClient();
  const operations: string[] = [];
  const adapter = new DingTalkAdapter({
    credentials: {
      getDingTalkSecret: () => ({ value: "client-secret", generation: 1 }),
    },
    acceptInbound: async () => ({ inboxId: "inbox", duplicate: false }),
    openApi: fakeOpenApi({
      replyEmotion: async () => {
        operations.push("react");
      },
      recallEmotion: async () => {
        operations.push("remove");
      },
      createStream: async (input) => {
        operations.push(`start:${input.conversationKind}`);
      },
      updateStream: async () => {
        operations.push("update");
      },
    }),
    clientFactory: () => client,
  });
  await adapter.connect({
    ...connection,
    streamingCardTemplateId: "template-1",
  });
  expect(adapter.capabilities("c1")).toEqual({
    reaction: true,
    streamingMessage: true,
    directSend: true,
  });

  const target = {
    connectionId: "c1",
    conversationId: "cid-direct-1",
    conversationKind: "direct" as const,
    senderId: "staff-1",
    inboundTransportEventId: "msg-direct-1",
  };
  await adapter.react(target, "👀");
  await adapter.removeReaction(target, "👀");
  await adapter.startStream({
    target,
    streamId: "stream-1",
    templateId: "template-1",
    contentKey: "content",
    content: "第一段",
  });
  await adapter.updateStream({
    connectionId: "c1",
    streamId: "stream-1",
    operationId: "update-1",
    contentKey: "content",
    content: "第一段第二段",
    full: true,
    final: false,
    error: false,
  });

  expect(operations).toEqual(["react", "remove", "start:direct", "update"]);
  expect(client.tokenReads).toBe(1);
});

test("does not advertise reactions without tenant emotion configuration", async () => {
  const client = new FakeStreamClient();
  const adapter = new DingTalkAdapter({
    credentials: {
      getDingTalkSecret: () => ({ value: "client-secret", generation: 1 }),
    },
    acceptInbound: async () => ({ inboxId: "inbox", duplicate: false }),
    openApi: fakeOpenApi(),
    clientFactory: () => client,
  });
  await adapter.connect({
    ...connection,
    reactionEmotionId: null,
    reactionBackgroundId: null,
  });

  expect(adapter.capabilities("c1").reaction).toBe(false);
});

test("redacts access tokens from lifecycle failures", async () => {
  const client = new FakeStreamClient();
  const adapter = new DingTalkAdapter({
    credentials: {
      getDingTalkSecret: () => ({ value: "client-secret", generation: 1 }),
    },
    acceptInbound: async () => ({ inboxId: "inbox", duplicate: false }),
    openApi: fakeOpenApi({
      replyEmotion: async () => {
        throw new Error("provider leaked access-token");
      },
    }),
    clientFactory: () => client,
  });
  await adapter.connect(connection);

  let message = "";
  try {
    await adapter.react(
      {
        connectionId: "c1",
        conversationId: "cid-direct-1",
        conversationKind: "direct",
        senderId: "staff-1",
        inboundTransportEventId: "msg-direct-1",
      },
      "👀",
    );
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  expect(message).toContain("[REDACTED]");
  expect(message).not.toContain("access-token");
});

test("does not ACK when durable inbox acceptance fails", async () => {
  const client = new FakeStreamClient();
  const adapter = new DingTalkAdapter({
    credentials: {
      getDingTalkSecret: () => ({ value: "client-secret", generation: 1 }),
    },
    acceptInbound: async () => {
      throw new Error("registry unavailable");
    },
    openApi: fakeOpenApi({ sendGroup: async () => "unused" }),
    clientFactory: () => client,
    now: () => 1_787_155_201_000,
  });
  await adapter.connect(connection);

  await expect(
    client.callback?.({
      headers: { messageId: "stream-frame-failed" },
      data: JSON.stringify(mentioned),
    }),
  ).rejects.toThrow("registry unavailable");
  expect(client.callbackResponses).toHaveLength(0);
});

test("duplicate Stream callbacks increment durable evidence without a second inbox", async () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-dingtalk-duplicate-"));
  const registry = Registry.open(join(root, "registry.sqlite"));
  const client = new FakeStreamClient();
  const adapter = new DingTalkAdapter({
    credentials: {
      getDingTalkSecret: () => ({ value: "client-secret", generation: 1 }),
    },
    acceptInbound: async (event) => {
      const accepted = registry.acceptEvent(event);
      return { inboxId: accepted.inboxId, duplicate: !accepted.inserted };
    },
    openApi: fakeOpenApi({ sendGroup: async () => "unused" }),
    clientFactory: () => client,
    now: () => 1_787_155_201_000,
  });
  try {
    await adapter.connect(connection);
    await client.callback?.({
      headers: { messageId: "stream-frame-original" },
      data: JSON.stringify(mentioned),
    });
    await client.callback?.({
      headers: { messageId: "stream-frame-redelivery" },
      data: JSON.stringify(mentioned),
    });

    expect(registry.count("inbox")).toBe(1);
    expect(registry.countDuplicateDeliveries("dingtalk", "c1", "msg-1")).toBe(1);
    expect(client.callbackResponses.map((item) => item.body)).toEqual([
      { accepted: true, duplicate: false },
      { accepted: true, duplicate: true },
    ]);
  } finally {
    await adapter.disconnect("c1");
    registry.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("redacts credentials from access-token failures", async () => {
  const client = new FakeStreamClient();
  client.getAccessToken = async () => {
    throw new Error("token request exposed client-secret");
  };
  const adapter = new DingTalkAdapter({
    credentials: {
      getDingTalkSecret: () => ({ value: "client-secret", generation: 1 }),
    },
    acceptInbound: async () => ({ inboxId: "inbox", duplicate: false }),
    openApi: fakeOpenApi({ sendGroup: async () => "unused" }),
    clientFactory: () => client,
  });
  await adapter.connect(connection);

  let message = "";
  try {
    await adapter.send(
      {
        connectionId: "c1",
        conversationId: "cid-group-1",
        conversationKind: "group",
        senderId: "staff-1",
        inboundTransportEventId: "no-capability",
      },
      { format: "text", text: "hello" },
    );
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  expect(message).toContain("[REDACTED]");
  expect(message).not.toContain("client-secret");
});

test("structurally redacts dynamic Stream credentials and WebSocket URLs", async () => {
  const client = new FakeStreamClient();
  client.connect = async () => {
    throw new Error(
      'connect wss://stream.example/path?ticket=dynamic-ticket access_token=dynamic-token Authorization: Bearer dynamic-bearer sessionWebhook="https://api.dingtalk.com/private" processQueryKey=query-secret ticket issued-ticket access token was word-token',
    );
  };
  const health: string[] = [];
  const adapter = new DingTalkAdapter({
    credentials: {
      getDingTalkSecret: () => ({ value: "client-secret", generation: 1 }),
    },
    acceptInbound: async () => ({ inboxId: "inbox", duplicate: false }),
    openApi: fakeOpenApi({ sendGroup: async () => "unused" }),
    clientFactory: () => client,
    onHealth: (_connectionId, state) => health.push(state.detail),
  });

  let message = "";
  try {
    await adapter.connect(connection);
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  const evidence = `${message}\n${health.join("\n")}`;
  expect(evidence).toContain("[REDACTED]");
  for (const secret of [
    "wss://stream.example",
    "dynamic-ticket",
    "dynamic-token",
    "dynamic-bearer",
    "https://api.dingtalk.com/private",
    "query-secret",
    "issued-ticket",
    "word-token",
  ]) {
    expect(evidence).not.toContain(secret);
  }
});

test("redacts ClientSecret when Stream client construction fails", async () => {
  const health: string[] = [];
  const adapter = new DingTalkAdapter({
    credentials: {
      getDingTalkSecret: () => ({ value: "client-secret", generation: 1 }),
    },
    acceptInbound: async () => ({ inboxId: "inbox", duplicate: false }),
    openApi: fakeOpenApi({ sendGroup: async () => "unused" }),
    clientFactory: () => {
      throw new Error("SDK factory exposed client-secret");
    },
    onHealth: (_connectionId, state) => health.push(state.detail),
  });

  let message = "";
  try {
    await adapter.connect(connection);
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  expect(`${message}\n${health.join("\n")}`).not.toContain("client-secret");
  expect(message).toContain("[REDACTED]");
});
