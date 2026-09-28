import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AdminService } from "../src/admin/admin-service.ts";
import {
  CONSOLE_HTML,
  CONSOLE_JS,
} from "../src/admin/console-assets.ts";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { startLlmProxy } from "../src/admin/llm-proxy.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { DynamicKnowledgeService } from "../src/knowledge/dynamic-service.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

const roots: string[] = [];
const stops: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "voxloom-console-server-"));
  roots.push(root);
  return { root, paths: resolvePaths(root) };
}

function headers(origin: string, token = "test-console-token") {
  return {
    authorization: `Bearer ${token}`,
    origin,
    "content-type": "application/json",
  };
}

test("model listing exposes surfaced string effort levels without raw profile metadata", async () => {
  const value = fixture();
  const calls: string[] = [];
  const console = await startAdminConsole({
    paths: value.paths,
    hostname: "127.0.0.1",
    port: 0,
    token: "test-console-token",
    runtimeConfig: async (method) => {
      calls.push(method);
      if (method === "runtime.config.get") return {
        config: { providers: {}, catalog: {
          "bailian:qwen3.8-27b": { provider: "bailian", model: "qwen3.8-27b" },
          "moonshot:kimi-k3": { provider: "moonshot", model: "kimi-k3" },
          "anthropic:claude": { provider: "anthropic", model: "claude" },
        } },
      };
      if (method === "runtime.config.coding_models") return { models: [
        { model_id: "bailian:qwen3.8-27b", reasoning_profile: { param_format: "openai_reasoning_effort", levels: ["low", "medium", "xhigh", "private-ref"], default: "xhigh", source: "heuristic", credential_ref: "private-ref" } },
        { model_id: "moonshot:kimi-k3", reasoning_profile: { param_format: "moonshot_reasoning_effort", levels: { low: 1024, high: 8192, max: 16384 }, default: "max" } },
        { model_id: "anthropic:claude", reasoning_profile: { param_format: "anthropic_thinking", levels: ["low", "high"], default: "high" } },
      ] };
      throw new Error(`Unexpected runtime method: ${method}`);
    },
  });
  stops.push(console.stop);

  const response = await fetch(`${console.origin}/api/admin/v1/models`, { headers: headers(console.origin) });
  expect(response.status).toBe(200);
  const models = await response.json() as Record<string, any>;
  expect(models.catalog["bailian:qwen3.8-27b"].reasoning_profile).toBeUndefined();
  expect(models.reasoningProfiles).toEqual({
    "bailian:qwen3.8-27b": { param_format: "openai_reasoning_effort", levels: ["low", "medium", "xhigh"], default: "xhigh" },
    "moonshot:kimi-k3": { param_format: "moonshot_reasoning_effort", levels: ["low", "high", "max"], default: "max" },
  });
  expect(JSON.stringify(models)).not.toContain("private-ref");
  expect(calls).toEqual(["runtime.config.get", "runtime.config.coding_models"]);
});

test("embeds a CSP-compatible localized workbench that remembers its token locally", () => {
  expect(CONSOLE_HTML).toContain("渠道与会话");
  expect(CONSOLE_HTML).toContain('src="/assets/console.js"');
  expect(CONSOLE_HTML).not.toMatch(/<script(?![^>]*\bsrc=)/iu);
  expect(CONSOLE_HTML).not.toMatch(/\sstyle=/iu);
  expect(CONSOLE_HTML).toContain("login-veil");
  expect(CONSOLE_JS).toContain("voxloom.console.token");
  expect(CONSOLE_JS).toContain("function agentKbIds");
  expect(CONSOLE_JS).toContain("knowloomKbs");
  expect(CONSOLE_JS).toContain("window.localStorage.setItem");
  expect(CONSOLE_JS).toContain("window.localStorage.removeItem");
  expect(CONSOLE_JS).toContain("history.replaceState");
  expect(CONSOLE_JS).toContain("accept-conflict-revision");
  expect(CONSOLE_JS).toContain("任务已变化，请先核对最新状态");
  expect(CONSOLE_JS).toContain("执行结果");
  expect(CONSOLE_JS).toContain("失败详情");
  expect(CONSOLE_JS).toContain('const canRetry = task.status === "failed";');
  expect(CONSOLE_JS).toContain(' : "") + (task.errorText ?');
  expect(CONSOLE_JS).not.toContain(
    'task.status === "failed" || task.status === "cancelled"',
  );
  expect(CONSOLE_JS).toContain('autocomplete: "new-password"');
  expect(CONSOLE_JS).toContain("设置已接入的\" + vendorLabel(data.provider)");
  expect(CONSOLE_JS).toContain('{ value: "feishu", label: "飞书" }');
  expect(CONSOLE_JS).toContain('{ value: "workbench", label: "本地工作台" }');
  expect(CONSOLE_JS).toContain("留空保持现有凭据");
  expect(CONSOLE_JS).toContain("收到消息时的表情");
  expect(CONSOLE_JS).toContain("思考期间点在你发的那条消息上");
  expect(CONSOLE_JS).toContain("直接、自然地回答用户的问题");
  expect(CONSOLE_JS).toContain("恢复内置模板");
  expect(CONSOLE_JS).toContain('action === "agent-reset-instructions"');
  expect(CONSOLE_JS).toContain("后台执行（可继续聊天）");
  expect(CONSOLE_JS).toContain("当前会话执行（等待完成）");
  expect(CONSOLE_JS).toContain(
    "需要读取或修改代码的任务按此方式执行",
  );
  expect(CONSOLE_JS).not.toContain("只读代码问题仍会当场回答");
  expect(CONSOLE_JS).toContain(
    'codingExecutionMode: remote ? "background" : values.get("codingExecutionMode")',
  );
  expect(CONSOLE_JS).toContain(
    'agent.capabilityPacks.includes("coding")',
  );
  expect(CONSOLE_JS).toContain("完成交付方式");
  expect(CONSOLE_JS).toContain("消息协议");
  expect(CONSOLE_JS).toContain("交付效果状态");
  expect(CONSOLE_JS).not.toContain("effect.content +");
  for (const view of [
    "overview",
    "agents",
    "channels",
    "installations",
    "knowledge",
    "workspaces",
    "tasks",
  ]) {
    expect(CONSOLE_HTML).toContain(`data-view="${view}"`);
  }
  expect(() => new Function(CONSOLE_JS)).not.toThrow();
});

function channelFormHelpers() {
  // Execute the shipped browser functions, without starting its DOM boot code.
  const escaping = CONSOLE_JS.slice(CONSOLE_JS.indexOf("function esc("), CONSOLE_JS.indexOf("function shortId("));
  const fields = CONSOLE_JS.slice(CONSOLE_JS.indexOf("function field("), CONSOLE_JS.indexOf("function choices("));
  const channels = CONSOLE_JS.slice(CONSOLE_JS.indexOf("function channelConnectionFields("), CONSOLE_JS.indexOf("function openForm("));
  return new Function(`${escaping}\n${fields}\n${channels}\nreturn { channelConnectionFields, channelPresentationFields, channelConfigurationBody, validatePzoneConnection };`)() as {
    channelConnectionFields(provider: string, item: Record<string, unknown>, editing: boolean): string;
    channelPresentationFields(item: Record<string, unknown>): string;
    channelConfigurationBody(values: FormData, current: Record<string, unknown>, revision: number): Record<string, unknown>;
    validatePzoneConnection(values: FormData): void;
  };
}

