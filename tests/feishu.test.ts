import { expect, test } from "bun:test";

import { FeishuAdapter } from "../src/channels/feishu/adapter.ts";
import {
  FeishuDeliveryError,
  FeishuOpenApi,
  FeishuOpenApiError,
  fetchFeishuTenantToken,
  type FeishuFetch,
  type FeishuOpenApiPort,
} from "../src/channels/feishu/openapi.ts";
import {
  normalizeFeishuEvent,
  normalizeFeishuFeedback,
} from "../src/channels/feishu/payload.ts";
import type {
  FeishuConnectionState,
  FeishuMessageHandler,
  FeishuWsClient,
} from "../src/channels/feishu/transport.ts";
import {
  ChannelReactionError,
  ChannelSendError,
} from "../src/channels/contracts.ts";
import type { ChannelConnection, ChannelEvent } from "../src/domain.ts";

const RECEIVED_AT = 1_787_155_201_000;

function inboundText(overrides: Record<string, unknown> = {}): unknown {
  return {
    event_id: "evt-1",
    sender: { sender_id: { open_id: "ou-sender" }, sender_type: "user" },
    message: {
      message_id: "om-1",
      chat_id: "oc-1",
      chat_type: "group",
      message_type: "text",
      create_time: "1787155200500",
      content: JSON.stringify({ text: "@_user_1 帮我总结一下" }),
      mentions: [{ key: "@_user_1", id: { open_id: "ou-bot" }, name: "bot" }],
      ...overrides,
    },
  };
}

test("normalizes a group mention and strips the placeholder key", () => {
  const event = normalizeFeishuEvent("f1", inboundText(), RECEIVED_AT);
  expect(event.provider).toBe("feishu");
  expect(event.transportEventId).toBe("om-1");
  expect(event.conversationId).toBe("oc-1");
  expect(event.conversationKind).toBe("group");
  expect(event.senderId).toBe("ou-sender");
  expect(event.mentioned).toBe(true);
  expect(event.text).toBe("帮我总结一下");
  expect(event.occurredAt).toBe(1_787_155_200_500);
});

test("maps p2p chats to direct conversations without a mention flag", () => {
  const event = normalizeFeishuEvent(
    "f1",
    inboundText({
      chat_type: "p2p",
      mentions: undefined,
      content: JSON.stringify({ text: "你好" }),
    }),
    RECEIVED_AT,
  );
  expect(event.conversationKind).toBe("direct");
  expect(event.mentioned).toBe(false);
  expect(event.text).toBe("你好");
});

test("collects post rich-text lines and ignores non-text runs", () => {
  const event = normalizeFeishuEvent(
    "f1",
    inboundText({
      message_type: "post",
      mentions: undefined,
      content: JSON.stringify({
        title: "标题",
        content: [
          [{ tag: "text", text: "第一段" }],
          [{ tag: "at", user_id: "ou-bot" }, { tag: "text", text: "第二段" }],
          [{ tag: "img", image_key: "img-1" }],
        ],
      }),
    }),
    RECEIVED_AT,
  );
  expect(event.messageType).toBe("rich_text");
  expect(event.text).toBe("第一段\n第二段");
});

test("flags unsupported message types instead of failing", () => {
  const event = normalizeFeishuEvent(
    "f1",
    inboundText({ message_type: "image", content: JSON.stringify({ image_key: "k" }) }),
    RECEIVED_AT,
  );
  expect(event.messageType).toBe("unsupported");
  expect(event.text).toBe("");
});

test("rejects message content that is not valid JSON", () => {
  expect(() =>
    normalizeFeishuEvent("f1", inboundText({ content: "not-json" }), RECEIVED_AT),
  ).toThrow("not valid JSON");
});

test("normalizes card feedback callbacks", () => {
  expect(
    normalizeFeishuFeedback("f1", {
      event_id: "feedback-event-1",
      operator: { open_id: "ou-user" },
      action: {
        value: {
          action: "voxloom_feedback",
          sentiment: "positive",
          response_id: "stream-1",
        },
      },
      context: { open_message_id: "om-card" },
    }, RECEIVED_AT),
  ).toEqual({
    provider: "feishu",
    connectionId: "f1",
    providerEventId: "feedback-event-1",
    responseId: "stream-1",
    actorId: "ou-user",
    sentiment: "positive",
    occurredAt: RECEIVED_AT,
  });
});

interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function fakeTransport(
  routes: Record<string, { status?: number; payload?: unknown }> = {},
): { transport: FeishuFetch; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const transport: FeishuFetch = async (url, init) => {
    const path = new URL(url).pathname;
    requests.push({
      url,
      method: String(init.method),
      headers: (init.headers ?? {}) as Record<string, string>,
      body: typeof init.body === "string" ? JSON.parse(init.body) : null,
    });
    const route = routes[path] ?? {};
    return new Response(
      JSON.stringify(route.payload ?? { code: 0, msg: "ok", data: {} }),
      { status: route.status ?? 200 },
    );
  };
  return { transport, requests };
}

test("reads the tenant token from the top-level response", async () => {
  const { transport, requests } = fakeTransport({
    "/open-apis/auth/v3/tenant_access_token/internal": {
      payload: { code: 0, msg: "ok", tenant_access_token: "t-1", expire: 5400 },
    },
  });
  const token = await fetchFeishuTenantToken({
    appId: "app-id",
    appSecret: "app-secret",
    transport,
  });
  expect(token).toEqual({ value: "t-1", expiresInSeconds: 5400 });
  expect(requests[0]!.body).toEqual({ app_id: "app-id", app_secret: "app-secret" });
});

test("sends markdown as a one-shot interactive card and text as text", async () => {
  const { transport, requests } = fakeTransport({
    "/open-apis/im/v1/messages": { payload: { code: 0, data: { message_id: "om-9" } } },
  });
  const openApi = new FeishuOpenApi(transport);
  const id = await openApi.sendMessage({
    accessToken: "t-1",
    receiveId: "oc-1",
    receiveIdType: "chat_id",
    message: { format: "markdown", text: "**结论**" },
  });
  expect(id).toBe("om-9");
  expect(requests[0]!.url).toContain("receive_id_type=chat_id");
  expect(requests[0]!.headers.authorization).toBe("Bearer t-1");
  expect(requests[0]!.body).toMatchObject({ receive_id: "oc-1", msg_type: "interactive" });
  await openApi.sendMessage({
    accessToken: "t-1",
    receiveId: "ou-1",
    receiveIdType: "open_id",
    message: { format: "text", text: "好的" },
  });
  expect(requests[1]!.url).toContain("receive_id_type=open_id");
  expect(requests[1]!.body).toMatchObject({
    msg_type: "text",
    content: JSON.stringify({ text: "好的" }),
  });
});

test("classifies message-send failures as delivery errors", async () => {
  const { transport } = fakeTransport({
    "/open-apis/im/v1/messages": {
      payload: { code: 99991663, msg: "token invalid", data: {} },
    },
  });
  const openApi = new FeishuOpenApi(transport);
  const failure = openApi.sendMessage({
    accessToken: "t-1",
    receiveId: "oc-1",
    receiveIdType: "chat_id",
    message: { format: "text", text: "x" },
  });
  await expect(failure).rejects.toBeInstanceOf(FeishuDeliveryError);
  await expect(failure).rejects.toThrow("99991663");
});

test("replies to the original Feishu message with one finalized feedback card", async () => {
  const { transport, requests } = fakeTransport({
    "/open-apis/im/v1/messages/om-source/reply": {
      payload: { code: 0, data: { message_id: "om-result" } },
    },
  });
  const openApi = new FeishuOpenApi(transport);
  const receipt = await openApi.sendFinalizedReply({
    accessToken: "t-1",
    replyToMessageId: "om-source",
    idempotencyKey: "delivery-1",
    presentation: {
      kind: "result_card",
      title: "代码分析完成",
      body: "结论正文",
      responseId: "feedback-1",
      feedback: ["positive", "negative"],
    },
  });
  expect(receipt).toBe("om-result");
  expect(requests[0]?.url).toEndWith("/im/v1/messages/om-source/reply");
  expect(requests[0]?.body).toMatchObject({
    msg_type: "interactive",
    uuid: "delivery-1",
    reply_in_thread: false,
  });
  expect(String((requests[0]?.body as { content: string }).content)).toContain("positive");
});

