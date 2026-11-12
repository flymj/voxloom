// GET /api/auth/v1/agents is grants ∪ own Agents. Real catalog + real registries; the task service is a stub (never reached).
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountHttp } from "../src/accounts/http.ts";
import { AgentCatalog } from "../src/accounts/agent-catalog.ts";
import { PersonalAgentResolver } from "../src/accounts/personal-tools/agents.ts";
import { PersonalHttp } from "../src/accounts/personal-tools/http.ts";
import { agentOwnerRecord } from "../src/accounts/personal-tools/agent-record.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import type { PersonalHttpService } from "../src/accounts/personal-tools/http-contract.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { Registry } from "../src/storage/registry.ts";

const origin = "https://console.example";
const AGENTS = "/api/auth/v1/agents";
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

const profile = { portrait: "research", specialty: "Research", tagline: "Finds things", intro: "Reads and summarizes.", example: "Summarize the roadmap" } as const;

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-personal-agents-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root, {});
  const platform = Registry.open(paths.registryDb); cleanups.push(() => platform.close());
  const accounts = platform.accounts();
  const alice = await accounts.register({ username: "alice", password: "long-alice-password" });
  const bob = await accounts.register({ username: "bobby", password: "long-bobby-password" });
  const tenant = (userId: string) => {
    mkdirSync(join(paths.root, "users", userId), { recursive: true });
    const registry = Registry.open(join(paths.root, "users", userId, "registry.sqlite")); cleanups.push(() => registry.close());
    return registry;
  };
  const aliceRegistry = tenant(alice.user.userId), bobRegistry = tenant(bob.user.userId);
  const aliceMine = aliceRegistry.createAgent({ displayName: "Alice private", modelId: "local:model", pzoneAccess: "off", instructions: "SECRET-INSTRUCTIONS", serviceProfile: profile });
  const aliceShared = aliceRegistry.createAgent({ displayName: "Alice shared", modelId: "local:model", pzoneAccess: "registered" });
  const bobPrivate = bobRegistry.createAgent({ displayName: "Bob private", modelId: "local:model", pzoneAccess: "off" });
  const bobPublic = bobRegistry.createAgent({ displayName: "Bob public", modelId: "local:model", pzoneAccess: "public" });
  const platformPublic = platform.createAgent({ displayName: "Platform public", modelId: "local:model", pzoneAccess: "public" });
  const platformPrivate = platform.createAgent({ displayName: "Platform private", modelId: "local:model", pzoneAccess: "off" });
  const resolver = new PersonalAgentResolver(new AgentCatalog(paths, accounts), accounts);
  const service = new Proxy({}, { get: () => () => { throw new Error("service must not be reached"); } }) as PersonalHttpService;
  const auth = new AccountHttp(accounts, origin);
  const control = PersonalControlStore.open(root, { isUserEnabled: () => true }); cleanups.push(() => control.close());
  const ownedAgentRecord = (userId: string, agentId: string) => resolver.ownsAgent(userId, agentId)
    ? agentOwnerRecord(control.collaboration(), { ownerAccountId: userId, agentId, now: Date.now() }, caller => resolver.list(userId).find(view => view.ownerAccountId === caller.ownerAccountId && view.agentId === caller.agentId)?.name ?? null) : null;
  const http = new PersonalHttp({ origin, auth, service, agents: userId => resolver.list(userId), ownedAgentRecord, ownedAgentGrants: (userId, agentId) => resolver.grantsOfOwnAgent(userId, agentId), agentGrantsFor: (userId, refs) => resolver.grantsFor(userId, refs) });
  const get = (session: typeof alice | null) => http.handle(new Request(origin + AGENTS, {
    headers: session ? { cookie: `voxloom_session=${session.sessionToken}`, "x-voxloom-account-id": session.user.userId } : {},
  }));
  return { control, alice, bob, aliceMine, aliceShared, bobPrivate, bobPublic, platformPublic, platformPrivate, resolver, http, get, accounts, aliceRegistry, bobRegistry };
}