test("PZone channel forms label gateway, handle and token without requesting tenant cards", () => {
  const ui = channelFormHelpers();
  const create = ui.channelConnectionFields("pzone", {}, false);
  expect(create).toContain("PZone 网关地址");
  expect(create).toContain("Bot Handle");
  expect(create).toContain("Bot Token");
  expect(create).toContain('type="url" name="clientId" value="" required');
  expect(create).toContain('pattern="[a-z0-9_]{2,20}"');
  expect(create).toContain('type="password" name="clientSecret" value="" required');
  expect(create).toContain("VoxLoom 能访问");
  expect(create).toContain("不会自动填入");
  expect(create).toContain("默认 Agent");
  expect(create).toContain("不必每个帖子再绑定");
  expect(CONSOLE_JS).toContain("PZone 默认 Agent");
  expect(CONSOLE_JS).toContain("新的 PZone 帖子在 @bot 时自动绑定");
  expect(create).not.toContain("AppKey");
  expect(create).not.toContain("Robot Code");
  expect(ui.channelPresentationFields({ provider: "pzone" })).toBe("");
  const edit = ui.channelConnectionFields("pzone", {
    clientId: "https://plaza.example", robotCode: "scout", clientSecret: "must-not-prefill",
  }, true);
  expect(edit).toContain('value="https://plaza.example"');
  expect(edit).toContain("留空保持现有凭据");
  expect(edit).not.toContain('name="clientSecret" value="" required');
  expect(edit).not.toContain("must-not-prefill");
});

test("other channel forms retain their own credentials and safely escape draft values", () => {
  const ui = channelFormHelpers();
  const ding = ui.channelConnectionFields("dingtalk", {}, false);
  expect(ding).toContain("钉钉 Client ID / AppKey");
  expect(ding).toContain('name="robotCode"');
  const feishu = ui.channelConnectionFields("feishu", {}, false);
  expect(feishu).toContain("飞书 App ID");
  expect(feishu).toContain("飞书 App Secret");
  expect(feishu).not.toContain('name="robotCode"');
  const workbench = ui.channelConnectionFields("workbench", {}, false);
  expect(workbench).toContain("无需外部账号或凭据");
  expect(workbench).not.toContain("<input");
  const escaped = ui.channelConnectionFields("pzone", { clientId: '\"><script>alert(1)</script>' }, false);
  expect(escaped).not.toContain("<script>");
  expect(escaped).toContain("&lt;script&gt;");
});

test("PZone editing preserves hidden presentation settings and leaves token unchanged when blank", () => {
  const ui = channelFormHelpers();
  const values = new FormData();
  values.set("displayName", "Renamed");
  values.set("clientId", "https://plaza.example");
  values.set("robotCode", "scout");
  const current = { provider: "pzone", streamingCardTemplateId: "custom-stream", codingCardTemplateId: "custom-code", streamingCardContentKey: "body", reactionEmoji: "custom" };
  expect(ui.channelConfigurationBody(values, current, 7)).toEqual({
    expectedRevision: 7, displayName: "Renamed", clientId: "https://plaza.example", robotCode: "scout", clientSecret: "",
    streamingCardTemplateId: "custom-stream", codingCardTemplateId: "custom-code", streamingCardContentKey: "body", reactionEmoji: "custom",
  });
  values.set("clientSecret", "new-test-token");
  expect(ui.channelConfigurationBody(values, current, 7).clientSecret).toBe("new-test-token");
  values.delete("robotCode");
  values.set("streamingCardTemplateId", "cardkit");
  values.set("streamingCardContentKey", "content");
  const feishu = ui.channelConfigurationBody(values, { provider: "feishu" }, 3);
  expect(feishu).not.toHaveProperty("robotCode");
  expect(feishu.streamingCardTemplateId).toBe("cardkit");
});

test("PZone form validates a gateway URL and handle without echoing secrets", () => {
  const ui = channelFormHelpers();
  const values = new FormData();
  values.set("robotCode", "scout_2");
  for (const address of ["https://plaza.example:8443", "https://plaza.example/@pzone"]) {
    values.set("clientId", address);
    expect(() => ui.validatePzoneConnection(values)).not.toThrow();
  }
  for (const address of ["not a URL", "ftp://plaza.example", "https://@plaza.example", "https://user:private-token@plaza.example", "https://plaza.example?token=private-token", "https://plaza.example#private-token"]) {
    values.set("clientId", address);
    expect(() => ui.validatePzoneConnection(values)).toThrow();
    try { ui.validatePzoneConnection(values); } catch (error) { expect(String(error)).not.toContain("private-token"); }
  }
  values.set("clientId", "http://127.0.0.1:8140");
  for (const handle of ["@scout", "SCOUT", "a", "contains space", "a".repeat(21)]) {
    values.set("robotCode", handle);
    expect(() => ui.validatePzoneConnection(values)).toThrow("Bot Handle");
  }
});

test("console pickers that bind a conversation exclude remote Agents", () => {
  // A kind:"qca" Agent has no channel of its own, so the Registry rejects it as
  // a connection's default Agent and as an installation binding, and it can never
  // own an announcement target. A picker that offers one can only produce a 400
  // or a dead end. The Agents list itself must keep them: that view is how an
  // operator edits or disables a remote Agent.
  //
  // One helper carries the predicate so the browser bundle states it once, and
  // its polarity mirrors canFrontConversation, so a future third Agent kind is
  // refused by both copies instead of offered by one and rejected by the other.
  expect(CONSOLE_JS).toContain("function facadeAgents()");
  expect(CONSOLE_JS).toContain('agent.enabled && agent.kind === "local"');
  // One definition plus four pickers. This is what catches an existing picker
  // reverting to an enabled-only filter: that edit leaves the helper's own text
  // untouched, so nothing else here would move.
  expect(CONSOLE_JS.match(/facadeAgents\(\)/gu)?.length).toBe(5);
  // Complementary, not redundant. The count cannot see a *newly added* picker
  // that never went through the helper, because adding one does not change how
  // often the helper is named; these catch exactly that.
  expect(CONSOLE_JS).not.toContain(
    "state.agents.filter(function(a) { return a.enabled; })",
  );
  expect(CONSOLE_JS).not.toContain(
    "state.agents.filter(function(agent) { return agent.enabled; })",
  );
  expect(CONSOLE_JS).not.toContain(
    "state.agents.find(function(agent) { return agent.enabled; })",
  );
});

test("creates an Agent with built-in behavior through the admin API", async () => {
  const value = fixture();
  const console = await startAdminConsole({
    paths: value.paths,
    hostname: "127.0.0.1",
    port: 0,
    token: "test-console-token",
  });
  stops.push(console.stop);

  const response = await fetch(`${console.origin}/api/admin/v1/agents`, {
    method: "POST",
    headers: headers(console.origin),
    body: JSON.stringify({
      displayName: "Natural Helper",
      modelId: "fixture:model",
    }),
  });

  expect(response.status).toBe(201);
  expect(await response.json()).toMatchObject({
    displayName: "Natural Helper",
    instructions: expect.stringContaining("直接、自然地回答用户的问题"),
  });
});

test("persists the Agent coding execution mode through the admin API", async () => {
  const value = fixture();
  const console = await startAdminConsole({
    paths: value.paths,
    hostname: "127.0.0.1",
    port: 0,
    token: "test-console-token",
  });
  stops.push(console.stop);

  const createdResponse = await fetch(`${console.origin}/api/admin/v1/agents`, {
    method: "POST",
    headers: headers(console.origin),
    body: JSON.stringify({
      displayName: "Foreground Builder",
      modelId: "fixture:model",
      capabilityPacks: ["coding"],
      codingExecutionMode: "foreground",
    }),
  });
  const created = await createdResponse.json() as {
    agentId: string;
    revision: number;
    codingExecutionMode: string;
  };
  expect(createdResponse.status).toBe(201);
  expect(created.codingExecutionMode).toBe("foreground");

  const updatedResponse = await fetch(
    `${console.origin}/api/admin/v1/agents/${created.agentId}`,
    {
      method: "PATCH",
      headers: headers(console.origin),
      body: JSON.stringify({
        expectedRevision: created.revision,
        codingExecutionMode: "background",
      }),
    },
  );
  expect(updatedResponse.status).toBe(200);
  expect(await updatedResponse.json()).toMatchObject({
    codingExecutionMode: "background",
    revision: created.revision + 1,
  });
});