test("drives a cardkit stream: create, deliver, update, finish", async () => {
  const { transport, requests } = fakeTransport({
    "/open-apis/cardkit/v1/cards": { payload: { code: 0, data: { card_id: "card-1" } } },
    "/open-apis/im/v1/messages": { payload: { code: 0, data: { message_id: "om-5" } } },
    "/open-apis/cardkit/v1/cards/card-1/elements/content/content": {
      payload: { code: 0, data: {} },
    },
    "/open-apis/cardkit/v1/cards/card-1/settings": { payload: { code: 0, data: {} } },
  });
  const openApi = new FeishuOpenApi(transport);
  const cardId = await openApi.createCard({
    accessToken: "t-1",
    contentKey: "content",
    content: "…",
    title: "代码架构",
    responseId: "stream-1",
    feedbackEnabled: true,
  });
  expect(cardId).toBe("card-1");
  const card = JSON.parse((requests[0]!.body as { data: string }).data) as {
    config: { streaming_mode: boolean };
    header: { title: { content: string } };
    body: { elements: Array<Record<string, unknown>> };
  };
  expect(card.config.streaming_mode).toBe(true);
  expect(card.header.title.content).toBe("代码架构");
  expect(card.body.elements[0]!.element_id).toBe("content");
  expect(JSON.stringify(card.body.elements)).toContain("positive");
  expect(JSON.stringify(card.body.elements)).toContain("negative");
  expect(JSON.stringify(card.body.elements)).toContain("stream-1");
  await openApi.deliverCard({
    accessToken: "t-1",
    receiveId: "oc-1",
    receiveIdType: "chat_id",
    cardId,
  });
  expect(requests[1]!.body).toMatchObject({ msg_type: "interactive" });
  await openApi.updateCardContent({
    accessToken: "t-1",
    cardId,
    contentKey: "content",
    content: "部分",
    sequence: 1,
    operationId: "op-1",
  });
  expect(requests[2]!.method).toBe("PUT");
  expect(requests[2]!.body).toEqual({ content: "部分", sequence: 1, uuid: "op-1" });
  await openApi.finishCard({
    accessToken: "t-1",
    cardId,
    content: "答".repeat(80),
    sequence: 2,
    operationId: "op-2",
  });
  const settings = JSON.parse(
    (requests[3]!.body as { settings: string }).settings,
  ) as { config: { streaming_mode: boolean; summary: { content: string } } };
  expect(settings.config.streaming_mode).toBe(false);
  expect(settings.config.summary.content).toBe("答".repeat(60));
});

test("adds and removes reactions by reaction id", async () => {
  const { transport, requests } = fakeTransport({
    "/open-apis/im/v1/messages/om-1/reactions": {
      payload: { code: 0, data: { reaction_id: "re-1" } },
    },
    "/open-apis/im/v1/messages/om-1/reactions/re-1": { payload: { code: 0, data: {} } },
  });
  const openApi = new FeishuOpenApi(transport);
  const reactionId = await openApi.addReaction({
    accessToken: "t-1",
    messageId: "om-1",
    emojiType: "Typing",
  });
  expect(reactionId).toBe("re-1");
  expect(requests[0]!.body).toEqual({ reaction_type: { emoji_type: "Typing" } });
  await openApi.removeReaction({
    accessToken: "t-1",
    messageId: "om-1",
    reactionId: "re-1",
  });
  expect(requests[1]!.method).toBe("DELETE");
});

test("finds the app reaction by emoji and treats an already-removed reaction as success", async () => {
  const { transport, requests } = fakeTransport({
    "/open-apis/im/v1/messages/om-1/reactions": {
      payload: {
        code: 0,
        data: {
          items: [
            { reaction_id: "re-user", operator: { operator_type: "user" } },
            {
              reaction_id: "re-other-app",
              operator: { operator_type: "app", operator_id: "other-app" },
            },
            {
              reaction_id: "re-app",
              operator: { operator_type: "app", operator_id: "app-id" },
            },
          ],
          has_more: false,
          page_token: "",
        },
      },
    },
    "/open-apis/im/v1/messages/om-1/reactions/re-app": {
      payload: { code: 230011, msg: "reaction not found", data: {} },
    },
  });
  const openApi = new FeishuOpenApi(transport);
  expect(await openApi.findOwnReaction({
    accessToken: "t-1",
    messageId: "om-1",
    emojiType: "Typing",
    appId: "app-id",
  })).toBe("re-app");
  expect(requests[0]!.url).toContain("reaction_type=Typing");
  await expect(openApi.removeReaction({
    accessToken: "t-1",
    messageId: "om-1",
    reactionId: "re-app",
  })).resolves.toBeUndefined();
});

