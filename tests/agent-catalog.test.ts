import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentCatalog } from "../src/accounts/agent-catalog.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { PLATFORM_CHAT_OWNER_ID } from "../src/chat/model.ts";
import { Registry } from "../src/storage/registry.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const fn of cleanups.splice(0).reverse()) fn(); });
const profile = { portrait: "fox" as const, specialty: "Research", tagline: "Finds things", intro: "Intro text", example: "Ask me" };

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-agent-catalog-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  const platform = Registry.open(paths.registryDb); cleanups.push(() => platform.close());
  const accounts = platform.accounts();
  const make = async (username: string) => (await accounts.register({ username, password: "Password-123456" })).user.userId;
  const tenant = (userId: string) => {
    mkdirSync(join(root, "users", userId), { recursive: true });
    const registry = Registry.open(join(root, "users", userId, "registry.sqlite")); cleanups.push(() => registry.close());
    return registry;
  };
  const alice = await make("alice"), bob = await make("bobby"), carol = await make("carol");
  const aliceRegistry = tenant(alice), bobRegistry = tenant(bob);
  const secret = { instructions: "SECRET-INSTRUCTIONS", modelId: "secret-model", knowloomKbs: ["secret-kb"], pzoneAccess: "registered" as const, serviceProfile: profile };
  const a1 = aliceRegistry.createAgent({ displayName: "Alice helper", ...secret });
  const a2 = aliceRegistry.createAgent({ displayName: "Alice off", modelId: "m", pzoneAccess: "off" });
  aliceRegistry.setAgentEnabled(a2.agentId, false, a2.revision);
  const b1 = bobRegistry.createAgent({ displayName: "Bob public", modelId: "m", pzoneAccess: "public" });
  const platformAgent = platform.createAgent({ displayName: "Platform public", modelId: "m", pzoneAccess: "public" });
  const catalog = new AgentCatalog(paths, accounts);
  return { root, paths, accounts, catalog, alice, bob, carol, a1, a2, b1, platformAgent, aliceRegistry, bobRegistry };
}

test("rows carry only the sanitized summary and nothing from the definition", async () => {
  const f = await fixture();
  const rows = f.catalog.rows();
  const helper = rows.find(row => row.agentId === f.a1.agentId)!;
  expect(helper).toEqual({ ownerAccountId: f.alice, ownerDisplayName: "alice", agentId: f.a1.agentId, name: "Alice helper", serviceProfile: profile,
    enabled: true, revision: f.a1.revision, pzoneAccess: "registered", kind: "local", a2aCardUrl: "", a2aAuth: "none", a2aPublished: false, readOnly: false, maxTaskRuntimeSeconds: null });
  const text = JSON.stringify(rows);
  for (const leaked of ["SECRET-INSTRUCTIONS", "secret-model", "secret-kb", f.root, "skills", "instructions", "modelId"]) expect(text).not.toContain(leaked);
  for (const row of rows) expect(Object.keys(row).sort()).toEqual(["a2aAuth", "a2aCardUrl", "a2aPublished", "agentId", "enabled", "kind", "maxTaskRuntimeSeconds", "name", "ownerAccountId", "ownerDisplayName", "pzoneAccess", "readOnly", "revision", "serviceProfile"]);
});
test("disabled Agents stay listed with enabled false; accounts without a registry yield nothing", async () => {
  const f = await fixture();
  expect(f.catalog.rows().find(row => row.agentId === f.a2.agentId)).toMatchObject({ enabled: false });
  expect(f.catalog.rowsOf(f.carol)).toEqual([]);
  expect(f.catalog.rows().map(row => row.ownerAccountId).sort()).toEqual([PLATFORM_CHAT_OWNER_ID, f.alice, f.alice, f.bob].sort());
});
test("disabled owners are excluded while the platform is available for explicit operator grants", async () => {
  const f = await fixture();
  f.accounts.setUserEnabled(f.bob, false);
  const owners = new Set(f.catalog.rows().map(row => row.ownerAccountId));
  expect(owners.has(f.bob)).toBe(false);
  expect(owners.has(PLATFORM_CHAT_OWNER_ID)).toBe(true);
  expect(f.catalog.rows().some(row => row.agentId === f.platformAgent.agentId)).toBe(true);
  expect(f.catalog.get({ ownerAccountId: f.bob, agentId: f.b1.agentId })).toBeNull();
  expect(f.catalog.get({ ownerAccountId: PLATFORM_CHAT_OWNER_ID, agentId: f.platformAgent.agentId }))
    .toMatchObject({ ownerDisplayName: "VoxLoom", agentId: f.platformAgent.agentId });
  expect(f.catalog.get({ ownerAccountId: f.alice, agentId: f.a1.agentId })?.name).toBe("Alice helper");
});

test("a2a Agents appear with their card URL while qca Agents stay excluded", async () => {
  const f = await fixture();
  f.aliceRegistry.createAgent({ displayName: "Remote", modelId: "a2a:remote", kind: "a2a", a2aCardUrl: "https://agent.example.com/card.json", a2aAuth: "bearer" });
  f.aliceRegistry.createAgent({ displayName: "Q", modelId: "qca:remote", kind: "qca", qcaAgentId: "agent_abc", qcaEnvironmentId: "env_abc" });
  const rows = f.catalog.rowsOf(f.alice);
  expect(rows.find(row => row.name === "Remote")).toMatchObject({ kind: "a2a", a2aCardUrl: "https://agent.example.com/card.json", a2aAuth: "bearer" });
  expect(rows.some(row => row.name === "Q")).toBe(false);
  expect(rows.find(row => row.agentId === f.a1.agentId)).toMatchObject({ kind: "local", a2aCardUrl: "", a2aAuth: "none", a2aPublished: false, readOnly: false, maxTaskRuntimeSeconds: null });
});