test("creates and updates an Agent thinking effort through the admin API", async () => {
  const value = fixture();
  const console = await startAdminConsole({
    paths: value.paths,
    hostname: "127.0.0.1",
    port: 0,
    token: "test-console-token",
  });
  stops.push(console.stop);

  const createdResponse = await fetch(`${console.origin}/api/admin/v1/agents`, {
    method: "POST",
    headers: headers(console.origin),
    body: JSON.stringify({
      displayName: "Reasoning Helper",
      modelId: "fixture:reasoner",
      capabilityPacks: ["assistant"],
      thinkingEffort: "medium",
    }),
  });
  expect(createdResponse.status).toBe(201);
  const created = await createdResponse.json() as { agentId: string; revision: number; thinkingEffort: string | null };
  expect(created.thinkingEffort).toBe("medium");

  const updatedResponse = await fetch(`${console.origin}/api/admin/v1/agents/${created.agentId}`, {
    method: "PATCH",
    headers: headers(console.origin),
    body: JSON.stringify({ expectedRevision: created.revision, thinkingEffort: null }),
  });
  expect(updatedResponse.status).toBe(200);
  expect(await updatedResponse.json()).toMatchObject({ thinkingEffort: null, revision: created.revision + 1 });
  const listed = await fetch(`${console.origin}/api/admin/v1/agents`, { headers: headers(console.origin) });
  expect(await listed.json()).toEqual([expect.objectContaining({ agentId: created.agentId, thinkingEffort: null })]);
});

test("persists per-Agent path disclosure through the admin API", async () => {
  const value = fixture();
  const console = await startAdminConsole({
    paths: value.paths,
    hostname: "127.0.0.1",
    port: 0,
    token: "test-console-token",
  });
  stops.push(console.stop);

  const createdResponse = await fetch(`${console.origin}/api/admin/v1/agents`, {
    method: "POST",
    headers: headers(console.origin),
    body: JSON.stringify({
      displayName: "Open Books",
      modelId: "fixture:model",
      capabilityPacks: ["assistant", "coding"],
      discloseKnowledgeSources: true,
      discloseCodePaths: true,
    }),
  });
  const created = await createdResponse.json() as {
    agentId: string;
    revision: number;
  };
  expect(createdResponse.status).toBe(201);
  expect(created).toMatchObject({
    discloseKnowledgeSources: true,
    discloseCodePaths: true,
  });

  // Naming one toggle must leave the other alone, so the console cannot close
  // knowledge citation as a side effect of turning code paths off.
  const updatedResponse = await fetch(
    `${console.origin}/api/admin/v1/agents/${created.agentId}`,
    {
      method: "PATCH",
      headers: headers(console.origin),
      body: JSON.stringify({
        expectedRevision: created.revision,
        discloseCodePaths: false,
      }),
    },
  );
  expect(updatedResponse.status).toBe(200);
  expect(await updatedResponse.json()).toMatchObject({
    discloseKnowledgeSources: true,
    discloseCodePaths: false,
    revision: created.revision + 1,
  });

  const misspelled = await fetch(
    `${console.origin}/api/admin/v1/agents/${created.agentId}`,
    {
      method: "PATCH",
      headers: headers(console.origin),
      body: JSON.stringify({
        expectedRevision: created.revision + 1,
        discloseCodePath: true,
      }),
    },
  );
  expect(misspelled.status).toBe(400);
});

test("binds non-loopback listeners explicitly and enforces same-origin mutations", async () => {
  const value = fixture();
  const console = await startAdminConsole({
    paths: value.paths,
    hostname: "0.0.0.0",
    port: 0,
    token: "test-console-token",
  });
  stops.push(console.stop);

  const local = `http://127.0.0.1:${new URL(console.origin).port}`;
  const body = JSON.stringify({
    displayName: "Console Agent",
    modelId: "fixture:model",
    instructions: "Answer.",
    capabilityPacks: ["assistant"],
  });
  const foreignOrigin = await fetch(`${local}/api/admin/v1/agents`, {
    method: "POST",
    headers: headers("https://attacker.example"),
    body,
  });
  expect(foreignOrigin.status).toBe(403);
  const sameOrigin = await fetch(`${local}/api/admin/v1/agents`, {
    method: "POST",
    headers: headers(local),
    body,
  });
  expect(sameOrigin.status).toBe(201);
});

test("serves protected no-store API behind a fragment token", async () => {
  const value = fixture();
  const console = await startAdminConsole({
    paths: value.paths,
    hostname: "127.0.0.1",
    port: 0,
    token: "test-console-token",
  });
  stops.push(console.stop);

  expect(console.openUrl).toBe(`${console.origin}/#token=test-console-token`);
  const page = await fetch(console.origin);
  const html = await page.text();
  expect(page.status).toBe(200);
  expect(page.headers.get("content-security-policy")).toContain(
    "default-src 'self'",
  );
  expect(html).toContain("VoxLoom");
  expect(html).toContain("渠道与会话");
  expect(html).not.toContain("\\u6982\\u89c8");
  expect(html).not.toContain("test-console-token");

  const unauthorized = await fetch(`${console.origin}/api/admin/v1/overview`);
  expect(unauthorized.status).toBe(401);
  const overview = await fetch(`${console.origin}/api/admin/v1/overview`, {
    headers: { authorization: "Bearer test-console-token" },
  });
  expect(overview.status).toBe(200);
  expect(overview.headers.get("cache-control")).toBe("no-store");
  expect(await overview.json()).toMatchObject({
    agents: { total: 0 },
    channels: { total: 0 },
  });
});

test("fails closed on origin, content type, unknown fields, and stale revisions", async () => {
  const value = fixture();
  const console = await startAdminConsole({
    paths: value.paths,
    hostname: "127.0.0.1",
    port: 0,
    token: "test-console-token",
  });
  stops.push(console.stop);
  const body = JSON.stringify({
    displayName: "Console Agent",
    modelId: "fixture:model",
    instructions: "Answer.",
    capabilityPacks: ["assistant"],
  });

  const wrongOrigin = await fetch(`${console.origin}/api/admin/v1/agents`, {
    method: "POST",
    headers: headers("https://attacker.example"),
    body,
  });
  expect(wrongOrigin.status).toBe(403);

  const wrongType = await fetch(`${console.origin}/api/admin/v1/agents`, {
    method: "POST",
    headers: {
      authorization: "Bearer test-console-token",
      origin: console.origin,
      "content-type": "text/plain",
    },
    body,
  });
  expect(wrongType.status).toBe(415);

  const unknown = await fetch(`${console.origin}/api/admin/v1/agents`, {
    method: "POST",
    headers: headers(console.origin),
    body: JSON.stringify({ ...JSON.parse(body), surprise: true }),
  });
  expect(unknown.status).toBe(400);

  const duplicateCapability = await fetch(
    `${console.origin}/api/admin/v1/agents`,
    {
      method: "POST",
      headers: headers(console.origin),
      body: JSON.stringify({
        ...JSON.parse(body),
        capabilityPacks: ["assistant", "assistant"],
      }),
    },
  );
  expect(duplicateCapability.status).toBe(400);

  const oversizedName = await fetch(`${console.origin}/api/admin/v1/agents`, {
    method: "POST",
    headers: headers(console.origin),
    body: JSON.stringify({ ...JSON.parse(body), displayName: "x".repeat(121) }),
  });
  expect(oversizedName.status).toBe(400);

  const createdResponse = await fetch(`${console.origin}/api/admin/v1/agents`, {
    method: "POST",
    headers: headers(console.origin),
    body,
  });
  expect(createdResponse.status).toBe(201);
  const created = await createdResponse.json() as {
    agentId: string;
    revision: number;
  };
  const updatedResponse = await fetch(
    `${console.origin}/api/admin/v1/agents/${created.agentId}`,
    {
      method: "PATCH",
      headers: headers(console.origin),
      body: JSON.stringify({
        expectedRevision: created.revision,
        displayName: "Updated Agent",
      }),
    },
  );
  expect(updatedResponse.status).toBe(200);
  const stale = await fetch(
    `${console.origin}/api/admin/v1/agents/${created.agentId}`,
    {
      method: "PATCH",
      headers: headers(console.origin),
      body: JSON.stringify({
        expectedRevision: created.revision,
        displayName: "Stale Agent",
      }),
    },
  );
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({
    code: "revision_conflict",
    currentRevision: created.revision + 1,
  });
});