test("the agents endpoint requires an authenticated session", async () => {
  const f = await fixture();
  const result = (await f.get(null))!;
  expect(result.status).toBe(401);
  const post = await f.http.handle(new Request(origin + AGENTS, { method: "POST", headers: { origin, "content-type": "application/json" }, body: "{}" }));
  expect(post!.status).toBe(404);
  const withQuery = await f.http.handle(new Request(origin + AGENTS + "?x=1", { headers: { cookie: `voxloom_session=${f.alice.sessionToken}` } }));
  expect(withQuery!.status).toBe(400);
});

const list = async (f: Awaited<ReturnType<typeof fixture>>, session: typeof f.alice) => (await (await f.get(session))!.json() as Array<{ agentId: string; name: string; ownerAccountId: string }>).map(item => item.agentId);

test("without grants the list is only the caller's own Agents: PZone public and shared Agents are absent", async () => {
  const f = await fixture();
  const alice = await list(f, f.alice);
  expect(alice.sort()).toEqual([f.aliceMine.agentId, f.aliceShared.agentId].sort());
  expect(alice).not.toContain(f.bobPublic.agentId);
  expect(alice).not.toContain(f.platformPublic.agentId);
  expect((await list(f, f.bob)).sort()).toEqual([f.bobPrivate.agentId, f.bobPublic.agentId].sort());
});
test("a granted Agent appears even with PZone off, own Agents come first, and a revoked grant disappears", async () => {
  const f = await fixture();
  const group = f.accounts.createGroup({ name: "Team" });
  f.accounts.setGroupMembers(group.groupId, [f.alice.user.userId]);
  f.accounts.setGroupAgents(group.groupId, [{ ownerAccountId: f.bob.user.userId, agentId: f.bobPrivate.agentId }]);
  const granted = await list(f, f.alice);
  expect(granted).toContain(f.bobPrivate.agentId);
  expect(granted.slice(0, 2).sort()).toEqual([f.aliceMine.agentId, f.aliceShared.agentId].sort());
  expect(await list(f, f.bob)).not.toContain(f.aliceMine.agentId);
  f.accounts.setGroupAgents(group.groupId, []);
  expect(await list(f, f.alice)).not.toContain(f.bobPrivate.agentId);
});
test("a grant whose Agent is disabled, deleted or whose owner is disabled is dropped", async () => {
  const f = await fixture();
  const group = f.accounts.createGroup({ name: "Team" });
  f.accounts.setGroupMembers(group.groupId, [f.alice.user.userId]);
  f.accounts.setGroupAgents(group.groupId, [
    { ownerAccountId: f.bob.user.userId, agentId: f.bobPrivate.agentId }, { ownerAccountId: f.bob.user.userId, agentId: "missing-agent" },
    { ownerAccountId: "00000000-0000-4000-8000-000000000000", agentId: f.platformPublic.agentId }]);
  expect(await list(f, f.alice)).toContain(f.bobPrivate.agentId);
  f.bobRegistry.setAgentEnabled(f.bobPrivate.agentId, false, f.bobPrivate.revision);
  expect(await list(f, f.alice)).not.toContain(f.bobPrivate.agentId);
  f.bobRegistry.setAgentEnabled(f.bobPrivate.agentId, true, f.bobPrivate.revision + 1);
  expect(await list(f, f.alice)).toContain(f.bobPrivate.agentId);
  f.accounts.setUserEnabled(f.bob.user.userId, false);
  expect(await list(f, f.alice)).not.toContain(f.bobPrivate.agentId);
  expect(await list(f, f.alice)).toContain(f.platformPublic.agentId);
});

