import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AdminService,
  type KnowLoomBridgePort,
} from "../src/admin/admin-service.ts";
import { DEFAULT_KNOWLOOM_MCP_URL } from "../src/config/settings.ts";
import { resolvePaths } from "../src/config/paths.ts";
import type { DingTalkSmokeInput } from "../src/channels/dingtalk/smoke.ts";
import { SMOKE_MESSAGE } from "../src/channels/dingtalk/smoke.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface RecordedDispatch {
  method: string;
  params: Record<string, unknown> | undefined;
}

function fixture(options: {
  runtimeResults?: Record<string, Record<string, unknown>>;
  bridge?: KnowLoomBridgePort;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "voxloom-admin-config-"));
  roots.push(root);
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const workspaces = new WorkspaceManager(paths.workspacesDir);
  const credentials = CredentialStore.open(paths.credentialsFile);
  const dispatches: RecordedDispatch[] = [];
  const smokeRuns: DingTalkSmokeInput[] = [];
  const service = new AdminService({
    registry,
    workspaces,
    credentials,
    paths,
    runtimeConfig: async (method, params) => {
      dispatches.push({ method, params });
      return options.runtimeResults?.[method] ?? {};
    },
    ...(options.bridge === undefined
      ? {}
      : { knowloomBridgeFactory: () => options.bridge! }),
    dingTalkSmoke: async (input) => {
      smokeRuns.push(input);
      return {
        ok: true,
        via: "card",
        providerMessageId: "smoke-receipt",
        target: input.target,
        message: SMOKE_MESSAGE,
      };
    },
  });
  return { paths, registry, workspaces, credentials, service, dispatches, smokeRuns };
}

test("bridges model configuration to the runtime.config RPC face", async () => {
  const value = fixture({
    runtimeResults: {
      "runtime.config.get": {
        config: { providers: { demo: { label: "Demo" } }, catalog: {} },
      },
      "runtime.config.test_model": { test: { coding_ready: true } },
    },
  });
  try {
    expect(await value.service.modelConfig()).toEqual({
      providers: { demo: { label: "Demo" } },
      catalog: {},
    });
    await value.service.upsertModelProvider({
      providerId: "demo",
      label: "Demo",
      baseUrl: "https://api.demo/v1",
      apiKey: "sk-demo",
      apiFormat: "openai-responses",
    });
    await value.service.upsertModel({
      modelId: "demo:one",
      providerId: "demo",
      upstreamModel: "one",
      label: "One",
      apiFormat: "openai-responses",
    });
    await value.service.discoverProviderModels("demo");
    await value.service.importProviderModels("demo", true);
    expect(await value.service.testModel("demo:one")).toEqual({
      test: { coding_ready: true },
    });
    await value.service.deleteModel("demo:one");
    await value.service.deleteModelProvider("demo");
    expect(value.dispatches.map((item) => item.method)).toEqual([
      "runtime.config.get",
      "runtime.config.upsert_provider",
      "runtime.config.upsert_model",
      "runtime.config.discover_provider_models",
      "runtime.config.import_provider_models",
      "runtime.config.test_model",
      "runtime.config.delete_model",
      "runtime.config.delete_provider",
    ]);
    expect(value.dispatches[1]!.params).toEqual({
      provider_id: "demo",
      label: "Demo",
      base_url: "https://api.demo/v1",
      api_key: "sk-demo",
      api_format: "openai-responses",
    });
    expect(value.dispatches[2]!.params).toMatchObject({
      model_id: "demo:one",
      provider_id: "demo",
      upstream_model: "one",
      api_format: "openai-responses",
      capabilities: ["text_generation", "streaming", "tool_use"],
    });
    expect(value.dispatches[4]!.params).toEqual({ provider_id: "demo", refresh: true });
  } finally {
    value.workspaces.close();
    value.registry.close();
  }
});

test("upsertModel passes a declared reasoning profile to the Runtime and nothing otherwise", async () => {
  const value = fixture({ runtimeResults: { "runtime.config.upsert_model": { ok: true } } });
  try {
    const model = { modelId: "demo:one", providerId: "demo", upstreamModel: "one", label: "One" };
    await value.service.upsertModel(model);
    await value.service.upsertModel({ ...model, reasoningProfile: { levels: ["none", "low", "high"], default: "low" } });
    await value.service.upsertModel({ ...model, reasoningProfile: { levels: ["low"], offAllowed: false } });
    expect(value.dispatches[0]!.params).not.toHaveProperty("reasoning_profile");
    expect(value.dispatches[1]!.params?.reasoning_profile).toEqual({ param_format: "openai_reasoning_effort", levels: ["none", "low", "high"], default: "low" });
    expect(value.dispatches[2]!.params?.reasoning_profile).toEqual({ param_format: "openai_reasoning_effort", levels: ["low"], off_allowed: false });
  } finally {
    value.workspaces.close();
    value.registry.close();
  }
});

