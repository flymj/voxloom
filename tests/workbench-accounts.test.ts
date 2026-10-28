import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AccountWorkerManager, type AccountWorkerPool } from "../src/accounts/worker-manager.ts";
import { AppHost } from "../src/app.ts";
import { WorkbenchAdapter } from "../src/channels/workbench/adapter.ts";
import { ensureWorkbenchConnection } from "../src/channels/workbench/ensure.ts";
import { WORKBENCH_SENDER_ID, workbenchConversationId } from "../src/channels/workbench/model.ts";
import { resolvePaths } from "../src/config/paths.ts";
import type { ChannelEvent } from "../src/domain.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

const cleanups: Array<() => void | Promise<void>> = [];
const password = "correct horse battery staple";

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

// Each leaf is a real HTTP adapter and an ordinary Registry on its own root.
// Only runtime execution/process spawning is replaced, not the HTTP boundary.
async function server(options: { accountWorker?: boolean; accountWorkers?: AccountWorkerPool; hostname?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "voxloom-workbench-accounts-"));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const workspaces = new WorkspaceManager(paths.workspacesDir);
  const credentials = CredentialStore.open(paths.credentialsFile);
  const connection = ensureWorkbenchConnection(registry, credentials);
  const inbound: ChannelEvent[] = [];
  const adapter = new WorkbenchAdapter({
    credentials, registry, workspaces,
    ...options,
    listen: { hostname: options.hostname ?? "127.0.0.1", port: 0 },
    acceptInbound: async (event) => {
      inbound.push(event);
      const accepted = registry.acceptEvent(event);
      const installation = registry.findInstallation("workbench", connection.connectionId, event.conversationId)!;
      workspaces.open(installation).retainInboundMessage({
        inboxId: accepted.inboxId, messageType: "text", actorId: event.senderId,
        actorDisplayName: event.senderDisplayName, text: event.text,
        occurredAt: event.occurredAt, recordedAt: event.receivedAt,
      });
      return { inboxId: accepted.inboxId, duplicate: !accepted.inserted };
    },
  });
  cleanups.push(async () => {
    await adapter.disconnect(connection.connectionId);
    workspaces.close();
    registry.close();
    rmSync(root, { recursive: true, force: true });
  });
  await adapter.connect(connection);
  const url = new URL(adapter.openUrl()!);
  const origin = url.origin;
  const endpoint = origin.replace("0.0.0.0", "127.0.0.1");
  const token = decodeURIComponent(url.hash.slice(7));
  const operator = { authorization: `Bearer ${token}` };
  const request = (path: string, init?: RequestInit) => fetch(`${endpoint}${path}`, init);
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => request(path, {
    method: "POST", headers: { origin, "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { paths, registry, workspaces, connection, inbound, adapter, origin, token, endpoint, operator, request, post };
}

test("private worker API credentials differ from tool-readable channel credentials and survive reconnect", async () => {
  const leaf = await server({ accountWorker: true });
  const credentials = CredentialStore.open(leaf.paths.credentialsFile);
  const stored = credentials.getDingTalkSecret(leaf.connection.secretRef).value;
  expect(leaf.token).not.toBe(stored);
  expect((await leaf.request("/api/workbench/v1/session", { headers: { authorization: `Bearer ${stored}` } })).status).toBe(401);
  await leaf.adapter.disconnect(leaf.connection.connectionId);
  await leaf.adapter.connect(leaf.connection);
  expect(new URL(leaf.adapter.openUrl()!).origin).toBe(leaf.origin);
  expect((await leaf.request("/api/workbench/v1/session", { headers: leaf.operator })).status).toBe(200);
});

type Server = Awaited<ReturnType<typeof server>>;

async function signup(parent: Server, username: string) {
  const response = await parent.post("/api/auth/v1/register", {
    username, displayName: username, password,
  });
  expect(response.status).toBe(201);
  const { user } = await response.json() as { user: { userId: string; displayName: string } };
  const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
  return { user, headers: { cookie, "x-voxloom-account-id": user.userId } };
}

async function fixture(hostname?: string) {
  const leaves = new Map<string, Server>();
  const ensures: string[] = [];
  const pool = {
    reconciles: 0,
    closes: 0,
    async ensure(userId: string) {
      ensures.push(userId);
      const leaf = leaves.get(userId);
      if (!leaf) throw new Error("private worker unavailable");
      return { origin: leaf.origin, token: leaf.token };
    },
    async reconcile() { this.reconciles += 1; },
    async close() { this.closes += 1; },
  };
  const parent = await server({ accountWorkers: pool, ...(hostname === undefined ? {} : { hostname }) });
  async function account(username: string) {
    const account = await signup(parent, username);
    const leaf = await server({ accountWorker: true });
    leaves.set(account.user.userId, leaf);
    const agent = leaf.registry.createAgent({ displayName: `${username}'s assistant`, modelId: "fixture:model" });
    return { ...account, leaf, agent };
  }
  const alice = await account("alice");
  const bob = await account("bobby");
  const legacy = parent.registry.createAgent({ displayName: "Root assistant", modelId: "fixture:model" });
  return { ...parent, alice, bob, legacy, pool, ensures, leaves };
}

function conversationPath(agentId: string, leaf = "messages") {
  return `/api/workbench/v1/conversations/${encodeURIComponent(workbenchConversationId(agentId))}/${leaf}`;
}

async function opened(value: Awaited<ReturnType<typeof fixture>>, actor = value.alice) {
  const response = await value.post("/api/workbench/v1/threads", { agentId: actor.agent.agentId }, actor.headers);
  expect(response.status).toBe(200);
  const body = await response.json() as { conversationId: string; installationId: string };
  expect(actor.leaf.registry.getInstallation(body.installationId)).not.toBeNull();
  expect(value.registry.getInstallation(body.installationId)).toBeNull();
  expect((await value.post(conversationPath(actor.agent.agentId), { text: `${actor.user.displayName} private message` }, actor.headers)).status).toBe(202);
  return body;
}

async function subscribed(value: Awaited<ReturnType<typeof fixture>>) {
  await opened(value);
  const abort = new AbortController();
  cleanups.push(() => abort.abort());
  const response = await value.request(conversationPath(value.alice.agent.agentId, "events"), {
    headers: value.alice.headers, signal: abort.signal,
  });
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  let initial = "";
  while (!initial.includes(": connected\n\n")) {
    const chunk = await reader.read();
    expect(chunk.done).toBe(false);
    initial += new TextDecoder().decode(chunk.value);
  }
  expect(initial).toContain("alice private message");
  expect(initial).not.toContain("bobby private message");
  return reader;
}

async function closed(reader: Awaited<ReturnType<typeof subscribed>>, timeout = 1_500) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const chunks = await Promise.race([
      (async () => {
        let text = "";
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) return text;
          text += new TextDecoder().decode(chunk.value);
        }
      })(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("SSE did not close")), timeout); }),
    ]);
    expect(chunks).not.toContain("must not leak");
  } finally { clearTimeout(timer); }
}

