import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startAdminConsole } from "../src/admin/console-server.ts";
import { resolvePaths } from "../src/config/paths.ts";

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

test("rejects non-loopback administration listeners", async () => {
  const value = fixture();
  await expect(
    startAdminConsole({
      paths: value.paths,
      hostname: "0.0.0.0",
      port: 0,
      token: "test-console-token",
    }),
  ).rejects.toThrow("loopback");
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
  expect(await stale.json()).toMatchObject({ code: "revision_conflict" });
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
  const text = await response.text();

  expect(response.status).toBe(201);
  expect(text).not.toContain(secret);
  expect(readFileSync(value.paths.credentialsFile, "utf8")).toContain(secret);
  const channels = await fetch(`${console.origin}/api/admin/v1/channels`, {
    headers: { authorization: "Bearer test-console-token" },
  });
  expect(await channels.text()).not.toContain(secret);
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
