import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startAdminConsole } from "../src/admin/console-server.ts";
import { DEFAULT_KNOWLOOM_MCP_URL } from "../src/config/settings.ts";
import { resolvePaths } from "../src/config/paths.ts";

const roots: string[] = [];
const stops: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  for (const root of roots.splice(0)) removeAccountTestRoot(root);
});

async function consoleFixture() {
  const root = mkdtempSync(join(tmpdir(), "voxloom-console-config-"));
  roots.push(root);
  const dispatches: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
  const providers: Record<string, { label: string }> = {};
  const host = await startAdminConsole({
    paths: resolvePaths(root),
    hostname: "127.0.0.1",
    port: 0,
    token: "test-console-token",
    runtimeConfig: async (method, params) => {
      dispatches.push({ method, params });
      if (method === "runtime.config.get") {
        return { config: { providers, catalog: { "demo:one": { provider: "demo" } } } };
      }
      if (method === "runtime.config.upsert_provider") {
        providers[String(params?.provider_id)] = { label: String(params?.label) };
      }
      if (method === "runtime.config.test_model") {
        return { test: { capabilities: ["text_generation"] } };
      }
      return { ok: true };
    },
  });
  stops.push(() => host.stop());
  return { host, dispatches };
}

function headers(origin: string) {
  return {
    authorization: "Bearer test-console-token",
    origin,
    "content-type": "application/json",
  };
}

test("routes model configuration reads and writes through the runtime dispatch", async () => {
  const value = await consoleFixture();
  const origin = value.host.origin;

  const listed = await fetch(`${origin}/api/admin/v1/models`, {
    headers: { authorization: "Bearer test-console-token" },
  });
  expect(listed.status).toBe(200);
  expect(await listed.json()).toEqual({
    providers: {},
    catalog: { "demo:one": { provider: "demo" } },
    modelSync: {
      state: "unmanaged",
      desiredRevision: "",
      appliedRevision: null,
      processAdoption: { state: "unverified", roles: [] },
    },
  });

  const upserted = await fetch(`${origin}/api/admin/v1/models/providers/demo`, {
    method: "PUT",
    headers: headers(origin),
    body: JSON.stringify({
      label: "Demo",
      baseUrl: "https://api.demo/v1",
      apiKey: "sk-demo",
      apiFormat: "openai-responses",
    }),
  });
  expect(upserted.status).toBe(200);

  const modelUpserted = await fetch(
    `${origin}/api/admin/v1/models/${encodeURIComponent("demo:one")}`,
    {
      method: "PUT",
      headers: headers(origin),
      body: JSON.stringify({
        providerId: "demo",
        upstreamModel: "one",
        label: "Demo One",
        apiFormat: "openai-responses",
        capabilities: ["text_generation", "tool_use"],
      }),
    },
  );
  expect(modelUpserted.status).toBe(200);

  const tested = await fetch(
    `${origin}/api/admin/v1/models/${encodeURIComponent("demo:one")}/test`,
    { method: "POST", headers: headers(origin), body: "{}" },
  );
  expect(tested.status).toBe(200);
  expect(await tested.json()).toEqual({ test: { capabilities: ["text_generation"] } });

  const discovered = await fetch(
    `${origin}/api/admin/v1/models/providers/demo/discover`,
    { method: "POST", headers: headers(origin), body: "{}" },
  );
  expect(discovered.status).toBe(200);

  expect(value.dispatches.map((item) => item.method)).toEqual([
    "runtime.config.get",
    "runtime.config.coding_models",
    "runtime.config.upsert_provider",
    "runtime.config.get",
    "runtime.config.upsert_model",
    "runtime.config.test_model",
    "runtime.config.discover_provider_models",
  ]);
  expect(value.dispatches[2]!.params).toEqual({
    provider_id: "demo",
    label: "Demo",
    base_url: "https://api.demo/v1",
    api_key: "sk-demo",
    api_format: "openai-responses",
  });
  expect(value.dispatches[4]!.params).toMatchObject({
    model_id: "demo:one",
    api_format: "openai-responses",
    capabilities: ["text_generation", "tool_use"],
  });
});

