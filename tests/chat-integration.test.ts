import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "../src/config/paths.ts";
import { Registry } from "../src/storage/registry.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import { WorkbenchAdapter } from "../src/channels/workbench/adapter.ts";
import { ensureWorkbenchConnection } from "../src/channels/workbench/ensure.ts";
import {
  ChatAdapter,
  ensureChatConnection,
} from "../src/channels/chat/adapter.ts";
import { ChatWorkerClient } from "../src/chat/worker-client.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { FakeRuntime } from "./helpers/dispatch-fixture.ts";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import type { AccountWorkerPool } from "../src/accounts/worker-manager.ts";
import type {
  ChatMessage,
  ChatRoom,
  PublishedAgent,
} from "../src/chat/model.ts";

const cleanups: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
function resources(root: string) {
  const paths = resolvePaths(root, {}),
    registry = Registry.open(paths.registryDb);
  const credentials = CredentialStore.open(paths.credentialsFile),
    workspaces = new WorkspaceManager(paths.workspacesDir);
  cleanups.push(() => {
    workspaces.close();
    registry.close();
  });
  const acceptInbound = async (
    event: Parameters<Registry["acceptEvent"]>[0],
  ) => {
    const accepted = registry.acceptEvent(event);
    return { inboxId: accepted.inboxId, duplicate: !accepted.inserted };
  };
  return { paths, registry, credentials, workspaces, acceptInbound };
}
function location(adapter: WorkbenchAdapter) {
  const url = new URL(adapter.openUrl()!);
  return {
    origin: url.origin,
    token: new URLSearchParams(url.hash.slice(1)).get("token")!,
  };
}
async function request(
  origin: string,
  path: string,
  cookie: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  return await fetch(`${origin}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      ...(cookie ? { cookie } : {}),
      ...headers,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

test("standalone Chat HTTP with OS sandbox disabled routes to an owner worker and streams room-scoped messages", async () => {
  const previousSandbox = process.env.VOXLOOM_ACCOUNT_SANDBOX;
  process.env.VOXLOOM_ACCOUNT_SANDBOX = "0";
  cleanups.push(() => {
    if (previousSandbox === undefined) delete process.env.VOXLOOM_ACCOUNT_SANDBOX;
    else process.env.VOXLOOM_ACCOUNT_SANDBOX = previousSandbox;
  });
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-chat-e2e-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const platform = resources(root),
    accounts = platform.registry.accounts();
  const invitation = accounts.createInvitation({ maxUses: 3 });
  const alice = await accounts.register({
    username: "alice",
    password: "long-password-alice",
    invitationCode: invitation.code,
  });
  const bob = await accounts.register({
    username: "bob",
    password: "long-password-bob",
    invitationCode: invitation.code,
  });
  const carol = await accounts.register({
    username: "carol",
    password: "long-password-carol",
    invitationCode: invitation.code,
  });
  const worker = resources(
    prepareAccountTenant(platform.paths, alice.user.userId).root,
  );
  const published = worker.registry.createAgent({
    displayName: "Helper",
    modelId: "fixture:model",
    pzoneAccess: "public",
  });
  const privateAgent = worker.registry.createAgent({
    displayName: "Private",
    modelId: "fixture:model",
    pzoneAccess: "off",
  });
  const registeredAgent = worker.registry.createAgent({
    displayName: "Registered",
    modelId: "fixture:model",
    pzoneAccess: "registered",
  });
  const hidden = worker.registry.createAgent({
    displayName: "Hidden",
    modelId: "fixture:model",
  });
  const chat = new ChatAdapter(worker),
    chatConnection = ensureChatConnection(worker.registry, worker.credentials);
  await chat.connect(chatConnection);
  cleanups.push(() => chat.disconnect(chatConnection.connectionId));
  const leaf = new WorkbenchAdapter({
    ...worker,
    accountWorker: true,
    chat,
    listen: { port: 0 },
  });
  await leaf.connect(
    ensureWorkbenchConnection(worker.registry, worker.credentials),
  );
  cleanups.push(() => leaf.stopListening());
  const leafLocation = location(leaf),
    selected: string[] = [];
  const workers: AccountWorkerPool = {
    ensure: async (id) => {
      selected.push(id);
      return leafLocation;
    },
    reconcile: async () => {},
    close: async () => {},
  };
  const front = new WorkbenchAdapter({
    ...platform,
    accountWorkers: workers,
    chatWorkers: workers,
    listen: { port: 0 },
  });
  await front.connect(
    ensureWorkbenchConnection(platform.registry, platform.credentials),
  );
  cleanups.push(() => front.stopListening());
  const { origin, token: operatorToken } = location(front);
  const bobCookie = `voxloom_session=${bob.sessionToken}`,
    aliceCookie = `voxloom_session=${alice.sessionToken}`;
  const api = (
    path: string,
    cookie = bobCookie,
    body?: unknown,
    headers?: Record<string, string>,
  ) => request(origin, `/api/chat/v1${path}`, cookie, body, headers);
  expect((await request(origin, "/internal/chat/runs", "", {})).status).toBe(
    404,
  );
  expect(
    (await request(leafLocation.origin, "/internal/chat/runs", bobCookie, {}))
      .status,
  ).toBe(401);
  expect(
    (
      await api("/session", "", undefined, {
        authorization: `Bearer ${operatorToken}`,
      })
    ).status,
  ).toBe(401);
  const guestSession = await api("/session", "");
  expect(guestSession.status).toBe(200);
  const { guestToken } = await guestSession.json() as { guestToken: string };
  expect(guestToken).toMatch(/^vlg_[A-Za-z0-9_-]{43}$/u);
  expect((await api("/rooms", "")).status).toBe(401);
  const anonymousDirectoryResponse = await api("/agents", "");
  expect(anonymousDirectoryResponse.status).toBe(200);
  const anonymousDirectory = (await anonymousDirectoryResponse.json()) as {
    agents: PublishedAgent[];
  };
  expect(anonymousDirectory.agents.map((agent) => agent.agentId)).toEqual([
    published.agentId,
  ]);
  const guestDirectory = await (await api("/agents", "", undefined, { authorization: `Bearer ${guestToken}` })).json() as { agents: PublishedAgent[] };
  expect(guestDirectory.agents.map(agent => agent.agentId)).toEqual([published.agentId]);
  expect(
    (
      await api("/agents", "", undefined, {
        authorization: `Bearer ${operatorToken}`,
      })
    ).status,
  ).toBe(401);
  expect((await api("/agents", "voxloom_session=invalid")).status).toBe(401);
  const directory = (await (await api("/agents")).json()) as {
    agents: PublishedAgent[];
  };
  expect(directory.agents.map((a) => a.agentId)).toEqual([published.agentId, registeredAgent.agentId]);
  const ownDirectory = (await (await api("/agents", aliceCookie)).json()) as {
    agents: PublishedAgent[];
  };
  expect(ownDirectory.agents.map((a) => a.agentId).sort()).toEqual(
    [published.agentId, privateAgent.agentId, registeredAgent.agentId, hidden.agentId].sort(),
  );
  const tokenResponse = await request(
    origin,
    "/api/auth/v1/tokens",
    bobCookie,
    {},
  );
  const token = (await tokenResponse.json()) as {
    token: string;
    tokenId: string;
  };
  expect(
    (
      await api("/session", "", undefined, {
        authorization: `Bearer ${token.token}`,
      })
    ).status,
  ).toBe(200);
  const tokenDirectory = await (await api("/agents", "", undefined, { authorization: `Bearer ${token.token}` })).json() as { agents: PublishedAgent[] };
  expect(tokenDirectory.agents.map(agent => agent.agentId)).toEqual([published.agentId, registeredAgent.agentId]);
  const aliceTokenResponse = await request(origin, "/api/auth/v1/tokens", aliceCookie, {});
  expect(aliceTokenResponse.status).toBe(201);
  const aliceToken = await aliceTokenResponse.json() as { token: string };
  const ownerTokenDirectory = await (await api("/agents", "", undefined, { authorization: `Bearer ${aliceToken.token}` })).json() as { agents: PublishedAgent[] };
  expect(ownerTokenDirectory.agents.map(agent => agent.agentId).sort()).toEqual(
    [published.agentId, privateAgent.agentId, registeredAgent.agentId, hidden.agentId].sort(),
  );
  const directRef = (agentId: string) => ({ agentRef: { ownerAccountId: alice.user.userId, agentId } });
  expect((await api("/rooms/direct", bobCookie, directRef(registeredAgent.agentId))).status).toBe(200);
  expect((await api("/rooms/direct", "", directRef(registeredAgent.agentId), { authorization: `Bearer ${guestToken}` })).status).toBe(403);
  expect((await api("/rooms/direct", bobCookie, directRef(privateAgent.agentId))).status).toBe(403);
  expect((await api("/rooms/direct", aliceCookie, directRef(privateAgent.agentId))).status).toBe(200);
  expect((await api("/rooms/group", bobCookie, { title: "Registered group", members: [`agent:${alice.user.userId}:${registeredAgent.agentId}`] })).status).toBe(201);
  const open = async (cookie: string) =>
    (
      (await (
        await api("/rooms/direct", cookie, {
          agentRef: {
            ownerAccountId: alice.user.userId,
            agentId: published.agentId,
          },
        })
      ).json()) as { room: ChatRoom }
    ).room;
  const room = await open(bobCookie),
    carolRoom = await open(`voxloom_session=${carol.sessionToken}`);
  expect(carolRoom.id).not.toBe(room.id);
  expect((await api(`/rooms/${room.id}/messages`, aliceCookie)).status).toBe(
    404,
  );
  const sent = await api(
    `/rooms/${room.id}/messages`,
    bobCookie,
    { body: "Hello standalone" },
    { "idempotency-key": "one" },
  );
  expect(sent.status).toBe(201);
  const retry = await api(
    `/rooms/${room.id}/messages`,
    bobCookie,
    { body: "Hello standalone" },
    { "idempotency-key": "one" },
  );
  expect(retry.status).toBe(200);
  const runtime = new FakeRuntime();
  runtime.runResultText = "answer:Hello standalone";
  const dispatcher = new Dispatcher({
    registry: worker.registry,
    workspaces: worker.workspaces,
    runtime,
    channels: chat,
    workerId: "chat-integration",
    leaseMs: 30_000,
    maxAttempts: 2,
    admitInbox: (id) => chat.admitInbox(id),
    onRuntimeStarted: (id, started) => chat.onRuntimeStarted(id, started),
  });
  cleanups.push(() => dispatcher.stop());
  let history: ChatMessage[] = [];
  for (let i = 0; i < 40; i++) {
    await dispatcher.tick();
    history = (
      (await (await api(`/rooms/${room.id}/messages`)).json()) as {
        messages: ChatMessage[];
      }
    ).messages;
    if (
      history.some(
        (m) => m.body === "answer:Hello standalone" && m.state === "published",
      )
    )
      break;
    await Bun.sleep(50);
  }
  expect(
    history.filter((m) => m.actorId.startsWith("agent:")).at(-1),
  ).toMatchObject({
    body: "answer:Hello standalone",
    state: "published",
    actorId: `agent:${alice.user.userId}:${published.agentId}`,
  });
  expect(runtime.calls).toHaveLength(1);
  expect(runtime.calls[0]).toMatchObject({
    chatIsolation: true,
    requestedCapabilities: ["read"],
  });
  expect(runtime.calls[0]!.message).toContain("Hello standalone");
  expect(runtime.calls[0]!.message.split("Hello standalone")).toHaveLength(2);
  expect(runtime.calls[0]!.instructions.join("\n")).not.toContain("Hello standalone");
  expect(new Set(selected)).toEqual(new Set([alice.user.userId]));
  const guestHeaders = { authorization: `Bearer ${guestToken}` };
  const guestOpen = await api("/rooms/direct", "", directRef(published.agentId), guestHeaders);
  expect(guestOpen.status).toBe(200);
  const guestRoom = (await guestOpen.json() as { room: ChatRoom }).room;
  runtime.runResultText = "answer:Hello guest";
  const guestSend = await api(`/rooms/${guestRoom.id}/messages`, "", { body: "Hello guest" },
    { ...guestHeaders, "idempotency-key": "guest-message" });
  expect(guestSend.status).toBe(201);
  let guestHistory: ChatMessage[] = [];
  for (let i = 0; i < 40; i++) {
    await dispatcher.tick();
    guestHistory = (await (await api(`/rooms/${guestRoom.id}/messages`, "", undefined, guestHeaders)).json() as { messages: ChatMessage[] }).messages;
    if (guestHistory.some(message => message.body === "answer:Hello guest" && message.state === "published")) break;
    await Bun.sleep(50);
  }
  expect(guestHistory.some(message => message.body === "answer:Hello guest" && message.state === "published")).toBe(true);
  expect(runtime.calls).toHaveLength(2);
  expect((await api(`/rooms/${guestRoom.id}/messages`, bobCookie)).status).toBe(404);
  const updated = worker.registry.updateAgent(
    published.agentId,
    published.revision,
    { pzoneAccess: "off" },
  );
  expect(
    (
      await api(
        `/rooms/${room.id}/messages`,
        bobCookie,
        { body: "again" },
        { "idempotency-key": "two" },
      )
    ).status,
  ).toBe(403);
  expect((await api(`/rooms/${room.id}/messages`)).status).toBe(200);
  worker.registry.updateAgent(updated.agentId, updated.revision, {
    pzoneAccess: "public",
  });
  // Successful no-content worker cancellation must be acknowledged, not retried forever.
  const run = worker.registry
    .chatDatabase()
    .query("SELECT request_json FROM worker_chat_runs LIMIT 1")
    .get() as { request_json: string };
  await expect(
    new ChatWorkerClient(workers).cancel(JSON.parse(run.request_json)),
  ).resolves.toBeUndefined();
  await expect(
    new ChatWorkerClient(workers).cancel({
      ...JSON.parse(run.request_json),
      runId: crypto.randomUUID(),
    }),
  ).resolves.toBeUndefined();
}, 15_000);