test("authentication is public only on parent; removed user APIs never route", async () => {
  const parent = await server();
  expect((await parent.request("/api/auth/v1/me")).status).toBe(401);
  expect((await parent.post("/api/auth/v1/login", { username: "unknown", password })).status).toBe(401);
  expect((await parent.request("/api/workbench/v1/session")).status).toBe(401);
  const account = await signup(parent, "alice");
  for (const headers of [parent.operator, account.headers]) {
    expect((await parent.request("/api/user/v1/agents", { headers })).status).toBe(404);
  }
  const leaf = await server({ accountWorker: true });
  expect((await leaf.request("/api/auth/v1/me", { headers: leaf.operator })).status).toBe(404);
  expect((await leaf.post("/api/auth/v1/register", {}, leaf.operator)).status).toBe(404);
  expect((await leaf.request("/api/workbench/v1/session", { headers: account.headers })).status).toBe(401);
});

test("account cookie without a worker pool fails closed while legacy bearer remains usable", async () => {
  const value = await server();
  value.registry.createAgent({ displayName: "Root secret", modelId: "fixture:model" });
  const actor = await signup(value, "alice");
  for (const path of ["/api/workbench/v1/session", "/api/workbench/v1/unknown"]) {
    const response = await value.request(path, { headers: actor.headers });
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("Root secret");
  }
  const response = await value.request("/api/workbench/v1/session", { headers: value.operator });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ user: null, operator: true });
});

