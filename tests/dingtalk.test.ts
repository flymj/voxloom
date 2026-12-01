import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DINGTALK_CARD_CALLBACK_TOPIC,
  DingTalkAdapter,
  extractLocalMarkdownImages,
  type DingTalkStreamClient,
  type DingTalkStreamFrame,
} from "../src/channels/dingtalk/adapter.ts";
import {
  DingTalkOpenApi,
  DingTalkDeliveryError,
  markOutcomeUnknown,
  type DingTalkOpenApiPort,
} from "../src/channels/dingtalk/openapi.ts";
import { DingTalkNotSentError, type DingTalkFetch } from "../src/channels/dingtalk/ipv4-transport.ts";
import { fetchDingTalkMessageFile } from "../src/channels/dingtalk/media.ts";
import { sanitizeMediaFilename } from "../src/channels/dingtalk/media-upload.ts";
import { ChannelSendError } from "../src/channels/contracts.ts";
import {
  normalizeDingTalkCallback,
  normalizeDingTalkFeedback,
} from "../src/channels/dingtalk/payload.ts";
import {
  DINGTALK_BUILTIN_CODING_CARD_TEMPLATE_ID,
  DINGTALK_BUILTIN_QA_CARD_TEMPLATE_ID,
  type ChannelConnection,
} from "../src/domain.ts";
import { channelEventSchema } from "../src/domain.ts";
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