test("serves and updates knowloom settings with strict validation", async () => {
  const value = await consoleFixture();
  const origin = value.host.origin;

  const initial = await fetch(`${origin}/api/admin/v1/settings`, {
    headers: { authorization: "Bearer test-console-token" },
  });
  expect(await initial.json()).toMatchObject({
    knowloomMcpUrl: DEFAULT_KNOWLOOM_MCP_URL,
    codingBriefTimeoutMs: 30_000,
    codingBriefSettlementMarginMs: 5_000,
    maxConcurrentInbox: 4,
    agentCallLimits: { maxChildrenPerTask: 12, maxDepth: 4 },
  });

  const limitsRejected = await fetch(`${origin}/api/admin/v1/settings`, {
    method: "PATCH",
    headers: headers(origin),
    body: JSON.stringify({ agentCallLimits: { maxChildrenPerTask: 13 } }),
  });
  expect(limitsRejected.status).toBe(400);
  const limitsUpdated = await fetch(`${origin}/api/admin/v1/settings`, {
    method: "PATCH",
    headers: headers(origin),
    body: JSON.stringify({ agentCallLimits: { maxDepth: 3 } }),
  });
  expect(limitsUpdated.status).toBe(200);
  expect(await limitsUpdated.json()).toMatchObject({ agentCallLimits: { maxChildrenPerTask: 12, maxDepth: 3 } });
  await fetch(`${origin}/api/admin/v1/settings`, {
    method: "PATCH", headers: headers(origin), body: JSON.stringify({ agentCallLimits: { maxDepth: 4 } }),
  });

  const rejected = await fetch(`${origin}/api/admin/v1/settings`, {
    method: "PATCH",
    headers: headers(origin),
    body: JSON.stringify({ knowloomMcpUrl: "ftp://bad" }),
  });
  expect(rejected.status).toBe(400);

  const updated = await fetch(`${origin}/api/admin/v1/settings`, {
    method: "PATCH",
    headers: headers(origin),
    body: JSON.stringify({
      knowloomMcpUrl: "http://127.0.0.1:9200/mcp/",
      codingBriefTimeoutMs: 45_000,
      codingBriefSettlementMarginMs: 7_500,
    }),
  });
  expect(updated.status).toBe(200);
  expect(await updated.json()).toMatchObject({
    knowloomMcpUrl: "http://127.0.0.1:9200/mcp/",
    codingBriefTimeoutMs: 45_000,
    codingBriefSettlementMarginMs: 7_500,
  });

  const releases = await fetch(
    `${origin}/api/admin/v1/knowloom/releases?kbPath=relative`,
    { headers: { authorization: "Bearer test-console-token" } },
  );
  expect(releases.status).toBe(400);
});

test("rejects channel smoke requests without snapshot expectations before looking up the target", async () => {
  const value = await consoleFixture();
  const origin = value.host.origin;
  const response = await fetch(
    `${origin}/api/admin/v1/channels/missing-connection/smoke`,
    {
      method: "POST",
      headers: headers(origin),
      body: JSON.stringify({ conversationId: null, userId: null }),
    },
  );
  expect(response.status).toBe(400);
});

test("reuses one persistent console token across restarts", async () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-console-token-"));
  roots.push(root);
  const paths = resolvePaths(root);
  const first = await startAdminConsole({ paths, hostname: "127.0.0.1", port: 0 });
  const firstToken = first.token;
  await first.stop();
  const second = await startAdminConsole({ paths, hostname: "127.0.0.1", port: 0 });
  stops.push(() => second.stop());
  expect(second.token).toBe(firstToken);
  expect(firstToken.length).toBeGreaterThanOrEqual(32);
});
