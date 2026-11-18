import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createAgentClient } from "../sdk/agent-client/src/index.ts";
import { createA2aBackend } from "../sdk/agent-client/src/a2a.ts";
import { featureEnabled } from "../src/config/features.ts";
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
    return { origin: publicOrigin, port, tls: { cert, key: readFileSync(keyFile) }, ownerId };
  } });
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
}, 90_000);