test("does not treat unrelated not-found wording as a removed reaction", async () => {
  const { transport } = fakeTransport({
    "/open-apis/im/v1/messages/om-1/reactions/re-app": {
      payload: { code: 99991663, msg: "app does not exist", data: {} },
    },
  });
  const openApi = new FeishuOpenApi(transport);
  await expect(openApi.removeReaction({
    accessToken: "t-1",
    messageId: "om-1",
    reactionId: "re-app",
  })).rejects.toThrow("99991663");
});

class FakeWsClient implements FeishuWsClient {
  started = false;
  closed = false;
  current: FeishuConnectionState = "idle";

  async start(): Promise<void> {
    this.started = true;
    this.current = "connected";
  }

  close(): void {
    this.closed = true;
    this.current = "idle";
  }

  state(): FeishuConnectionState {
    return this.current;
  }
}

const connection: ChannelConnection = {
  connectionId: "f1",
  provider: "feishu",
  displayName: "Feishu A",
  clientId: "app-id",
  robotCode: "app-id",
  secretRef: "feishu/f1",
  secretGeneration: 1,
  enabled: true,
  revision: 1,
  healthState: "stopped",
  healthDetail: "",
  healthCheckedAt: 0,
  defaultAgentId: null,
  streamingCardTemplateId: "cardkit",
  codingCardTemplateId: null,
  streamingCardContentKey: "content",
  reactionEmoji: "Typing",
};

const target = {
  connectionId: "f1",
  conversationId: "oc-1",
  conversationKind: "group" as const,
  senderId: "ou-sender",
  inboundTransportEventId: "om-1",
};

function fakeFeishuOpenApi(
  overrides: Partial<FeishuOpenApiPort> = {},
): FeishuOpenApiPort {
  return {
    sendMessage: async () => "om-send",
    addReaction: async () => "re-1",
    findOwnReaction: async () => null,
    removeReaction: async () => {},
    createCard: async () => "card-1",
    deliverCard: async () => "om-card",
    updateCardContent: async () => {},
    finishCard: async () => {},
    sendFinalizedReply: async () => "om-finalized",
    uploadFile: async () => "file-key",
    sendFileMessage: async () => "om-file",
    downloadMessageResource: async () => ({
      mime: "application/octet-stream",
      bytes: new Uint8Array([1, 2, 3]),
    }),
    ...overrides,
  };
}

interface AdapterHarness {
  adapter: FeishuAdapter;
  client: FakeWsClient;
  accepted: ChannelEvent[];
  tokenRequests: unknown[];
  deliver: (data: unknown) => Promise<void>;
  setNow: (value: number) => void;
}

function harness(
  openApi: Partial<FeishuOpenApiPort> = {},
  expiresInSeconds = 7_200,
): AdapterHarness {
  const client = new FakeWsClient();
  const accepted: ChannelEvent[] = [];
  const tokenRequests: unknown[] = [];
  let handler: FeishuMessageHandler = async () => {};
  let nowMs = RECEIVED_AT;
  const adapter = new FeishuAdapter({
    credentials: {
      getDingTalkSecret: () => ({ value: "app-secret", generation: 1 }),
    },
    acceptInbound: async (event) => {
      accepted.push(event);
      return { inboxId: "inbox-1", duplicate: false };
    },
    openApi: fakeFeishuOpenApi(openApi),
    clientFactory: (_connection, _secret, onMessage) => {
      handler = onMessage;
      return client;
    },
    tokenFetcher: async (input) => {
      tokenRequests.push(input);
      return { value: "tenant-token", expiresInSeconds };
    },
    now: () => nowMs,
  });
  return {
    adapter,
    client,
    accepted,
    tokenRequests,
    deliver: (data) => handler(data),
    setNow: (value) => {
      nowMs = value;
    },
  };
}

test("connects, accepts inbound events, and mirrors the socket state", async () => {
  const h = harness();
  await h.adapter.connect(connection);
  expect(h.client.started).toBe(true);
  expect(h.adapter.health("f1").state).toBe("ready");
  await h.deliver(inboundText());
  expect(h.accepted).toHaveLength(1);
  expect(h.accepted[0]!.text).toBe("帮我总结一下");
  h.client.current = "reconnecting";
  expect(h.adapter.health("f1")).toMatchObject({
    state: "connecting",
    detail: "reconnecting",
  });
  h.client.current = "failed";
  expect(h.adapter.health("f1").state).toBe("degraded");
  await h.adapter.disconnect("f1");
  expect(h.client.closed).toBe(true);
  expect(h.adapter.health("f1").state).toBe("stopped");
});