test("platform Agents require an explicit group grant, which is live and never grants another user or Agent", async () => {
  const f = await fixture();
  const ref = { ownerAccountId: "00000000-0000-4000-8000-000000000000", agentId: f.platformPrivate.agentId };
  expect(f.resolver.get(f.alice.user.userId, ref)).toBeNull();
  const group = f.accounts.createGroup({ name: "Explicit platform access" });
  f.accounts.setGroupMembers(group.groupId, [f.alice.user.userId]);
  f.accounts.setGroupAgents(group.groupId, [ref]);
  expect(f.resolver.get(f.alice.user.userId, ref)).toMatchObject(ref);
  expect(f.resolver.get(f.bob.user.userId, ref)).toBeNull();
  expect(await list(f, f.alice)).not.toContain(f.platformPublic.agentId);
  f.accounts.setGroupAgents(group.groupId, []);
  expect(f.resolver.get(f.alice.user.userId, ref)).toBeNull();
});
test("the resolver's get is the same visibility as list (one definition)", async () => {
  const f = await fixture();
  const group = f.accounts.createGroup({ name: "Team" });
  f.accounts.setGroupMembers(group.groupId, [f.alice.user.userId]);
  const ref = { ownerAccountId: f.bob.user.userId, agentId: f.bobPrivate.agentId };
  expect(f.resolver.get(f.alice.user.userId, ref)).toBeNull();
  f.accounts.setGroupAgents(group.groupId, [ref]);
  expect(f.resolver.get(f.alice.user.userId, ref)).toMatchObject({ agentId: f.bobPrivate.agentId, revision: f.bobPrivate.revision });
  expect(f.resolver.get(f.bob.user.userId, { ownerAccountId: f.alice.user.userId, agentId: f.aliceMine.agentId })).toBeNull();
  expect(f.resolver.get(f.alice.user.userId, { ownerAccountId: f.alice.user.userId, agentId: f.aliceMine.agentId })).not.toBeNull();
});
test("owner grants route: the owner sees the group names, anyone else gets the same 404 as a missing Agent", async () => {
  const f = await fixture();
  const one = f.accounts.createGroup({ name: "One" }), two = f.accounts.createGroup({ name: "Two" });
  f.accounts.setGroupAgents(one.groupId, [{ ownerAccountId: f.bob.user.userId, agentId: f.bobPublic.agentId }]);
  f.accounts.setGroupAgents(two.groupId, [{ ownerAccountId: f.bob.user.userId, agentId: f.bobPublic.agentId }]);
  const call = async (session: typeof f.alice | null, agentId: string, method = "GET") => (await f.http.handle(new Request(origin + AGENTS + "/" + agentId + "/grants", {
    method, headers: session ? { cookie: `voxloom_session=${session.sessionToken}`, "x-voxloom-account-id": session.user.userId, origin } : {} })))!;
  const own = await call(f.bob, f.bobPublic.agentId);
  expect(own.status).toBe(200);
  expect(own.headers.get("cache-control")).toBe("no-store");
  expect(await own.json()).toEqual({ groups: [{ groupId: one.groupId, name: "One" }, { groupId: two.groupId, name: "Two" }] });
  expect(await (await call(f.bob, f.bobPrivate.agentId)).json()).toEqual({ groups: [] });
  const foreign = await call(f.alice, f.bobPublic.agentId), missing = await call(f.alice, "no-such-agent");
  expect([foreign.status, missing.status]).toEqual([404, 404]);
  expect(await foreign.json()).toEqual(await missing.json());
  expect((await call(null, f.bobPublic.agentId)).status).toBe(401);
  expect((await call(f.bob, f.bobPublic.agentId, "POST")).status).toBe(404);
});

test("each item has exactly the public fields, a revision, and leaks no configuration", async () => {
  const f = await fixture();
  const response = (await f.get(f.alice))!;
  expect(response.headers.get("cache-control")).toBe("no-store");
  const text = await response.text();
  expect(text).not.toMatch(/SECRET-INSTRUCTIONS|instructions|modelId|local:model|skills|resources|workspace|path/i);
  const items = JSON.parse(text) as Array<Record<string, unknown>>;
  for (const item of items) {
    expect(Object.keys(item).sort()).toEqual(["a2aAuth", "a2aCardUrl", "a2aPublished", "access", "agentId", "kind", "maxTaskRuntimeSeconds", "name", "ownerAccountId", "readOnly", "revision", "serviceProfile"]);
    expect(typeof item.revision).toBe("number");
  }
  const mine = items.find(i => i.agentId === f.aliceMine.agentId)!;
  expect(mine).toEqual({ ownerAccountId: f.alice.user.userId, agentId: f.aliceMine.agentId, revision: f.aliceMine.revision,
    name: "Alice private", access: "off", serviceProfile: profile, kind: "local", a2aCardUrl: null, a2aAuth: "none", a2aPublished: false, readOnly: false, maxTaskRuntimeSeconds: null });
});