test("accounts proxy ordinary unowned leaf agents and messages, never root resources or credentials", async () => {
  const value = await fixture();
  await opened(value);
  await opened(value, value.bob);
  for (const actor of [value.alice, value.bob]) {
    const response = await value.request("/api/workbench/v1/session", { headers: actor.headers });
    expect(response.status).toBe(200);
    const body = await response.json() as { agents: Array<{ agentId: string }> };
    expect(body).toMatchObject({ user: actor.user, operator: false, connectionId: actor.leaf.connection.connectionId });
    expect(body.agents).toEqual([expect.objectContaining({
      agentId: actor.agent.agentId, lastMessage: { text: `${actor.user.displayName} private message`, direction: "inbound", occurredAt: expect.any(Number) },
    })]);
    const serialized = JSON.stringify(body);
    for (const secret of [value.token, value.alice.leaf.token, value.bob.leaf.token, "password"]) expect(serialized).not.toContain(secret);
    const history = await value.request(conversationPath(actor.agent.agentId), { headers: actor.headers });
    expect(await history.json()).toMatchObject({ messages: [expect.objectContaining({ actorId: WORKBENCH_SENDER_ID })] });
  }
  const root = await (await value.request("/api/workbench/v1/session", { headers: { ...value.operator, ...value.alice.headers } })).json() as { agents: Array<{ agentId: string }> };
  expect(root).toMatchObject({ user: null, operator: true });
  expect(root.agents.map((agent) => agent.agentId)).toEqual([value.legacy.agentId]);
  expect(value.inbound).toHaveLength(0);
  expect(value.registry.listInstallations()).toHaveLength(0);
});

test("multiple cookies for the same account reuse its worker, not a browser-scoped registry", async () => {
  const value = await fixture();
  await opened(value);
  const login = await value.post("/api/auth/v1/login", { username: "alice", password });
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  expect(cookie).not.toBe(value.alice.headers.cookie);
  for (const headers of [value.alice.headers, { cookie, "x-voxloom-account-id": value.alice.user.userId }]) {
    const body = await (await value.request("/api/workbench/v1/session", { headers })).json();
    expect(body).toMatchObject({ connectionId: value.alice.leaf.connection.connectionId });
    const history = await (await value.request(conversationPath(value.alice.agent.agentId), { headers })).json();
    expect(JSON.stringify(history)).toContain("alice private message");
  }
  expect(new Set(value.ensures)).toEqual(new Set([value.alice.user.userId]));
});

test("foreign, root and unopened conversations cannot be read, posted or streamed", async () => {
  const value = await fixture();
  await opened(value, value.bob);
  value.adapter.openAgentThread(value.connection.connectionId, value.legacy.agentId);
  for (const agentId of [value.bob.agent.agentId, value.legacy.agentId, value.alice.agent.agentId, "missing"]) {
    expect((await value.request(conversationPath(agentId), { headers: value.alice.headers })).status).toBe(404);
    expect((await value.post(conversationPath(agentId), { text: "intrusion" }, value.alice.headers)).status).toBe(404);
    expect((await value.request(conversationPath(agentId, "events"), { headers: value.alice.headers })).status).toBe(404);
  }
  for (const agentId of [value.bob.agent.agentId, value.legacy.agentId, "missing"]) {
    expect((await value.post("/api/workbench/v1/threads", { agentId }, value.alice.headers)).status).toBe(404);
  }
  expect(value.alice.leaf.inbound).toEqual([]);
  expect(value.alice.leaf.registry.listInstallations()).toEqual([]);
});

