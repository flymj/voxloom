import { expect, test } from "bun:test";

import {
  DingTalkAdapter,
  type DingTalkStreamClient,
  type DingTalkStreamFrame,
} from "../src/channels/dingtalk/adapter.ts";
import { DingTalkOpenApi } from "../src/channels/dingtalk/openapi.ts";
import { normalizeDingTalkCallback } from "../src/channels/dingtalk/payload.ts";
import type { ChannelConnection } from "../src/domain.ts";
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
};

test("persists a callback before ACK and uses its ephemeral reply capability", async () => {
  const order: string[] = [];
  const client = new FakeStreamClient();
  const fetches: Array<{ url: string; body: string; redirect: string }> = [];
  const adapter = new DingTalkAdapter({
    credentials: {
      getDingTalkSecret: () => ({ value: "client-secret", generation: 1 }),
    },
    acceptInbound: async () => {
      order.push("persist");
      return { inboxId: "inbox-1", duplicate: false };
    },
    openApi: { sendGroup: async () => "proactive-id" },
    clientFactory: () => client,
    fetcher: async (input, init) => {
      fetches.push({
        url: String(input),
        body: String(init?.body ?? ""),
        redirect: String(init?.redirect ?? "follow"),
      });
      return new Response("{}", { status: 200 });
    },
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
      inboundTransportEventId: "msg-1",
    },
    { format: "text", text: "处理好了" },
  );
  expect(receipt.mode).toBe("reply_capability");
  expect(fetches[0]?.url).toStartWith("https://api.dingtalk.com/");
  expect(fetches[0]?.body).toContain("处理好了");
  expect(fetches[0]?.redirect).toBe("error");
});

test("falls back to proactive delivery and caches access tokens", async () => {
  const client = new FakeStreamClient();
  const proactive: unknown[] = [];
  const adapter = new DingTalkAdapter({
    credentials: {
      getDingTalkSecret: () => ({ value: "client-secret", generation: 1 }),
    },
    acceptInbound: async () => ({ inboxId: "inbox-1", duplicate: true }),
    openApi: {
      sendGroup: async (input) => {
        proactive.push(input);
        return `query-${proactive.length}`;
      },
    },
    clientFactory: () => client,
    now: () => 1_787_159_000_000,
  });
  await adapter.connect(connection);

  const target = {
    connectionId: "c1",
    conversationId: "cid-group-1",
    inboundTransportEventId: "missing-capability",
  };
  expect((await adapter.send(target, { format: "markdown", text: "**完成**" })).mode).toBe(
    "proactive",
  );
  await adapter.send(
    { ...target, inboundTransportEventId: "another-message" },
    { format: "text", text: "完成" },
  );

  expect(client.tokenReads).toBe(1);
  expect(proactive).toHaveLength(2);
  expect(JSON.stringify(proactive)).not.toContain("client-secret");
});

test("builds the official proactive group request and checks its receipt", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const api = new DingTalkOpenApi({
    orgGroupSendWithOptions: async (request, headers, runtime) => {
      calls.push({ request, headers, runtime });
      return { statusCode: 200, body: { processQueryKey: "query-key" } };
    },
  });

  const receipt = await api.sendGroup({
    accessToken: "access-token",
    robotCode: "robot-1",
    conversationId: "cid-group-1",
    message: { format: "markdown", text: "**完成**" },
  });

  expect(receipt).toBe("query-key");
  expect(JSON.stringify(calls[0]?.request)).toContain("sampleMarkdown");
  expect(JSON.stringify(calls[0]?.request)).toContain("cid-group-1");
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
    openApi: { sendGroup: async () => "unused" },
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
    openApi: { sendGroup: async () => "unused" },
    clientFactory: () => client,
  });
  await adapter.connect(connection);

  let message = "";
  try {
    await adapter.send(
      {
        connectionId: "c1",
        conversationId: "cid-group-1",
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
