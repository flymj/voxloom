import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AdminService } from "../src/admin/admin-service.ts";
import { WorkbenchAdapter } from "../src/channels/workbench/adapter.ts";
import { ensureWorkbenchConnection } from "../src/channels/workbench/ensure.ts";
import {
  WORKBENCH_CLIENT_ID,
  WORKBENCH_TEMPLATE_ID,
  workbenchConversationId,
} from "../src/channels/workbench/model.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import type { ChannelEvent } from "../src/domain.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { REGISTRY_SCHEMA_VERSION, Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import { FakeRuntime } from "./helpers/dispatch-fixture.ts";

const roots: string[] = [];
const live: Array<{ adapter: WorkbenchAdapter; connectionId: string }> = [];

afterEach(async () => {
  for (const item of live.splice(0)) {
    await item.adapter.disconnect(item.connectionId);
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-workbench-")));
  roots.push(root);
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const workspaces = new WorkspaceManager(paths.workspacesDir);
  const credentials = CredentialStore.open(paths.credentialsFile);
  return { root, paths, registry, workspaces, credentials };
}

test('Workbench registration automatically enables DingTalk task permission', async () => {
  const value = fixture();
  const connection = ensureWorkbenchConnection(value.registry, value.credentials);
  const adapter = new WorkbenchAdapter({ credentials: value.credentials,
    acceptInbound: async () => ({ inboxId: 'unused', duplicate: false }),
    listen: { hostname: '127.0.0.1', port: 0 }, registry: value.registry,
    workspaces: value.workspaces, paths: value.paths });
  try {
    await adapter.connect(connection);
    const origin = new URL(adapter.openUrl()!).origin;
    const response = await fetch(origin + '/api/auth/v1/register', { method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'new-workbench-user', password: 'Account-password-123' }) });
    expect(response.status).toBe(201);
    const { user } = await response.json() as { user: { userId: string; enabled: boolean } };
    expect(user.enabled).toBe(true);
    expect(value.registry.accounts().channelTaskPermission(user.userId)).toBe(true);
  } finally { await adapter.disconnect(connection.connectionId); value.workspaces.close(); value.registry.close(); }
});

test("registry schema accepts a workbench connection without replacing IM providers", () => {
  const value = fixture();
  try {
    expect(value.registry.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
    const dingtalk = value.registry.createConnection({
      displayName: "IM",
      clientId: "ding-app",
      robotCode: "robot",
      secretRef: "dingtalk/im",
      secretGeneration: 1,
    });
    const feishu = value.registry.createConnection({
      provider: "feishu",
      displayName: "飞书",
      clientId: "cli_feishu",
      robotCode: "cli_feishu",
      secretRef: "feishu/im",
      secretGeneration: 1,
    });
    const workbench = value.registry.createConnection({
      provider: "workbench",
      displayName: "本地工作台",
      clientId: WORKBENCH_CLIENT_ID,
      robotCode: "workbench",
      secretRef: "workbench/local",
      secretGeneration: 1,
    });
    expect(dingtalk.provider).toBe("dingtalk");
    expect(feishu.provider).toBe("feishu");
    expect(workbench).toMatchObject({
      provider: "workbench",
      streamingCardTemplateId: WORKBENCH_TEMPLATE_ID,
      reactionEmoji: null,
    });
    expect(value.registry.listConnections().map((item) => item.provider).sort()).toEqual([
      "dingtalk",
      "feishu",
      "workbench",
    ]);
  } finally {
    value.workspaces.close();
    value.registry.close();
  }
});

test("workbench adapter ingests a direct event and streams to subscribers", async () => {
  const value = fixture();
  const inbound: ChannelEvent[] = [];
  const connection = ensureWorkbenchConnection(value.registry, value.credentials);
  const adapter = new WorkbenchAdapter({
    credentials: value.credentials,
    acceptInbound: async (event) => {
      inbound.push(event);
      return { inboxId: "inbox-1", duplicate: false };
    },
    listen: { enabled: false },
    now: () => 1_700_000_000_000,
  });
  try {
    await adapter.connect(connection);
    live.push({ adapter, connectionId: connection.connectionId });
    const events: Array<{ type: string }> = [];
    const conversationId = workbenchConversationId("agent-1");
    const stop = adapter.hub.subscribe(conversationId, (event) => events.push(event));
    const accepted = await adapter.ingest({
      connectionId: connection.connectionId,
      conversationId,
      text: "黑井架构和 B200 有什么区别？",
      conversationTitle: "幕僚长",
    });
    expect(accepted.duplicate).toBe(false);
    expect(inbound[0]).toMatchObject({
      provider: "workbench",
      conversationKind: "direct",
      mentioned: true,
      text: "黑井架构和 B200 有什么区别？",
    });
    await adapter.startStream({
      target: {
        connectionId: connection.connectionId,
        conversationId,
        inboundTransportEventId: accepted.transportEventId,
        conversationKind: "direct",
        senderId: "local-operator",
      },
      streamId: "stream-1",
      templateId: WORKBENCH_TEMPLATE_ID,
      contentKey: "content",
      content: "正在整理答案…",
      title: "回答",
      feedbackEnabled: false,
    });
    await adapter.updateStream({
      connectionId: connection.connectionId,
      streamId: "stream-1",
      operationId: "op-1",
      contentKey: "content",
      content: "B200 是 Blackwell 的 GPU。",
      full: true,
      final: true,
      error: false,
    });
    expect(events.map((item) => item.type)).toEqual(["inbound", "status", "start", "delta"]);
    expect(adapter.capabilities(connection.connectionId)).toMatchObject({
      streamingMessage: true,
      directSend: true,
      reaction: false,
    });
    stop();
    await adapter.disconnect(connection.connectionId);
  } finally {
    value.workspaces.close();
    value.registry.close();
  }
});

test("workbench HTTP opens an agent thread and accepts a message", async () => {
  const value = fixture();
  const inbound: ChannelEvent[] = [];
  const agent = value.registry.createAgent({
    displayName: "幕僚长",
    instructions: "Answer.",
    modelId: "fixture:model",
  });
  const connection = ensureWorkbenchConnection(value.registry, value.credentials);
  const adapter = new WorkbenchAdapter({
    credentials: value.credentials,
    acceptInbound: async (event) => {
      inbound.push(event);
      const accepted = value.registry.acceptEvent(event);
      return { inboxId: accepted.inboxId, duplicate: !accepted.inserted };
    },
    listen: { hostname: "127.0.0.1", port: 0 },
    registry: value.registry,
    workspaces: value.workspaces,
  });
  try {
    await adapter.connect(connection);
    live.push({ adapter, connectionId: connection.connectionId });
    const openUrl = adapter.openUrl();
    expect(openUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/#token=/);
    const origin = openUrl!.slice(0, openUrl!.indexOf("/#"));
    const token = new URL(openUrl!).hash.replace(/^#token=/, "");
    const headers = {
      authorization: `Bearer ${decodeURIComponent(token)}`,
      origin,
      "content-type": "application/json",
    };
    const home = await fetch(`${origin}/`);
    expect(home.ok).toBe(true);
    const homeCsp = home.headers.get("content-security-policy");
    expect(homeCsp).toContain("script-src 'self'");
    expect(homeCsp).not.toContain("'unsafe-inline'");
    const homeHtml = await home.text();
    expect(home.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(home.headers.get("cache-control")).toBe("no-store");
    expect(homeHtml).toContain("<title>VoxLoom Workbench</title>");
    expect(homeHtml).toContain('<div id="root"></div>');
    expect(homeHtml).toContain('<link rel="stylesheet" href="/assets/workbench.css">');
    expect(homeHtml).toContain('<script src="/assets/workbench.js" defer></script>');
    expect(homeHtml.indexOf('src="/assets/workbench-ime.js"')).toBeGreaterThan(-1);
    expect(home.headers.get("content-security-policy")).toContain("img-src 'self' data: https: http:;");
    const script = await fetch(`${origin}/assets/workbench.js`);
    expect(script.ok).toBe(true);
    expect(script.status).toBe(200);
    expect(script.headers.get("content-type")).toContain("text/javascript");
    const scriptText = await script.text();
    expect(scriptText.length).toBeGreaterThan(10_000);
    expect(() => new Function(scriptText)).not.toThrow();
    expect(scriptText).toContain("voxloomWorkbenchIme");
    expect(scriptText).toContain("voxloom.workbench.token");
    const manifest = await fetch(`${origin}/manifest.webmanifest`);
    expect(manifest.ok).toBe(true);
    expect(manifest.status).toBe(200);
    expect(manifest.headers.get("content-type")).toContain("application/manifest+json");
    expect(manifest.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(await manifest.json()).toMatchObject({
      name: "VoxLoom",
      display: "standalone",
      start_url: "/",
    });
    const icon = await fetch(`${origin}/assets/app.svg`);
    expect(icon.ok).toBe(true);
    expect(icon.status).toBe(200);
    expect(icon.headers.get("content-type")).toContain("image/svg+xml");
    expect(await icon.text()).toContain("svg");
    const css = await fetch(`${origin}/assets/workbench.css`);
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toContain("text/css");
    const cssText = await css.text();
    expect(cssText.match(/@font-face/g)).toHaveLength(6);
    expect(cssText).toContain("--color-app");
    const imeScript = await fetch(`${origin}/assets/workbench-ime.js`);
    expect(imeScript.status).toBe(200);
    expect(imeScript.headers.get("content-type")).toContain("text/javascript");
    const missing = await fetch(`${origin}/assets/not-found.js`);
    expect(missing.status).toBe(404);
    const missingBody = await missing.text();
    for (const retired of ["/next", "/assets/workbench-app.css", "/assets/workbench-app.js", "/assets/workbench-markdown.js"]) {
      const gone = await fetch(`${origin}${retired}`);
      expect([retired, gone.status, await gone.text()]).toEqual([retired, 404, missingBody]);
    }
    const session = await fetch(`${origin}/api/workbench/v1/session`, {
      headers: { authorization: headers.authorization },
    });
    const sessionBody = await session.json() as {
      agents: Array<{ agentId: string; displayName: string }>;
      teams: unknown[];
    };
    expect(sessionBody.teams).toEqual([]);
    expect(sessionBody.agents).toEqual([
      expect.objectContaining({ agentId: agent.agentId, displayName: "幕僚长" }),
    ]);
    const thread = await fetch(`${origin}/api/workbench/v1/threads`, {
      method: "POST",
      headers,
      body: JSON.stringify({ agentId: agent.agentId }),
    });
    expect(thread.status).toBe(200);
    const opened = await thread.json() as { conversationId: string };
    expect(opened.conversationId).toBe(workbenchConversationId(agent.agentId));
    expect(
      value.registry.findInstallation(
        "workbench",
        connection.connectionId,
        opened.conversationId,
      )?.agentId,
    ).toBe(agent.agentId);
    const posted = await fetch(
      `${origin}/api/workbench/v1/conversations/${encodeURIComponent(opened.conversationId)}/messages`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "你好" }),
      },
    );
    expect(posted.status).toBe(202);
    expect(inbound[0]?.text).toBe("你好");
    expect(inbound[0]?.provider).toBe("workbench");
    const sseAbort = new AbortController();
    const sse = await fetch(
      `${origin}/api/workbench/v1/conversations/${encodeURIComponent(opened.conversationId)}/events`,
      {
        headers: { authorization: headers.authorization },
        signal: sseAbort.signal,
      },
    );
    expect(sse.ok).toBe(true);
    expect(sse.headers.get("content-type")).toContain("text/event-stream");
    const reader = sse.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let snapshot: { type?: string; messages?: Array<{ text: string }> } | null = null;
    while (snapshot === null) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      const parts = buffer.split("\n\n");
      buffer = parts.pop() ?? "";
      for (const part of parts) {
        const line = part.split("\n").find((item) => item.startsWith("data: "));
        if (line === undefined) continue;
        const event = JSON.parse(line.slice(6)) as { type?: string; messages?: Array<{ text: string }> };
        if (event.type === "snapshot") {
          snapshot = event;
          break;
        }
      }
    }
    sseAbort.abort();
    expect(snapshot?.type).toBe("snapshot");
    expect(Array.isArray(snapshot?.messages)).toBe(true);
    await adapter.disconnect(connection.connectionId);
  } finally {
    value.workspaces.close();
    value.registry.close();
  }
});

test("workbench session does not list a remote Agent as an openable thread", async () => {
  const value = fixture();
  const facade = value.registry.createAgent({
    displayName: "幕僚长",
    instructions: "Answer.",
    modelId: "fixture:model",
  });
  value.registry.createAgent({
    displayName: "远端编码专家",
    instructions: "在远端环境里执行编码工作。",
    modelId: "fixture:model",
    kind: "qca",
    qcaAgentId: "agent_00o8tennlspa8gg24bn9",
    qcaEnvironmentId: "env_00o8t90v62cxtaibrvv3",
  });
  const connection = ensureWorkbenchConnection(value.registry, value.credentials);
  const adapter = new WorkbenchAdapter({
    credentials: value.credentials,
    acceptInbound: async (event) => {
      const accepted = value.registry.acceptEvent(event);
      return { inboxId: accepted.inboxId, duplicate: !accepted.inserted };
    },
    listen: { hostname: "127.0.0.1", port: 0 },
    registry: value.registry,
    workspaces: value.workspaces,
  });
  try {
    await adapter.connect(connection);
    live.push({ adapter, connectionId: connection.connectionId });
    const openUrl = adapter.openUrl()!;
    const origin = openUrl.slice(0, openUrl.indexOf("/#"));
    const token = decodeURIComponent(
      new URL(openUrl).hash.replace(/^#token=/, ""),
    );
    const session = await fetch(`${origin}/api/workbench/v1/session`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const body = await session.json() as {
      agents: Array<{ agentId: string; conversationId: string }>;
    };
    // Each listed Agent is a thread the UI can open, and opening one binds it as
    // a conversation facade. A kind:"qca" Agent has no channel of its own, so
    // listing it offers a click that assertConversationFacadeAgent rejects.
    expect(body.agents.map((agent) => agent.agentId)).toEqual([facade.agentId]);
    expect(body.agents.map((agent) => agent.conversationId)).toEqual([
      workbenchConversationId(facade.agentId),
    ]);
  } finally {
    value.workspaces.close();
    value.registry.close();
  }
});

test("a conversation-mode message runs once for its own Agent and never reaches a teammate", async () => {
  const value = fixture();
  const lead = value.registry.createAgent({ displayName: "幕僚长", instructions: "协调。", modelId: "fixture:model" });
  const coder = value.registry.createAgent({ displayName: "研发助手", instructions: "处理代码。", modelId: "fixture:model" });
  const connection = ensureWorkbenchConnection(value.registry, value.credentials);
  const inbound: ChannelEvent[] = [];
  const adapter = new WorkbenchAdapter({
    credentials: value.credentials,
    acceptInbound: async (event) => {
      inbound.push(event);
      const accepted = value.registry.acceptEvent(event);
      return { inboxId: accepted.inboxId, duplicate: !accepted.inserted };
    },
    listen: { enabled: false },
    registry: value.registry,
    workspaces: value.workspaces,
  });
  try {
    await adapter.connect(connection);
    live.push({ adapter, connectionId: connection.connectionId });
    adapter.openAgentThread(connection.connectionId, lead.agentId);
    adapter.openAgentThread(connection.connectionId, coder.agentId);
    const events: Array<{ type: string }> = [];
    for (const agent of [lead, coder]) adapter.hub.subscribe(workbenchConversationId(agent.agentId), (event) => events.push(event));
    const runtime = new FakeRuntime();
    const dispatcher = new Dispatcher({
      registry: value.registry,
      runtime,
      channels: adapter,
      workerId: "workbench-plain-chat",
      leaseMs: 1_000,
      maxAttempts: 3,
      workspaces: value.workspaces,
    });
    await adapter.ingest({
      connectionId: connection.connectionId,
      conversationId: workbenchConversationId(lead.agentId),
      text: "@研发助手 检查发布流程",
      conversationTitle: "幕僚长",
    });
    await dispatcher.tick();
    await dispatcher.tick();
    expect(runtime.calls).toHaveLength(1);
    expect(runtime.calls[0]!.agentId).toBe(lead.agentId);
    expect(runtime.calls[0]!.sessionScopeId.endsWith("team-route")).toBe(false);
    expect(runtime.calls[0]!.message).toContain("@研发助手 检查发布流程");
    expect(runtime.calls[0]!.instructions.join("\n")).not.toContain("WORKBENCH_TEAM");
    expect(inbound.every((event) => event.conversationId === workbenchConversationId(lead.agentId))).toBe(true);
    const other = value.registry.findInstallation("workbench", connection.connectionId, workbenchConversationId(coder.agentId));
    if (other !== null) expect(value.workspaces.open(other).listConversationMessages()).toEqual([]);
    expect(events.some((event) => event.type === "peer")).toBe(false);
  } finally {
    value.workspaces.close();
    value.registry.close();
  }
});

test("workbench reuses one persisted access token", () => {
  const value = fixture();
  try {
    const first = ensureWorkbenchConnection(value.registry, value.credentials);
    const token = value.credentials.getDingTalkSecret(first.secretRef).value;
    const second = ensureWorkbenchConnection(value.registry, value.credentials);
    expect(second.connectionId).toBe(first.connectionId);
    expect(value.credentials.getDingTalkSecret(second.secretRef).value).toBe(token);
  } finally {
    value.workspaces.close();
    value.registry.close();
  }
});

test("admin can add a workbench channel without an IM secret", () => {
  const value = fixture();
  try {
    const service = new AdminService({
      registry: value.registry,
      workspaces: value.workspaces,
      credentials: value.credentials,
    });
    const channel = service.createChannel({
      provider: "workbench",
      displayName: "本机",
      clientId: "",
      clientSecret: "",
    });
    expect(channel).toMatchObject({
      provider: "workbench",
      displayName: "本机",
      clientId: WORKBENCH_CLIENT_ID,
      streamingCardTemplateId: WORKBENCH_TEMPLATE_ID,
    });
    expect(() =>
      service.createChannel({
        provider: "workbench",
        displayName: "重复",
        clientId: "",
        clientSecret: "",
      }),
    ).toThrow("A local workbench Channel already exists");
  } finally {
    value.workspaces.close();
    value.registry.close();
  }
});

test("workbench session and thread expose the Agent working directories in effect", async () => {
  const value = fixture();
  const coder = value.registry.createAgent({ displayName: "Coder", instructions: "Code.", modelId: "fixture:model" });
  const bound = value.registry.createAgent({ displayName: "Bound", instructions: "Code.", modelId: "fixture:model" });
  const plain = value.registry.createAgent({ displayName: "Plain", instructions: "Answer.", modelId: "fixture:model" });
  const connection = ensureWorkbenchConnection(value.registry, value.credentials);
  value.registry.discover({ provider: "workbench", connectionId: connection.connectionId, conversationId: workbenchConversationId(bound.agentId), conversationKind: "direct", displayName: "Bound", seenAt: 1 });
  value.registry.bindGroup(connection.connectionId, workbenchConversationId(bound.agentId), bound.agentId, null, {});
  const adapter = new WorkbenchAdapter({
    credentials: value.credentials,
    acceptInbound: async () => ({ inboxId: "x", duplicate: false }),
    listen: { hostname: "127.0.0.1", port: 0 },
    registry: value.registry,
    workspaces: value.workspaces,
    paths: value.paths,
  });
  await adapter.connect(connection);
  live.push({ adapter, connectionId: connection.connectionId });
  const openUrl = adapter.openUrl()!;
  const origin = openUrl.slice(0, openUrl.indexOf("/#"));
  const authorization = `Bearer ${decodeURIComponent(new URL(openUrl).hash.replace(/^#token=/, ""))}`;
  type Workspace = { source: string; writeAllowed: boolean; sandbox: string; reason: string; directories: Array<{ label: string; access: string; isDefault: boolean }> };
  const session = await (await fetch(`${origin}/api/workbench/v1/session`, { headers: { authorization } })).json() as { agents: Array<{ agentId: string; workspace: Workspace }> };
  const byId = (id: string) => session.agents.find((item) => item.agentId === id)!.workspace;
  // R11: every local Agent has its working directories; the old "no coding pack" state is gone.
  expect(byId(plain.agentId)).toMatchObject({ source: "agent", writeAllowed: false, directories: [{ label: "默认工作目录", access: "read_only", isDefault: true }] });
  expect(byId(coder.agentId)).toMatchObject({ source: "agent", directories: [{ label: "默认工作目录", access: "read_only", isDefault: true }] });
  expect(byId(coder.agentId).sandbox).toBeString();
  expect(byId(coder.agentId).reason).toContain("未启用沙箱");
  // R12: a conversation's old repository binding no longer changes the directories in effect.
  expect(byId(bound.agentId)).toMatchObject({ source: "agent", directories: [{ label: "默认工作目录", access: "read_only", isDefault: true }] });
  const thread = await (await fetch(`${origin}/api/workbench/v1/threads`, {
    method: "POST", headers: { authorization, origin, "content-type": "application/json" }, body: JSON.stringify({ agentId: coder.agentId }),
  })).json() as { workspace: Workspace };
  expect(thread.workspace.source).toBe("agent");
});