test("cookie and bogus bearer cannot elevate to root; unavailable worker never falls back", async () => {
  const value = await fixture();
  const headers = { ...value.alice.headers, authorization: "Bearer administrator" };
  const session = await (await value.request("/api/workbench/v1/session", { headers })).json();
  expect(session).toMatchObject({ user: value.alice.user, operator: false });
  expect(JSON.stringify(session)).not.toContain(value.legacy.agentId);
  value.leaves.delete(value.alice.user.userId);
  const unavailable = await value.request("/api/workbench/v1/session", { headers });
  expect(unavailable.status).toBe(503);
  expect(await unavailable.text()).not.toContain("Root assistant");
  expect((await value.request("/api/workbench/v1/session", { headers: { authorization: "Bearer administrator" } })).status).toBe(401);
});

test("gateway enforces bounded JSON without origin gating, including on nonloopback parent", async () => {
  const value = await fixture("0.0.0.0");
  const reached: number[] = [];
  for (const origin of [undefined, "https://foreign.example", value.endpoint]) {
    const headers: Record<string, string> = { ...value.alice.headers, "content-type": "application/json" };
    if (origin !== undefined) headers.origin = origin;
    const response = await value.request("/api/workbench/v1/threads", { method: "POST", headers, body: "{}" });
    reached.push(response.status);
  }
  expect(reached).toEqual([400, 400, 400]);
  expect((await value.request("/api/workbench/v1/threads", { method: "POST", headers: { ...value.alice.headers, origin: value.origin, "content-type": "text/plain" }, body: "{}" })).status).toBe(415);
  expect((await value.post("/api/workbench/v1/threads", { agentId: "x".repeat(128 * 1024) }, value.alice.headers)).status).toBe(413);
  expect(value.ensures).toEqual([value.alice.user.userId, value.alice.user.userId, value.alice.user.userId]);
});

test("leaf preserves generic malformed errors, local actor and inbound/history deduplication", async () => {
  const value = await fixture();
  const thread = await opened(value);
  const malformed = await value.request("/api/workbench/v1/conversations/%E0%A4%A/messages", { headers: value.alice.headers });
  expect(malformed.status).toBe(400);
  expect(await malformed.json()).toEqual({ code: "invalid_request", message: "The request could not be completed." });
  const events: unknown[] = [];
  const unsubscribe = value.alice.leaf.adapter.hub.subscribe(thread.conversationId, (event) => events.push(event));
  try {
    const response = await value.post(conversationPath(value.alice.agent.agentId), {
      text: "Cross-tab message", senderId: "forged", senderDisplayName: "Fake", replyToConversationId: "other",
    }, value.alice.headers);
    expect(response.status).toBe(202);
    const accepted = await response.json() as { inboxId: string };
    expect(events).toContainEqual(expect.objectContaining({ type: "inbound", inboxId: accepted.inboxId }));
    expect(value.alice.leaf.inbound.at(-1)).toMatchObject({ senderId: WORKBENCH_SENDER_ID });
    expect(value.alice.leaf.inbound.at(-1)!.replyToConversationId).toBeUndefined();
    const history = await (await value.request(conversationPath(value.alice.agent.agentId), { headers: value.alice.headers })).json() as { messages: Array<{ messageId: string; text: string }> };
    expect(history.messages.find((message) => message.text === "Cross-tab message")?.messageId).toBe(accepted.inboxId);
  } finally { unsubscribe(); }
});