test("accepts a write-only ClientSecret without reflecting it", async () => {
  const value = fixture();
  const console = await startAdminConsole({
    paths: value.paths,
    hostname: "127.0.0.1",
    port: 0,
    token: "test-console-token",
  });
  stops.push(console.stop);
  const secret = "console-only-secret";
  const response = await fetch(`${console.origin}/api/admin/v1/channels`, {
    method: "POST",
    headers: headers(console.origin),
    body: JSON.stringify({
      displayName: "DingTalk",
      clientId: "console-client",
      robotCode: "console-robot",
      clientSecret: secret,
    }),
  });
  const created = await response.json() as Record<string, unknown>;

  expect(response.status).toBe(201);
  expect(created).not.toHaveProperty("secretRef");
  expect(created).not.toHaveProperty("healthDetail");
  expect(JSON.stringify(created)).not.toContain(secret);
  expect(readFileSync(value.paths.credentialsFile, "utf8")).toContain(secret);
  const channels = await fetch(`${console.origin}/api/admin/v1/channels`, {
    headers: { authorization: "Bearer test-console-token" },
  });
  const listed = await channels.json() as Array<Record<string, unknown>>;
  expect(listed[0]).not.toHaveProperty("secretRef");
  expect(listed[0]).not.toHaveProperty("healthDetail");
  expect(JSON.stringify(listed)).not.toContain(secret);
});

test("updates an existing DingTalk channel identity from the console", async () => {
  const value = fixture();
  const console = await startAdminConsole({
    paths: value.paths,
    hostname: "127.0.0.1",
    port: 0,
    token: "test-console-token",
  });
  stops.push(console.stop);
  const createdResponse = await fetch(`${console.origin}/api/admin/v1/channels`, {
    method: "POST",
    headers: headers(console.origin),
    body: JSON.stringify({
      displayName: "旧名称",
      clientId: "old-client",
      robotCode: "小强",
      clientSecret: "old-secret",
    }),
  });
  const created = await createdResponse.json() as {
    connectionId: string;
    revision: number;
    secretGeneration: number;
  };
  expect(createdResponse.status).toBe(201);
  const rotated = "rotated-console-secret";
  const patchedResponse = await fetch(
    `${console.origin}/api/admin/v1/channels/${created.connectionId}`,
    {
      method: "PATCH",
      headers: headers(console.origin),
      body: JSON.stringify({
        expectedRevision: created.revision,
        displayName: "绿区钉钉",
        clientId: "dingexampleappkey",
        robotCode: "dingexampleappkey",
        clientSecret: rotated,
        streamingCardTemplateId: null,
        codingCardTemplateId: "coding-template-console",
        streamingCardContentKey: "content",
        reactionEmoji: null,
      }),
    },
  );
  const patched = await patchedResponse.json() as Record<string, unknown>;
  expect(patchedResponse.status).toBe(200);
  expect(patched).toMatchObject({
    displayName: "绿区钉钉",
    clientId: "dingexampleappkey",
    robotCode: "dingexampleappkey",
    secretGeneration: created.secretGeneration + 1,
    codingCardTemplateId: "coding-template-console",
  });
  expect(JSON.stringify(patched)).not.toContain(rotated);
  expect(JSON.stringify(patched)).not.toContain("old-secret");
  expect(readFileSync(value.paths.credentialsFile, "utf8")).toContain(rotated);
  expect(readFileSync(value.paths.credentialsFile, "utf8")).not.toContain("old-secret");
});

test("exposes revision-checked lifecycle actions", async () => {
  const value = fixture();
  const console = await startAdminConsole({
    paths: value.paths,
    hostname: "127.0.0.1",
    port: 0,
    token: "test-console-token",
  });
  stops.push(console.stop);

  const createdAgent = await fetch(`${console.origin}/api/admin/v1/agents`, {
    method: "POST",
    headers: headers(console.origin),
    body: JSON.stringify({
      displayName: "Lifecycle Agent",
      modelId: "fixture:model",
      instructions: "Answer.",
      capabilityPacks: ["assistant"],
    }),
  }).then(async (response) => await response.json()) as {
    agentId: string;
    enabled: boolean;
    revision: number;
  };
  const disabledAgentResponse = await fetch(
    `${console.origin}/api/admin/v1/agents/${createdAgent.agentId}/disable`,
    {
      method: "POST",
      headers: headers(console.origin),
      body: JSON.stringify({ expectedRevision: createdAgent.revision }),
    },
  );
  expect(disabledAgentResponse.status).toBe(200);
  expect(await disabledAgentResponse.json()).toMatchObject({
    enabled: false,
    revision: createdAgent.revision + 1,
  });

  const createdWorkspace = await fetch(
    `${console.origin}/api/admin/v1/coding-workspaces`,
    {
      method: "POST",
      headers: headers(console.origin),
      body: JSON.stringify({
        displayName: "Lifecycle Workspace",
        rootPath: value.root,
      }),
    },
  ).then(async (response) => await response.json()) as {
    codingWorkspaceId: string;
    enabled: boolean;
    revision: number;
  };
  const disabledWorkspaceResponse = await fetch(
    `${console.origin}/api/admin/v1/coding-workspaces/${createdWorkspace.codingWorkspaceId}/disable`,
    {
      method: "POST",
      headers: headers(console.origin),
      body: JSON.stringify({ expectedRevision: createdWorkspace.revision }),
    },
  );
  expect(disabledWorkspaceResponse.status).toBe(200);
  expect(await disabledWorkspaceResponse.json()).toMatchObject({
    enabled: false,
    revision: createdWorkspace.revision + 1,
  });
});

test("edits and confirms installation-scoped knowledge through the API", async () => {
  const value = fixture();
  const registry = Registry.open(value.paths.registryDb);
  const workspaces = new WorkspaceManager(value.paths.workspacesDir);
  const admin = new AdminService({
    registry,
    workspaces,
    credentials: CredentialStore.open(value.paths.credentialsFile),
  });
  const agent = admin.createAgent({
    displayName: "Knowledge Agent",
    modelId: "fixture:model",
    instructions: "Answer.",
  });
  registry.createConnection({
    connectionId: "knowledge-channel",
    displayName: "DingTalk",
    clientId: "knowledge-client",
    robotCode: "knowledge-robot",
    secretRef: "dingtalk/knowledge-channel",
    secretGeneration: 1,
  });
  registry.discover({
    provider: "dingtalk",
    connectionId: "knowledge-channel",
    conversationId: "knowledge-group",
    conversationKind: "group",
    displayName: "Knowledge group",
    seenAt: 1,
  });
  const installation = admin.bindInstallation({
    connectionId: "knowledge-channel",
    conversationId: "knowledge-group",
    agentId: agent.agentId,
    agentRevisionPolicy: "follow_latest",
    pinnedAgentRevision: null,
    codingWorkspaceId: null,
    expectedRevision: null,
  });
  const candidate = new DynamicKnowledgeService(
    workspaces.open(installation),
  ).propose({ sourceForgetEpoch: 0,
    sourceRuntimeRunId: "knowledge-run",
    question: "Original question",
    answer: "Original answer",
    // M2-d: an unconfirmed entry expires 30 days after its sources/creation.
    createdAt: Date.now(),
  });
  workspaces.close();
  registry.close();

  const console = await startAdminConsole({
    paths: value.paths,
    hostname: "127.0.0.1",
    port: 0,
    token: "test-console-token",
  });
  stops.push(console.stop);
  const base = `${console.origin}/api/admin/v1/installations/${installation.installationId}/knowledge/candidates/${candidate.candidateId}`;
  const editedResponse = await fetch(base, {
    method: "PATCH",
    headers: headers(console.origin),
    body: JSON.stringify({
      expectedRevision: candidate.revision,
      title: "Reviewed question",
      content: "Reviewed answer",
    }),
  });
  expect(editedResponse.status).toBe(200);
  const edited = await editedResponse.json() as { revision: number };
  const confirmedResponse = await fetch(`${base}/confirm`, {
    method: "POST",
    headers: headers(console.origin),
    body: JSON.stringify({ expectedRevision: edited.revision }),
  });
  expect(confirmedResponse.status).toBe(200);
  expect(await confirmedResponse.json()).toMatchObject({ status: "active" });
  const stale = await fetch(`${base}/reject`, {
    method: "POST",
    headers: headers(console.origin),
    body: JSON.stringify({ expectedRevision: edited.revision }),
  });
  expect(stale.status).toBe(409);
});

