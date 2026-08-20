import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import {
  agentCreateSchema,
  channelEventSchema,
  externalConversationKey,
} from "../src/domain.ts";
import { resolvePaths } from "../src/config/paths.ts";

describe("domain boundary", () => {
  test("resolves every persistent path below the selected data directory", () => {
    const paths = resolvePaths("/tmp/voxloom-domain-test");

    expect(paths.registryDb).toBe(join(paths.root, "registry.sqlite"));
    expect(paths.credentialsFile).toBe(join(paths.root, "credentials.json"));
    expect(paths.runtimeDataDir).toBe(join(paths.root, "runtime"));
    expect(paths.workspacesDir).toBe(join(paths.root, "workspaces"));
  });

  test("rejects an Agent capability outside Slice 1", () => {
    expect(() =>
      agentCreateSchema.parse({
        displayName: "Helper",
        instructions: "Answer briefly.",
        modelId: "openai:gpt-5",
        capabilityPacks: ["coding"],
      }),
    ).toThrow();
  });

  test("requires a verified boolean mention", () => {
    expect(() =>
      channelEventSchema.parse({
        provider: "dingtalk",
        connectionId: crypto.randomUUID(),
        transportEventId: "msg-1",
        conversationId: "cid-1",
        conversationKind: "group",
        senderId: "user-1",
        mentioned: "true",
        messageType: "text",
        text: "hello",
        occurredAt: 1,
        receivedAt: 2,
      }),
    ).toThrow();
  });

  test("builds an unambiguous external key", () => {
    expect(externalConversationKey("dingtalk", "conn-1", "cid-1")).toBe(
      "dingtalk\u0000conn-1\u0000cid-1",
    );
  });
});
