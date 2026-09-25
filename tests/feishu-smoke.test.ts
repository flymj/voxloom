import { expect, test } from "bun:test";

import { FEISHU_SMOKE_MESSAGE, runFeishuSmoke } from "../src/channels/feishu/smoke.ts";
import type {
  FeishuCardCreate,
  FeishuCardDeliver,
  FeishuCardFinish,
  FeishuMessageSend,
  FeishuOpenApiPort,
  FeishuTenantTokenInput,
} from "../src/channels/feishu/openapi.ts";

function fakeOpenApi(): {
  port: FeishuOpenApiPort;
  sends: FeishuMessageSend[];
  creates: FeishuCardCreate[];
  delivers: FeishuCardDeliver[];
  finishes: FeishuCardFinish[];
} {
  const sends: FeishuMessageSend[] = [];
  const creates: FeishuCardCreate[] = [];
  const delivers: FeishuCardDeliver[] = [];
  const finishes: FeishuCardFinish[] = [];
  const port: FeishuOpenApiPort = {
    async sendMessage(input) {
      sends.push(input);
      return "text-receipt";
    },
    async addReaction() {
      throw new Error("smoke must not use inbound reactions");
    },
    async findOwnReaction() {
      throw new Error("smoke must not use inbound reactions");
    },
    async removeReaction() {
      throw new Error("smoke must not use inbound reactions");
    },
    async createCard(input) {
      creates.push(input);
      return "card-1";
    },
    async deliverCard(input) {
      delivers.push(input);
      return "card-receipt";
    },
    async updateCardContent() {
      throw new Error("smoke must finish the card in one shot");
    },
    async finishCard(input) {
      finishes.push(input);
    },
    async sendFinalizedReply() {
      return "om-finalized";
    },
    async uploadFile() {
      throw new Error("smoke must not upload files");
    },
    async sendFileMessage() {
      throw new Error("smoke must not send file messages");
    },
    async downloadMessageResource() {
      return { mime: "application/octet-stream", bytes: new Uint8Array([1, 2, 3]) };
    },
  };
  return { port, sends, creates, delivers, finishes };
}

test("delivers the fixed emoji as a card to one user", async () => {
  const openApi = fakeOpenApi();
  const tokenRequests: FeishuTenantTokenInput[] = [];
  const result = await runFeishuSmoke({
    connection: {
      clientId: "app-id",
      streamingCardTemplateId: "cardkit",
      streamingCardContentKey: "content",
    },
    clientSecret: "app-secret",
    target: { kind: "direct", userId: "ou-9" },
    openApi: openApi.port,
    tokenFetch: async (input) => {
      tokenRequests.push(input);
      return { value: "token-1", expiresInSeconds: 7_200 };
    },
  });
  expect(tokenRequests).toEqual([{ appId: "app-id", appSecret: "app-secret" }]);
  expect(openApi.sends).toHaveLength(0);
  expect(openApi.creates).toEqual([
    {
      accessToken: "token-1",
      contentKey: "content",
      content: FEISHU_SMOKE_MESSAGE.text,
      title: "VoxLoom 渠道测试",
      responseId: expect.stringMatching(/^smoke-/),
      feedbackEnabled: false,
    },
  ]);
  expect(openApi.delivers).toEqual([
    {
      accessToken: "token-1",
      receiveId: "ou-9",
      receiveIdType: "open_id",
      cardId: "card-1",
    },
  ]);
  expect(openApi.finishes).toEqual([
    {
      accessToken: "token-1",
      cardId: "card-1",
      content: FEISHU_SMOKE_MESSAGE.text,
      sequence: 1,
      operationId: "smoke-card-1-final",
    },
  ]);
  expect(result).toMatchObject({
    ok: true,
    via: "card",
    providerMessageId: "card-receipt",
  });
});

test("delivers the smoke card to a group conversation", async () => {
  const openApi = fakeOpenApi();
  const result = await runFeishuSmoke({
    connection: {
      clientId: "app-id",
      streamingCardTemplateId: "cardkit",
      streamingCardContentKey: "content",
    },
    clientSecret: "app-secret",
    target: { kind: "group", conversationId: "oc-1" },
    openApi: openApi.port,
    tokenFetch: async () => ({ value: "token-1", expiresInSeconds: 7_200 }),
  });
  expect(openApi.delivers[0]).toMatchObject({
    receiveId: "oc-1",
    receiveIdType: "chat_id",
  });
  expect(result.via).toBe("card");
});

test("falls back to a text message when the streaming template is cleared", async () => {
  const openApi = fakeOpenApi();
  const result = await runFeishuSmoke({
    connection: {
      clientId: "app-id",
      streamingCardTemplateId: null,
      streamingCardContentKey: "content",
    },
    clientSecret: "app-secret",
    target: { kind: "group", conversationId: "oc-1" },
    openApi: openApi.port,
    tokenFetch: async () => ({ value: "token-1", expiresInSeconds: 7_200 }),
  });
  expect(openApi.creates).toHaveLength(0);
  expect(openApi.sends).toEqual([
    {
      accessToken: "token-1",
      receiveId: "oc-1",
      receiveIdType: "chat_id",
      message: FEISHU_SMOKE_MESSAGE,
    },
  ]);
  expect(result).toMatchObject({
    ok: true,
    via: "text",
    providerMessageId: "text-receipt",
    message: { format: "text" },
  });
  expect(result.message.text).toContain("🤖");
});

test("sends the text fallback directly to one user", async () => {
  const openApi = fakeOpenApi();
  const result = await runFeishuSmoke({
    connection: {
      clientId: "app-id",
      streamingCardTemplateId: "",
      streamingCardContentKey: "content",
    },
    clientSecret: "app-secret",
    target: { kind: "direct", userId: "ou-9" },
    openApi: openApi.port,
    tokenFetch: async () => ({ value: "token-2", expiresInSeconds: 7_200 }),
  });
  expect(openApi.sends[0]).toMatchObject({
    accessToken: "token-2",
    receiveId: "ou-9",
    receiveIdType: "open_id",
  });
  expect(result.via).toBe("text");
});

test("refuses to run without a stored credential", async () => {
  const openApi = fakeOpenApi();
  await expect(
    runFeishuSmoke({
      connection: {
        clientId: "app-id",
        streamingCardTemplateId: "cardkit",
        streamingCardContentKey: "content",
      },
      clientSecret: "  ",
      target: { kind: "group", conversationId: "oc-1" },
      openApi: openApi.port,
      tokenFetch: async () => ({ value: "token", expiresInSeconds: 7_200 }),
    }),
  ).rejects.toThrow("Feishu App Secret is unavailable");
  expect(openApi.sends.length).toBe(0);
  expect(openApi.creates.length).toBe(0);
});