test("returns the knowledge import failure instead of a generic error", async () => {
  const value = fixture();
  const registry = Registry.open(value.paths.registryDb);
  const workspaces = new WorkspaceManager(value.paths.workspacesDir);
  const admin = new AdminService({
    registry,
    workspaces,
    credentials: CredentialStore.open(value.paths.credentialsFile),
  });
  const agent = admin.createAgent({
    displayName: "Import Agent",
    modelId: "fixture:model",
    instructions: "Answer.",
  });
  registry.createConnection({
    connectionId: "import-channel",
    displayName: "DingTalk",
    clientId: "import-client",
    robotCode: "import-robot",
    secretRef: "dingtalk/import-channel",
    secretGeneration: 1,
  });
  registry.discover({
    provider: "dingtalk",
    connectionId: "import-channel",
    conversationId: "import-group",
    conversationKind: "group",
    displayName: "Import group",
    seenAt: 1,
  });
  const installation = admin.bindInstallation({
    connectionId: "import-channel",
    conversationId: "import-group",
    agentId: agent.agentId,
    agentRevisionPolicy: "follow_latest",
    pinnedAgentRevision: null,
    codingWorkspaceId: null,
    expectedRevision: null,
  });
  workspaces.close();
  registry.close();

  const console = await startAdminConsole({
    paths: value.paths,
    hostname: "127.0.0.1",
    port: 0,
    token: "test-console-token",
  });
  stops.push(console.stop);
  const response = await fetch(
    `${console.origin}/api/admin/v1/installations/${installation.installationId}/knowledge/import`,
    {
      method: "POST",
      headers: headers(console.origin),
      body: JSON.stringify({
        label: "手册",
        releaseDir: join(value.root, "missing-release"),
      }),
    },
  );
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({
    code: "request_failed",
    message: "KnowLoom release root must be a directory",
  });
});

test("binds dream overrides and serves the dream journal through the API", async () => {
  const value = fixture();
  const registry = Registry.open(value.paths.registryDb);
  const agent = registry.createAgent({
    displayName: "Dream Agent",
    instructions: "Answer.",
    modelId: "fixture:model",
    capabilityPacks: ["assistant"],
    dreamTime: "04:00",
  });
  registry.createConnection({
    connectionId: "dream-channel",
    displayName: "DingTalk",
    clientId: "dream-client",
    robotCode: "dream-robot",
    secretRef: "dingtalk/dream-channel",
    secretGeneration: 1,
  });
  registry.discover({
    provider: "dingtalk",
    connectionId: "dream-channel",
    conversationId: "dream-group",
    conversationKind: "group",
    displayName: "Dream group",
    seenAt: 1,
  });
  registry.close();

  const console = await startAdminConsole({
    paths: value.paths,
    hostname: "127.0.0.1",
    port: 0,
    token: "test-console-token",
  });
  stops.push(console.stop);

  const invalid = await fetch(`${console.origin}/api/admin/v1/installations/bind`, {
    method: "POST",
    headers: headers(console.origin),
    body: JSON.stringify({
      connectionId: "dream-channel",
      conversationId: "dream-group",
      agentId: agent.agentId,
      agentRevisionPolicy: "follow_latest",
      pinnedAgentRevision: null,
      codingWorkspaceId: null,
      dreamTimeOverride: "25:00",
      expectedRevision: null,
    }),
  });
  expect(invalid.status).toBe(400);

  const boundResponse = await fetch(`${console.origin}/api/admin/v1/installations/bind`, {
    method: "POST",
    headers: headers(console.origin),
    body: JSON.stringify({
      connectionId: "dream-channel",
      conversationId: "dream-group",
      agentId: agent.agentId,
      agentRevisionPolicy: "follow_latest",
      pinnedAgentRevision: null,
      codingWorkspaceId: null,
      dreamTimeOverride: "none",
      expectedRevision: null,
    }),
  });
  expect(boundResponse.status).toBe(201);
  const bound = await boundResponse.json() as {
    installationId: string;
    workspaceId: string;
    revision: number;
    dreamTimeOverride: string | null;
  };
  expect(bound.dreamTimeOverride).toBe("none");

  const reboundResponse = await fetch(
    `${console.origin}/api/admin/v1/installations/${bound.installationId}/rebind`,
    {
      method: "POST",
      headers: headers(console.origin),
      body: JSON.stringify({
        expectedRevision: bound.revision,
        agentId: agent.agentId,
        agentRevisionPolicy: "follow_latest",
        pinnedAgentRevision: null,
        codingWorkspaceId: null,
        dreamTimeOverride: "07:15",
      }),
    },
  );
  expect(reboundResponse.status).toBe(200);
  expect(await reboundResponse.json()).toMatchObject({ dreamTimeOverride: "07:15" });

  const workspaces = new WorkspaceManager(value.paths.workspacesDir);
  workspaces.open({
    workspaceId: bound.workspaceId,
    installationId: bound.installationId,
  }).recordDreamOutcome({
    journal: {
      dreamDay: "2026-09-01",
      status: "completed",
      rangeStartAt: 1,
      rangeEndAt: 9,
      messageCount: 4,
      chunkCount: 1,
      summary: "沉淀了部署要点",
      entryCount: 2,
      runtimeRunIds: ["run-dream"],
      errorText: "",
    },
    cursor: { recordedAt: 9, messageId: "msg-9" },
    now: 10,
  });
  workspaces.close();

  const journalResponse = await fetch(
    `${console.origin}/api/admin/v1/installations/${bound.installationId}/dream-journal`,
    { headers: headers(console.origin) },
  );
  expect(journalResponse.status).toBe(200);
  expect(await journalResponse.json()).toMatchObject({
    installationId: bound.installationId,
    dreamState: { lastDreamDay: "2026-09-01" },
    journal: [{ dreamDay: "2026-09-01", status: "completed", entryCount: 2 }],
  });
});

test("serves the QCA catalog to an authorized caller and leaks neither credential", async () => {
  const value = fixture();
  // Built with a non-empty endpoint on purpose. A fresh temp data dir resolves
  // qcaEndpoint to "", and not.toContain("") is trivially true of any string, so
  // the leak assertion below would pass vacuously without this.
  const paths = resolvePaths(value.root, {
    VOXLOOM_QCA_ENDPOINT: "https://qca.example.internal/api/v1",
  });
  const report = {
    kind: "qca" as const,
    status: "ready" as const,
    endpointConfigured: true,
    tokenConfigured: true,
    environments: [{ id: "env_00o8t90v62cxtaibrvv3", name: "Default" }],
    agents: [{ id: "agent_00o8tennlspa8gg24bn9", name: "flymj", version: 1 }],
    issues: [],
  };
  const console = await startAdminConsole({
    paths,
    hostname: "127.0.0.1",
    port: 0,
    token: "test-console-token",
    qcaReadiness: async () => report,
  });
  stops.push(console.stop);

  const unauthorized = await fetch(`${console.origin}/api/admin/v1/qca/catalog`);
  expect(unauthorized.status).toBe(401);

  const response = await fetch(`${console.origin}/api/admin/v1/qca/catalog`, {
    headers: headers(console.origin),
  });
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body).toEqual(report);

  // QcaReadinessReport has no endpoint field and no token field, so this holds by
  // construction rather than by a filter that could be forgotten. Assert it
  // anyway: this route is where a future field would leak first.
  const serialized = JSON.stringify(body);
  expect(serialized).not.toContain(paths.qcaEndpoint);
  expect(serialized).not.toContain(console.token);
});