test("persists the knowloom endpoint and queries through the bridge", async () => {
  const queries: Array<Record<string, unknown>> = [];
  const bridge: KnowLoomBridgePort = {
    endpoint: DEFAULT_KNOWLOOM_MCP_URL,
    async status() {
      return {
        endpoint: DEFAULT_KNOWLOOM_MCP_URL,
        reachable: true,
        serverName: "knowloom",
        serverVersion: "1",
        tools: ["list_kbs", "query"],
        detail: "",
      };
    },
    async listKbs() {
      return {
        markdown: "table",
        kbs: [
          {
            name: "Team",
            kbId: "kb_team",
            state: "ready",
            queryable: true,
            docs: 3,
            recipe: "default",
            path: "/kb/team",
          },
        ],
      };
    },
    async query(input) {
      queries.push({ kind: "query", ...input });
      return "deep answer";
    },
    async search(input) {
      queries.push({ kind: "search", ...input });
      return "fast hits";
    },
  };
  const value = fixture({ bridge });
  try {
    expect(value.service.settings().knowloomMcpUrl).toBe(DEFAULT_KNOWLOOM_MCP_URL);
    expect(value.service.settings()).toMatchObject({
      codingBriefTimeoutMs: 30_000,
      codingBriefSettlementMarginMs: 5_000,
      maxConcurrentInbox: 4,
    });
    expect(() => value.service.updateSettings({ knowloomMcpUrl: "not a url" })).toThrow(
      "valid URL",
    );
    const updated = value.service.updateSettings({
      knowloomMcpUrl: "http://127.0.0.1:9200/mcp/",
    });
    expect(updated.knowloomMcpUrl).toBe("http://127.0.0.1:9200/mcp/");
    expect(value.service.settings().knowloomMcpUrl).toBe("http://127.0.0.1:9200/mcp/");
    expect(value.service.updateSettings({
      codingBriefTimeoutMs: 45_000,
      codingBriefSettlementMarginMs: 7_500,
      maxConcurrentInbox: 8,
    })).toMatchObject({
      codingBriefTimeoutMs: 45_000,
      codingBriefSettlementMarginMs: 7_500,
      maxConcurrentInbox: 8,
    });

    expect((await value.service.knowloomStatus()).reachable).toBe(true);
    expect((await value.service.knowloomKbs()).kbs[0]!.kbId).toBe("kb_team");
    const answered = await value.service.knowloomQuery({
      question: "怎么发布?",
      kb: "kb_team",
      mode: "deep",
    });
    expect(answered).toEqual({
      kb: "kb_team",
      question: "怎么发布?",
      markdown: "deep answer",
    });
    await value.service.knowloomQuery({
      question: "关键词",
      kb: "kb_team",
      retrievalOnly: true,
    });
    expect(queries.map((item) => item.kind)).toEqual(["query", "search"]);
    expect(() => value.service.knowloomKbReleases("relative/path")).toThrow(
      "absolute directory",
    );
  } finally {
    value.workspaces.close();
    value.registry.close();
  }
});

