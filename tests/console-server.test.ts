import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AdminService } from "../src/admin/admin-service.ts";
import {
  CONSOLE_CSS,
  CONSOLE_HTML,
  CONSOLE_JS,
} from "../src/admin/console-assets.ts";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { readPublishedConsoleOrigin } from "../src/admin/console-origin.ts";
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
  for (const root of roots.splice(0)) removeAccountTestRoot(root);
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

test("settings API persists the web access switch and rejects non-booleans", async () => {
  const value = fixture();
  const console = await startAdminConsole({ paths: value.paths, hostname: "127.0.0.1", port: 0, token: "test-console-token" });
  stops.push(console.stop);
  const url = `${console.origin}/api/admin/v1/settings`;
  for (const enabled of [true, false]) {
    const response = await fetch(url, { method: "PATCH", headers: headers(console.origin), body: JSON.stringify({ webAccessEnabled: enabled }) });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ webAccessEnabled: enabled });
    expect(await (await fetch(url, { headers: headers(console.origin) })).json()).toMatchObject({ webAccessEnabled: enabled });
  }
  expect((await fetch(url, { method: "PATCH", headers: headers(console.origin), body: JSON.stringify({ webAccessEnabled: "true" }) })).status).toBe(400);
});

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
        { model_id: "bailian:qwen3.8-27b", reasoning_profile: { param_format: "openai_reasoning_effort", levels: ["low", "medium", "xhigh", "private-ref"], default: "xhigh", source: "heuristic", credential_ref: "private-ref", off_allowed: false } },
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
    "bailian:qwen3.8-27b": { param_format: "openai_reasoning_effort", levels: ["low", "medium", "xhigh"], default: "xhigh", off_allowed: false },
    "moonshot:kimi-k3": { param_format: "moonshot_reasoning_effort", levels: ["low", "high", "max"], default: "max", off_allowed: false },
  });
  expect(JSON.stringify(models)).not.toContain("private-ref");
  expect(calls).toEqual(["runtime.config.get", "runtime.config.coding_models"]);
});