test("the QCA catalog falls back to the real probe and reports an unconfigured install", async () => {
  const value = fixture();
  // No qcaReadiness injected, so this exercises the fallback the console always
  // wires — the neighbouring test replaces it and never reaches
  // inspectQcaReadiness. A fresh temp data dir has no VOXLOOM_QCA_ENDPOINT, so
  // the probe classifies the install as unused without any network call.
  //
  // The "unavailable in this host" rejection is deliberately not asserted here:
  // the console always has paths and so always wires the port, which makes that
  // path unreachable through HTTP. AdminService's own test covers it.
  const console = await startAdminConsole({
    // Resolved against an explicitly empty environment: resolvePaths reads
    // process.env by default, so an ambient VOXLOOM_QCA_ENDPOINT would make
    // endpointConfigured true and this test would depend on the runner's shell.
    paths: resolvePaths(value.root, {}),
    hostname: "127.0.0.1",
    port: 0,
    token: "test-console-token",
  });
  stops.push(console.stop);

  const response = await fetch(`${console.origin}/api/admin/v1/qca/catalog`, {
    headers: headers(console.origin),
  });
  expect(response.status).toBe(200);
  // This is the shape the dialog renders as a disabled 远端（QCA）option, so an
  // unconfigured install must produce a report rather than an error. Matched
  // rather than compared whole: tokenConfigured mirrors whatever
  // VOXLOOM_QCA_PAT the ambient process has, which is not what is under test.
  expect(await response.json()).toMatchObject({
    kind: "qca",
    status: "unused",
    endpointConfigured: false,
    environments: [],
    agents: [],
  });
});

test("the console reads the injected QCA PAT instead of reporting a tokenless install", async () => {
  const value = fixture();
  // The test above resolves paths against an explicitly empty environment, so
  // the probe returns at its endpoint check and never reads the token — it
  // passes identically with the PAT read deleted. Replacing that read with ""
  // survived the whole suite, which is the worst shape this feature can fail in:
  // serve keeps delegating because it reads the PAT through its own path, while
  // every console operator sees tokenConfigured false and a permanently disabled
  // 远端（QCA）option, with a green suite and a redacted error saying nothing
  // about credentials.
  //
  // A synthetic token, asserted only through booleans. The value is never
  // compared and never printed: a test guarding credential handling must not
  // itself be able to put a token into a failure diff, so absence from the
  // report is checked as a boolean rather than with not.toContain on the body.
  const injected = "pat_console-fixture-not-a-real-credential";
  const previous = process.env.VOXLOOM_QCA_PAT;
  process.env.VOXLOOM_QCA_PAT = injected;
  try {
    const console = await startAdminConsole({
      // A non-empty endpoint is what lets the probe reach the token check. The
      // host is under the reserved .invalid TLD, so the probe fails on its own
      // instead of spending its 8 second timeout, and the failure branch reports
      // tokenConfigured from the same fields the ready branch does.
      paths: resolvePaths(value.root, {
        VOXLOOM_QCA_ENDPOINT: "https://qca.invalid",
      }),
      hostname: "127.0.0.1",
      port: 0,
      token: "test-console-token",
    });
    stops.push(console.stop);

    const response = await fetch(`${console.origin}/api/admin/v1/qca/catalog`, {
      headers: headers(console.origin),
    });
    expect(response.status).toBe(200);
    const report = JSON.stringify(await response.json());
    expect(report).toContain('"endpointConfigured":true');
    expect(report).toContain('"tokenConfigured":true');
    expect(report.includes(injected)).toBe(false);
  } finally {
    if (previous === undefined) delete process.env.VOXLOOM_QCA_PAT;
    else process.env.VOXLOOM_QCA_PAT = previous;
  }
});

test("the console bundle can load the QCA catalog and re-render an open dialog", () => {
  // Both halves are invisible to an operator but load-bearing for the dialog.
  // The loader is what makes the dropdowns reflect the platform rather than a
  // guess, and the showModal guard is what lets a kind change re-render the form
  // instead of throwing InvalidStateError on an already-open dialog — three
  // other renderers in this bundle already guard that way and openForm did not.
  expect(CONSOLE_JS).toContain("async function ensureQcaCatalog(force)");
  expect(CONSOLE_JS).toContain('api("/qca/catalog")');
  expect(CONSOLE_JS).toContain("qcaCatalog: null");
  expect(CONSOLE_JS).toContain("function snapshotAgentForm(form)");
  // The remote capability set has two doors, and this is the one that actually
  // applies when editing a remote Agent: that mode renders no capability
  // checkboxes, so hasCapabilityInputs is false and this fallback is the value.
  // Flipping it to ["assistant"] survived the whole suite when only submitForm's
  // expression was pinned, and an assistant-only Agent never codes again,
  // because intake-router answers inline without the coding pack.
  expect(CONSOLE_JS).toContain(
    `    ? [values.get("assistant") ? "assistant" : null, values.get("coding") ? "coding" : null].filter(Boolean)
    : ["coding"];`,
  );
  // Both re-render sites must put the object identity back. openForm replaces
  // dialogBody.innerHTML, so the rebuilt form carries no objectId unless the
  // handler restores it, and submitForm then takes path = "/agents" and POSTs:
  // switching kind on an existing Agent and saving would create a duplicate and
  // drop expectedRevision, with no error anywhere. Deleting this line from one
  // handler survived the whole suite, so the count is what does the work — a
  // plain toContain cannot tell that one of the two was removed.
  expect(CONSOLE_JS).toContain(
    "if (objectId) rebuilt.dataset.objectId = objectId;",
  );
  expect(
    CONSOLE_JS.match(/if \(objectId\) rebuilt\.dataset\.objectId = objectId;/gu)
      ?.length,
  ).toBe(2);
  // Asserted both ways: the negative alone would also pass if the call were
  // deleted entirely, which would leave the dialog unable to open at all.
  expect(CONSOLE_JS).not.toContain(
    "formShell(kind, fields, revision); dialog.showModal();",
  );
  expect(CONSOLE_JS).toContain(
    "formShell(kind, fields, revision); if (!dialog.open) dialog.showModal();",
  );
  expect(() => new Function(CONSOLE_JS)).not.toThrow();
});