test("collects rich-text text and records image attachments", () => {
  const result = normalizeDingTalkCallback(
    "c1",
    JSON.stringify(rich),
    1_787_155_201_000,
  );

  expect(result.event.text).toBe("第一段\n第二段\n[图片 1]");
  expect(result.event.messageType).toBe("rich_text");
  expect(result.event.attachments).toEqual([
    { kind: "image", downloadCode: "ignored", filename: "" },
  ]);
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

test("normalizes the topic-thread reply id from the first present callback field", () => {
  const at = 1_787_155_201_000;
  expect(normalizeDingTalkCallback("c1", JSON.stringify(mentioned), at).event.openRepliedMsgId).toBeUndefined();
  expect(normalizeDingTalkCallback("c1", JSON.stringify({ ...mentioned, openRepliedMsgId: "topic-1", originalMsgId: "orig-1", parentMsgId: "parent-1" }), at).event.openRepliedMsgId).toBe("topic-1");
  expect(normalizeDingTalkCallback("c1", JSON.stringify({ ...mentioned, originalMsgId: "orig-1", parentMsgId: "parent-1" }), at).event.openRepliedMsgId).toBe("orig-1");
  expect(normalizeDingTalkCallback("c1", JSON.stringify({ ...mentioned, parentMsgId: "parent-1" }), at).event.openRepliedMsgId).toBe("parent-1");
});

test("normalizes a Stream card feedback callback", () => {
  expect(normalizeDingTalkFeedback(
    "c1",
    "feedback-frame-1",
    JSON.stringify({
      outTrackId: "stream-1",
      userId: "staff-1",
      content: JSON.stringify({
        cardPrivateData: { params: { sentiment: "positive" } },
      }),
    }),
    1_787_155_201_000,
  )).toMatchObject({
    provider: "dingtalk",
    providerEventId: "feedback-frame-1",
    responseId: "stream-1",
    actorId: "staff-1",
    sentiment: "positive",
  });
});

test("normalizes the built-in Feedback component's compact value", () => {
  expect(normalizeDingTalkFeedback(
    "c1",
    "feedback-compact",
    JSON.stringify({
      outTrackId: "response-compact",
      userId: "user-compact",
      content: "thumbDown",
    }),
    10,
  )).toMatchObject({
    responseId: "response-compact",
    actorId: "user-compact",
    sentiment: "negative",
  });
});

test("normalizes the built-in Feedback component's dislike submission", () => {
  expect(normalizeDingTalkFeedback(
    "c1",
    "feedback-dislike",
    JSON.stringify({
      outTrackId: "response-dislike",
      userId: "user-dislike",
      content: {
        cardPrivateData: {
          params: { action: "submit_dislike", dislike_reason: ["不准确"] },
        },
      },
    }),
    10,
  )).toMatchObject({
    responseId: "response-dislike",
    actorId: "user-dislike",
    sentiment: "negative",
  });
});

const defaultTokenFetcher = async () => "access-token";

interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function fakeTransport(
  routes: Record<string, { status?: number; payload?: unknown }> = {},
): { transport: DingTalkFetch; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const transport: DingTalkFetch = async (url, init) => {
    const path = new URL(url).pathname;
    requests.push({
      url,
      method: init.method,
      headers: init.headers,
      body: JSON.parse(init.body.toString()),
    });
    const route = routes[path] ?? {};
    return {
      status: route.status ?? 200,
      text: async () => JSON.stringify(route.payload ?? {}),
    };
  };
  return { transport, requests };
}

class FakeStreamClient implements DingTalkStreamClient {
  connected = false;
  reconnecting = false;
  callback: ((frame: DingTalkStreamFrame) => void | Promise<void>) | null = null;
  feedbackCallback: ((frame: DingTalkStreamFrame) => void | Promise<void>) | null = null;
  callbackResponses: Array<{ messageId: string; body: unknown }> = [];

  registerCallbackListener(
    topic: string,
    callback: (frame: DingTalkStreamFrame) => void | Promise<void>,
  ): this {
    if (topic === DINGTALK_CARD_CALLBACK_TOPIC) this.feedbackCallback = callback;
    else this.callback = callback;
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
  healthCheckedAt: 0,
  defaultAgentId: null,
  streamingCardTemplateId: null,
  codingCardTemplateId: null,
  streamingCardContentKey: "content",
  reactionEmoji: "👀",
};

function fakeOpenApi(
  overrides: Partial<DingTalkOpenApiPort> = {},
): DingTalkOpenApiPort {
  return {
    sendGroup: async () => "group-message",
    sendDirect: async () => "direct-message",
    sendFileMessage: async () => "file-message",
    replyEmotion: async () => {},
    recallEmotion: async () => {},
    createStream: async () => {},
    updateStream: async () => {},
    sendFinalizedCard: async (input) => input.responseId,
    uploadMedia: async () => "media-id",
    updateCardParams: async () => {},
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
      sendGroup: async () => {
        throw new Error("group sample send is not used when a card template applies");
      },
      sendFinalizedCard: async (input) => {
        proactive.push(input);
        return input.responseId;
      },
    }),
    clientFactory: () => client,
    accessTokenFetcher: defaultTokenFetcher,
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
  expect(proactive).toEqual([
    expect.objectContaining({
      templateId: DINGTALK_BUILTIN_QA_CARD_TEMPLATE_ID,
      conversationKind: "group",
      presentation: { kind: "text", format: "text", text: "处理好了" },
    }),
  ]);
});

test("persists Stream card feedback before acknowledging the callback", async () => {
  const client = new FakeStreamClient();
  const feedback: unknown[] = [];
  const adapter = new DingTalkAdapter({
    credentials: {
      getDingTalkSecret: () => ({ value: "client-secret", generation: 1 }),
    },
    acceptInbound: async () => ({ inboxId: "inbox-1", duplicate: false }),
    acceptFeedback: async (event) => {
      feedback.push(event);
      return { inboxId: "inbox-1", duplicate: false };
    },
    openApi: fakeOpenApi(),
    clientFactory: () => client,
    accessTokenFetcher: defaultTokenFetcher,
    now: () => 1_787_155_201_000,
  });
  await adapter.connect(connection);

  await client.feedbackCallback?.({
    headers: { messageId: "feedback-frame-1" },
    data: JSON.stringify({
      outTrackId: "stream-1",
      userId: "staff-1",
      content: JSON.stringify({
        cardPrivateData: { params: { sentiment: "negative" } },
      }),
    }),
  });

  expect(feedback).toEqual([
    expect.objectContaining({ responseId: "stream-1", sentiment: "negative" }),
  ]);
  expect(client.callbackResponses.at(-1)).toEqual({
    messageId: "feedback-frame-1",
    body: { accepted: true, duplicate: false },
  });
});

test("delivers plain sends as cards and caches access tokens", async () => {
  const client = new FakeStreamClient();
  const cards: unknown[] = [];
  let sampleCalls = 0;
  const tokenRequests: unknown[] = [];
  const adapter = new DingTalkAdapter({
    credentials: {
      getDingTalkSecret: () => ({ value: "client-secret", generation: 1 }),
    },
    acceptInbound: async () => ({ inboxId: "inbox-1", duplicate: true }),
    openApi: fakeOpenApi({
      sendGroup: async () => {
        sampleCalls += 1;
        return "group-query";
      },
      sendDirect: async () => {
        sampleCalls += 1;
        return "direct-query";
      },
      sendFinalizedCard: async (input) => {
        cards.push(input);
        return input.responseId;
      },
    }),
    clientFactory: () => client,
    accessTokenFetcher: async (input) => {
      tokenRequests.push(input);
      return "access-token";
    },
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

  expect(tokenRequests).toEqual([
    { clientId: "client-id", clientSecret: "client-secret" },
  ]);
  expect(sampleCalls).toBe(0);
  expect(cards).toHaveLength(3);
  expect(cards[0]).toMatchObject({
    conversationKind: "group",
    templateId: DINGTALK_BUILTIN_QA_CARD_TEMPLATE_ID,
    presentation: { kind: "text", format: "markdown", text: "**完成**" },
  });
  expect(cards[2]).toMatchObject({
    conversationKind: "direct",
    senderId: "staff-1",
    presentation: { kind: "text", format: "text", text: "单聊完成" },
  });
  expect(JSON.stringify(cards)).not.toContain("client-secret");
});

test("builds the official proactive group request and checks its receipt", async () => {
  const server = fakeTransport({
    "/v1.0/robot/groupMessages/send": { payload: { processQueryKey: "query-key" } },
  });
  const api = new DingTalkOpenApi(server.transport);

  const receipt = await api.sendGroup({
    accessToken: "access-token",
    robotCode: "robot-1",
    conversationId: "cid-group-1",
    message: { format: "markdown", text: "**完成**" },
  });

  expect(receipt).toBe("query-key");
  expect(server.requests).toHaveLength(1);
  const request = server.requests[0]!;
  expect(request.method).toBe("POST");
  expect(request.url).toBe("https://api.dingtalk.com/v1.0/robot/groupMessages/send");
  expect(request.headers["x-acs-dingtalk-access-token"]).toBe("access-token");
  expect(request.body).toEqual({
    msgKey: "sampleMarkdown",
    msgParam: JSON.stringify({ title: "VoxLoom", text: "**完成**" }),
    openConversationId: "cid-group-1",
    robotCode: "robot-1",
  });
});

test("builds official reaction, direct, and streaming card requests", async () => {
  const server = fakeTransport({
    "/v1.0/robot/oToMessages/batchSend": {
      payload: {
        processQueryKey: "direct-query",
        filteredStaffIdList: [],
        flowControlledStaffIdList: [],
        invalidStaffIdList: [],
      },
    },
    "/v1.0/robot/emotion/reply": { payload: { success: true } },
    "/v1.0/robot/emotion/recall": { payload: { success: true } },
    "/v1.0/card/instances": { payload: { success: true } },
    "/v1.0/card/instances/deliver": {
      payload: { success: true, result: [{ success: true }] },
    },
    "/v1.0/card/streaming": { payload: { success: true, result: true } },
  });
  const api = new DingTalkOpenApi(server.transport);

  const reaction = {
    accessToken: "access-token",
    robotCode: "robot-1",
    conversationId: "cid-direct-1",
    messageId: "msg-direct-1",
    emoji: "👀",
  };
  await api.replyEmotion(reaction);
  await api.recallEmotion(reaction);
  const emotionRequests = server.requests.filter((request) =>
    request.url.includes("/emotion/")
  );
  expect(emotionRequests.map((request) => request.url)).toEqual([
    "https://api.dingtalk.com/v1.0/robot/emotion/reply",
    "https://api.dingtalk.com/v1.0/robot/emotion/recall",
  ]);
  expect(emotionRequests.map((request) => request.body)).toEqual([
    {
      emotionName: "👀",
      emotionType: 2,
      openConversationId: "cid-direct-1",
      openMsgId: "msg-direct-1",
      robotCode: "robot-1",
      textEmotion: {
        backgroundId: "im_bg_1",
        emotionId: "2659900",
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
        backgroundId: "im_bg_1",
        emotionId: "2659900",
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
  const directRequest = server.requests.at(-1)!;
  expect(directRequest.body).toEqual({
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
    title: "群回答",
    feedbackEnabled: true,
    generationMeta: "",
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
    title: "单聊回答",
    feedbackEnabled: true,
    generationMeta: "",
  });
  const cardCreates = server.requests.filter(
    (request) => request.url === "https://api.dingtalk.com/v1.0/card/instances",
  );
  expect(cardCreates.map((request) => request.body)).toEqual([
    {
      cardTemplateId: "template-1",
      outTrackId: "stream-group-1",
      callbackType: "STREAM",
      cardData: {
        cardParamMap: {
          content: "第一段",
          title: "群回答",
          feedbackEnabled: "true",
          generationMeta: "",
          flowStatus: "2",
          questionChoices: "[]",
          config: JSON.stringify({ autoLayout: true }),
          sys_full_json_obj: JSON.stringify({ order: ["content"] }),
        },
      },
      imGroupOpenSpaceModel: { supportForward: true },
      imRobotOpenSpaceModel: { supportForward: true },
    },
    {
      cardTemplateId: "template-1",
      outTrackId: "stream-direct-1",
      callbackType: "STREAM",
      cardData: {
        cardParamMap: {
          content: "第一段",
          title: "单聊回答",
          feedbackEnabled: "true",
          generationMeta: "",
          flowStatus: "2",
          questionChoices: "[]",
          config: JSON.stringify({ autoLayout: true }),
          sys_full_json_obj: JSON.stringify({ order: ["content"] }),
        },
      },
      imGroupOpenSpaceModel: { supportForward: true },
      imRobotOpenSpaceModel: { supportForward: true },
    },
  ]);
  const cardDelivers = server.requests.filter(
    (request) => request.url === "https://api.dingtalk.com/v1.0/card/instances/deliver",
  );
  expect(cardDelivers.map((request) => request.body)).toEqual([
    {
      outTrackId: "stream-group-1",
      userIdType: 1,
      openSpaceId: "dtv1.card//IM_GROUP.cid-group-1",
      imGroupOpenDeliverModel: {
        robotCode: "robot-1",
        extension: { dynamicSummary: "true" },
      },
    },
    {
      outTrackId: "stream-direct-1",
      userIdType: 1,
      openSpaceId: "dtv1.card//IM_ROBOT.staff-1",
      imRobotOpenDeliverModel: {
        spaceType: "IM_ROBOT",
        robotCode: "robot-1",
        extension: { dynamicSummary: "true" },
      },
    },
  ]);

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
  const update = server.requests.at(-1)!;
  expect(update.method).toBe("PUT");
  expect(update.url).toBe("https://api.dingtalk.com/v1.0/card/streaming");
  expect(update.body).toEqual({
    content: "第一段第二段",
    guid: "update-7",
    isError: false,
    isFinalize: false,
    isFull: true,
    key: "content",
    outTrackId: "stream-direct-1",
  });
  await api.updateStream({
    accessToken: "access-token",
    streamId: "stream-direct-1",
    operationId: "update-8",
    contentKey: "content",
    content: "第一段第二段",
    full: true,
    final: true,
    error: false,
    generationMeta: "8.3 秒 · 124 字/秒 · 生成于 15:42",
  });
  const finalized = server.requests.at(-1)!;
  expect(finalized.method).toBe("PUT");
  expect(finalized.url).toBe("https://api.dingtalk.com/v1.0/card/instances");
  expect(finalized.body).toEqual({
    outTrackId: "stream-direct-1",
    cardData: {
      cardParamMap: {
        content: "第一段第二段",
        generationMeta: "8.3 秒 · 124 字/秒 · 生成于 15:42",
        title: "任务已结束",
        flowStatus: "3",
        questionChoices: "[]",
        config: JSON.stringify({ autoLayout: true }),
        sys_full_json_obj: JSON.stringify({ order: ["content"] }),
      },
    },
    cardUpdateOptions: { updateCardDataByKey: true },
  });
  await api.updateStream({ accessToken: "access-token", streamId: "stream-direct-1", operationId: "update-error", contentKey: "content", content: "任务失败：personal_tools_unavailable", full: true, final: true, error: true });
  expect((server.requests.at(-1)!.body as any).cardData.cardParamMap.flowStatus).toBe("3");
  for (const request of server.requests) {
    expect(request.headers["x-acs-dingtalk-access-token"]).toBe("access-token");
    expect(request.body).not.toHaveProperty("token");
  }
});

test("classifies an invalid proactive direct recipient as permanent", async () => {
  const server = fakeTransport({
    "/v1.0/robot/oToMessages/batchSend": {
      payload: {
        processQueryKey: "direct-query",
        filteredStaffIdList: [],
        flowControlledStaffIdList: [],
        invalidStaffIdList: ["staff-1"],
      },
    },
  });
  const api = new DingTalkOpenApi(server.transport);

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

test("creates one non-streaming finalized card with a stable provider identity", async () => {
  const server = fakeTransport({
    "/v1.0/card/instances": { payload: { success: true } },
    "/v1.0/card/instances/deliver": {
      payload: { success: true, result: [{ success: true }] },
    },
    "/v1.0/card/streaming": { payload: { success: true, result: true } },
  });
  const api = new DingTalkOpenApi(server.transport);
  const receipt = await api.sendFinalizedCard({
    accessToken: "access-token",
    robotCode: "robot-1",
    conversationId: "cid-group-1",
    conversationKind: "group",
    senderId: "staff-1",
    responseId: "delivery-1",
    templateId: "template-1",
    contentKey: "content",
    presentation: {
      kind: "result_card",
      title: "代码分析完成",
      body: "结论正文",
      responseId: "feedback-1",
      feedback: ["positive", "negative"],
      generationMeta: "8.3 秒 · 124 字/秒 · 生成于 15:42",
    },
  });
  expect(receipt).toBe("delivery-1");
  expect(server.requests[0]?.body).toMatchObject({
    outTrackId: "delivery-1",
    callbackType: "STREAM",
    cardData: { cardParamMap: {
      title: "代码分析完成",
      content: "结论正文",
      feedbackEnabled: "true",
      generationMeta: "8.3 秒 · 124 字/秒 · 生成于 15:42",
      flowStatus: "3",
    } },
  });
  expect(server.requests[2]?.body).toMatchObject({
    outTrackId: "delivery-1",
    key: "content",
    content: "## 代码分析完成\n\n结论正文",
    isFull: true,
    isFinalize: true,
    isError: false,
  });
});

test("group card delivery mentions the asking user only when a display name is known", async () => {
  const server = fakeTransport({
    "/v1.0/card/instances": { payload: { success: true } },
    "/v1.0/card/instances/deliver": {
      payload: { success: true, result: [{ success: true }] },
    },
    "/v1.0/card/streaming": { payload: { success: true, result: true } },
  });
  const api = new DingTalkOpenApi(server.transport);
  const base = {
    accessToken: "access-token",
    robotCode: "robot-1",
    templateId: "template-1",
    contentKey: "content",
    content: "第一段",
    title: "群回答",
    feedbackEnabled: true,
  };
  await api.createStream({ ...base, conversationId: "cid-group-1", conversationKind: "group", senderId: "staff-1", senderDisplayName: "张三", streamId: "stream-at-1" });
  await api.createStream({ ...base, conversationId: "cid-direct-1", conversationKind: "direct", senderId: "staff-1", senderDisplayName: "张三", streamId: "stream-at-2" });
  await api.createStream({ ...base, conversationId: "cid-group-1", conversationKind: "group", senderId: "staff-1", streamId: "stream-at-3" });
  await api.deliverTaskCard!({ accessToken: "access-token", streamId: "stream-at-4", userId: "staff-1", senderDisplayName: "张三", robotCode: "robot-1", groupConversationId: "cid-group-1" });
  await api.sendFinalizedCard({
    accessToken: "access-token",
    robotCode: "robot-1",
    conversationId: "cid-group-1",
    conversationKind: "group",
    senderId: "staff-1",
    senderDisplayName: "张三",
    responseId: "delivery-at-1",
    templateId: "template-1",
    contentKey: "content",
    presentation: { kind: "text", text: "结论", format: "markdown" },
  });
  const delivers = server.requests
    .filter((request) => request.url === "https://api.dingtalk.com/v1.0/card/instances/deliver")
    .map((request) => request.body as Record<string, any>);
  expect(delivers).toHaveLength(5);
  expect(delivers[0]!.imGroupOpenDeliverModel.atUserIds).toEqual({ "staff-1": "张三" });
  expect(delivers[1]!.imRobotOpenDeliverModel).not.toHaveProperty("atUserIds");
  expect(delivers[2]!.imGroupOpenDeliverModel).not.toHaveProperty("atUserIds");
  expect(delivers[3]!.imGroupOpenDeliverModel.atUserIds).toEqual({ "staff-1": "张三" });
  expect(delivers[4]!.imGroupOpenDeliverModel.atUserIds).toEqual({ "staff-1": "张三" });
  const creates = server.requests
    .filter((request) => request.url === "https://api.dingtalk.com/v1.0/card/instances")
    .map((request) => request.body as Record<string, any>);
  expect(creates[0]!.cardAtUserIds).toEqual(["staff-1"]);
  expect(creates[0]!.userIdType).toBe(1);
  expect(creates[1]!).not.toHaveProperty("cardAtUserIds");
  expect(creates[2]!).not.toHaveProperty("cardAtUserIds");
});

test("task and finalized group cards render the in-card @ chip at create only with a name", async () => {
  const server = fakeTransport({
    "/v1.0/card/instances": { payload: { success: true } },
    "/v1.0/card/instances/deliver": { payload: { success: true, result: [{ success: true }] } },
    "/v1.0/card/streaming": { payload: { success: true, result: true } },
  });
  const api = new DingTalkOpenApi(server.transport);
  const taskBase = { accessToken: "access-token", templateId: "template-1", contentKey: "content", content: "> 张三: 问题\n\n<a atId=\"staff-1\">张三</a> 执行中", title: "任务进度", feedbackEnabled: false };
  await api.createTaskCard!({ ...taskBase, streamId: "task-group-1", conversationKind: "group", senderId: "staff-1", senderDisplayName: "张三" });
  await api.createTaskCard!({ ...taskBase, streamId: "task-direct-1", conversationKind: "direct", senderId: "staff-1", senderDisplayName: "张三" });
  await api.createTaskCard!({ ...taskBase, streamId: "task-group-2", conversationKind: "group", senderId: "staff-1" });
  const finalizedBase = { accessToken: "access-token", robotCode: "robot-1", templateId: "template-1", contentKey: "content", presentation: { kind: "text" as const, text: "> 张三: 问题\n\n<a atId=\"staff-1\">张三</a> 结论", format: "markdown" as const } };
  await api.sendFinalizedCard({ ...finalizedBase, conversationId: "cid-group-1", conversationKind: "group", senderId: "staff-1", senderDisplayName: "张三", responseId: "final-group-1" });
  await api.sendFinalizedCard({ ...finalizedBase, conversationId: "cid-direct-1", conversationKind: "direct", senderId: "staff-1", senderDisplayName: "张三", responseId: "final-direct-1" });
  const creates = server.requests
    .filter((request) => request.url === "https://api.dingtalk.com/v1.0/card/instances")
    .map((request) => request.body as Record<string, any>);
  expect(creates[0]!.cardAtUserIds).toEqual(["staff-1"]);
  expect(creates[0]!.userIdType).toBe(1);
  expect(creates[1]!).not.toHaveProperty("cardAtUserIds");
  expect(creates[2]!).not.toHaveProperty("cardAtUserIds");
  expect(creates[3]!.cardAtUserIds).toEqual(["staff-1"]);
  expect(creates[3]!.userIdType).toBe(1);
  expect(creates[4]!).not.toHaveProperty("cardAtUserIds");
});

test("group card delivery mounts the topic thread only when a replied msg id is present", async () => {
  const server = fakeTransport({
    "/v1.0/card/instances": { payload: { success: true } },
    "/v1.0/card/instances/deliver": {
      payload: { success: true, result: [{ success: true }] },
    },
    "/v1.0/card/streaming": { payload: { success: true, result: true } },
  });
  const api = new DingTalkOpenApi(server.transport);
  const base = {
    accessToken: "access-token",
    robotCode: "robot-1",
    templateId: "template-1",
    contentKey: "content",
    content: "第一段",
    title: "群回答",
    feedbackEnabled: true,
  };
  await api.createStream({ ...base, conversationId: "cid-group-1", conversationKind: "group", senderId: "staff-1", senderDisplayName: "张三", openRepliedMsgId: "topic-1", streamId: "stream-topic-1" });
  await api.createStream({ ...base, conversationId: "cid-group-1", conversationKind: "group", senderId: "staff-1", senderDisplayName: "张三", streamId: "stream-topic-2" });
  await api.createStream({ ...base, conversationId: "cid-direct-1", conversationKind: "direct", senderId: "staff-1", openRepliedMsgId: "topic-1", streamId: "stream-topic-3" });
  const delivers = server.requests
    .filter((request) => request.url === "https://api.dingtalk.com/v1.0/card/instances/deliver")
    .map((request) => request.body as Record<string, any>);
  expect(delivers).toHaveLength(3);
  expect(delivers[0]!.imGroupOpenDeliverModel.openRepliedMsgId).toBe("topic-1");
  expect(delivers[1]!.imGroupOpenDeliverModel).not.toHaveProperty("openRepliedMsgId");
  expect(delivers[2]!.imRobotOpenDeliverModel).not.toHaveProperty("openRepliedMsgId");
});

test("task card and finalized card mount the topic thread only when a replied msg id is present", async () => {
  const server = fakeTransport({
    "/v1.0/card/instances": { payload: { success: true } },
    "/v1.0/card/instances/deliver": {
      payload: { success: true, result: [{ success: true }] },
    },
    "/v1.0/card/streaming": { payload: { success: true, result: true } },
  });
  const api = new DingTalkOpenApi(server.transport);
  const task = { accessToken: "access-token", userId: "staff-1", senderDisplayName: "张三", robotCode: "robot-1" };
  await api.deliverTaskCard!({ ...task, streamId: "task-topic-1", groupConversationId: "cid-group-1", openRepliedMsgId: "topic-1" });
  await api.deliverTaskCard!({ ...task, streamId: "task-topic-2", groupConversationId: "cid-group-1" });
  await api.deliverTaskCard!({ ...task, streamId: "task-topic-3", openRepliedMsgId: "topic-1" });
  const finalized = {
    accessToken: "access-token",
    robotCode: "robot-1",
    senderId: "staff-1",
    senderDisplayName: "张三",
    templateId: "template-1",
    contentKey: "content",
    presentation: { kind: "text", text: "结论", format: "markdown" } as const,
  };
  await api.sendFinalizedCard({ ...finalized, conversationId: "cid-group-1", conversationKind: "group", responseId: "fin-topic-1", openRepliedMsgId: "topic-1" });
  await api.sendFinalizedCard({ ...finalized, conversationId: "cid-group-1", conversationKind: "group", responseId: "fin-topic-2" });
  await api.sendFinalizedCard({ ...finalized, conversationId: "cid-direct-1", conversationKind: "direct", responseId: "fin-topic-3", openRepliedMsgId: "topic-1" });
  const delivers = server.requests
    .filter((request) => request.url === "https://api.dingtalk.com/v1.0/card/instances/deliver")
    .map((request) => request.body as Record<string, any>);
  expect(delivers).toHaveLength(6);
  expect(delivers[0]!.imGroupOpenDeliverModel.openRepliedMsgId).toBe("topic-1");
  expect(delivers[1]!.imGroupOpenDeliverModel).not.toHaveProperty("openRepliedMsgId");
  expect(delivers[2]!.imRobotOpenDeliverModel).not.toHaveProperty("openRepliedMsgId");
  expect(delivers[3]!.imGroupOpenDeliverModel.openRepliedMsgId).toBe("topic-1");
  expect(delivers[4]!.imGroupOpenDeliverModel).not.toHaveProperty("openRepliedMsgId");
  expect(delivers[5]!.imRobotOpenDeliverModel).not.toHaveProperty("openRepliedMsgId");
});

test("preserves permanent card-send classification without sampleText fallback", async () => {
  const client = new FakeStreamClient();
  let sampleCalls = 0;
  const adapter = new DingTalkAdapter({
    credentials: {
      getDingTalkSecret: () => ({ value: "client-secret", generation: 1 }),
    },
    acceptInbound: async () => ({ inboxId: "inbox", duplicate: false }),
    openApi: fakeOpenApi({
      sendDirect: async () => {
        sampleCalls += 1;
        return "unexpected-direct";
      },
      sendGroup: async () => {
        sampleCalls += 1;
        return "unexpected-group";
      },
      sendFinalizedCard: async () => {
        throw new DingTalkDeliveryError("permanent", "card template rejected");
      },
    }),
    clientFactory: () => client,
    accessTokenFetcher: defaultTokenFetcher,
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
  expect(sampleCalls).toBe(0);
});

test("the card path maps chatbotId.notAllow.sendOTO to dingtalk_oto_not_allowed and carries the HTTP status and provider code", async () => {
  const client = new FakeStreamClient();
  const adapter = new DingTalkAdapter({
    credentials: { getDingTalkSecret: () => ({ value: "client-secret", generation: 1 }) },
    acceptInbound: async () => ({ inboxId: "inbox", duplicate: false }),
    openApi: fakeOpenApi({
      sendFinalizedCard: async () => {
        throw new DingTalkDeliveryError("permanent", "card rejected", { httpStatus: 400, providerCode: "chatbotId.notAllow.sendOTO" });
      },
    }),
    clientFactory: () => client,
    accessTokenFetcher: defaultTokenFetcher,
  });
  await adapter.connect(connection);
  let failure: unknown;
  try {
    await adapter.send({ connectionId: "c1", conversationId: "cid-direct-1", conversationKind: "direct", senderId: "staff-1", inboundTransportEventId: "msg-direct-1" }, { format: "text", text: "完成" });
  } catch (error) { failure = error; }
  expect(failure).toBeInstanceOf(ChannelSendError);
  expect(failure).toMatchObject({ classification: "permanent", diagnosticCode: "dingtalk_oto_not_allowed", httpStatus: 400, providerCode: "chatbotId.notAllow.sendOTO" });
});

test("a finalized card rejected with the OTO code is permanent and exposes status and code; other card failures stay transient", async () => {
  const respond = (status: number, payload: unknown) => new Response(JSON.stringify(payload), { status });
  const input = { accessToken: "t", robotCode: "r", conversationId: "c", conversationKind: "direct" as const, senderId: "s", responseId: "x", templateId: "tpl", contentKey: "content", presentation: { kind: "text" as const, format: "text" as const, text: "hi" } };
  const oto = await new DingTalkOpenApi(async () => respond(400, { code: "chatbotId.notAllow.sendOTO", message: "not allowed" })).sendFinalizedCard(input).catch(e => e);
  expect(oto).toMatchObject({ classification: "permanent", httpStatus: 400, providerCode: "chatbotId.notAllow.sendOTO" });
  const busy = await new DingTalkOpenApi(async () => respond(503, { code: "ServiceUnavailable" })).sendFinalizedCard(input).catch(e => e);
  expect(busy).toMatchObject({ classification: "transient", httpStatus: 503, providerCode: "ServiceUnavailable" });
});

test("a DingTalk send marks its failure as an unknown outcome only when the request left the process without a definite answer", async () => {
  const respond = (status: number, payload: unknown) => new Response(JSON.stringify(payload), { status });
  const card = { accessToken: "t", robotCode: "r", conversationId: "c", conversationKind: "direct" as const, senderId: "s", responseId: "x", templateId: "tpl", contentKey: "content", presentation: { kind: "text" as const, format: "text" as const, text: "hi" } };
  const send = { accessToken: "t", robotCode: "r", conversationId: "c", senderId: "s", message: { format: "text" as const, text: "hi" } };
  // Unknown: a transport failure or timeout after dispatch, a 5xx, a 200 that cannot be read or carries no receipt.
  const reset = await new DingTalkOpenApi(async () => { throw new Error("ECONNRESET"); }).sendGroup(send).catch(e => e);
  expect(reset).toMatchObject({ outcomeUnknown: true });
  const timeout = await new DingTalkOpenApi(async () => { throw new DOMException("The operation timed out", "TimeoutError"); }).sendDirect(send).catch(e => e);
  expect(timeout).toMatchObject({ outcomeUnknown: true });
  const gateway = await new DingTalkOpenApi(async () => respond(504, { code: "GatewayTimeout" })).sendFinalizedCard(card).catch(e => e);
  expect(gateway).toMatchObject({ classification: "transient", httpStatus: 504, outcomeUnknown: true });
  const group5xx = await new DingTalkOpenApi(async () => respond(502, {})).sendGroup(send).catch(e => e);
  expect(group5xx).toMatchObject({ httpStatus: 502, outcomeUnknown: true });
  const noReceipt = await new DingTalkOpenApi(async () => respond(200, {})).sendDirect(send).catch(e => e);
  expect(noReceipt).toMatchObject({ outcomeUnknown: true });
  const unreadable = await new DingTalkOpenApi(async () => new Response("<html>", { status: 200 })).sendGroup(send).catch(e => e);
  expect(unreadable).toMatchObject({ outcomeUnknown: true });
  // Definite: provably not sent, rate limited, rejected, or a permanent recipient failure.
  const notSent = await new DingTalkOpenApi(async () => { throw new DingTalkNotSentError("aborted while resolving"); }).sendGroup(send).catch(e => e);
  expect(notSent.outcomeUnknown).toBeUndefined();
  const limited = await new DingTalkOpenApi(async () => respond(429, { code: "Throttling" })).sendFinalizedCard(card).catch(e => e);
  expect(limited).toMatchObject({ httpStatus: 429, outcomeUnknown: false });
  const oto = await new DingTalkOpenApi(async () => respond(400, { code: "chatbotId.notAllow.sendOTO" })).sendFinalizedCard(card).catch(e => e);
  expect(oto).toMatchObject({ classification: "permanent", outcomeUnknown: false });
  const refused = await new DingTalkOpenApi(async () => respond(200, { processQueryKey: "q", invalidStaffIdList: ["s"] })).sendDirect(send).catch(e => e);
  expect(refused).toMatchObject({ classification: "permanent", outcomeUnknown: false });
});

test("the adapter carries the unknown-outcome mark onto the ChannelSendError and never onto a permanent one", async () => {
  const run = async (error: unknown) => {
    const adapter = new DingTalkAdapter({
      credentials: { getDingTalkSecret: () => ({ value: "client-secret", generation: 1 }) },
      acceptInbound: async () => ({ inboxId: "inbox", duplicate: false }),
      openApi: fakeOpenApi({ sendFinalizedCard: async () => { throw error; } }),
      clientFactory: () => new FakeStreamClient(),
      accessTokenFetcher: defaultTokenFetcher,
    });
    await adapter.connect(connection);
    return adapter.send({ connectionId: "c1", conversationId: "cid-direct-1", conversationKind: "direct", senderId: "staff-1", inboundTransportEventId: "msg-direct-1" }, { format: "text", text: "完成" }).catch(e => e);
  };
  expect(await run(markOutcomeUnknown(new Error("socket hang up")))).toMatchObject({ classification: "transient", outcomeUnknown: true });
  expect(await run(new DingTalkDeliveryError("transient", "503", { httpStatus: 503, outcomeUnknown: true }))).toMatchObject({ outcomeUnknown: true, httpStatus: 503 });
  expect(await run(new Error("plain failure"))).toMatchObject({ classification: "transient", outcomeUnknown: false });
  expect(await run(new DingTalkDeliveryError("permanent", "no", { outcomeUnknown: true }))).toMatchObject({ classification: "permanent", outcomeUnknown: false });
});

test("fails closed when DingTalk returns no card delivery result", async () => {
  const api = new DingTalkOpenApi(fakeTransport({
    "/v1.0/card/instances": { payload: { success: true } },
    "/v1.0/card/instances/deliver": {
      payload: { success: true, result: [] },
    },
  }).transport);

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
      title: "单聊回答",
      feedbackEnabled: true,
    }),
  ).rejects.toThrow("streaming card delivery failed");
});

test("advertises lifecycle capabilities and shares one access token", async () => {
  const client = new FakeStreamClient();
  const operations: string[] = [];
  let tokenRequests = 0;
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
    accessTokenFetcher: async () => {
      tokenRequests += 1;
      return "access-token";
    },
    finalizedCardsEnabled: true,
  });
  await adapter.connect({
    ...connection,
    streamingCardTemplateId: "template-1",
    codingCardTemplateId: "coding-template-1",
  });
  expect(adapter.capabilities("c1")).toEqual({
    reaction: true,
    streamingMessage: true,
    directSend: true,
    nativeReply: false,
    finalizedResultCard: true,
    feedbackActions: true,
    templateRevision: "coding-template-1",
    templateDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
  });

  const target = {
    connectionId: "c1",
    conversationId: "cid-direct-1",
    conversationKind: "direct" as const,
    senderId: "staff-1",
    inboundTransportEventId: "msg-direct-1",
  };
  await adapter.react(target);
  await adapter.removeReaction(target);
  await adapter.startStream({
    target,
    streamId: "stream-1",
    templateId: "template-1",
    contentKey: "content",
    content: "第一段",
    title: "单聊回答",
    feedbackEnabled: true,
  });
  await adapter.startStream({
    target,
    streamId: "coding-stream-1",
    templateId: "coding-template-1",
    contentKey: "content",
    content: "正在分析代码",
    title: "代码审查",
    feedbackEnabled: true,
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

  expect(operations).toEqual([
    "react",
    "remove",
    "start:direct",
    "start:direct",
    "update",
  ]);
  expect(tokenRequests).toBe(1);
});

test("sends finalized results without opening or updating a stream", async () => {
  const client = new FakeStreamClient();
  const finalized: unknown[] = [];
  let streamCalls = 0;
  const adapter = new DingTalkAdapter({
    credentials: {
      getDingTalkSecret: () => ({ value: "client-secret", generation: 1 }),
    },
    acceptInbound: async () => ({ inboxId: "inbox", duplicate: false }),
    openApi: fakeOpenApi({
      sendFinalizedCard: async (input) => {
        finalized.push(input);
        return input.responseId;
      },
      createStream: async () => { streamCalls += 1; },
      updateStream: async () => { streamCalls += 1; },
    }),
    clientFactory: () => client,
    accessTokenFetcher: defaultTokenFetcher,
    finalizedCardsEnabled: true,
  });
  await adapter.connect({
    ...connection,
    streamingCardTemplateId: "template-1",
    codingCardTemplateId: "coding-template-1",
  });
  const receipt = await adapter.sendFinalized({
    target: {
      connectionId: "c1",
      conversationId: "cid-group-1",
      conversationKind: "group",
      senderId: "staff-1",
      inboundTransportEventId: "source-message-1",
      openRepliedMsgId: "topic-1",
    },
    idempotencyKey: "delivery-1",
    replyToMessageId: "source-message-1",
    presentation: {
      kind: "result_card",
      title: "代码分析完成",
      body: "结论正文",
      responseId: "feedback-1",
      feedback: ["positive", "negative"],
    },
  });
  expect(receipt).toEqual({ providerMessageId: "delivery-1", mode: "proactive" });
  expect(finalized).toHaveLength(1);
  expect(finalized[0]).toMatchObject({ templateId: "coding-template-1", openRepliedMsgId: "topic-1" });
  expect(streamCalls).toBe(0);
});

test("sends plain finalized notifications as cards when a template is configured", async () => {
  const client = new FakeStreamClient();
  const cards: unknown[] = [];
  let sampleCalls = 0;
  const adapter = new DingTalkAdapter({
    credentials: {
      getDingTalkSecret: () => ({ value: "client-secret", generation: 1 }),
    },
    acceptInbound: async () => ({ inboxId: "inbox", duplicate: false }),
    openApi: fakeOpenApi({
      sendDirect: async () => {
        sampleCalls += 1;
        return "unexpected-direct";
      },
      sendFinalizedCard: async (input) => {
        cards.push(input);
        return input.responseId;
      },
    }),
    clientFactory: () => client,
    accessTokenFetcher: defaultTokenFetcher,
  });
  await adapter.connect({ ...connection, streamingCardTemplateId: "template-1" });

  const receipt = await adapter.sendFinalized({
    target: {
      connectionId: "c1",
      conversationId: "cid-direct-1",
      conversationKind: "direct",
      senderId: "staff-1",
      inboundTransportEventId: "source-message-1",
    },
    idempotencyKey: "delivery-notification-1",
    replyToMessageId: "source-message-1",
    presentation: {
      kind: "text",
      format: "markdown",
      text: "收到，任务已经进入后台。",
    },
  });

  expect(receipt).toEqual({
    providerMessageId: "delivery-notification-1",
    mode: "proactive",
  });
  expect(sampleCalls).toBe(0);
  expect(cards).toEqual([
    expect.objectContaining({
      templateId: "template-1",
      senderId: "staff-1",
      responseId: "delivery-notification-1",
      presentation: {
        kind: "text",
        format: "markdown",
        text: "收到，任务已经进入后台。",
      },
    }),
  ]);
});

test("unconfigured connections fall back to the built-in card templates", async () => {
  const client = new FakeStreamClient();
  const streams: string[] = [];
  const cards: Array<{ templateId: string }> = [];
  const adapter = new DingTalkAdapter({
    credentials: {
      getDingTalkSecret: () => ({ value: "client-secret", generation: 1 }),
    },
    acceptInbound: async () => ({ inboxId: "inbox", duplicate: false }),
    openApi: fakeOpenApi({
      createStream: async (input) => {
        streams.push(input.templateId);
      },
      sendFinalizedCard: async (input) => {
        cards.push(input);
        return "card-1";
      },
    }),
    clientFactory: () => client,
    accessTokenFetcher: defaultTokenFetcher,
    finalizedCardsEnabled: true,
  });
  await adapter.connect(connection);

  expect(adapter.capabilities("c1")).toMatchObject({
    finalizedResultCard: true,
    feedbackActions: true,
    templateRevision: DINGTALK_BUILTIN_CODING_CARD_TEMPLATE_ID,
  });

  const target = {
    connectionId: "c1",
    conversationId: "cid-direct-1",
    conversationKind: "direct" as const,
    senderId: "staff-1",
    inboundTransportEventId: "msg-direct-1",
  };
  await adapter.startStream({
    target,
    streamId: "stream-builtin",
    templateId: DINGTALK_BUILTIN_QA_CARD_TEMPLATE_ID,
    contentKey: "content",
    content: "第一段",
    title: "单聊回答",
    feedbackEnabled: true,
  });
  expect(streams).toEqual([DINGTALK_BUILTIN_QA_CARD_TEMPLATE_ID]);

  await adapter.sendFinalized({
    target,
    idempotencyKey: "final-builtin",
    replyToMessageId: "msg-direct-1",
    presentation: {
      kind: "result_card",
      title: "完成",
      body: "已完成",
      responseId: "final-builtin",
      feedback: ["positive", "negative"],
    },
  });
  expect(cards).toEqual([
    expect.objectContaining({
      templateId: DINGTALK_BUILTIN_CODING_CARD_TEMPLATE_ID,
    }),
  ]);
});

test("uses the verified finalized card for plain task acknowledgements", async () => {
  const client = new FakeStreamClient();
  const cards: unknown[] = [];
  let directCalls = 0;
  const adapter = new DingTalkAdapter({
    credentials: {
      getDingTalkSecret: () => ({ value: "client-secret", generation: 1 }),
    },
    acceptInbound: async () => ({ inboxId: "inbox", duplicate: false }),
    openApi: fakeOpenApi({
      sendDirect: async () => {
        directCalls += 1;
        return "unexpected-direct";
      },
      sendFinalizedCard: async (input) => {
        cards.push(input);
        return input.responseId;
      },
    }),
    clientFactory: () => client,
    accessTokenFetcher: defaultTokenFetcher,
    finalizedCardsEnabled: true,
  });
  await adapter.connect({ ...connection, streamingCardTemplateId: "template-1" });

  const receipt = await adapter.sendFinalized({
    target: {
      connectionId: "c1",
      conversationId: "cid-direct-1",
      conversationKind: "direct",
      senderId: "staff-1",
      inboundTransportEventId: "source-message-1",
    },
    idempotencyKey: "delivery-ack-1",
    replyToMessageId: "source-message-1",
    presentation: {
      kind: "text",
      format: "markdown",
      text: "收到，任务已经进入后台。",
    },
  });

  expect(receipt).toEqual({
    providerMessageId: "delivery-ack-1",
    mode: "proactive",
  });
  expect(directCalls).toBe(0);
  expect(cards).toEqual([expect.objectContaining({
    responseId: "delivery-ack-1",
    presentation: expect.objectContaining({
      kind: "text",
      text: "收到，任务已经进入后台。",
    }),
  })]);
});

test("keeps finalized-result capability off until verified and still delivers the card", async () => {
  const client = new FakeStreamClient();
  const cards: unknown[] = [];
  let sampleCalls = 0;
  const adapter = new DingTalkAdapter({
    credentials: {
      getDingTalkSecret: () => ({ value: "client-secret", generation: 1 }),
    },
    acceptInbound: async () => ({ inboxId: "inbox", duplicate: false }),
    openApi: fakeOpenApi({
      sendDirect: async () => {
        sampleCalls += 1;
        return "unexpected-direct";
      },
      sendFinalizedCard: async (input) => {
        cards.push(input);
        return input.responseId;
      },
    }),
    clientFactory: () => client,
    accessTokenFetcher: defaultTokenFetcher,
  });
  await adapter.connect({ ...connection, streamingCardTemplateId: "template-1" });

  expect(adapter.capabilities("c1")).toMatchObject({
    finalizedResultCard: false,
    feedbackActions: false,
  });
  const receipt = await adapter.sendFinalized({
    target: {
      connectionId: "c1",
      conversationId: "cid-direct-1",
      conversationKind: "direct",
      senderId: "staff-1",
      inboundTransportEventId: "source-message-1",
    },
    idempotencyKey: "delivery-result-1",
    replyToMessageId: "source-message-1",
    presentation: {
      kind: "result_card",
      title: "代码分析完成",
      body: "结论正文",
      responseId: "feedback-1",
      feedback: ["positive", "negative"],
    },
  });

  expect(receipt.providerMessageId).toBe("delivery-result-1");
  expect(sampleCalls).toBe(0);
  expect(cards).toEqual([
    expect.objectContaining({
      templateId: "template-1",
      presentation: expect.objectContaining({
        kind: "result_card",
        title: "代码分析完成",
        body: "结论正文",
      }),
    }),
  ]);
});

test("delivers finalized text as a card without trying sampleText", async () => {
  const client = new FakeStreamClient();
  const cards: unknown[] = [];
  let sampleCalls = 0;
  const adapter = new DingTalkAdapter({
    credentials: {
      getDingTalkSecret: () => ({ value: "client-secret", generation: 1 }),
    },
    acceptInbound: async () => ({ inboxId: "inbox", duplicate: false }),
    openApi: fakeOpenApi({
      sendDirect: async () => {
        sampleCalls += 1;
        throw new DingTalkDeliveryError("permanent", "robot direct send disabled");
      },
      sendFinalizedCard: async (input) => {
        cards.push(input);
        return input.responseId;
      },
    }),
    clientFactory: () => client,
    accessTokenFetcher: defaultTokenFetcher,
  });
  await adapter.connect({ ...connection, streamingCardTemplateId: "template-1" });

  const receipt = await adapter.sendFinalized({
    target: {
      connectionId: "c1",
      conversationId: "cid-direct-1",
      conversationKind: "direct",
      senderId: "staff-1",
      inboundTransportEventId: "source-message-1",
    },
    idempotencyKey: "delivery-fallback-1",
    replyToMessageId: "source-message-1",
    presentation: {
      kind: "text",
      format: "markdown",
      text: "收到，任务已经进入后台。",
    },
  });

  expect(receipt.providerMessageId).toBe("delivery-fallback-1");
  expect(sampleCalls).toBe(0);
  expect(cards).toEqual([
    expect.objectContaining({
      responseId: "delivery-fallback-1",
      presentation: expect.objectContaining({
        kind: "text",
        text: "收到，任务已经进入后台。",
      }),
    }),
  ]);
});

test("plain send uses a card for configured and built-in templates and does not fall back to batchSend", async () => {
  const client = new FakeStreamClient();
  const cards: unknown[] = [];
  let sampleCalls = 0;
  const adapter = new DingTalkAdapter({
    credentials: {
      getDingTalkSecret: () => ({ value: "client-secret", generation: 1 }),
    },
    acceptInbound: async () => ({ inboxId: "inbox", duplicate: false }),
    openApi: fakeOpenApi({
      sendDirect: async () => {
        sampleCalls += 1;
        throw new DingTalkDeliveryError("permanent", "chatbotId.notAllow.sendOTO");
      },
      sendGroup: async () => {
        sampleCalls += 1;
        return "unexpected-group";
      },
      sendFinalizedCard: async (input) => {
        cards.push(input);
        if (input.presentation.kind === "text" && input.presentation.text === "card-failed") {
          throw new DingTalkDeliveryError("transient", "DingTalk finalized card delivery failed");
        }
        return input.responseId;
      },
    }),
    clientFactory: () => client,
    accessTokenFetcher: defaultTokenFetcher,
  });
  const target = {
    connectionId: "c1",
    conversationId: "cid-direct-1",
    conversationKind: "direct" as const,
    senderId: "staff-1",
    inboundTransportEventId: "msg-direct-1",
  };
  await adapter.connect({
    ...connection,
    streamingCardTemplateId: "template-1",
    codingCardTemplateId: "coding-template-1",
  });

  const first = await adapter.send(target, { format: "text", text: "收到" });
  const retry = await adapter.send(target, { format: "text", text: "收到" });
  expect(first.providerMessageId).toBe(retry.providerMessageId);
  expect(first.providerMessageId.startsWith("plain:")).toBe(true);
  expect(cards[0]).toMatchObject({
    templateId: "template-1",
    conversationKind: "direct",
    presentation: { kind: "text", format: "text", text: "收到" },
  });

  await adapter.disconnect("c1");
  cards.length = 0;
  await adapter.connect(connection);
  const builtin = await adapter.send(
    { ...target, conversationKind: "group", conversationId: "cid-group-1" },
    { format: "markdown", text: "群回复" },
  );
  expect(builtin.mode).toBe("proactive");
  expect(cards[0]).toMatchObject({
    templateId: DINGTALK_BUILTIN_QA_CARD_TEMPLATE_ID,
    conversationKind: "group",
    presentation: { kind: "text", format: "markdown", text: "群回复" },
  });

  let failure: unknown;
  try {
    await adapter.send(target, { format: "text", text: "card-failed" });
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(ChannelSendError);
  expect(failure).toMatchObject({ classification: "transient" });
  expect(sampleCalls).toBe(0);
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
    accessTokenFetcher: defaultTokenFetcher,
  });
  await adapter.connect({
    ...connection,
    reactionEmoji: null,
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
    accessTokenFetcher: defaultTokenFetcher,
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
    accessTokenFetcher: defaultTokenFetcher,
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
    accessTokenFetcher: defaultTokenFetcher,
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
  const adapter = new DingTalkAdapter({
    credentials: {
      getDingTalkSecret: () => ({ value: "client-secret", generation: 1 }),
    },
    acceptInbound: async () => ({ inboxId: "inbox", duplicate: false }),
    openApi: fakeOpenApi({ sendGroup: async () => "unused" }),
    clientFactory: () => client,
    accessTokenFetcher: async () => {
      throw new Error("token request exposed client-secret");
    },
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
    accessTokenFetcher: defaultTokenFetcher,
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

test("fetchDingTalkMessageFile validates status, size, and image magic bytes", async () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  const stub =
    (body: Uint8Array, init: { status?: number; contentType?: string } = {}) =>
    (async () =>
      new Response(body, {
        status: init.status ?? 200,
        headers:
          init.contentType === undefined ? {} : { "content-type": init.contentType },
      })) as unknown as typeof fetch;

  const image = await fetchDingTalkMessageFile("https://dl.example/png", {
    fetch: stub(png),
  });
  expect(image.mime).toBe("image/png");
  expect(Array.from(image.bytes)).toEqual(Array.from(png));

  const jpeg = await fetchDingTalkMessageFile("https://dl.example/jpeg", {
    fetch: stub(new Uint8Array([0xff, 0xd8, 0xff, 0x01])),
  });
  expect(jpeg.mime).toBe("image/jpeg");

  const byHeader = await fetchDingTalkMessageFile("https://dl.example/gif", {
    fetch: stub(new Uint8Array([1, 2, 3]), { contentType: "image/gif; charset=binary" }),
  });
  expect(byHeader.mime).toBe("image/gif");

  await expect(
    fetchDingTalkMessageFile("https://dl.example/bad", {
      fetch: stub(new Uint8Array([1, 2, 3])),
    }),
  ).rejects.toMatchObject({ stage: "download_bytes", reason: "unsupported_format" });
  await expect(
    fetchDingTalkMessageFile("https://dl.example/empty", { fetch: stub(new Uint8Array([])) }),
  ).rejects.toMatchObject({ stage: "download_bytes", reason: "empty" });
  await expect(
    fetchDingTalkMessageFile("https://dl.example/404", { fetch: stub(png, { status: 404 }) }),
  ).rejects.toMatchObject({ stage: "download_bytes", reason: "http_error", status: 404 });
});

test("fetchInboundMedia uses the real OpenAPI client to exchange and fetch the signed URL", async () => {
  const client = new FakeStreamClient();
  let receivedImage: { connectionId: string; downloadCode: string } | undefined;
  const server = fakeTransport({
    "/v1.0/robot/messageFiles/download": {
      payload: { downloadUrl: "https://dl.example/signed" },
    },
  });
  const fetched: string[] = [];
  const adapter = new DingTalkAdapter({
    credentials: {
      getDingTalkSecret: () => ({ value: "client-secret", generation: 1 }),
    },
    acceptInbound: async (event) => {
      receivedImage = { connectionId: event.connectionId, downloadCode: event.attachments![0]!.downloadCode };
      return { inboxId: "inbox-1", duplicate: false };
    },
    openApi: new DingTalkOpenApi(server.transport),
    clientFactory: () => client,
    accessTokenFetcher: defaultTokenFetcher,
    messageFileFetcher: async (url) => {
      fetched.push(url);
      return { mime: "image/png", bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) };
    },
    now: () => 1_787_155_201_000,
  });
  await adapter.connect(connection);
  await client.callback?.({
    headers: { messageId: "image-frame" },
    data: JSON.stringify({ ...rich, content: { richText: [
      { type: "picture", downloadCode: "code-1", pictureDownloadCode: "wrong-legacy-code" },
    ] } }),
  });
  expect(receivedImage).toBeDefined();
  const media = await adapter.fetchInboundMedia({ ...receivedImage!, kind: "image" });

  expect(server.requests).toEqual([{
    url: "https://api.dingtalk.com/v1.0/robot/messageFiles/download",
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-acs-dingtalk-access-token": "access-token",
    },
    body: { robotCode: "robot-1", downloadCode: "code-1" },
  }]);
  expect(fetched).toEqual(["https://dl.example/signed"]);
  expect(media).toEqual({
    mime: "image/png",
    bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
  });
});

test("picture messages prefer the documented downloadCode when both credentials differ", () => {
  const result = normalizeDingTalkCallback("c1", JSON.stringify({
    ...mentioned, msgtype: "picture",
    content: { downloadCode: "canonical-code", pictureDownloadCode: "legacy-code" },
  }), 1, { robotCode: "robot-1", clientId: "client-1" });
  expect(result.event.attachments?.[0]?.downloadCode).toBe("canonical-code");
  expect(result.mediaDiagnostic?.images[0]).toMatchObject({
    selectedField: "downloadCode", bothFieldsPresent: true, fieldsEqual: false,
  });
});

test("legacy image credentials remain a fallback when downloadCode is absent or blank", () => {
  for (const downloadCode of [undefined, null, "", "  ", 42]) {
    const result = normalizeDingTalkCallback("c1", JSON.stringify({
      ...mentioned, msgtype: "picture", content: { downloadCode, pictureDownloadCode: "legacy-code" },
    }), 1, { robotCode: "robot-1", clientId: "client-1" });
    expect(result.event.attachments?.[0]?.downloadCode).toBe("legacy-code");
    expect(result.mediaDiagnostic?.images[0]?.selectedField).toBe("pictureDownloadCode");
  }
});

test("fetchInboundMedia fails when the OpenAPI port lacks downloads", async () => {
  const client = new FakeStreamClient();
  const adapter = new DingTalkAdapter({
    credentials: {
      getDingTalkSecret: () => ({ value: "client-secret", generation: 1 }),
    },
    acceptInbound: async () => ({ inboxId: "inbox-1", duplicate: false }),
    openApi: fakeOpenApi(),
    clientFactory: () => client,
    accessTokenFetcher: defaultTokenFetcher,
    now: () => 1_787_155_201_000,
  });
  await adapter.connect(connection);

  await expect(
    adapter.fetchInboundMedia({ connectionId: "c1", downloadCode: "code-1", kind: "image" }),
  ).rejects.toMatchObject({ stage: "adapter", reason: "unavailable" });
});

test("media normalization exposes only bounded safe selection and identity diagnostics", () => {
  const code = " private-download-code ";
  const result = normalizeDingTalkCallback("c1", JSON.stringify({
    ...rich,
    robotCode: " robot-1 ",
    senderNick: "private-nickname",
    content: { richText: [
      { text: "private-body" },
      { type: "picture", pictureDownloadCode: "different-private-code", downloadCode: code },
      { type: "private-type", downloadCode: "other-private-code" },
      { type: "text", pictureDownloadCode: "same-private-code", downloadCode: "same-private-code" },
      ...Array.from({ length: 10 }, () => ({ type: "picture", downloadCode: "x".repeat(2050) })),
    ] },
  }), 1, { robotCode: "robot-1", clientId: " client-id " });

  expect(result.event.attachments).toHaveLength(8);
  expect(result.mediaDiagnostic).toEqual({
    sourceKind: "richText",
    callbackRobotCodePresent: true,
    callbackRobotCodeEqualsConfigured: true,
    callbackRobotCodeEqualsClient: false,
    images: [
      { selectedField: "downloadCode", itemType: "picture", bothFieldsPresent: true, fieldsEqual: false, rawCodeLength: code.length, normalizedCodeLength: code.trim().length, codeUnchanged: false },
      { selectedField: "downloadCode", itemType: "unknown", bothFieldsPresent: false, fieldsEqual: false, rawCodeLength: 18, normalizedCodeLength: 18, codeUnchanged: true },
      { selectedField: "downloadCode", itemType: "text", bothFieldsPresent: true, fieldsEqual: true, rawCodeLength: 17, normalizedCodeLength: 17, codeUnchanged: true },
      ...Array.from({ length: 5 }, () => ({ selectedField: "downloadCode", itemType: "picture", bothFieldsPresent: false, fieldsEqual: false, rawCodeLength: 2050, normalizedCodeLength: 2048, codeUnchanged: false } as const)),
    ],
  });
  expect(JSON.stringify(result.mediaDiagnostic)).not.toContain("private");
  expect(result.event).not.toHaveProperty("mediaDiagnostic");
  expect(normalizeDingTalkCallback("c1", JSON.stringify(rich), 1)).not.toHaveProperty("mediaDiagnostic");
});

test("picture diagnostics compare trimmed identities and report missing callback identity", () => {
  const callback = { ...mentioned, msgtype: " picture ", content: { downloadCode: "picture-code" } };
  const identity = { robotCode: " configured-robot ", clientId: " callback-robot " };
  expect(normalizeDingTalkCallback("c1", JSON.stringify({ ...callback, robotCode: " callback-robot " }), 1, identity).mediaDiagnostic).toMatchObject({
    sourceKind: "picture", callbackRobotCodePresent: true,
    callbackRobotCodeEqualsConfigured: false, callbackRobotCodeEqualsClient: true,
    images: [{ selectedField: "downloadCode", itemType: "unknown", rawCodeLength: 12, normalizedCodeLength: 12, codeUnchanged: true }],
  });
  const { robotCode: _robotCode, ...withoutRobotCode } = callback;
  expect(normalizeDingTalkCallback("c1", JSON.stringify(withoutRobotCode), 1, identity).mediaDiagnostic).toMatchObject({
    callbackRobotCodePresent: false, callbackRobotCodeEqualsConfigured: false, callbackRobotCodeEqualsClient: false,
  });
  expect(normalizeDingTalkCallback("c1", JSON.stringify(mentioned), 1, identity).mediaDiagnostic).toBeUndefined();
});

test("accepted media callbacks log one safe inbox-correlated diagnostic and text callbacks stay silent", async () => {
  const client = new FakeStreamClient();
  const order: string[] = [];
  const entries: unknown[][] = [];
  let duplicate = false;
  const info = spyOn(console, "info").mockImplementation((...args: unknown[]) => { order.push("diagnostic"); entries.push(args); });
  const adapter = new DingTalkAdapter({
    credentials: { getDingTalkSecret: () => ({ value: "private-client-secret", generation: 1 }) },
    acceptInbound: async () => { order.push("accepted"); return { inboxId: "inbox-media", duplicate }; },
    openApi: fakeOpenApi(), clientFactory: () => client,
  });
  try {
    await adapter.connect(connection);
    await client.callback?.({ headers: { messageId: "frame-text" }, data: JSON.stringify(mentioned) });
    expect(entries).toHaveLength(0);
    order.length = 0;
    await client.callback?.({ headers: { messageId: "frame-media" }, data: JSON.stringify({ ...rich, robotCode: "robot-1", content: { richText: [{ type: "picture", downloadCode: "private-image-code" }] } }) });
    expect(order).toEqual(["accepted", "diagnostic"]);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toHaveLength(1);
    const diagnostic = JSON.parse(String(entries[0]![0]));
    expect(diagnostic).toMatchObject({ kind: "dingtalk_inbound_media", inboxId: "inbox-media", connectionId: "c1", sourceKind: "richText", callbackRobotCodePresent: true, callbackRobotCodeEqualsConfigured: true, callbackRobotCodeEqualsClient: false });
    for (const privateValue of ["private", "robot-1", "client-id", "sender-2", "frame-media"]) expect(JSON.stringify(diagnostic)).not.toContain(privateValue);
    duplicate = true;
    await client.callback?.({ headers: { messageId: "frame-media-duplicate" }, data: JSON.stringify(rich) });
    expect(entries).toHaveLength(1);
    expect(client.callbackResponses).toHaveLength(3);
  } finally {
    info.mockRestore(); await adapter.disconnect("c1");
  }
});

test("text that looks like an old binding command is ordinary intake: persisted, ACKed once, no reply", async () => {
  const client = new FakeStreamClient();
  const accepted: string[] = [];
  const adapter = new DingTalkAdapter({
    credentials: { getDingTalkSecret: () => ({ value: "client-secret", generation: 1 }) },
    acceptInbound: async event => { accepted.push(event.text); return { inboxId: `inbox-${accepted.length}`, duplicate: false }; },
    openApi: fakeOpenApi({ sendFinalizedCard: async () => { throw new Error("no binding reply may be sent"); }, sendDirect: async () => { throw new Error("no binding reply may be sent"); } }),
    clientFactory: () => client,
  });
  const code = "vl" + "b_" + "a".repeat(22);
  try {
    await adapter.connect(connection);
    for (const [index, content] of [`绑定 ${code}`, code, "请解释 " + "vl" + "b_utils.ts", "绑定"].entries()) {
      await client.callback?.({ headers: { messageId: `frame-${index}` }, data: JSON.stringify({ ...mentioned, msgId: `msg-${index}`, text: { content } }) });
    }
    expect(accepted.map(text => text.replace(/^@\S+\s*/u, "").trim())).toEqual([`绑定 ${code}`, code, "请解释 " + "vl" + "b_utils.ts", "绑定"]);
    expect(client.callbackResponses.map(r => r.body)).toEqual(Array(4).fill({ accepted: true, duplicate: false }));
  } finally { await adapter.disconnect("c1"); }
});

test("a failed media diagnostic log never prevents the accepted callback ACK", async () => {
  const client = new FakeStreamClient();
  const info = spyOn(console, "info").mockImplementation(() => { throw new Error("diagnostic sink unavailable"); });
  const adapter = new DingTalkAdapter({
    credentials: { getDingTalkSecret: () => ({ value: "secret", generation: 1 }) },
    acceptInbound: async () => ({ inboxId: "accepted-inbox", duplicate: false }),
    openApi: fakeOpenApi(), clientFactory: () => client,
  });
  try {
    await adapter.connect(connection);
    await client.callback?.({ headers: { messageId: "frame-media" }, data: JSON.stringify(rich) });
    expect(info).toHaveBeenCalledTimes(1);
    expect(client.callbackResponses).toEqual([{ messageId: "frame-media", body: { accepted: true, duplicate: false } }]);
  } finally {
    info.mockRestore(); await adapter.disconnect("c1");
  }
});

test("extracts local markdown images and keeps remote urls inline", () => {
  const extracted = extractLocalMarkdownImages(
    'before ![shot](/tmp/a.png) ![web](https://x.dev/b.png) ![rel](./c.jpeg "t") after',
  );
  expect(extracted.urls).toEqual(["/tmp/a.png", "./c.jpeg"]);
  expect(extracted.text).toContain("![web](https://x.dev/b.png)");
  expect(extracted.text).not.toContain("/tmp/a.png");
  expect(extracted.text).not.toContain("./c.jpeg");
});

test("uploads local card images and publishes the loop array", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voxloom-card-images-"));
  const uploads: Array<{ filename: string; contentType: string; size: number }> = [];
  const cardParams: Array<Record<string, string>> = [];
  const streams: Array<Record<string, unknown>> = [];
  const updates: Array<Record<string, unknown>> = [];
  const templated = { ...connection, streamingCardTemplateId: "template-v1" };
  try {
    const first = join(dir, "shot.png");
    const second = join(dir, "shot2.png");
    writeFileSync(first, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
    writeFileSync(second, Buffer.from([0x89, 0x50, 0x4e, 0x47, 4, 5, 6]));
    const client = new FakeStreamClient();
    const adapter = new DingTalkAdapter({
      credentials: { getDingTalkSecret: () => ({ value: "client-secret", generation: 1 }) },
      acceptInbound: async () => ({ inboxId: "inbox-1", duplicate: false }),
      localMediaRoots: [dir],
      openApi: fakeOpenApi({
        uploadMedia: async (input) => {
          uploads.push({
            filename: input.filename,
            contentType: input.contentType,
            size: input.data.byteLength,
          });
          return uploads.length === 1 ? "media-1" : "media-2";
        },
        createStream: async (input) => {
          streams.push(input as unknown as Record<string, unknown>);
        },
        updateStream: async (input) => {
          updates.push(input as unknown as Record<string, unknown>);
        },
        updateCardParams: async (input) => {
          cardParams.push(input.cardParamMap);
        },
      }),
      clientFactory: () => client,
      accessTokenFetcher: defaultTokenFetcher,
    });
    await adapter.connect(templated);
    await adapter.startStream({
      target: {
        connectionId: "c1",
        conversationId: "cid-group-1",
        inboundTransportEventId: "event-1",
        conversationKind: "group",
        senderId: "sender-1",
      },
      streamId: "stream-1",
      templateId: "template-v1",
      contentKey: "content",
      content: `before\n![shot](${first})\nafter`,
      title: "VoxLoom",
      feedbackEnabled: false,
    });
    expect(uploads).toEqual([{ filename: "shot.png", contentType: "image/png", size: 7 }]);
    expect(streams[0]).toMatchObject({
      content: "before\n\nafter",
      attachments: ["media-1"],
    });

    await adapter.updateStream({
      connectionId: "c1",
      streamId: "stream-1",
      operationId: "op-1",
      contentKey: "content",
      content: `more ![second](${second})`,
      full: false,
      final: false,
      error: false,
    });
    expect(updates[0]).toMatchObject({
      content: "more ",
      attachments: ["media-1", "media-2"],
    });
    expect(cardParams).toHaveLength(1);
    expect(cardParams[0]).toEqual({
      loopArray: JSON.stringify([{ mediaId: "media-1" }, { mediaId: "media-2" }]),
    });

    await adapter.updateStream({
      connectionId: "c1",
      streamId: "stream-1",
      operationId: "op-2",
      contentKey: "content",
      content: "done",
      full: true,
      final: true,
      error: false,
    });
    expect(updates[1]).toMatchObject({ attachments: ["media-1", "media-2"] });
    expect(cardParams).toHaveLength(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("skips unreadable card images without failing the stream", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const streams: Array<Record<string, unknown>> = [];
  try {
    const client = new FakeStreamClient();
    const adapter = new DingTalkAdapter({
      credentials: { getDingTalkSecret: () => ({ value: "client-secret", generation: 1 }) },
      acceptInbound: async () => ({ inboxId: "inbox-1", duplicate: false }),
      openApi: fakeOpenApi({
        createStream: async (input) => {
          streams.push(input as unknown as Record<string, unknown>);
        },
      }),
      clientFactory: () => client,
      accessTokenFetcher: defaultTokenFetcher,
    });
    await adapter.connect({ ...connection, streamingCardTemplateId: "template-v1" });
    await adapter.startStream({
      target: {
        connectionId: "c1",
        conversationId: "cid-group-1",
        inboundTransportEventId: "event-2",
        conversationKind: "group",
        senderId: "sender-1",
      },
      streamId: "stream-missing",
      templateId: "template-v1",
      contentKey: "content",
      content: "text ![missing](/definitely/missing.png)",
      title: "VoxLoom",
      feedbackEnabled: false,
    });
    expect(streams[0]).toMatchObject({
      content: "text ![missing](/definitely/missing.png)",
      attachments: [],
    });
    expect(warn).toHaveBeenCalledTimes(1);
  } finally {
    warn.mockRestore();
  }
});

test("uploads card media as multipart and updates card params by key", async () => {
  const requests: Array<{
    url: string;
    method: string;
    headers: Record<string, string>;
    body: string | Uint8Array;
  }> = [];
  const transport: DingTalkFetch = async (url, init) => {
    requests.push({ url, method: init.method, headers: init.headers, body: init.body });
    const path = new URL(url).pathname;
    const payload = path === "/media/upload"
      ? { errcode: 0, errmsg: "ok", media_id: "@media-9" }
      : { success: true };
    return { status: 200, text: async () => JSON.stringify(payload) };
  };
  const api = new DingTalkOpenApi(transport);
  const mediaId = await api.uploadMedia({
    accessToken: "token-1",
    filename: "shot.png",
    contentType: "image/png",
    data: new Uint8Array([1, 2, 3]),
  });
  expect(mediaId).toBe("@media-9");
  const upload = requests[0]!;
  expect(new URL(upload.url).pathname).toBe("/media/upload");
  expect(new URL(upload.url).searchParams.get("type")).toBe("image");
  expect(new URL(upload.url).searchParams.get("access_token")).toBe("token-1");
  expect(upload.headers["content-type"]).toStartWith("multipart/form-data; boundary=");
  const body = new TextDecoder().decode(upload.body as Uint8Array);
  expect(body).toContain('name="type"');
  expect(body).toContain('name="type"\r\n\r\nimage\r\n');
  expect(body).toContain('name="media"; filename="shot.png"');
  expect(body).toContain("Content-Type: image/png");
  expect(body.endsWith("--\r\n")).toBe(true);

  await api.updateCardParams({
    accessToken: "token-1",
    outTrackId: "track-1",
    cardParamMap: { loopArray: JSON.stringify([{ mediaId: "@media-9" }]) },
  });
  const update = requests[1]!;
  expect(update.method).toBe("PUT");
  expect(new URL(update.url).pathname).toBe("/v1.0/card/instances");
  const payload = JSON.parse(String(update.body)) as Record<string, any>;
  expect(payload.outTrackId).toBe("track-1");
  expect(payload.cardData.cardParamMap.loopArray).toBe(
    JSON.stringify([{ mediaId: "@media-9" }]),
  );
  expect(payload.cardUpdateOptions).toEqual({ updateCardDataByKey: true });
});

test("keeps quoted markdown examples verbatim while extracting real local images", () => {
  const extracted = extractLocalMarkdownImages([
    "live ![shot](/tmp/a.png)",
    "```md",
    "![fenced](/tmp/fenced.png)",
    "```",
    "inline `![code](/tmp/code.png)` and escaped \\![esc](/tmp/esc.png)",
    "remote ![pr](//host/x.png) ![blob](blob:abc-1) tail ![rel](./b.jpeg)",
  ].join("\n"));
  expect(extracted.urls).toEqual(["/tmp/a.png", "./b.jpeg"]);
  expect(extracted.text).toContain("![fenced](/tmp/fenced.png)");
  expect(extracted.text).toContain("`![code](/tmp/code.png)`");
  expect(extracted.text).toContain("\\![esc](/tmp/esc.png)");
  expect(extracted.text).toContain("![pr](//host/x.png)");
  expect(extracted.text).toContain("![blob](blob:abc-1)");
  expect(extracted.text).not.toContain("/tmp/a.png");
});

test("sanitizes media filenames before they reach the multipart header", () => {
  expect(sanitizeMediaFilename('shot "x".png')).toBe("shot _x_.png");
  expect(sanitizeMediaFilename("a/b\\c.png")).toBe("a_b_c.png");
  expect(sanitizeMediaFilename("a\u0001b.png")).toBe("a_b.png");
  expect(sanitizeMediaFilename("   ")).toBe("image.bin");
});

test("rejects local card images outside the configured media roots", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voxloom-card-images-"));
  const other = mkdtempSync(join(tmpdir(), "voxloom-card-images-other-"));
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const streams: Array<Record<string, unknown>> = [];
  let uploads = 0;
  try {
    const inside = join(other, "outside.png");
    writeFileSync(inside, Buffer.from([0x89, 0x50, 0x4e, 0x47, 9]));
    const client = new FakeStreamClient();
    const adapter = new DingTalkAdapter({
      credentials: { getDingTalkSecret: () => ({ value: "client-secret", generation: 1 }) },
      acceptInbound: async () => ({ inboxId: "inbox-1", duplicate: false }),
      localMediaRoots: [dir],
      openApi: fakeOpenApi({
        uploadMedia: async () => {
          uploads += 1;
          return "media-x";
        },
        createStream: async (input) => {
          streams.push(input as unknown as Record<string, unknown>);
        },
      }),
      clientFactory: () => client,
      accessTokenFetcher: defaultTokenFetcher,
    });
    await adapter.connect({ ...connection, streamingCardTemplateId: "template-v1" });
    await adapter.startStream({
      target: {
        connectionId: "c1",
        conversationId: "cid-group-1",
        inboundTransportEventId: "event-root",
        conversationKind: "group",
        senderId: "sender-1",
      },
      streamId: "stream-root",
      templateId: "template-v1",
      contentKey: "content",
      content: `look ![shot](${inside})`,
      title: "VoxLoom",
      feedbackEnabled: false,
    });
    expect(uploads).toBe(0);
    expect(streams[0]).toMatchObject({
      content: `look ![shot](${inside})`,
      attachments: [],
    });
    expect(warn).toHaveBeenCalledTimes(1);
  } finally {
    warn.mockRestore();
    rmSync(dir, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
  }
});

test("publishes the loop array only when the attachment set changes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voxloom-card-images-"));
  const cardParams: Array<Record<string, string>> = [];
  let uploadCount = 0;
  try {
    const first = join(dir, "one.png");
    const second = join(dir, "two.png");
    writeFileSync(first, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1]));
    writeFileSync(second, Buffer.from([0x89, 0x50, 0x4e, 0x47, 2]));
    const client = new FakeStreamClient();
    const adapter = new DingTalkAdapter({
      credentials: { getDingTalkSecret: () => ({ value: "client-secret", generation: 1 }) },
      acceptInbound: async () => ({ inboxId: "inbox-1", duplicate: false }),
      localMediaRoots: [dir],
      openApi: fakeOpenApi({
        uploadMedia: async () => {
          uploadCount += 1;
          return `media-${uploadCount}`;
        },
        updateCardParams: async (input) => {
          cardParams.push(input.cardParamMap);
        },
      }),
      clientFactory: () => client,
      accessTokenFetcher: defaultTokenFetcher,
    });
    await adapter.connect({ ...connection, streamingCardTemplateId: "template-v1" });
    const target = {
      connectionId: "c1",
      conversationId: "cid-group-1",
      inboundTransportEventId: "event-dedup",
      conversationKind: "group" as const,
      senderId: "sender-1",
    };
    await adapter.startStream({
      target,
      streamId: "stream-dedup",
      templateId: "template-v1",
      contentKey: "content",
      content: `![one](${first})`,
      title: "VoxLoom",
      feedbackEnabled: false,
    });
    expect(cardParams).toHaveLength(0);
    await adapter.updateStream({
      connectionId: "c1",
      streamId: "stream-dedup",
      operationId: "op-1",
      contentKey: "content",
      content: `still ![one](${first})`,
      full: false,
      final: false,
      error: false,
    });
    expect(cardParams).toEqual([]);
    await adapter.updateStream({
      connectionId: "c1",
      streamId: "stream-dedup",
      operationId: "op-2",
      contentKey: "content",
      content: "no new image",
      full: false,
      final: false,
      error: false,
    });
    expect(cardParams).toHaveLength(0);
    await adapter.updateStream({
      connectionId: "c1",
      streamId: "stream-dedup",
      operationId: "op-3",
      contentKey: "content",
      content: `![two](${second})`,
      full: false,
      final: false,
      error: false,
    });
    expect(cardParams).toHaveLength(1);
    expect(cardParams[0]).toEqual({
      loopArray: JSON.stringify([{ mediaId: "media-1" }, { mediaId: "media-2" }]),
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("serializes concurrent updates for one stream", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voxloom-card-images-"));
  const updates: string[] = [];
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  try {
    const first = join(dir, "slow.png");
    writeFileSync(first, Buffer.from([0x89, 0x50, 0x4e, 0x47, 7]));
    const client = new FakeStreamClient();
    const adapter = new DingTalkAdapter({
      credentials: { getDingTalkSecret: () => ({ value: "client-secret", generation: 1 }) },
      acceptInbound: async () => ({ inboxId: "inbox-1", duplicate: false }),
      localMediaRoots: [dir],
      openApi: fakeOpenApi({
        uploadMedia: async () => {
          if (updates.length === 0) await gate;
          return "media-id";
        },
        updateStream: async (input) => {
          updates.push(input.content);
        },
      }),
      clientFactory: () => client,
      accessTokenFetcher: defaultTokenFetcher,
    });
    await adapter.connect({ ...connection, streamingCardTemplateId: "template-v1" });
    await adapter.startStream({
      target: {
        connectionId: "c1",
        conversationId: "cid-group-1",
        inboundTransportEventId: "event-lock",
        conversationKind: "group",
        senderId: "sender-1",
      },
      streamId: "stream-lock",
      templateId: "template-v1",
      contentKey: "content",
      content: "start",
      title: "VoxLoom",
      feedbackEnabled: false,
    });
    const slow = adapter.updateStream({
      connectionId: "c1",
      streamId: "stream-lock",
      operationId: "op-slow",
      contentKey: "content",
      content: `slow ![img](${first})`,
      full: false,
      final: false,
      error: false,
    });
    const fast = adapter.updateStream({
      connectionId: "c1",
      streamId: "stream-lock",
      operationId: "op-fast",
      contentKey: "content",
      content: "fast",
      full: false,
      final: false,
      error: false,
    });
    release();
    await Promise.all([slow, fast]);
    expect(updates).toEqual(["slow ", "fast"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("clears per-connection media caches on disconnect", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voxloom-card-images-"));
  let uploads = 0;
  try {
    const image = join(dir, "cached.png");
    writeFileSync(image, Buffer.from([0x89, 0x50, 0x4e, 0x47, 3]));
    const client = new FakeStreamClient();
    const adapter = new DingTalkAdapter({
      credentials: { getDingTalkSecret: () => ({ value: "client-secret", generation: 1 }) },
      acceptInbound: async () => ({ inboxId: "inbox-1", duplicate: false }),
      localMediaRoots: [dir],
      openApi: fakeOpenApi({
        uploadMedia: async () => {
          uploads += 1;
          return "media-id";
        },
      }),
      clientFactory: () => client,
      accessTokenFetcher: defaultTokenFetcher,
    });
    const templated = { ...connection, streamingCardTemplateId: "template-v1" };
    const stream = (streamId: string, eventId: string) => adapter.startStream({
      target: {
        connectionId: "c1",
        conversationId: "cid-group-1",
        inboundTransportEventId: eventId,
        conversationKind: "group",
        senderId: "sender-1",
      },
      streamId,
      templateId: "template-v1",
      contentKey: "content",
      content: `![cached](${image})`,
      title: "VoxLoom",
      feedbackEnabled: false,
    });
    await adapter.connect(templated);
    await stream("stream-a", "event-a");
    await stream("stream-b", "event-b");
    expect(uploads).toBe(1);
    await adapter.disconnect("c1");
    await adapter.connect(templated);
    await stream("stream-c", "event-c");
    expect(uploads).toBe(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("restores images beyond the per-card upload limit inline", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voxloom-card-images-"));
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const streams: Array<Record<string, unknown>> = [];
  let uploads = 0;
  try {
    const names: string[] = [];
    for (let i = 1; i <= 9; i += 1) {
      const name = `img-${i}.png`;
      names.push(name);
      writeFileSync(join(dir, name), Buffer.from([0x89, 0x50, 0x4e, 0x47, i]));
    }
    const client = new FakeStreamClient();
    const adapter = new DingTalkAdapter({
      credentials: { getDingTalkSecret: () => ({ value: "client-secret", generation: 1 }) },
      acceptInbound: async () => ({ inboxId: "inbox-1", duplicate: false }),
      localMediaRoots: [dir],
      openApi: fakeOpenApi({
        uploadMedia: async () => {
          uploads += 1;
          return `media-${uploads}`;
        },
        createStream: async (input) => {
          streams.push(input as unknown as Record<string, unknown>);
        },
      }),
      clientFactory: () => client,
      accessTokenFetcher: defaultTokenFetcher,
    });
    await adapter.connect({ ...connection, streamingCardTemplateId: "template-v1" });
    const content = names.map((name) => `![${name}](${join(dir, name)})`).join(" ");
    await adapter.startStream({
      target: {
        connectionId: "c1",
        conversationId: "cid-group-1",
        inboundTransportEventId: "event-limit",
        conversationKind: "group",
        senderId: "sender-1",
      },
      streamId: "stream-limit",
      templateId: "template-v1",
      contentKey: "content",
      content,
      title: "VoxLoom",
      feedbackEnabled: false,
    });
    expect(uploads).toBe(8);
    const sent = String((streams[0] as Record<string, unknown>).content);
    expect(sent).toContain(`![img-9.png](${join(dir, "img-9.png")})`);
    expect(sent).not.toContain(`![img-1.png](${join(dir, "img-1.png")})`);
    expect(warn).toHaveBeenCalledTimes(1);
  } finally {
    warn.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fails an in-flight stream update as transient when the connection drops", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const updates: string[] = [];
  const client = new FakeStreamClient();
  const adapter = new DingTalkAdapter({
    credentials: { getDingTalkSecret: () => ({ value: "client-secret", generation: 1 }) },
    acceptInbound: async () => ({ inboxId: "inbox-1", duplicate: false }),
    openApi: fakeOpenApi({
      updateStream: async (input) => {
        if (updates.length === 0) await gate;
        updates.push(input.content);
      },
    }),
    clientFactory: () => client,
    accessTokenFetcher: defaultTokenFetcher,
  });
  const templated = { ...connection, streamingCardTemplateId: "template-v1" };
  await adapter.connect(templated);
  await adapter.startStream({
    target: {
      connectionId: "c1",
      conversationId: "cid-group-1",
      inboundTransportEventId: "event-drop",
      conversationKind: "group",
      senderId: "sender-1",
    },
    streamId: "stream-drop",
    templateId: "template-v1",
    contentKey: "content",
    content: "start",
    title: "VoxLoom",
    feedbackEnabled: false,
  });
  const inflight = adapter.updateStream({
    connectionId: "c1",
    streamId: "stream-drop",
    operationId: "op-gated",
    contentKey: "content",
    content: "gated",
    full: false,
    final: false,
    error: false,
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  await adapter.disconnect("c1");
  release();
  const failure = await inflight.then(
    () => null,
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(ChannelSendError);
  expect((failure as ChannelSendError).classification).toBe("transient");
  await adapter.connect(templated);
  await adapter.startStream({
    target: {
      connectionId: "c1",
      conversationId: "cid-group-1",
      inboundTransportEventId: "event-drop-2",
      conversationKind: "group",
      senderId: "sender-1",
    },
    streamId: "stream-drop",
    templateId: "template-v1",
    contentKey: "content",
    content: "restart",
    title: "VoxLoom",
    feedbackEnabled: false,
  });
  await adapter.updateStream({
    connectionId: "c1",
    streamId: "stream-drop",
    operationId: "op-next",
    contentKey: "content",
    content: "next",
    full: false,
    final: false,
    error: false,
  });
  expect(updates).toContain("next");
});

test("keeps local images inline when no media roots are configured", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voxloom-card-images-"));
  const previous = process.env.VOXLOOM_DINGTALK_MEDIA_ROOTS;
  delete process.env.VOXLOOM_DINGTALK_MEDIA_ROOTS;
  let uploads = 0;
  const streams: Array<Record<string, unknown>> = [];
  try {
    const image = join(dir, "noroot.png");
    writeFileSync(image, Buffer.from([0x89, 0x50, 0x4e, 0x47, 9]));
    const client = new FakeStreamClient();
    const adapter = new DingTalkAdapter({
      credentials: { getDingTalkSecret: () => ({ value: "client-secret", generation: 1 }) },
      acceptInbound: async () => ({ inboxId: "inbox-1", duplicate: false }),
      openApi: fakeOpenApi({
        uploadMedia: async () => {
          uploads += 1;
          return "media-x";
        },
        createStream: async (input) => {
          streams.push(input as unknown as Record<string, unknown>);
        },
      }),
      clientFactory: () => client,
      accessTokenFetcher: defaultTokenFetcher,
    });
    await adapter.connect({ ...connection, streamingCardTemplateId: "template-v1" });
    await adapter.startStream({
      target: {
        connectionId: "c1",
        conversationId: "cid-group-1",
        inboundTransportEventId: "event-noroot",
        conversationKind: "group",
        senderId: "sender-1",
      },
      streamId: "stream-noroot",
      templateId: "template-v1",
      contentKey: "content",
      content: `look ![local](${image})`,
      title: "VoxLoom",
      feedbackEnabled: false,
    });
    expect(uploads).toBe(0);
    expect(String((streams[0] as Record<string, unknown>).content)).toContain(`![local](${image})`);
  } finally {
    if (previous === undefined) delete process.env.VOXLOOM_DINGTALK_MEDIA_ROOTS;
    else process.env.VOXLOOM_DINGTALK_MEDIA_ROOTS = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

const senderIdentity = (patch: Record<string, unknown>) =>
  normalizeDingTalkCallback("c1", JSON.stringify({ ...mentioned, ...patch }), 1_787_155_201_000).event;

test("carries the sender corp and staff kind on a group event", () => {
  const event = senderIdentity({ senderCorpId: "corp-1" });
  expect(event.senderCorpId).toBe("corp-1");
  expect(event.senderSubjectKind).toBe("staff");
  expect(event.senderId).toBe("staff-1");
});

test("marks a sender without senderStaffId as an open id", () => {
  const { senderStaffId: _drop, ...direct } = mentioned;
  const event = normalizeDingTalkCallback("c1", JSON.stringify({ ...direct, conversationType: "1", senderCorpId: "corp-1" }), 1).event;
  expect(event.senderSubjectKind).toBe("open");
  expect(event.senderId).toBe("sender-1");
  expect(event.senderCorpId).toBe("corp-1");
});

test("an absent, null or empty corp is the empty namespace, not unknown", () => {
  for (const patch of [{}, { senderCorpId: null }, { senderCorpId: "" }]) {
    const event = senderIdentity(patch);
    expect(event.senderCorpId).toBe("");
    expect(event.senderSubjectKind).toBe("staff");
  }
});

test("an invalid corp omits both identity fields and leaves the event otherwise intact", () => {
  const baseline = senderIdentity({});
  for (const bad of ["corp\u0000x", "corp\nx", "c".repeat(257), 42, {}, ["a"]]) {
    const event = senderIdentity({ senderCorpId: bad });
    expect(event).not.toHaveProperty("senderCorpId");
    expect(event).not.toHaveProperty("senderSubjectKind");
    const { senderCorpId: _a, senderSubjectKind: _b, ...rest } = baseline;
    expect(event).toEqual(rest);
  }
});

test("a sender id that is not a valid binding subject makes the identity unusable, whichever kind it is", () => {
  // The event itself is still accepted (senderId allows more than a binding subject does); only the identity is withheld.
  const staff = senderIdentity({ senderStaffId: "staff\u200b1", senderCorpId: "corp-1" });
  expect(staff.senderId).toBe("staff\u200b1");
  expect(staff).not.toHaveProperty("senderCorpId"); expect(staff).not.toHaveProperty("senderSubjectKind");
  const { senderStaffId: _drop, ...direct } = mentioned;
  const open = normalizeDingTalkCallback("c1", JSON.stringify({ ...direct, senderId: "o".repeat(300), senderCorpId: "corp-1" }), 1).event;
  expect(open.senderId).toBe("o".repeat(300));
  expect(open).not.toHaveProperty("senderCorpId"); expect(open).not.toHaveProperty("senderSubjectKind");
});

test("ChannelEvent still parses stored events without identity fields and stays strict", () => {
  const { senderCorpId: _a, senderSubjectKind: _b, ...stored } = senderIdentity({ senderCorpId: "corp-1" });
  expect(channelEventSchema.safeParse(stored).success).toBe(true);
  expect(channelEventSchema.safeParse({ ...stored, extra: 1 }).success).toBe(false);
  expect(channelEventSchema.safeParse({ ...stored, senderCorpId: "", senderSubjectKind: "open" }).success).toBe(true);
  expect(channelEventSchema.safeParse({ ...stored, senderSubjectKind: "user" }).success).toBe(false);
  expect(channelEventSchema.safeParse({ ...stored, senderCorpId: "a\u0001" }).success).toBe(false);
  expect(channelEventSchema.safeParse({ ...stored, senderCorpId: "c".repeat(257) }).success).toBe(false);
});

test("disabled proactive OTO is a permanent direct-send error", async () => {
 const api = new DingTalkOpenApi(async () => ({status:400,text:async()=>JSON.stringify({code:"chatbotId.notAllow.sendOTO",message:"robot disabled"})}));
 try {
  await api.sendDirect({accessToken:"token",robotCode:"robot",senderId:"staff",message:{format:"text",text:"answer"}});
  throw new Error("expected rejection");
 } catch(error) {
  expect(error).toBeInstanceOf(DingTalkDeliveryError);
  expect((error as DingTalkDeliveryError).classification).toBe("permanent");
  expect((error as Error).message).toContain("chatbotId.notAllow.sendOTO");
 }
});

for (const [name, activeBot] of [
  ["another client", { ...connection, clientId: "client-B", robotCode: "robot-B" }],
  ["another robot under the same client", { ...connection, robotCode: "robot-B" }],
] as const) test("onboarding rejects stale active adapter for " + name + " even when registry has returned to original bot", async () => {
  const { ChannelTaskLedger, PLATFORM_OWNER_ACCOUNT_ID } = await import("../src/accounts/personal-tools/channel-ledger.ts");
  const { createChannelDeliverySend } = await import("../src/dispatch/private-task-delivery.ts");
  const root = mkdtempSync(join(tmpdir(), "onboarding-bot-fence-")), ledger = ChannelTaskLedger.open(root), network: unknown[] = [];
  const adapter = new DingTalkAdapter({ credentials: { getDingTalkSecret: () => ({ value: "secret", generation: 1 }) }, acceptInbound: async () => ({ inboxId: "in", duplicate: false }), clientFactory: () => new FakeStreamClient(), accessTokenFetcher: defaultTokenFetcher,
    openApi: fakeOpenApi({ sendDirect: async input => { network.push(input); return "sent"; }, sendFinalizedCard: async input => { network.push(input); return "card"; } }) });
  try {
    await adapter.connect(connection); await adapter.disconnect("c1"); await adapter.connect(activeBot);
    const intakeId = ledger.submitIntake({ provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "c1", installationId: "inst", conversationId: "group", conversationKind: "group", messageId: "msg", sender: { clientId: "client-id", corpId: "corp", subjectKind: "staff", subjectId: "employee-A", displayName: "A" }, agentOwnerId: PLATFORM_OWNER_ACCOUNT_ID, agentId: "agent", agentRevision: 1, text: "help", ingressRobotCode: "robot-1" }).intakeId;
    ledger.enqueueDelivery({ intakeId, dedupeKey: "registration_help:private", kind: "account_needed", audience: "initiator", targetKind: "direct", text: "PRIVATE" });
    const delivery = ledger.claimDeliveries("test", { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, limit: 1 })[0]!;
    const send = createChannelDeliverySend(adapter, undefined, undefined, () => connection);
    await expect(send(delivery, ledger.getIntake(intakeId)!)).rejects.toMatchObject({ classification: "permanent" }); expect(network).toEqual([]);
  } finally { await adapter.disconnect("c1"); ledger.close(); rmSync(root, { recursive: true, force: true }); }
});

test("onboarding rechecks the exact active bot after asynchronous token retrieval", async () => {
  let releaseToken!: (value: string) => void; const network: unknown[] = [];
  const adapter = new DingTalkAdapter({ credentials: { getDingTalkSecret: () => ({ value: "secret", generation: 1 }) }, acceptInbound: async () => ({ inboxId: "in", duplicate: false }), clientFactory: () => new FakeStreamClient(), accessTokenFetcher: () => new Promise<string>(resolve => { releaseToken = resolve; }),
    openApi: fakeOpenApi({ sendDirect: async input => { network.push(input); return "sent"; } }) });
  await adapter.connect(connection);
  try {
    const pending = adapter.send({ connectionId: "c1", conversationId: "origin", conversationKind: "direct", senderId: "employee-A", inboundTransportEventId: "onboarding", expectedDingTalkBot: { clientId: "client-id", robotCode: "robot-1" } }, { format: "text", text: "PRIVATE" });
    await Promise.resolve(); await adapter.disconnect("c1"); await adapter.connect({ ...connection, clientId: "client-B", robotCode: "robot-B" }); releaseToken("token-A");
    await expect(pending).rejects.toMatchObject({ classification: "permanent" }); expect(network).toEqual([]);
  } finally { await adapter.disconnect("c1"); }
});

test("onboarding finalized card cannot bypass the receiving bot fence", async () => {
  const network: unknown[] = [];
  const adapter = new DingTalkAdapter({ credentials: { getDingTalkSecret: () => ({ value: "secret", generation: 1 }) }, acceptInbound: async () => ({ inboxId: "in", duplicate: false }), clientFactory: () => new FakeStreamClient(), accessTokenFetcher: defaultTokenFetcher, finalizedCardsEnabled: true,
    openApi: fakeOpenApi({ sendFinalizedCard: async input => { network.push(input); return "sent"; } }) });
  await adapter.connect({ ...connection, robotCode: "other-robot" });
  try {
    await expect(adapter.sendFinalized({ target: { connectionId: "c1", conversationId: "origin", conversationKind: "direct", senderId: "employee-A", inboundTransportEventId: "onboarding", expectedDingTalkBot: { clientId: "client-id", robotCode: "robot-1" } }, idempotencyKey: "onboarding", replyToMessageId: "onboarding", presentation: { kind: "text", format: "text", text: "PRIVATE" } })).rejects.toMatchObject({ classification: "permanent" });
    expect(network).toEqual([]);
  } finally { await adapter.disconnect("c1"); }
});


test("question card stops writing and keeps waiting title when its segment finalizes", async () => {
  const server = fakeTransport({
    "/v1.0/card/instances": { payload: { success: true } },
    "/v1.0/card/streaming": { payload: { success: true, result: true } },
  });
  const api = new DingTalkOpenApi(server.transport);
  await api.createTaskCard({ accessToken: "token", streamId: "question-card", templateId: "tpl", contentKey: "content", content: "确认创建？", title: "等你回复", feedbackEnabled: false, waitingForInput: true });
  expect((server.requests.at(-1)!.body as any).cardData.cardParamMap.flowStatus).toBe("3");
  await api.updateStream({ accessToken: "token", streamId: "question-card", operationId: "question-final", contentKey: "content", content: "确认创建？", full: true, final: true, error: false, waitingForInput: true });
  expect((server.requests.at(-1)!.body as any).cardData.cardParamMap).toMatchObject({ title: "等你回复", flowStatus: "3", generationMeta: "" });
  await api.createTaskCard({ accessToken: "token", streamId: "resumed-card", templateId: "tpl", contentKey: "content", content: "继续执行", title: "思考中", feedbackEnabled: false });
  expect((server.requests.at(-1)!.body as any).cardData.cardParamMap.flowStatus).toBe("2");
});


test('native question choices persist while waiting and clear on terminal or next segment', async () => {
  const server = fakeTransport({ '/v1.0/card/instances': { payload: { success: true } }, '/v1.0/card/streaming': { payload: { success: true, result: true } } });
  const api = new DingTalkOpenApi(server.transport);
  const questionInteraction = { token: '11111111-1111-4111-8111-111111111111', choices: ['确认创建', '暂不创建'] };
  const options = { accessToken: 'token', streamId: 'question-card', templateId: 'tpl', contentKey: 'content', content: '确认创建？', title: '等你回复', feedbackEnabled: false, waitingForInput: true, questionInteraction };
  await api.createTaskCard(options);
  const choices = [{ label: '确认创建', token: questionInteraction.token, choiceIndex: 0 }, { label: '暂不创建', token: questionInteraction.token, choiceIndex: 1 }];
  expect(JSON.parse((server.requests.at(-1)!.body as any).cardData.cardParamMap.questionChoices)).toEqual(choices);
  await api.updateStream({ accessToken: 'token', streamId: 'question-card', operationId: 'question', contentKey: 'content', content: '确认创建？', full: true, final: true, error: false, waitingForInput: true, questionInteraction });
  expect(JSON.parse((server.requests.at(-1)!.body as any).cardData.cardParamMap.questionChoices)).toEqual(choices);
  for (const error of [false, true]) {
    await api.updateStream({ accessToken: 'token', streamId: 'question-card', operationId: `done-${error}`, contentKey: 'content', content: 'done', full: true, final: true, error, questionInteraction });
    expect((server.requests.at(-1)!.body as any).cardData.cardParamMap.questionChoices).toBe('[]');
  }
  await api.createTaskCard({ ...options, streamId: 'next-segment', waitingForInput: false });
  expect((server.requests.at(-1)!.body as any).cardData.cardParamMap.questionChoices).toBe('[]');
});

test("normalizes host question choices without accepting callback answer text", async () => {
  const { normalizeDingTalkQuestionAction } = await import("../src/channels/dingtalk/payload.ts");
  const event = normalizeDingTalkQuestionAction("c", "event", JSON.stringify({ outTrackId: "card", userId: "staff", content: { cardPrivateData: { actionIds: ["voxloom_question_reply"], params: { token: "10000000-0000-4000-8000-000000000001", choiceIndex: "1", answer: "spoofed" } } } }), 10);
  expect(event).toEqual({connectionId:"c",providerEventId:"event",streamId:"card",actorId:"staff",token:"10000000-0000-4000-8000-000000000001",choiceIndex:1,occurredAt:10});
  expect(normalizeDingTalkQuestionAction("c","event",JSON.stringify({content:{actionId:"positive"}}),10)).toBeNull();
});

for (const configured of [false,true]) test(`question card callbacks use their handler and reject safely without one (${configured})`, async () => {
 const client=new FakeStreamClient();let calls=0;
 const adapter=new DingTalkAdapter({credentials:{getDingTalkSecret:()=>({value:"secret",generation:1})},acceptInbound:async()=>({inboxId:"i",duplicate:false}),acceptFeedback:async()=>{throw new Error("question must not reach feedback");},...(configured?{acceptQuestionAction:async()=>{calls++;return {accepted:true,duplicate:false};}}:{}),openApi:fakeOpenApi(),clientFactory:()=>client,accessTokenFetcher:defaultTokenFetcher});
 try {await adapter.connect(connection);await client.feedbackCallback?.({headers:{messageId:"question-frame"},data:JSON.stringify({outTrackId:"card",userId:"staff",content:{cardPrivateData:{actionIds:["voxloom_question_reply"],params:{token:"10000000-0000-4000-8000-000000000001",choiceIndex:0}}}})});expect(calls).toBe(configured?1:0);expect(client.callbackResponses.at(-1)).toEqual({messageId:"question-frame",body:{accepted:configured,duplicate:false}});}finally{await adapter.disconnect(connection.connectionId);}
});


test('question metadata clears on explicit resume refresh while ordinary deltas remain one request', async () => {
  const server = fakeTransport({ '/v1.0/card/instances': { payload: { success: true } }, '/v1.0/card/streaming': { payload: { success: true, result: true } } });
  const api = new DingTalkOpenApi(server.transport);
  const input = { accessToken: 'token', streamId: 'question-card', operationId: 'delta', contentKey: 'content', content: 'working', full: false, final: false, error: false };
  await api.updateStream(input);
  expect(server.requests).toHaveLength(1);
  await api.updateStream({ ...input, operationId: 'resume', refreshQuestionState: true });
  expect(server.requests).toHaveLength(3);
  expect((server.requests.at(-1)!.body as any).cardData.cardParamMap).toMatchObject({ questionChoices: '[]', flowStatus: '2', title: '思考中' });
});