for (const invalidation of ["logout", "reset", "disable", "expiry", "agent-disabled"] as const) {
  test(`proxied SSE closes on ${invalidation} before another private push`, async () => {
    const value = await fixture();
    const reader = await subscribed(value);
    const accounts = value.registry.accounts();
    if (invalidation === "logout") expect((await value.post("/api/auth/v1/logout", {}, value.alice.headers)).status).toBe(204);
    if (invalidation === "reset") await accounts.resetPassword(value.alice.user.userId, "replacement-password");
    if (invalidation === "disable") accounts.setUserEnabled(value.alice.user.userId, false);
    if (invalidation === "agent-disabled") value.alice.leaf.registry.setAgentEnabled(value.alice.agent.agentId, false, value.alice.agent.revision);
    if (invalidation === "expiry") {
      const db = new Database(value.paths.registryDb);
      try { db.query("UPDATE account_sessions SET expires_at=0 WHERE user_id=?").run(value.alice.user.userId); }
      finally { db.close(); }
    }
    value.alice.leaf.adapter.hub.publish({
      type: "message", conversationId: workbenchConversationId(value.alice.agent.agentId),
      providerMessageId: "private", content: "must not leak", format: "text",
    });
    await closed(reader);
    expect((await value.request(conversationPath(value.alice.agent.agentId, "events"), { headers: value.alice.headers })).status).toBe(invalidation === "agent-disabled" ? 404 : 401);
  });
}

test("idle proxied SSE revalidates logout without traffic", async () => {
  const value = await fixture();
  const reader = await subscribed(value);
  expect((await value.post("/api/auth/v1/logout", {}, value.alice.headers)).status).toBe(204);
  await closed(reader, 6_000);
}, 8_000);

test("pool reconciles at startup without browser traffic and closes exactly once", async () => {
  const pool = { ensure: async () => { throw new Error("unused"); }, reconcile: async () => {}, close: async () => {} };
  const reconcile = spyOn(pool, "reconcile");
  const close = spyOn(pool, "close");
  const parent = await server({ accountWorkers: pool });
  expect(reconcile).toHaveBeenCalledTimes(1);
  await parent.adapter.stopListening();
  await parent.adapter.disconnect(parent.connection.connectionId);
  await parent.adapter.stopListening();
  expect(close).toHaveBeenCalledTimes(1);
});

test("worker mode never starts or closes an injected child pool", async () => {
  const pool = { ensure: async () => { throw new Error("unused"); }, reconcile: async () => {}, close: async () => {} };
  const reconcile = spyOn(pool, "reconcile");
  const close = spyOn(pool, "close");
  const leaf = await server({ accountWorker: true, accountWorkers: pool });
  expect((await leaf.request("/api/workbench/v1/session", { headers: leaf.operator })).status).toBe(200);
  await leaf.adapter.stopListening();
  expect(reconcile).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
});

test("background reconciliation is serialized, retries failures and stops with its listener", async () => {
  const callbacks: Array<() => void> = [];
  const original = globalThis.setInterval;
  const interval = spyOn(globalThis, "setInterval").mockImplementation((...args: Parameters<typeof setInterval>) => {
    if (args[1] === 5_000) callbacks.push(() => args[0]());
    return original(...args);
  });
  const entered = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<void>();
  let calls = 0;
  const pool = {
    ensure: async () => { throw new Error("unused"); },
    async reconcile() {
      calls += 1;
      if (calls === 1) throw new Error("transient startup failure");
      if (calls === 2) { entered.resolve(); await pending.promise; }
    },
    async close() {},
  };
  try {
    const parent = await server({ accountWorkers: pool });
    expect(calls).toBe(1);
    expect(callbacks).toHaveLength(1);
    callbacks[0]!();
    await entered.promise;
    callbacks[0]!();
    callbacks[0]!();
    expect(calls).toBe(2);
    pending.resolve();
    await parent.adapter.disconnect(parent.connection.connectionId);
    callbacks[0]!();
    await Promise.resolve();
    expect(calls).toBe(2);
  } finally {
    pending.resolve();
    interval.mockRestore();
  }
});

