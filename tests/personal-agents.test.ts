// U1: GET /api/auth/v1/agents. Real TenantAgentDirectory + real registries; the task service is a stub (never reached).
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountHttp } from "../src/accounts/http.ts";
import { personalAgentViews } from "../src/accounts/personal-tools/agents.ts";
import { PersonalHttp } from "../src/accounts/personal-tools/http.ts";
import type { PersonalHttpService } from "../src/accounts/personal-tools/http-contract.ts";
import { TenantAgentDirectory } from "../src/chat/directory.ts";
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
  const invitation = accounts.createInvitation({ maxUses: 2 });
  const alice = await accounts.register({ username: "alice", password: "long-alice-password", invitationCode: invitation.code });
  const bob = await accounts.register({ username: "bobby", password: "long-bobby-password", invitationCode: invitation.code });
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
  const directory = new TenantAgentDirectory(paths, accounts);
  const service = new Proxy({}, { get: () => () => { throw new Error("service must not be reached"); } }) as PersonalHttpService;
  const auth = new AccountHttp(accounts, origin);
  const http = new PersonalHttp({ origin, auth, service, agents: userId => personalAgentViews(directory, userId) });
  const get = (session: typeof alice | null) => http.handle(new Request(origin + AGENTS, {
    headers: session ? { cookie: `voxloom_session=${session.sessionToken}`, "x-voxloom-account-id": session.user.userId } : {},
  }));
  return { alice, bob, aliceMine, aliceShared, bobPrivate, bobPublic, platformPublic, platformPrivate, directory, http, get, accounts };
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

test("lists own, shared and public Agents and never another user's private Agent", async () => {
  const f = await fixture();
  const alice = await (await f.get(f.alice))!.json() as Array<{ agentId: string; name: string; access: string }>;
  const ids = alice.map(a => a.agentId);
  expect(ids).toContain(f.aliceMine.agentId);
  expect(ids).toContain(f.aliceShared.agentId);
  expect(ids).toContain(f.bobPublic.agentId);
  expect(ids).toContain(f.platformPublic.agentId);
  expect(ids).not.toContain(f.bobPrivate.agentId);
  expect(ids).not.toContain(f.platformPrivate.agentId);
  const bob = await (await f.get(f.bob))!.json() as Array<{ agentId: string }>;
  const bobIds = bob.map(a => a.agentId);
  expect(bobIds).toContain(f.bobPrivate.agentId);
  expect(bobIds).toContain(f.aliceShared.agentId);
  expect(bobIds).not.toContain(f.aliceMine.agentId);
});

test("each item has exactly the public fields, a revision, and leaks no configuration", async () => {
  const f = await fixture();
  const response = (await f.get(f.alice))!;
  expect(response.headers.get("cache-control")).toBe("no-store");
  const text = await response.text();
  expect(text).not.toMatch(/SECRET-INSTRUCTIONS|instructions|modelId|local:model|skills|resources|workspace|path/i);
  const items = JSON.parse(text) as Array<Record<string, unknown>>;
  for (const item of items) {
    expect(Object.keys(item).sort()).toEqual(["access", "agentId", "name", "ownerAccountId", "revision", "serviceProfile"]);
    expect(typeof item.revision).toBe("number");
  }
  const mine = items.find(i => i.agentId === f.aliceMine.agentId)!;
  expect(mine).toEqual({ ownerAccountId: f.alice.user.userId, agentId: f.aliceMine.agentId, revision: f.aliceMine.revision,
    name: "Alice private", access: "off", serviceProfile: profile });
});

test("a disabled account is refused", async () => {
  const f = await fixture();
  f.accounts.setUserEnabled(f.alice.user.userId, false);
  expect((await f.get(f.alice))!.status).toBe(401);
});