test("the Agent dialog offers a kind selector fed by the platform catalog", () => {
  expect(CONSOLE_JS).toContain("function agentKindField(item)");
  expect(CONSOLE_JS).toContain("function qcaIdentityFields(item)");
  expect(CONSOLE_JS).toContain("function agentLocalFields(item)");
  // Each renderer must appear exactly twice: once as its definition and once as
  // its call from openForm. Defining one and forgetting to wire it in would
  // satisfy every toContain here while the dialog stayed unchanged, which is the
  // failure a count catches and a substring cannot.
  expect(CONSOLE_JS.match(/agentKindField\(item\)/gu)?.length).toBe(2);
  expect(CONSOLE_JS.match(/qcaIdentityFields\(item\)/gu)?.length).toBe(2);
  expect(CONSOLE_JS.match(/agentLocalFields\(item\)/gu)?.length).toBe(2);
  // The restructured branch. This is what discriminates: before the change the
  // agent fields were one unconditional concatenation starting with displayName.
  expect(CONSOLE_JS).toContain("fields = agentKindField(item)");
  expect(CONSOLE_JS).toContain('id="agent-kind"');
  // Both identifiers are selects fed by the catalog, never text inputs. A
  // mistyped agent id does not fail loudly — pinRemoteDelegate returns null for
  // one the platform does not list and the router degrades to the facade
  // answering inline — so removing transcription is the reason this feature
  // exists. Pinned as whole field() calls, not as the name/label prefix:
  // dropping { type: "select", choices: … } turns the field back into a text
  // input while leaving any shorter prefix intact, which is how review mutation
  // A survived all 815 tests.
  expect(CONSOLE_JS).toContain(
    'field("qcaAgentId", "远端 Agent", item.qcaAgentId || "", { type: "select", choices: choices(agentItems, item.qcaAgentId || "", "请选择远端 Agent")',
  );
  expect(CONSOLE_JS).toContain(
    'field("qcaEnvironmentId", "远端环境", item.qcaEnvironmentId || "", { type: "select", choices: choices(environmentItems, item.qcaEnvironmentId || "", "请选择环境")',
  );
  // And the option lists come from the platform report, not from state.agents.
  // Without these two, both selects above could be fed the ids already
  // registered locally and still satisfy every other assertion here, which
  // would offer an operator nothing they did not already have.
  expect(CONSOLE_JS).toContain(
    'const catalog = state.qcaCatalog || { agents: [], environments: [] };',
  );
  expect(CONSOLE_JS).toContain(
    "const agentItems = (catalog.agents || []).map(function(remote)",
  );
  expect(CONSOLE_JS).toContain(
    "const environmentItems = (catalog.environments || []).map(function(environment)",
  );
  // The remote option is disabled unless the catalog is ready, and the reason
  // comes from the report rather than being invented in the bundle, so the
  // console and doctor cannot tell the operator two different stories.
  expect(CONSOLE_JS).toContain('catalog.status === "ready"');
  expect(CONSOLE_JS).toContain("catalog.issues[0]");
  // Pinning the two ternaries as one concatenation, not " disabled" on its own:
  // a flipped polarity would disable the remote option exactly when the catalog
  // is ready and enable it when it is not, which a substring check on either
  // fragment still passes. Deleting the guard entirely was mutation M10, and it
  // survived every assertion this test had before this one.
  expect(CONSOLE_JS).toContain(
    '(item.kind === "qca" ? " selected" : "") + (ready ? "" : " disabled")',
  );
  // A platform agent already registered locally is annotated rather than
  // blocked: qca_agent_id has no uniqueness constraint, so a duplicate is legal.
  expect(CONSOLE_JS).toContain("已注册为「");
  // Loading state, bounded by the probe's 8 second timeout.
  expect(CONSOLE_JS).toContain("正在读取 QCA 平台…");
  // Fixed values for the two inert-but-required fields, and a refresh control so
  // a fixed environment does not mean reopening the dialog.
  expect(CONSOLE_JS).toContain('"qca:remote"');
  // The capability set is fixed too, and it is the one that decides whether the
  // facade delegates at all: with only "assistant", intake-router short-circuits
  // to an inline answer and the remote Agent is never consulted, so it silently
  // stops delegating while still looking configured. Review mutation B flipped
  // this to ["assistant"] and the whole suite stayed green, because the spec's
  // "fixed values" requirement had been asserted only for the sentinel above.
  expect(CONSOLE_JS).toContain('const capabilities = remote ? ["coding"] :');
  expect(CONSOLE_JS).toContain('data-action="qca-catalog-refresh"');
  expect(CONSOLE_JS).toContain("ensureQcaCatalog(true)");
  expect(CONSOLE_JS).toContain('event.target.id === "agent-kind"');
  // Switching back to local clears both identifiers, because the domain
  // refinement rejects a local Agent carrying either and the operator never
  // typed one. The modelId half of that switch lives in Task 6's
  // snapshotAgentForm: reading an absent field yields "", not the sentinel, so
  // the operator must pick a real model rather than submit qca:remote.
  expect(CONSOLE_JS).toContain('qcaAgentId: remote ? values.get("qcaAgentId") : ""');
  expect(CONSOLE_JS).toContain('qcaEnvironmentId: remote ? values.get("qcaEnvironmentId") : ""');
  expect(CONSOLE_JS).toContain('modelId: String(values.get("modelId") || "")');
  expect(() => new Function(CONSOLE_JS)).not.toThrow();
});

test("the Agents list distinguishes a remote Agent and shows what it points at", () => {
  // renderAgents never read agent.kind, so a remote Agent was visually identical
  // to a local one, and its monospace line printed qca:remote -- a sentinel that
  // is required by the schema but inert, because the remote session runs on the
  // platform agent's own model. Printing the platform agent id instead is what
  // lets an operator tell two facades over different remote agents apart.
  expect(CONSOLE_JS).toContain(
    'agent.kind === "qca" ? agent.qcaAgentId : agent.modelId',
  );
  expect(CONSOLE_JS).toContain("远端 QCA");
  // Exactly one use, the chip. Without a count, a second occurrence of this
  // label anywhere in the bundle -- a hint, an option, an error string -- would
  // keep the assertion above green after the chip itself was deleted.
  expect(CONSOLE_JS.match(/远端 QCA/gu)?.length).toBe(1);
  expect(() => new Function(CONSOLE_JS)).not.toThrow();
});

test("the remote identity selects still offer an id the platform no longer lists", () => {
  // field() marks every field required unless it is explicitly told otherwise,
  // and a required <select> whose stored value matches no <option> cannot be
  // submitted at all. So once the platform archives an agent or an environment,
  // every remote Agent pointing at it becomes uneditable through the console:
  // the browser blocks the form and offers only a native tooltip, and the
  // operator cannot even fix the display name or disable it.
  //
  // This dead end is new. Before the dialog existed the console sent no
  // qcaAgentId on PATCH and the registry preserved whatever was stored, so a
  // stale id was inert rather than blocking. modelIdField and knowloomKbField
  // both already carry this fallback for exactly this reason; the two remote
  // selects were the only catalog-fed fields that did not.
  expect(CONSOLE_JS).toContain('item.qcaAgentId + "（不在目录中）"');
  expect(CONSOLE_JS).toContain('item.qcaEnvironmentId + "（不在目录中）"');
  expect(() => new Function(CONSOLE_JS)).not.toThrow();
});

test("a reachable plane with nothing to pick does not enable the remote option", () => {
  // The probe deliberately reports status "ready" when the credential works but
  // the plane lists no agent or no environment, and spec §6 ties the disabled
  // option to `status !== "ready"`. Taken literally that enables 远端（QCA）
  // while both identity selects are required and hold only their placeholder,
  // so reportValidity() refuses the form and the operator cannot save anything
  // at all -- the same dead end class as the stale id above, reached by a
  // different door. "The report says ready" and "there is something to choose"
  // are different questions and the dialog has to ask both.
  //
  // The reason still comes from the report rather than being invented here: the
  // ready branch already populates an issue naming exactly this gap.
  expect(CONSOLE_JS).toContain("agents.length > 0 && environments.length > 0");
  expect(() => new Function(CONSOLE_JS)).not.toThrow();
});

test("an unconfigured install says so instead of loading forever", () => {
  // The "unused" report is what an install without VOXLOOM_QCA_ENDPOINT gets,
  // and it carries no issues -- there is nothing wrong, the integration is
  // simply not configured. The reason chain fell straight through to the
  // loading string, so the most common install there is showed "正在读取 QCA
  // 平台…" permanently, next to an enabled-looking 重新拉取 button that could
  // only ever return the same unused report. Loading is a claim about a request
  // in flight, and it must stay one.
  //
  // Not fixed by giving the unused branch an issue string: doctor pushes
  // qca.issues into its own list and reports ok only when that list is empty,
  // so an optional integration being unconfigured would turn every such
  // install's doctor red.
  expect(CONSOLE_JS).toContain("QCA 未配置");
  // The loading string survives, but only for a request genuinely in flight,
  // which is when no report has arrived at all.
  expect(CONSOLE_JS).toContain("正在读取 QCA 平台…");
  expect(() => new Function(CONSOLE_JS)).not.toThrow();
});

test("console creates keyless providers and keeps existing credentials on blank edits", async () => {
  const value = fixture();
  const console = await startAdminConsole({ paths: value.paths, hostname: "127.0.0.1", port: 0,
    token: "test-console-token" });
  stops.push(console.stop);
  const save = (providerId: string, apiKey?: string) => fetch(`${console.origin}/api/admin/v1/provisions/providers`, {
    method: "POST", headers: headers(console.origin), body: JSON.stringify({
      providerId, label: "Local", baseUrl: "http://127.0.0.1:1234/v1", apiKey, models: ["local"],
    }),
  });
  for (const [id, key] of [["omitted", undefined], ["empty", ""], ["whitespace", "   "]] as const) {
    const response = await save(id, key);
    expect(response.status).toBe(200);
    const payload = await response.json() as { providers: Array<{ providerId: string; apiKeyConfigured: boolean }> };
    expect(payload.providers.find((provider) => provider.providerId === id)?.apiKeyConfigured).toBe(false);
  }
  expect((await save("keyed", "existing-secret")).status).toBe(200);
  for (const key of [undefined, "", "   "]) {
    expect((await save("keyed", key)).status).toBe(200);
    const stored = JSON.parse(readFileSync(join(value.root, "provisions.json"), "utf8"));
    expect(stored.providers.find((provider: { providerId: string }) => provider.providerId === "keyed").apiKey).toBe("existing-secret");
  }
});

