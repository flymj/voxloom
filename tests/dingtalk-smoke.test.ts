import { expect, test } from "bun:test";

import { runDingTalkSmoke, SMOKE_MESSAGE } from "../src/channels/dingtalk/smoke.ts";
import type {
  DingTalkOpenApiPort,
  ProactiveDirectSend,
  ProactiveGroupSend,
} from "../src/channels/dingtalk/openapi.ts";

function fakeOpenApi(): {
  port: DingTalkOpenApiPort;
  groups: ProactiveGroupSend[];
  directs: ProactiveDirectSend[];
} {
  const groups: ProactiveGroupSend[] = [];
  const directs: ProactiveDirectSend[] = [];
  const port: DingTalkOpenApiPort = {
    async sendGroup(input) {
      groups.push(input);
      return "group-receipt";
    },
    async sendDirect(input) {
      directs.push(input);
      return "direct-receipt";
    },
    async replyEmotion() {
      throw new Error("smoke must not use inbound reactions");
    },
    async recallEmotion() {
      throw new Error("smoke must not use inbound reactions");
    },
    async createStream() {
      throw new Error("smoke must not create streaming cards");
    },
    async updateStream() {
      throw new Error("smoke must not update streaming cards");
    },
  };
  return { port, groups, directs };
}

test("sends the fixed emoji message to a group with a fresh access token", async () => {
  const openApi = fakeOpenApi();
  const tokenRequests: Array<{ clientId: string; clientSecret: string }> = [];
  const result = await runDingTalkSmoke({
    connection: { clientId: "app-key", robotCode: "robot-1" },
    clientSecret: "app-secret",
    target: { kind: "group", conversationId: "cid-1" },
    openApi: openApi.port,
    accessTokenFetch: async (input) => {
      tokenRequests.push(input);
      return "token-1";
    },
  });
  expect(tokenRequests).toEqual([{ clientId: "app-key", clientSecret: "app-secret" }]);
  expect(openApi.groups).toEqual([
    {
      accessToken: "token-1",
      robotCode: "robot-1",
      conversationId: "cid-1",
      message: SMOKE_MESSAGE,
    },
  ]);
  expect(result).toMatchObject({
    ok: true,
    providerMessageId: "group-receipt",
    message: { format: "text" },
  });
  expect(result.message.text).toContain("🤖");
});

test("sends the fixed emoji message directly to one user", async () => {
  const openApi = fakeOpenApi();
  const result = await runDingTalkSmoke({
    connection: { clientId: "app-key", robotCode: "robot-1" },
    clientSecret: "app-secret",
    target: { kind: "direct", userId: "staff-9" },
    openApi: openApi.port,
    accessTokenFetch: async () => "token-2",
  });
  expect(openApi.directs).toEqual([
    {
      accessToken: "token-2",
      robotCode: "robot-1",
      senderId: "staff-9",
      message: SMOKE_MESSAGE,
    },
  ]);
  expect(result.providerMessageId).toBe("direct-receipt");
});

test("refuses to run without a stored credential", async () => {
  const openApi = fakeOpenApi();
  await expect(
    runDingTalkSmoke({
      connection: { clientId: "app-key", robotCode: "robot-1" },
      clientSecret: "  ",
      target: { kind: "group", conversationId: "cid-1" },
      openApi: openApi.port,
      accessTokenFetch: async () => "token",
    }),
  ).rejects.toThrow("ClientSecret is unavailable");
  expect(openApi.groups.length).toBe(0);
});