test("a disabled account is refused", async () => {
  const f = await fixture();
  f.accounts.setUserEnabled(f.alice.user.userId, false);
  expect((await f.get(f.alice))!.status).toBe(401);
});

// ---- GET /api/auth/v1/agent-grants: participant-readable grant facts for the team editor's check ----
const GRANTS = "/api/auth/v1/agent-grants";
const grantsGet = (f: Awaited<ReturnType<typeof fixture>>, session: typeof f.alice | null, agents: string) => f.http.handle(new Request(origin + GRANTS + "?agents=" + agents, {
  headers: session ? { cookie: `voxloom_session=${session.sessionToken}` } : {},
}));
test("agent-grants: an owned Agent lists every group, a foreign granted Agent only the caller's groups, and an unusable Agent is invisible", async () => {
  const f = await fixture();
  const mine = f.accounts.createGroup({ name: "Mine" }), other = f.accounts.createGroup({ name: "Other" }), hidden = f.accounts.createGroup({ name: "Hidden" });
  f.accounts.setGroupMembers(mine.groupId, [f.alice.user.userId]);
  f.accounts.setGroupMembers(other.groupId, [f.alice.user.userId, f.bob.user.userId]);
  f.accounts.setGroupMembers(hidden.groupId, [f.bob.user.userId]);
  const bobRef = { ownerAccountId: f.bob.user.userId, agentId: f.bobPrivate.agentId };
  f.accounts.setGroupAgents(mine.groupId, [{ ownerAccountId: f.alice.user.userId, agentId: f.aliceMine.agentId }, bobRef]);
  f.accounts.setGroupAgents(hidden.groupId, [bobRef, { ownerAccountId: f.alice.user.userId, agentId: f.aliceMine.agentId }]);
  f.accounts.setGroupAgents(other.groupId, [{ ownerAccountId: f.alice.user.userId, agentId: f.aliceMine.agentId }]);
  const aliceRef = `${f.alice.user.userId}/${f.aliceMine.agentId}`, bobKey = `${bobRef.ownerAccountId}/${bobRef.agentId}`;
  const unusable = `${f.bob.user.userId}/${f.bobPublic.agentId}`;
  const response = await grantsGet(f, f.alice, [aliceRef, bobKey, unusable].join(","));
  expect(response!.status).toBe(200);
  const body = await response!.json() as { groups: Array<{ groupId: string }>; grants: Array<{ agentId: string; visible: boolean; ownedByCaller: boolean; groupIds: string[] }> };
  expect(body.groups.map(group => group.groupId).sort()).toEqual([mine.groupId, other.groupId].sort());
  const [own, foreign, none] = body.grants;
  expect(own).toMatchObject({ visible: true, ownedByCaller: true });
  expect([...own!.groupIds].sort()).toEqual([mine.groupId, other.groupId, hidden.groupId].sort());
  expect(foreign).toMatchObject({ visible: true, ownedByCaller: false, groupIds: [mine.groupId] });
  expect(JSON.stringify(body)).not.toContain("Hidden");
  expect(none).toMatchObject({ agentId: f.bobPublic.agentId, visible: false, ownedByCaller: false, groupIds: [] });
});
test("agent-grants: malformed or oversized lists are 400, and an unauthenticated call is 401", async () => {
  const f = await fixture();
  const uuid = f.alice.user.userId, good = `${uuid}/agent_a`;
  for (const agents of ["", "nope", `${uuid}`, `${uuid}/`, `${uuid}/bad id`, `${good},${good}`, `${good},`, "x/agent_a",
    Array.from({ length: 33 }, (_, i) => `${uuid}/agent_${i}`).join(",")]) expect((await grantsGet(f, f.alice, agents))!.status).toBe(400);
  const extra = await f.http.handle(new Request(origin + GRANTS + `?agents=${good}&x=1`, { headers: { cookie: `voxloom_session=${f.alice.sessionToken}` } }));
  expect(extra!.status).toBe(400);
  expect((await f.http.handle(new Request(origin + GRANTS, { headers: { cookie: `voxloom_session=${f.alice.sessionToken}` } })))!.status).toBe(400);
  expect((await grantsGet(f, f.alice, Array.from({ length: 32 }, (_, i) => `${uuid}/agent_${i}`).join(",")))!.status).toBe(200);
  expect((await grantsGet(f, null, good))!.status).toBe(401);
  expect((await grantsGet(f, f.alice, encodeURIComponent(good)))!.status).toBe(200);
});

