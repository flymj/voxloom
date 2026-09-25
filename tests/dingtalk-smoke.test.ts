import { expect, test } from "bun:test";

import { runDingTalkSmoke, SMOKE_MESSAGE } from "../src/channels/dingtalk/smoke.ts";
import { DINGTALK_BUILTIN_QA_CARD_TEMPLATE_ID } from "../src/domain.ts";
import type {
  DingTalkOpenApiPort,
  ProactiveDirectSend,
  ProactiveGroupSend,
} from "../src/channels/dingtalk/openapi.ts";
import type {
  DingTalkStreamCreate,
  DingTalkStreamUpdate,
} from "../src/channels/dingtalk/openapi.ts";

function fakeOpenApi(): {
  port: DingTalkOpenApiPort;
  groups: ProactiveGroupSend[];
  directs: ProactiveDirectSend[];
  streams: DingTalkStreamCreate[];
  updates: DingTalkStreamUpdate[];
} {
  const groups: ProactiveGroupSend[] = [];
  const directs: ProactiveDirectSend[] = [];
  const streams: DingTalkStreamCreate[] = [];
  const updates: DingTalkStreamUpdate[] = [];
  const port: DingTalkOpenApiPort = {
    async sendGroup(input) {
      groups.push(input);
      return "group-receipt";
    },
    async sendDirect(input) {
      directs.push(input);
      return "direct-receipt";
    },
    async sendFileMessage() {
      throw new Error("smoke must not send file messages");
    },
    async replyEmotion() {
      throw new Error("smoke must not use inbound reactions");
    },
    async recallEmotion() {
      throw new Error("smoke must not use inbound reactions");
    },
    async createStream(input) {
      streams.push(input);
    },
    async updateStream(input) {
      updates.push(input);
    },
    async sendFinalizedCard(input) {
      return input.responseId;
    },
    async uploadMedia() {
      return "media-id";
    },
    async updateCardParams() {},
  };
  return { port, groups, directs, streams, updates };
}

test("delivers the fixed emoji as a card when the channel has a template", async () => {
  const openApi = fakeOpenApi();
  const tokenRequests: Array<{ clientId: string; clientSecret: string }> = [];
  const result = await runDingTalkSmoke({
    connection: {
      clientId: "app-key",
      robotCode: "robot-1",
      streamingCardTemplateId: "template-1",
      streamingCardContentKey: "content",
    },
    clientSecret: "app-secret",
    target: { kind: "direct", userId: "staff-9" },
    openApi: openApi.port,
    accessTokenFetch: async (input) => {
      tokenRequests.push(input);
      return "token-1";
    },
  });
  expect(tokenRequests).toEqual([{ clientId: "app-key", clientSecret: "app-secret" }]);
  expect(openApi.directs).toHaveLength(0);
  expect(openApi.streams).toHaveLength(1);
  expect(openApi.updates).toHaveLength(1);
  expect(openApi.streams[0]).toMatchObject({
    conversationKind: "direct",
    senderId: "staff-9",
    templateId: "template-1",
    contentKey: "content",
    content: SMOKE_MESSAGE.text,
  });
  expect(openApi.updates[0]).toMatchObject({
    streamId: openApi.streams[0]!.streamId,
    content: SMOKE_MESSAGE.text,
    final: true,
  });
  expect(result).toMatchObject({
    ok: true,
    via: "card",
    providerMessageId: openApi.streams[0]!.streamId,
  });
});

test("delivers the smoke card to a group conversation", async () => {
  const openApi = fakeOpenApi();
  const result = await runDingTalkSmoke({
    connection: {
      clientId: "app-key",
      robotCode: "robot-1",
      streamingCardTemplateId: "template-1",
      streamingCardContentKey: "content",
    },
    clientSecret: "app-secret",
    target: { kind: "group", conversationId: "cid-1" },
    openApi: openApi.port,
    accessTokenFetch: async () => "token-1",
  });
  expect(openApi.groups).toHaveLength(0);
  expect(openApi.streams[0]).toMatchObject({
    conversationKind: "group",
    conversationId: "cid-1",
  });
  expect(result.via).toBe("card");
});

