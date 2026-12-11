import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createAgentClient } from "../sdk/agent-client/src/index.ts";
import { createA2aBackend } from "../sdk/agent-client/src/a2a.ts";
import { featureEnabled } from "../src/config/features.ts";
import { writeSettings } from "../src/config/settings.ts";
import { fixture, runFixtureCleanups } from "./agent-api-fixture.ts";

afterEach(runFixtureCleanups);

test.skipIf(!featureEnabled("a2a"))("publishes only an owned Agent and issues a key scoped to its dedicated TLS listener", async () => {
  let cert!: Buffer;
  let publicOrigin!: string;
  const f = await fixture({ a2aIngress: (root, ownerId) => {
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = probe.port!;
    probe.stop(true);
    const certFile = join(root, "cert.pem");
    const keyFile = join(root, "key.pem");
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=localhost", "-keyout", keyFile, "-out", certFile], { stdio: "ignore" });
    cert = readFileSync(certFile);
    publicOrigin = `https://localhost:${port}`;
    return { origin: publicOrigin, hostname: "127.0.0.1", port, tls: { cert, key: readFileSync(keyFile) }, ownerId };
  } });
  writeSettings(f.paths, { operatorAccounts: [f.alice.user.userId] });
  const token = await f.mcpToken(f.alice);
  const created = await f.call(token, "create_agent", { idempotencyKey: randomUUID(), name: "Shareable Assistant" });
  expect(created.isError).toBe(false);
  const ref = { ownerAccountId: f.alice.user.userId, agentId: created.payload.agentId as string };
  const client = createAgentClient({ origin: f.parent.origin, token });
  expect((await client.meta()).capabilities.a2aSharing).toBe(true);
  await expect(client.createA2aInvite!(ref, 99999)).rejects.toMatchObject({ code: "revision_conflict" });
  const foreign = createAgentClient({ origin: f.parent.origin, token: await f.mcpToken(f.bob) });
  await expect(foreign.createA2aInvite!(ref, 1)).rejects.toMatchObject({ code: "not_found" });
  const invite = await client.createA2aInvite!(ref, 1);
  expect(invite.address).toBe(`${publicOrigin}/a2a/agents/${ref.agentId}`);
  expect(invite.expiresAt).toBeGreaterThan(Date.now());
  const tlsFetch = (input: string | URL | Request, init?: RequestInit) => fetch(input, { ...init, tls: { ca: cert, checkServerIdentity: () => undefined } });
  expect((await tlsFetch(`${publicOrigin}/api/agent/v1/meta`)).status).toBe(404);
  const remote = createA2aBackend({ agentUrl: invite.address, token: invite.key, fetch: tlsFetch as typeof fetch });
  expect((await remote.agents())[0]?.name).toBe("Shareable Assistant");
  await expect(remote.conversationRuns("test", { limit: 1 })).rejects.toMatchObject({ code: "not_found" });
  const anonymous = createA2aBackend({ agentUrl: invite.address, fetch: tlsFetch as typeof fetch });
  await expect(anonymous.conversationRuns("test", { limit: 1 })).rejects.toMatchObject({ code: "unauthorized" });
  await f.parent.stop();
  await expect(tlsFetch(invite.address)).rejects.toThrow();
}, 90_000);

test.skipIf(!featureEnabled("a2a"))("personal Console creates a Flybots QR invitation for an owned Agent on shared TLS ingress", async () => {
  let cert!: Buffer;
  let publicOrigin!: string;
  const f = await fixture({ a2aIngress: root => {
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = probe.port!;
    probe.stop(true);
    const certFile = join(root, "cert.pem");
    const keyFile = join(root, "key.pem");
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=localhost", "-keyout", keyFile, "-out", certFile], { stdio: "ignore" });
    cert = readFileSync(certFile);
    publicOrigin = `https://localhost:${port}`;
    return { origin: publicOrigin, hostname: "127.0.0.1", port, tls: { cert, key: readFileSync(keyFile) } };
  } });
  const admin = await f.mcpToken(f.bob);
  const created = await f.call(admin, "create_agent", { idempotencyKey: randomUUID(), name: "共享助手" });
  expect(created.isError).toBe(false);
  const agentId = created.payload.agentId as string;
  const path = "/api/auth/v1/a2a-invites";
  expect((await f.cookieCall(f.alice, path, "POST", { agentId, expectedRevision: 1 })).status).toBe(404);
  expect((await f.cookieCall(f.bob, path, "POST", { agentId, expectedRevision: 999 })).status).toBe(409);
  const wrongOrigin = await fetch(f.parent.origin + path, { method: "POST", headers: {
    cookie: `voxloom_session=${f.bob.sessionToken}`, "x-voxloom-account-id": f.bob.user.userId,
    origin: "https://other.example", "content-type": "application/json",
  }, body: JSON.stringify({ agentId, expectedRevision: 1 }) });
  expect(wrongOrigin.status).toBe(403);

  const response = await f.cookieCall(f.bob, path, "POST", { agentId, expectedRevision: 1 });
  expect(response.status).toBe(201);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const { connection, qr } = await response.json() as { connection: string; qr: string };
  const share = JSON.parse(connection);
  expect(share).toMatchObject({
    format: "flybots.a2a.v1", name: "共享助手", agentUrl: `${publicOrigin}/a2a/agents/${agentId}`,
  });
  expect(share.key).toMatch(/^vlu_[A-Za-z0-9_-]{43}$/u);
  expect(share.pin).toMatch(/^[a-f0-9]{64}$/u);
  expect(qr).toStartWith("data:image/png;base64,");
  expect(f.accounts.listAccessTokens(f.bob.user.userId)).toContainEqual(expect.objectContaining({ scope: "a2a", audience: publicOrigin, revoked: false }));
  expect(f.accounts.getA2aAccessToken(share.key, publicOrigin)).toMatchObject({
    userId: f.bob.user.userId, agents: [{ ownerAccountId: f.bob.user.userId, agentId }],
  });
  const tlsFetch = (input: string | URL | Request, init?: RequestInit) => fetch(input, { ...init, tls: { ca: cert, checkServerIdentity: () => undefined } });
  const remote = createA2aBackend({ agentUrl: share.agentUrl, token: share.key, fetch: tlsFetch as typeof fetch });
  expect((await remote.agents())[0]?.name).toBe("共享助手");
  await expect(remote.conversationRuns("test", { limit: 1 })).rejects.toMatchObject({ code: "not_found" });
  const wrongAudience = createA2aBackend({ agentUrl: `${f.parent.origin}/a2a/agents/${agentId}`, token: share.key });
  await expect(wrongAudience.conversationRuns("test", { limit: 1 })).rejects.toMatchObject({ code: "unauthorized" });
}, 90_000);