test("shutdown bounds a stuck child pool and removes the public listener immediately", async () => {
  const pool = { ensure: async () => { throw new Error("unused"); }, async reconcile() {}, close: () => new Promise<void>(() => {}) };
  const close = spyOn(pool, "close");
  const parent = await server({ accountWorkers: pool });
  const original = globalThis.setTimeout;
  let deadline = 0;
  const timeout = spyOn(globalThis, "setTimeout").mockImplementation(Object.assign((...args: Parameters<typeof setTimeout>) => {
    if (args[1] === 8_000) {
      deadline = args[1];
      return original(args[0], 0);
    }
    return original(...args);
  }, { __promisify__: original.__promisify__ }));
  try {
    const stopped = parent.adapter.stopListening();
    expect(parent.adapter.openUrl()).toBeNull();
    await stopped;
    expect(deadline).toBe(8_000);
    expect(close).toHaveBeenCalledTimes(1);
    await expect(parent.request("/api/workbench/v1/session", { headers: parent.operator })).rejects.toThrow();
  } finally { timeout.mockRestore(); }
});

for (const accountWorker of [false, true]) {
  test(`AppHost forwards paths, closes its pool and honors accountWorker=${accountWorker}`, async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-workbench-app-")));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const paths = resolvePaths(root, { VOXLOOM_CODING_EXECUTOR: "runtime" });
    const reconcile = spyOn(AccountWorkerManager.prototype, "reconcile");
    const close = spyOn(AccountWorkerManager.prototype, "close");
    let host: AppHost | undefined;
    try {
      host = await AppHost.start(paths, { accountWorker, workbench: { hostname: "127.0.0.1", port: 0, autoCreate: true } });
      expect(reconcile).toHaveBeenCalledTimes(accountWorker ? 0 : 1);
      const url = new URL(host.workbenchOpenUrl!);
      expect((await fetch(`${url.origin}/api/auth/v1/me`)).status).toBe(accountWorker ? 404 : 401);
      await host.close();
      await host.close();
      expect(close).toHaveBeenCalledTimes(accountWorker ? 0 : 1);
    } finally {
      await host?.close();
      reconcile.mockRestore();
      close.mockRestore();
    }
  });
}

test("session lists teams with coordinator, openable members and last message, from the serving registry", async () => {
  const value = await fixture();
  const owner = crypto.randomUUID();
  const foreign = crypto.randomUUID();
  const leaf = value.alice.leaf;
  const lead = value.alice.agent;
  const coder = leaf.registry.createAgent({ displayName: "研发助手", modelId: "fixture:model" });
  const remote = leaf.registry.createAgent({ displayName: "远端", modelId: "fixture:model", kind: "qca", qcaAgentId: "agent_00o8tennlspa8gg24bn9", qcaEnvironmentId: "env_00o8t90v62cxtaibrvv3" });
  const team = leaf.registry.createTeam({ name: "产品组", coordinator: { ownerAccountId: owner, agentId: lead.agentId }, members: [
    { ref: { ownerAccountId: owner, agentId: coder.agentId }, role: "研发" },
    { ref: { ownerAccountId: owner, agentId: remote.agentId }, role: "远端" },
    { ref: { ownerAccountId: foreign, agentId: "granted" }, role: "授权" },
  ] });
  leaf.registry.createTeam({ name: "停用组", enabled: false, coordinator: { ownerAccountId: owner, agentId: lead.agentId }, members: [] });
  await opened(value);
  const body = await (await value.request("/api/workbench/v1/session", { headers: value.alice.headers })).json() as { agents: unknown[]; teams: any[] };
  expect(body.agents).toHaveLength(2); // lead and coder; the remote Agent cannot front a conversation
  expect(body.teams.map(item => [item.name, item.enabled])).toEqual([["产品组", true], ["停用组", false]]);
  const first = body.teams[0];
  expect(first).toMatchObject({ teamId: team.teamId, revision: 1, coordinatorAgentId: lead.agentId, conversationId: workbenchConversationId(lead.agentId),
    lastMessage: { text: "alice private message", direction: "inbound" } });
  expect(first.members.map((item: any) => [item.agentId, item.role, item.openable, item.isCoordinator])).toEqual([
    [lead.agentId, "", true, true], [coder.agentId, "研发", true, false], [remote.agentId, "远端", false, false], ["granted", "授权", false, false],
  ]);
  // another account never sees alice's teams
  const bob = await (await value.request("/api/workbench/v1/session", { headers: value.bob.headers })).json() as { teams: unknown[] };
  expect(bob.teams).toEqual([]);
  // root session stays independent
  const root = await (await value.request("/api/workbench/v1/session", { headers: value.operator })).json() as { teams: unknown[] };
  expect(root.teams).toEqual([]);
});