test("rejects foreign providers and credential generation mismatches", async () => {
  const h = harness();
  await expect(
    h.adapter.connect({ ...connection, provider: "dingtalk" }),
  ).rejects.toThrow("unsupported channel provider");
  await expect(
    h.adapter.connect({ ...connection, secretGeneration: 2 }),
  ).rejects.toThrow("credential generation mismatch");
});

test("caches the tenant token until the refresh margin lapses", async () => {
  const sends: unknown[] = [];
  const h = harness({
    sendMessage: async (input) => {
      sends.push(input);
      return "om-send";
    },
  });
  await h.adapter.connect(connection);
  await h.adapter.send(target, { format: "text", text: "一" });
  await h.adapter.send(target, { format: "text", text: "二" });
  expect(h.tokenRequests).toHaveLength(1);
  expect(h.tokenRequests[0]).toEqual({ appId: "app-id", appSecret: "app-secret" });
  expect(sends[0]).toMatchObject({
    accessToken: "tenant-token",
    receiveId: "oc-1",
    receiveIdType: "chat_id",
  });
  // 7200s lifetime minus the 5-minute margin.
  h.setNow(RECEIVED_AT + 6_900_001);
  await h.adapter.send(target, { format: "text", text: "三" });
  expect(h.tokenRequests).toHaveLength(2);
});

test("uses originator addressing only when the message effect requests it", async () => {
  const sends: unknown[] = [];
  const h = harness({
    sendMessage: async (input) => {
      sends.push(input);
      return "om-send";
    },
  });
  await h.adapter.connect(connection);

  await h.adapter.send(target, { format: "text", text: "source" });
  await h.adapter.send(
    { ...target, conversationKind: "direct", addressing: "originator" },
    { format: "text", text: "detail" },
  );

  expect(sends[0]).toMatchObject({
    receiveId: "oc-1",
    receiveIdType: "chat_id",
  });
  expect(sends[1]).toMatchObject({
    receiveId: "ou-sender",
    receiveIdType: "open_id",
  });
});