test("serves the generated console shell and its local assets under CSP", async () => {
  const value = fixture();
  const console = await startAdminConsole({
    paths: value.paths,
    hostname: "127.0.0.1",
    port: 0,
    token: "test-console-token",
  });
  stops.push(console.stop);

  const page = await fetch(console.origin);
  const html = await page.text();
  expect(page.status).toBe(200);
  expect(page.headers.get("content-type")).toContain("text/html");
  expect(page.headers.get("content-security-policy")).toContain(
    "default-src 'self'",
  );
  expect(page.headers.get("cache-control")).toBe("no-store");
  // The served shell is exactly what the resource facade embeds, so the
  // compiled binary and the dev server cannot drift apart.
  expect(html).toBe(CONSOLE_HTML);
  expect(html).toContain("VoxLoom 控制台");
  expect(html).toContain('src="/assets/console.js"');
  expect(html).toContain('href="/assets/console.css"');
  expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/iu);
  expect(html).not.toMatch(/\sstyle=/iu);
  expect(html).not.toContain("test-console-token");

  const css = await fetch(`${console.origin}/assets/console.css`);
  expect(css.status).toBe(200);
  expect(css.headers.get("content-type")).toContain("text/css");
  expect(css.headers.get("content-security-policy")).toContain(
    "default-src 'self'",
  );
  expect(await css.text()).toBe(CONSOLE_CSS);

  const script = await fetch(`${console.origin}/assets/console.js`);
  expect(script.status).toBe(200);
  expect(script.headers.get("content-type")).toContain("text/javascript");
  const js = await script.text();
  expect(js).toBe(CONSOLE_JS);
  expect(js).not.toContain("sourceMappingURL");
  expect(js).not.toContain("test-console-token");
  // The shipped bundle must stay parseable as one script.
  expect(() => new Function(js)).not.toThrow();

  // The SPA shell owns every non-asset route; unknown paths stay 404 JSON.
  const missing = await fetch(`${console.origin}/legacy`);
  expect(missing.status).toBe(404);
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

test("the removed capabilityPacks and codingExecutionMode keys are refused on create and update, and never returned", async () => {
  const value = fixture();
  const console = await startAdminConsole({
    paths: value.paths,
    hostname: "127.0.0.1",
    port: 0,
    token: "test-console-token",
  });
  stops.push(console.stop);

  for (const removed of [{ capabilityPacks: ["assistant", "coding"] }, { codingExecutionMode: "foreground" }]) {
    const refused = await fetch(`${console.origin}/api/admin/v1/agents`, {
      method: "POST",
      headers: headers(console.origin),
      body: JSON.stringify({ displayName: "Builder", modelId: "fixture:model", ...removed }),
    });
    expect(refused.status).toBe(400);
  }
  const createdResponse = await fetch(`${console.origin}/api/admin/v1/agents`, {
    method: "POST",
    headers: headers(console.origin),
    body: JSON.stringify({ displayName: "Builder", modelId: "fixture:model" }),
  });
  expect(createdResponse.status).toBe(201);
  const created = await createdResponse.json() as Record<string, unknown> & { agentId: string; revision: number };
  expect(created).not.toHaveProperty("capabilityPacks");
  expect(created).not.toHaveProperty("codingExecutionMode");

  for (const removed of [{ capabilityPacks: ["coding"] }, { codingExecutionMode: "foreground" }]) {
    const refused = await fetch(`${console.origin}/api/admin/v1/agents/${created.agentId}`, {
      method: "PATCH",
      headers: headers(console.origin),
      body: JSON.stringify({ expectedRevision: created.revision, ...removed }),
    });
    expect(refused.status).toBe(400);
  }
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

test("round-trips Agent workspace directories, status and the no-sandbox setting through the admin API", async () => {
  const value = fixture();
  const console = await startAdminConsole({ paths: value.paths, hostname: "127.0.0.1", port: 0, token: "test-console-token" });
  stops.push(console.stop);
  const base = `${console.origin}/api/admin/v1`;
  const created = await (await fetch(`${base}/agents`, {
    method: "POST", headers: headers(console.origin),
    body: JSON.stringify({ displayName: "Dirs", modelId: "fixture:model" }),
  })).json() as { agentId: string; revision: number; workspaceDirectories: unknown[]; workspaceStatus: { directories: Array<{ kind: string; path: string }>; writeAllowed: boolean; reason: string } };
  expect(created.workspaceDirectories).toEqual([{ kind: "home", path: "", access: "read_write", isDefault: true }]);
  expect(created.workspaceStatus.directories[0]).toMatchObject({ kind: "home", path: join(value.paths.agentHomesDir, created.agentId) });
  const extra = join(value.root, "projects", "repo-a");
  const patched = await fetch(`${base}/agents/${created.agentId}`, {
    method: "PATCH", headers: headers(console.origin),
    body: JSON.stringify({ expectedRevision: created.revision, workspaceDirectories: [
      { kind: "home", path: "", access: "read_write", isDefault: false },
      { kind: "path", path: extra, access: "read_only", isDefault: true },
    ] }),
  });
  expect(patched.status).toBe(200);
  const view = await patched.json() as { workspaceDirectories: Array<{ path: string; isDefault: boolean }> };
  expect(view.workspaceDirectories.map((item) => item.isDefault)).toEqual([false, true]);
  const listed = await (await fetch(`${base}/agents`, { headers: headers(console.origin) })).json() as Array<{ workspaceStatus: { directories: unknown[] } }>;
  expect(listed[0]!.workspaceStatus.directories).toHaveLength(2);
  const status = await fetch(`${base}/agents/${created.agentId}/workspace-status`, { headers: headers(console.origin) });
  expect(status.status).toBe(200);
  expect(await status.json()).toMatchObject({ writeAllowed: false, directories: [{ kind: "home" }, { kind: "path", path: extra, effectiveAccess: "read_only", isDefault: true }] });
  const bad = await fetch(`${base}/agents/${created.agentId}`, {
    method: "PATCH", headers: headers(console.origin),
    body: JSON.stringify({ expectedRevision: created.revision + 1, workspaceDirectories: [{ kind: "path", path: "relative/x", access: "read_write", isDefault: true }] }),
  });
  expect(bad.status).toBe(400);

  const before = await (await fetch(`${base}/settings`, { headers: headers(console.origin) })).json() as { workspaceWriteWithoutSandbox: boolean; workspaceSandbox: string };
  expect(before.workspaceWriteWithoutSandbox).toBe(false);
  expect(["active", "available", "unavailable", "off"]).toContain(before.workspaceSandbox);
  const toggled = await fetch(`${base}/settings`, { method: "PATCH", headers: headers(console.origin), body: JSON.stringify({ workspaceWriteWithoutSandbox: true }) });
  expect(toggled.status).toBe(200);
  expect(await toggled.json()).toMatchObject({ workspaceWriteWithoutSandbox: true });
  const after = await (await fetch(`${base}/agents/${created.agentId}/workspace-status`, { headers: headers(console.origin) })).json();
  expect(after).toMatchObject({ writeAllowed: true, override: true });
  expect((await fetch(`${base}/settings`, { method: "PATCH", headers: headers(console.origin), body: JSON.stringify({ workspaceWriteWithoutSandbox: "yes" }) })).status).toBe(400);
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
  expect(html).toContain("VoxLoom 控制台");
  expect(html).toContain('src="/assets/console.js"');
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

  const removedCapabilities = await fetch(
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
  expect(removedCapabilities.status).toBe(400);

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

  // R12: coding workspaces are no longer configuration; their routes are gone.
  for (const [method, path] of [["GET", "coding-workspaces"], ["POST", "coding-workspaces"], ["POST", "coding-workspaces/00000000-0000-4000-8000-000000000001/disable"]] as const) {
    const gone = await fetch(`${console.origin}/api/admin/v1/${path}`, {
      method,
      headers: headers(console.origin),
      ...(method === "POST" ? { body: JSON.stringify({ displayName: "x", rootPath: value.root, expectedRevision: 1 }) } : {}),
    });
    expect(gone.status).toBe(404);
  }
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
      dreamTimeOverride: "25:00",
      expectedRevision: null,
    }),
  });
  expect(invalid.status).toBe(400);
  // R12: the removed repository fields are rejected by the strict bind schema.
  for (const extra of [{ codingWorkspaceId: null }, { codingWorkspaceId: "00000000-0000-4000-8000-000000000001" }, { repositoryBindings: [] }]) {
    const removed = await fetch(`${console.origin}/api/admin/v1/installations/bind`, {
      method: "POST",
      headers: headers(console.origin),
      body: JSON.stringify({
        connectionId: "dream-channel", conversationId: "dream-group", agentId: agent.agentId,
        agentRevisionPolicy: "follow_latest", pinnedAgentRevision: null, dreamTimeOverride: "none", expectedRevision: null, ...extra,
      }),
    });
    expect(removed.status).toBe(400);
  }

  const boundResponse = await fetch(`${console.origin}/api/admin/v1/installations/bind`, {
    method: "POST",
    headers: headers(console.origin),
    body: JSON.stringify({
      connectionId: "dream-channel",
      conversationId: "dream-group",
      agentId: agent.agentId,
      agentRevisionPolicy: "follow_latest",
      pinnedAgentRevision: null,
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

  const registered = await fetch(`${console.origin}/api/auth/v1/register`, {
    method: "POST",
    headers: { origin: console.origin, "content-type": "application/json" },
    body: JSON.stringify({
      username: "alice",
      password: "Alice-password-123",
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

test("deletes a channel from the console with revision guard", async () => {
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
      displayName: "待删除",
      clientId: "delete-client",
      robotCode: "delete-robot",
      clientSecret: "delete-secret",
    }),
  });
  expect(createdResponse.status).toBe(201);
  const created = await createdResponse.json() as { connectionId: string; revision: number };
  const stale = await fetch(`${console.origin}/api/admin/v1/channels/${created.connectionId}`, {
    method: "DELETE",
    headers: headers(console.origin),
    body: JSON.stringify({ expectedRevision: created.revision + 1 }),
  });
  expect(stale.status).toBe(409);
  const deleted = await fetch(`${console.origin}/api/admin/v1/channels/${created.connectionId}`, {
    method: "DELETE",
    headers: headers(console.origin),
    body: JSON.stringify({ expectedRevision: created.revision }),
  });
  expect(deleted.status).toBe(200);
  expect(await deleted.json()).toEqual({ connectionId: created.connectionId, deleted: true });
  const listed = await fetch(`${console.origin}/api/admin/v1/channels`, {
    headers: { authorization: "Bearer test-console-token" },
  });
  expect(await listed.json()).toEqual([]);
  const missing = await fetch(`${console.origin}/api/admin/v1/channels/${created.connectionId}`, {
    method: "DELETE",
    headers: headers(console.origin),
    body: JSON.stringify({ expectedRevision: created.revision }),
  });
  expect(missing.status).toBe(404);
});

test("operator can load the knowledge picker catalog without an account worker", async () => {
  const value = fixture();
  const console = await startAdminConsole({ paths: value.paths, hostname: "127.0.0.1", port: 0, token: "test-console-token" });
  stops.push(console.stop);
  const response = await fetch(`${console.origin}/api/admin/v1/knowledge/visible`, { headers: headers(console.origin) });
  expect(response.status).toBe(200);
  const catalog = await response.json() as { kbs: unknown[]; sources: unknown[] };
  expect(Array.isArray(catalog.kbs)).toBe(true);
  expect(Array.isArray(catalog.sources)).toBe(true);
  expect((await fetch(`${console.origin}/api/admin/v1/knowledge/visible`)).status).toBe(401);
});

test("console publishes only a public non-worker origin and removes it on stop", async () => {
  const value = fixture();
  const loopback = await startAdminConsole({ paths: value.paths, hostname: "127.0.0.1", port: 0, token: "test-console-token" });
  stops.push(loopback.stop);
  expect(readPublishedConsoleOrigin(value.paths.root)).toBeUndefined();

  const worker = await startAdminConsole({ paths: value.paths, hostname: "127.0.0.1", port: 0, token: "test-console-token", publicOrigin: "https://worker.example", accountWorker: true });
  stops.push(worker.stop);
  expect(readPublishedConsoleOrigin(value.paths.root)).toBeUndefined();

  const published = await startAdminConsole({ paths: value.paths, hostname: "127.0.0.1", port: 0, token: "test-console-token", publicOrigin: "https://console.example" });
  stops.push(published.stop);
  expect(readPublishedConsoleOrigin(value.paths.root)).toBe("https://console.example");
  await published.stop();
  expect(readPublishedConsoleOrigin(value.paths.root)).toBeUndefined();
});