test("keeps channel delivery configuration independent from the default Agent binding", () => {
  const value = fixture();
  try {
    const agent = value.registry.createAgent({
      displayName: "Helper",
      instructions: "Answer.",
      modelId: "fixture:model",
    });
    const channel = value.service.createChannel({
      displayName: "DingTalk",
      clientId: "client-1",
      robotCode: "robot-1",
      clientSecret: "secret-1",
    });
    const bound = value.service.setChannelDefaultAgent({
      connectionId: channel.connectionId,
      expectedRevision: channel.revision,
      defaultAgentId: agent.agentId,
    });
    expect(bound.defaultAgentId).toBe(agent.agentId);
    const configured = value.service.configureChannel({
      connectionId: channel.connectionId,
      expectedRevision: bound.revision,
      streamingCardTemplateId: "template-v1",
      codingCardTemplateId: "coding-template-v1",
      streamingCardContentKey: "content",
      reactionEmoji: "👀",
    });
    // Delivery configuration must not clear the independent Agent binding.
    expect(configured.defaultAgentId).toBe(agent.agentId);
    expect(configured.streamingCardTemplateId).toBe("template-v1");
    expect(configured.codingCardTemplateId).toBe("coding-template-v1");
    expect(configured.robotCode).toBe("robot-1");
    const recoded = value.service.configureChannel({
      connectionId: channel.connectionId,
      expectedRevision: configured.revision,
      robotCode: "dingexampleappkey",
      streamingCardTemplateId: configured.streamingCardTemplateId,
      codingCardTemplateId: configured.codingCardTemplateId,
      streamingCardContentKey: configured.streamingCardContentKey,
      reactionEmoji: configured.reactionEmoji,
    });
    expect(recoded.robotCode).toBe("dingexampleappkey");
    expect(recoded.defaultAgentId).toBe(agent.agentId);
    const identity = value.service.configureChannel({
      connectionId: channel.connectionId,
      expectedRevision: recoded.revision,
      displayName: "绿区钉钉",
      clientId: "dingexampleappkey",
      robotCode: "dingexampleappkey",
      clientSecret: "rotated-secret",
      streamingCardTemplateId: recoded.streamingCardTemplateId,
      codingCardTemplateId: recoded.codingCardTemplateId,
      streamingCardContentKey: recoded.streamingCardContentKey,
      reactionEmoji: recoded.reactionEmoji,
    });
    expect(identity).toMatchObject({
      displayName: "绿区钉钉",
      clientId: "dingexampleappkey",
      robotCode: "dingexampleappkey",
      secretGeneration: 2,
      defaultAgentId: agent.agentId,
    });
    expect(JSON.stringify(identity)).not.toContain("rotated-secret");
    expect(
      value.credentials.getDingTalkSecret(
        value.registry.getConnection(channel.connectionId)!.secretRef,
      ),
    ).toMatchObject({ value: "rotated-secret", generation: 2 });
    const cleared = value.service.setChannelDefaultAgent({
      connectionId: channel.connectionId,
      expectedRevision: identity.revision,
      defaultAgentId: null,
    });
    expect(cleared.defaultAgentId).toBeNull();
    expect(cleared.streamingCardTemplateId).toBe("template-v1");
  } finally {
    value.workspaces.close();
    value.registry.close();
  }
});

test("smoke tests a channel against a discovered conversation with the stored secret", async () => {
  const value = fixture();
  try {
    const channel = value.service.createChannel({
      displayName: "DingTalk",
      clientId: "client-1",
      robotCode: "robot-1",
      clientSecret: "secret-1",
    });
    value.registry.discover({
      provider: "dingtalk",
      connectionId: channel.connectionId,
      conversationId: "cid-1",
      conversationKind: "group",
      displayName: "研发群",
      seenAt: 1,
    });
    await expect(
      value.service.smokeTestChannel({
        connectionId: channel.connectionId,
        conversationId: null,
        userId: null,
      }),
    ).rejects.toThrow("exactly one");
    await expect(
      value.service.smokeTestChannel({
        connectionId: channel.connectionId,
        conversationId: "unknown-cid",
        userId: null,
      }),
    ).rejects.toThrow("not discovered");
    const groupResult = await value.service.smokeTestChannel({
      connectionId: channel.connectionId,
      conversationId: "cid-1",
      userId: null,
    });
    expect(groupResult.providerMessageId).toBe("smoke-receipt");
    const directResult = await value.service.smokeTestChannel({
      connectionId: channel.connectionId,
      conversationId: null,
      userId: "staff-7",
    });
    expect(directResult.target).toEqual({ kind: "direct", userId: "staff-7" });
    expect(value.smokeRuns).toEqual([
      {
        connection: {
          clientId: "client-1",
          robotCode: "robot-1",
          streamingCardTemplateId: null,
          streamingCardContentKey: "content",
        },
        clientSecret: "secret-1",
        target: { kind: "group", conversationId: "cid-1" },
      },
      {
        connection: {
          clientId: "client-1",
          robotCode: "robot-1",
          streamingCardTemplateId: null,
          streamingCardContentKey: "content",
        },
        clientSecret: "secret-1",
        target: { kind: "direct", userId: "staff-7" },
      },
    ]);
  } finally {
    value.workspaces.close();
    value.registry.close();
  }
});