test("wraps send failures with the delivery classification and redacts secrets", async () => {
  const h = harness({
    sendMessage: async () => {
      throw new FeishuDeliveryError("permanent", "bad receive_id app-secret leaked");
    },
  });
  await h.adapter.connect(connection);
  let failure: unknown = null;
  try {
    await h.adapter.send(target, { format: "text", text: "x" });
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(ChannelSendError);
  expect((failure as ChannelSendError).classification).toBe("permanent");
  expect((failure as ChannelSendError).message).not.toContain("app-secret");
});

test("returns a durable reaction id that removes the reaction after restart", async () => {
  const added: unknown[] = [];
  const removed: unknown[] = [];
  const h = harness({
    addReaction: async (input) => {
      added.push(input);
      return "re-9";
    },
    removeReaction: async (input) => {
      removed.push(input);
    },
  });
  await h.adapter.connect(connection);
  await h.adapter.removeReaction(target);
  expect(removed).toHaveLength(0);
  const reactionReceipt = await h.adapter.react(target);
  expect(reactionReceipt).toBe("re-9");
  expect(added[0]).toMatchObject({ messageId: "om-1", emojiType: "Typing" });
  const restarted = harness({
    removeReaction: async (input) => {
      removed.push(input);
    },
  });
  await restarted.adapter.connect(connection);
  await restarted.adapter.removeReaction(target, reactionReceipt);
  expect(removed[0]).toMatchObject({ messageId: "om-1", reactionId: "re-9" });
});

test("recovers a reaction receipt after the provider committed but its acknowledgement was lost", async () => {
  let lookups = 0;
  let adds = 0;
  const first = harness({
    findOwnReaction: async () => (++lookups === 1 ? null : "re-recovered"),
    addReaction: async () => {
      adds += 1;
      throw new Error("response lost");
    },
  });
  await first.adapter.connect(connection);
  expect(await first.adapter.react(target)).toBe("re-recovered");
  expect(adds).toBe(1);

  const restarted = harness({
    findOwnReaction: async () => "re-recovered",
    addReaction: async () => {
      adds += 1;
      return "unexpected";
    },
  });
  await restarted.adapter.connect(connection);
  expect(await restarted.adapter.react(target)).toBe("re-recovered");
  expect(adds).toBe(1);
});

test("reports an unknown outcome when both create acknowledgement and recovery lookup fail", async () => {
  let lookups = 0;
  const h = harness({
    findOwnReaction: async () => {
      lookups += 1;
      if (lookups === 1) return null;
      throw new FeishuOpenApiError("transient", 503, 230099, "lookup unavailable");
    },
    addReaction: async () => {
      throw new Error("create acknowledgement lost");
    },
  });
  await h.adapter.connect(connection);
  let failure: unknown = null;
  try {
    await h.adapter.react(target);
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(ChannelReactionError);
  expect((failure as ChannelReactionError).outcome).toBe("unknown");
});

test("does not create a reaction when ownership lookup fails transiently", async () => {
  let adds = 0;
  const h = harness({
    findOwnReaction: async () => {
      throw new FeishuOpenApiError("transient", 503, 230099, "lookup unavailable");
    },
    addReaction: async () => {
      adds += 1;
      return "unexpected";
    },
  });
  await h.adapter.connect(connection);
  await expect(h.adapter.react(target)).rejects.toThrow("lookup unavailable");
  expect(adds).toBe(0);
});

test("creates a reaction when lookup is denied only because the read scope is absent", async () => {
  let adds = 0;
  const h = harness({
    findOwnReaction: async () => {
      throw new FeishuOpenApiError(
        "permission_denied",
        403,
        99991672,
        "missing reaction read scope",
      );
    },
    addReaction: async () => {
      adds += 1;
      return "re-created";
    },
  });
  await h.adapter.connect(connection);
  expect(await h.adapter.react(target)).toBe("re-created");
  expect(adds).toBe(1);
});

test("removes an unpersisted app reaction by looking it up after restart", async () => {
  const removed: unknown[] = [];
  const restarted = harness({
    findOwnReaction: async () => "re-recovered",
    removeReaction: async (input) => {
      removed.push(input);
    },
  });
  await restarted.adapter.connect(connection);
  await restarted.adapter.removeReaction(target);
  expect(removed[0]).toMatchObject({ messageId: "om-1", reactionId: "re-recovered" });
});

test("streams over cardkit with monotonic sequences and final settlement", async () => {
  const updates: Parameters<FeishuOpenApiPort["updateCardContent"]>[0][] = [];
  const finishes: Parameters<FeishuOpenApiPort["finishCard"]>[0][] = [];
  const delivered: unknown[] = [];
  const h = harness({
    deliverCard: async (input) => {
      delivered.push(input);
      return "om-card";
    },
    updateCardContent: async (input) => {
      updates.push(input);
    },
    finishCard: async (input) => {
      finishes.push(input);
    },
  });
  await h.adapter.connect(connection);
  await h.adapter.startStream({
    target,
    streamId: "stream-1",
    templateId: "cardkit",
    contentKey: "content",
    content: "…",
    title: "帮我总结一下",
    feedbackEnabled: true,
  });
  expect(delivered[0]).toMatchObject({ receiveId: "oc-1", receiveIdType: "chat_id" });
  await h.adapter.updateStream({
    connectionId: "f1",
    streamId: "stream-1",
    operationId: "op-1",
    contentKey: "content",
    content: "部分",
    full: true,
    final: false,
    error: false,
  });
  await h.adapter.updateStream({
    connectionId: "f1",
    streamId: "stream-1",
    operationId: "op-2",
    contentKey: "content",
    content: "完整回答",
    full: true,
    final: true,
    error: false,
  });
  expect(updates.map((item) => item.sequence)).toEqual([1, 2]);
  expect(finishes).toEqual([
    { accessToken: "tenant-token", cardId: "card-1", content: "完整回答", sequence: 3, operationId: "op-2-final" },
  ]);
  await expect(
    h.adapter.updateStream({
      connectionId: "f1",
      streamId: "stream-1",
      operationId: "op-3",
      contentKey: "content",
      content: "x",
      full: true,
      final: false,
      error: false,
    }),
  ).rejects.toThrow("is not active");
});

test("verifies the stream template against the connection configuration", async () => {
  const h = harness();
  await h.adapter.connect(connection);
  await expect(
    h.adapter.startStream({
      target,
      streamId: "stream-1",
      templateId: "other-template",
      contentKey: "content",
      content: "…",
      title: "帮我总结一下",
      feedbackEnabled: true,
    }),
  ).rejects.toThrow("configuration mismatch");
});

test("advertises capabilities from the connection configuration", async () => {
  const h = harness();
  await h.adapter.connect(connection);
  expect(h.adapter.capabilities("f1")).toEqual({
    reaction: true,
    streamingMessage: true,
    directSend: true,
    nativeReply: true,
    finalizedResultCard: true,
    feedbackActions: true,
    templateRevision: "cardkit",
    templateDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
  });
  expect(h.adapter.capabilities("unknown").reaction).toBe(false);
});

test("uses the native message reply surface for finalized results", async () => {
  const replies: unknown[] = [];
  const h = harness({
    sendFinalizedReply: async (input) => {
      replies.push(input);
      return "om-finalized";
    },
  });
  await h.adapter.connect(connection);
  const receipt = await h.adapter.sendFinalized({
    target,
    idempotencyKey: "delivery-1",
    replyToMessageId: "om-source",
    presentation: { kind: "text", text: "收到", format: "text" },
  });
  expect(receipt).toEqual({ providerMessageId: "om-finalized", mode: "native_reply" });
  expect(replies).toEqual([expect.objectContaining({
    replyToMessageId: "om-source",
    idempotencyKey: "delivery-1",
  })]);
});

test("sendFile uploads the bytes and delivers a native file message", async () => {
  const uploads: unknown[] = [];
  const fileSends: unknown[] = [];
  const h = harness({
    uploadFile: async (input) => {
      uploads.push(input);
      return "file-key-1";
    },
    sendFileMessage: async (input) => {
      fileSends.push(input);
      return "om-file";
    },
  });
  await h.adapter.connect(connection);
  const receipt = await h.adapter.sendFile({
    target,
    filename: "report.pdf",
    contentType: "application/pdf",
    data: new Uint8Array([9, 9]),
  });
  expect(receipt).toEqual({ providerMessageId: "om-file", mode: "proactive" });
  expect(uploads).toEqual([expect.objectContaining({
    accessToken: "tenant-token",
    filename: "report.pdf",
  })]);
  expect(fileSends).toEqual([{
    accessToken: "tenant-token",
    receiveId: "oc-1",
    receiveIdType: "chat_id",
    fileKey: "file-key-1",
  }]);
});

test("fetchInboundMedia downloads the message resource relative to its message", async () => {
  const downloads: unknown[] = [];
  const h = harness({
    downloadMessageResource: async (input) => {
      downloads.push(input);
      return { mime: "application/pdf", bytes: new Uint8Array([7]) };
    },
  });
  await h.adapter.connect(connection);
  const media = await h.adapter.fetchInboundMedia({
    connectionId: "f1",
    downloadCode: "file-key-9",
    kind: "file",
    messageId: "om-42",
  });
  expect(media.mime).toBe("application/pdf");
  expect([...media.bytes]).toEqual([7]);
  expect(downloads).toEqual([{
    accessToken: "tenant-token",
    messageId: "om-42",
    fileKey: "file-key-9",
    kind: "file",
  }]);
});

test("fetchInboundMedia rejects an image kind whose declared mime is not an image", async () => {
  const h = harness();
  await h.adapter.connect(connection);
  await expect(h.adapter.fetchInboundMedia({
    connectionId: "f1",
    downloadCode: "file-key-9",
    kind: "image",
    messageId: "om-42",
  })).rejects.toMatchObject({ stage: "download_bytes", reason: "unsupported_format" });
});

test("fetchInboundMedia reports unavailable without the originating message id", async () => {
  const h = harness();
  await h.adapter.connect(connection);
  await expect(h.adapter.fetchInboundMedia({
    connectionId: "f1",
    downloadCode: "file-key-9",
    kind: "file",
  })).rejects.toMatchObject({ stage: "adapter", reason: "unavailable" });
});

test("downloadMessageResource requests the documented resource type", async () => {
  const urls: string[] = [];
  const transport: FeishuFetch = async (url) => {
    urls.push(url);
    return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
      status: 200,
      headers: { "content-type": "image/png" },
    });
  };
  const openApi = new FeishuOpenApi(transport);
  const media = await openApi.downloadMessageResource({
    accessToken: "t-1",
    messageId: "om-1",
    fileKey: "key-1",
    kind: "image",
  });
  expect(media.mime).toBe("image/png");
  const url = new URL(urls[0]!);
  expect(url.pathname).toBe("/open-apis/im/v1/messages/om-1/resources/key-1");
  expect(url.searchParams.get("type")).toBe("image");
});