test("owner record route: the owner sees the aggregate and recent calls, a caller of a shared Agent gets the same 404 as for a missing one", async () => {
  const f = await fixture();
  const group = f.accounts.createGroup({ name: "Team" });
  f.accounts.setGroupMembers(group.groupId, [f.alice.user.userId]);
  f.accounts.setGroupAgents(group.groupId, [{ ownerAccountId: f.bob.user.userId, agentId: f.bobPrivate.agentId }]);
  const store = f.control.collaboration(), bobId = f.bob.user.userId, aliceId = f.alice.user.userId, now = Date.now();
  const call = (userId: string, n: number, callerAgentId: string, state: "completed" | "failed") => {
    const { record } = store.createCall({ userId, parentRequestId: `req-${n}`, parentToolCallId: `tool-${n}`, callerOwnerAccountId: userId, callerAgentId,
      target: { ownerAccountId: bobId, agentId: f.bobPrivate.agentId }, chainId: `chain-${n}`, depth: 1, path: ["a", "b"], deadlineAt: null, now: now - 90_000 });
    store.transition(record.callId, state, { now: now - 30_000, ...(state === "failed" ? { reason: "child_failed" } : {}) });
  };
  call(bobId, 1, f.bobPublic.agentId, "completed");
  call(aliceId, 2, f.aliceMine.agentId, "failed");
  const get = async (session: typeof f.alice | null, agentId: string, method = "GET") => (await f.http.handle(new Request(origin + AGENTS + "/" + agentId + "/record", {
    method, headers: session ? { cookie: `voxloom_session=${session.sessionToken}`, "x-voxloom-account-id": session.user.userId, origin } : {} })))!;
  const own = await get(f.bob, f.bobPrivate.agentId);
  expect(own.status).toBe(200);
  expect(own.headers.get("cache-control")).toBe("no-store");
  const body = await own.json() as { record: { handled: number; completed: number; failed: number }; recent: Array<Record<string, unknown>> };
  expect(body.record).toMatchObject({ handled: 2, completed: 1, failed: 1, windowDays: 30 });
  expect(body.recent).toHaveLength(2);
  const mine = body.recent.find(row => row.taskId === "req-1")!, theirs = body.recent.find(row => row.state === "failed")!;
  expect(mine).toMatchObject({ callerAgentName: "Bob public", state: "completed", durationSeconds: 60 });
  // A call another account started: state, time and duration only; neither the caller's Agent nor its task is named.
  expect(theirs).toMatchObject({ callerAgentName: null, taskId: null, durationSeconds: 60 });
  expect(JSON.stringify(body)).not.toContain(f.aliceMine.agentId);
  expect(JSON.stringify(body)).not.toContain("req-2");
  // The granted caller, another account's Agent, a missing Agent and an Agent id that exists only for someone else look alike.
  const shared = await get(f.alice, f.bobPrivate.agentId), foreign = await get(f.alice, f.bobPublic.agentId), missing = await get(f.alice, "no-such-agent");
  expect([shared.status, foreign.status, missing.status]).toEqual([404, 404, 404]);
  expect(await shared.json()).toEqual(await missing.json());
  expect((await get(null, f.bobPrivate.agentId)).status).toBe(401);
  expect((await get(f.bob, f.bobPrivate.agentId, "POST")).status).toBe(404);
  const query = await f.http.handle(new Request(origin + AGENTS + "/" + f.bobPrivate.agentId + "/record?x=1", { headers: { cookie: `voxloom_session=${f.bob.sessionToken}`, "x-voxloom-account-id": bobId } }));
  expect(query!.status).toBe(400);
  expect((await get(f.alice, f.aliceMine.agentId)).status).toBe(200);
});