test('loop routes use the authenticated parent gateway before proxying and reject foreign, stale and disabled operations', async () => {
  const v = await fixture(); const calls: any[] = [];
  v.adapter.setLoopGateway(async input => {
    calls.push(input);
    if (input.conversationId !== 'shared-room' || input.accountId !== v.alice.user.userId) throw new (await import('../src/accounts/http.ts')).AccountHttpError(404, 'not_found', 'Not found.');
    if (input.action === 'list') return {loops: [], enabled: false};
    if (input.action === 'create') throw new (await import('../src/accounts/http.ts')).AccountHttpError(403, 'loop_disabled', 'Disabled.');
    throw new (await import('../src/accounts/http.ts')).AccountHttpError(409, 'revision_conflict', 'Stale.');
  });
  const path = '/api/workbench/v1/conversations/shared-room/loops';
  expect((await v.request(path)).status).toBe(401);
  const list = await v.request(path, {headers:v.alice.headers});
  expect(list.status).toBe(200); expect(await list.json()).toEqual({loops:[],enabled:false});
  expect(calls[0]).toMatchObject({accountId:v.alice.user.userId, connectionId:v.connection.connectionId, conversationId:'shared-room',action:'list'});
  expect((await v.request(path, {headers:v.bob.headers})).status).toBe(404);
  expect((await v.post(path,{goal:'follow issues'},v.alice.headers)).status).toBe(403);
  expect((await v.post(`${path}/l1/pause`,{expectedRevision:1},v.alice.headers)).status).toBe(409);
  expect((await v.post(`${path}/l1/pause`,{expectedRevision:0},v.alice.headers)).status).toBe(400);
  expect((await v.post(path,{goal:'x'}, {...v.alice.headers, 'x-voxloom-account-id':v.bob.user.userId})).status).toBe(409);
  expect((await v.request(path,{method:'POST',headers:{...v.alice.headers,origin:'http://evil.example','content-type':'application/json'},body:'{"goal":"x"}'})).status).toBe(403);
  expect(v.ensures).toEqual([]);
});

test('loop gateway receives validated creation and control inputs and returns the parent views', async () => {
  const v = await fixture(); const seen: any[] = [];
  const view = {loopId:'l1',goal:'follow issues',status:'waiting',revision:2,nextWakeAt:123,summary:'waiting',updatedAt:100};
  v.adapter.setLoopGateway(async input => { seen.push(input); expect(input.isCurrent()).toBe(true); return input.action === 'list' ? {loops:[view],enabled:true} : {loop:view}; });
  const path = '/api/workbench/v1/conversations/own/loops';
  expect(await (await v.post(path,{goal:' follow issues ',resources:['project/1']},v.alice.headers)).json()).toEqual({loop:view});
  expect(seen[0]).toMatchObject({action:'create',goal:'follow issues',resources:['project/1'],accountId:v.alice.user.userId});
  expect(await (await v.post(`${path}/l1/wake`,{expectedRevision:2},v.alice.headers)).json()).toEqual({loop:view});
  expect(seen[1]).toMatchObject({action:'wake',loopId:'l1',expectedRevision:2});
  expect((await v.post(path,{goal:'x',accountId:v.bob.user.userId},v.alice.headers)).status).toBe(400);
  expect((await v.post(`${path}/l1/stop`,{expectedRevision:2,accountId:v.bob.user.userId},v.alice.headers)).status).toBe(400);
});