test("sends the fixed emoji message to a group with a fresh access token", async () => {
  const openApi = fakeOpenApi();
  const tokenRequests: Array<{ clientId: string; clientSecret: string }> = [];
  const result = await runDingTalkSmoke({
    connection: {
      clientId: "app-key",
      robotCode: "robot-1",
      streamingCardTemplateId: null,
      streamingCardContentKey: "content",
    },
    clientSecret: "app-secret",
    target: { kind: "group", conversationId: "cid-1" },
    openApi: openApi.port,
    accessTokenFetch: async (input) => {
      tokenRequests.push(input);
      return "token-1";
    },
  });
  expect(tokenRequests).toEqual([{ clientId: "app-key", clientSecret: "app-secret" }]);
  expect(openApi.groups).toHaveLength(0);
  expect(openApi.streams).toHaveLength(1);
  expect(openApi.streams[0]).toMatchObject({
    conversationKind: "group",
    conversationId: "cid-1",
    templateId: DINGTALK_BUILTIN_QA_CARD_TEMPLATE_ID,
    content: SMOKE_MESSAGE.text,
  });
  expect(result).toMatchObject({
    ok: true,
    via: "card",
    providerMessageId: openApi.streams[0]!.streamId,
    message: { format: "text" },
  });
  expect(result.message.text).toContain("🤖");
});

test("sends the fixed emoji message directly to one user", async () => {
  const openApi = fakeOpenApi();
  const result = await runDingTalkSmoke({
    connection: {
      clientId: "app-key",
      robotCode: "robot-1",
      streamingCardTemplateId: null,
      streamingCardContentKey: "content",
    },
    clientSecret: "app-secret",
    target: { kind: "direct", userId: "staff-9" },
    openApi: openApi.port,
    accessTokenFetch: async () => "token-2",
  });
  expect(openApi.directs).toHaveLength(0);
  expect(openApi.streams).toHaveLength(1);
  expect(openApi.streams[0]).toMatchObject({
    conversationKind: "direct",
    senderId: "staff-9",
    templateId: DINGTALK_BUILTIN_QA_CARD_TEMPLATE_ID,
  });
  expect(result.providerMessageId).toBe(openApi.streams[0]!.streamId);
  expect(result.via).toBe("card");
});

test("surfaces a streaming card creation failure instead of hiding it", async () => {
  const openApi = fakeOpenApi();
  const port: DingTalkOpenApiPort = {
    ...openApi.port,
    async createStream() {
      throw new Error("template not registered for this tenant");
    },
  };
  await expect(
    runDingTalkSmoke({
      connection: {
        clientId: "app-key",
        robotCode: "robot-1",
        streamingCardTemplateId: null,
        streamingCardContentKey: "content",
      },
      clientSecret: "app-secret",
      target: { kind: "group", conversationId: "cid-1" },
      openApi: port,
      accessTokenFetch: async () => "token-3",
    }),
  ).rejects.toThrow("template not registered for this tenant");
  expect(openApi.groups).toHaveLength(0);
  expect(openApi.directs).toHaveLength(0);
});

test("surfaces a streaming card finalize failure after creation", async () => {
  const openApi = fakeOpenApi();
  const port: DingTalkOpenApiPort = {
    ...openApi.port,
    async updateStream() {
      throw new Error("card finalize rejected by provider");
    },
  };
  await expect(
    runDingTalkSmoke({
      connection: {
        clientId: "app-key",
        robotCode: "robot-1",
        streamingCardTemplateId: null,
        streamingCardContentKey: "content",
      },
      clientSecret: "app-secret",
      target: { kind: "group", conversationId: "cid-1" },
      openApi: port,
      accessTokenFetch: async () => "token-4",
    }),
  ).rejects.toThrow("card finalize rejected by provider");
  expect(openApi.streams).toHaveLength(1);
});

test("redacts credentials from surfaced provider errors", async () => {
  const openApi = fakeOpenApi();
  const port: DingTalkOpenApiPort = {
    ...openApi.port,
    async createStream() {
      throw new Error("provider echo app_secret=app-secret Bearer token-5");
    },
  };
  const error = await runDingTalkSmoke({
    connection: {
      clientId: "app-key",
      robotCode: "robot-1",
      streamingCardTemplateId: null,
      streamingCardContentKey: "content",
    },
    clientSecret: "app-secret",
    target: { kind: "group", conversationId: "cid-1" },
    openApi: port,
    accessTokenFetch: async () => "token-5",
  }).catch((value: unknown) => value);
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toContain("[REDACTED]");
  expect((error as Error).message).not.toContain("app-secret");
  expect((error as Error).message).not.toContain("token-5");
});

test("refuses to run without a stored credential", async () => {
  const openApi = fakeOpenApi();
  await expect(
    runDingTalkSmoke({
      connection: {
        clientId: "app-key",
        robotCode: "robot-1",
        streamingCardTemplateId: "template-1",
        streamingCardContentKey: "content",
      },
      clientSecret: "  ",
      target: { kind: "group", conversationId: "cid-1" },
      openApi: openApi.port,
      accessTokenFetch: async () => "token",
    }),
  ).rejects.toThrow("ClientSecret is unavailable");
  expect(openApi.groups.length).toBe(0);
  expect(openApi.streams.length).toBe(0);
});