test("operator provisions round-trip through the console without exposing stored secrets", async () => {
  const value = fixture();
  const console = await startAdminConsole({
    paths: value.paths,
    hostname: "127.0.0.1",
    port: 0,
    token: "test-console-token",
  });
  stops.push(console.stop);

  const created = await fetch(`${console.origin}/api/admin/v1/provisions/providers`, {
    method: "POST",
    headers: headers(console.origin),
    body: JSON.stringify({
      providerId: "shared",
      label: "Shared",
      baseUrl: "https://model.invalid/v1",
      apiKey: "platform-provider-key",
      apiFormat: "openai",
      models: ["self:model"],
    }),
  });
  expect(created.status).toBe(200);
  const createdPayload = await created.text();
  expect(createdPayload).not.toContain("platform-provider-key");
  expect(JSON.parse(createdPayload)).toMatchObject({
    revision: 2,
    providers: [{ providerId: "shared", apiKeyConfigured: true, models: ["self:model"], sharedModels: ["self:model"] }],
  });

  const shared = await fetch(`${console.origin}/api/admin/v1/provisions/providers/shared/share`, {
    method: "POST",
    headers: headers(console.origin),
    body: JSON.stringify({ models: ["self:model"] }),
  });
  expect(shared.status).toBe(200);
  expect(await shared.json()).toMatchObject({
    revision: 3,
    providers: [{ providerId: "shared", sharedModels: ["self:model"] }],
  });
  const unregistered = await fetch(`${console.origin}/api/admin/v1/provisions/providers/shared/share`, {
    method: "POST",
    headers: headers(console.origin),
    body: JSON.stringify({ models: ["unknown:model"] }),
  });
  expect(unregistered.status).toBe(400);
  expect(await unregistered.json()).toMatchObject({ code: "shared_model_not_registered" });

  const channel = await fetch(`${console.origin}/api/admin/v1/provisions/channels`, {
    method: "POST",
    headers: headers(console.origin),
    body: JSON.stringify({
      key: "team",
      displayName: "Team",
      clientId: "client-1",
      robotCode: "robot-1",
      clientSecret: "platform-channel-secret",
    }),
  });
  expect(channel.status).toBe(200);
  expect(await channel.text()).not.toContain("platform-channel-secret");

  const missingKey = await fetch(`${console.origin}/api/admin/v1/provisions/providers`, {
    method: "POST",
    headers: headers(console.origin),
    body: JSON.stringify({ providerId: "fresh", label: "Fresh" }),
  });
  expect(missingKey.status).toBe(400);

  const listed = await fetch(`${console.origin}/api/admin/v1/provisions`, {
    headers: headers(console.origin),
  });
  expect(listed.status).toBe(200);
  expect(await listed.json()).toMatchObject({
    revision: 4,
    providers: [{ providerId: "shared", sharedModels: ["self:model"] }],
    channels: [{ key: "team", clientSecretConfigured: true }],
  });

  const removed = await fetch(`${console.origin}/api/admin/v1/provisions/channels/team/delete`, {
    method: "POST",
    headers: headers(console.origin),
    body: "{}",
  });
  expect(removed.status).toBe(200);
  expect(await removed.json()).toMatchObject({ revision: 5, channels: [] });
  expect(readFileSync(join(value.root, "provisions.json"), "utf8")).not.toContain("platform-channel-secret");
});

test("console provision edits keep the authorized share set unless replaced", async () => {
  const value = fixture();
  const console = await startAdminConsole({
    paths: value.paths,
    hostname: "127.0.0.1",
    port: 0,
    token: "test-console-token",
  });
  stops.push(console.stop);
  const created = await fetch(`${console.origin}/api/admin/v1/provisions/providers`, {
    method: "POST",
    headers: headers(console.origin),
    body: JSON.stringify({
      providerId: "shared",
      label: "Shared",
      baseUrl: "https://model.invalid/v1",
      apiKey: "platform-provider-key",
      apiFormat: "openai",
      models: ["self:model", "self:other"],
    }),
  });
  expect(created.status).toBe(200);
  expect(await created.json()).toMatchObject({
    providers: [{ providerId: "shared", sharedModels: ["self:model", "self:other"] }],
  });
  const edited = await fetch(`${console.origin}/api/admin/v1/provisions/providers`, {
    method: "POST",
    headers: headers(console.origin),
    body: JSON.stringify({
      providerId: "shared",
      label: "Shared",
      baseUrl: "https://model.invalid/v1",
      apiFormat: "openai",
      models: ["self:model", "self:other", "self:third"],
    }),
  });
  expect(edited.status).toBe(200);
  expect(await edited.json()).toMatchObject({
    providers: [{ providerId: "shared", sharedModels: ["self:model", "self:other"] }],
  });
  const narrowed = await fetch(`${console.origin}/api/admin/v1/provisions/providers/shared/share`, {
    method: "POST",
    headers: headers(console.origin),
    body: JSON.stringify({ models: ["self:third"] }),
  });
  expect(narrowed.status).toBe(200);
  expect(await narrowed.json()).toMatchObject({
    providers: [{ providerId: "shared", sharedModels: ["self:third"] }],
  });
});

test("disabling an account revokes its live LLM proxy token", async () => {
  const value = fixture();
  const console = await startAdminConsole({
    paths: value.paths,
    hostname: "127.0.0.1",
    port: 0,
    token: "test-console-token",
  });
  stops.push(console.stop);
  const proxy = startLlmProxy(value.paths.root);
  stops.push(proxy.stop);

  const invitation = await fetch(`${console.origin}/api/admin/v1/invitations`, {
    method: "POST",
    headers: headers(console.origin),
    body: "{}",
  });
  expect(invitation.status).toBe(201);
  const { code } = await invitation.json() as { code: string };
  const registered = await fetch(`${console.origin}/api/auth/v1/register`, {
    method: "POST",
    headers: { origin: console.origin, "content-type": "application/json" },
    body: JSON.stringify({
      username: "alice",
      password: "Alice-password-123",
      invitationCode: code,
    }),
  });
  expect(registered.status).toBe(201);
  const { user } = await registered.json() as { user: { userId: string } };

  const token = proxy.issueToken(user.userId);
  const before = await fetch(`${proxy.url}/p/shared/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-4o", messages: [] }),
  });
  expect(before.status).not.toBe(401);

  const disabled = await fetch(`${console.origin}/api/admin/v1/users/${user.userId}/disable`, {
    method: "POST",
    headers: headers(console.origin),
    body: "{}",
  });
  expect(disabled.status).toBe(200);

  const after = await fetch(`${proxy.url}/p/shared/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-4o", messages: [] }),
  });
  expect(after.status).toBe(401);
});

test("console provision create honors an explicit empty share set", async () => {
  const value = fixture();
  const console = await startAdminConsole({
    paths: value.paths,
    hostname: "127.0.0.1",
    port: 0,
    token: "test-console-token",
  });
  stops.push(console.stop);

  const created = await fetch(`${console.origin}/api/admin/v1/provisions/providers`, {
    method: "POST",
    headers: headers(console.origin),
    body: JSON.stringify({
      providerId: "quiet",
      label: "Quiet",
      baseUrl: "https://model.invalid/v1",
      apiKey: "quiet-key",
      apiFormat: "openai",
      models: ["self:model"],
      sharedModels: [],
    }),
  });
  expect(created.status).toBe(200);
  expect(await created.json()).toMatchObject({
    providers: [{ providerId: "quiet", sharedModels: [] }],
  });
});
