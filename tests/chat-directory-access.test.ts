import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TenantAgentDirectory } from "../src/chat/directory.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { Registry } from "../src/storage/registry.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

test("readonly directory interprets unmigrated v40 public agents as registered, not anonymous", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-directory-v40-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root, {});
  const platform = Registry.open(paths.registryDb);
  cleanups.push(() => platform.close());
  const accounts = platform.accounts();
  const invitation = accounts.createInvitation({ maxUses: 2 });
  const owner = await accounts.register({ username: "owner", password: "long-owner-password", invitationCode: invitation.code });
  const other = await accounts.register({ username: "other", password: "long-other-password", invitationCode: invitation.code });
  const tenant = join(paths.root, "users", owner.user.userId);
  mkdirSync(tenant, { recursive: true });
  const db = new Database(join(tenant, "registry.sqlite"));
  db.exec(`CREATE TABLE schema_meta(singleton INTEGER PRIMARY KEY, version INTEGER NOT NULL);
    INSERT INTO schema_meta VALUES(1,40);
    CREATE TABLE agents(agent_id TEXT PRIMARY KEY,display_name TEXT,pzone_access TEXT,revision INTEGER,enabled INTEGER,kind TEXT);
    INSERT INTO agents VALUES('old-private','Private','private',1,1,'local');
    INSERT INTO agents VALUES('old-public','Shared','public',1,1,'local');`);
  db.close();
  const directory = new TenantAgentDirectory(paths, accounts);
  expect(directory.list(null)).toEqual([]);
  expect(directory.list(`guest_${crypto.randomUUID()}`)).toEqual([]);
  expect(directory.list(other.user.userId).map(agent => [agent.agentId, agent.pzoneAccess])).toEqual([
    ["old-public", "registered"],
  ]);
  expect(directory.list(owner.user.userId).map(agent => [agent.agentId, agent.pzoneAccess])).toEqual([
    ["old-private", "off"], ["old-public", "registered"],
  ]);
  expect(directory.get(`guest_${crypto.randomUUID()}`, { ownerAccountId: owner.user.userId, agentId: "old-public" })).toBeNull();
});

test("platform Agents follow public and registered Chat access without a platform account", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-platform-directory-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root, {});
  const platform = Registry.open(paths.registryDb);
  cleanups.push(() => platform.close());
  const accounts = platform.accounts();
  const invitation = accounts.createInvitation();
  const member = await accounts.register({ username: "member", password: "long-member-password", invitationCode: invitation.code });
  const privateAgent = platform.createAgent({ displayName: "Private", modelId: "local:model", pzoneAccess: "off" });
  const registered = platform.createAgent({ displayName: "Registered", modelId: "local:model", pzoneAccess: "registered" });
  const publicAgent = platform.createAgent({ displayName: "Public", modelId: "local:model", pzoneAccess: "public" });
  const ownerAccountId = "00000000-0000-4000-8000-000000000000";
  const directory = new TenantAgentDirectory(paths, accounts);

  expect(directory.list(null).map(agent => [agent.ownerAccountId, agent.agentId, agent.ownerDisplayName])).toEqual([
    [ownerAccountId, publicAgent.agentId, "VoxLoom"],
  ]);
  expect(directory.list(`guest_${crypto.randomUUID()}`).map(agent => agent.agentId)).toEqual([publicAgent.agentId]);
  expect(directory.list(member.user.userId).map(agent => agent.agentId)).toEqual([registered.agentId, publicAgent.agentId]);
  expect(directory.get(member.user.userId, { ownerAccountId, agentId: privateAgent.agentId })).toBeNull();
  expect(directory.get(`guest_${crypto.randomUUID()}`, { ownerAccountId, agentId: registered.agentId })).toBeNull();
  expect(directory.get(`guest_${crypto.randomUUID()}`, { ownerAccountId, agentId: publicAgent.agentId })).toMatchObject({
    id: `agent:${ownerAccountId}:${publicAgent.agentId}`,
    ownerDisplayName: "VoxLoom",
    pzoneAccess: "public",
  });
});

test("platform directory treats unmigrated v40 public Agents as registered", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-platform-directory-v40-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root, {});
  const platform = Registry.open(paths.registryDb);
  cleanups.push(() => platform.close());
  const accounts = platform.accounts();
  const invitation = accounts.createInvitation();
  const member = await accounts.register({ username: "member", password: "long-member-password", invitationCode: invitation.code });
  const legacy = platform.createAgent({ displayName: "Old public", modelId: "local:model", pzoneAccess: "public" });
  platform.chatDatabase().query("UPDATE schema_meta SET version=40 WHERE singleton=1").run();
  const directory = new TenantAgentDirectory(paths, accounts);

  expect(directory.list(null)).toEqual([]);
  expect(directory.list(member.user.userId).map(agent => [agent.agentId, agent.pzoneAccess])).toEqual([
    [legacy.agentId, "registered"],
  ]);
});

test("directory reads platform and account Agents through a symlinked data directory", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-directory-alias-")));
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  const actual = join(base, "data"), alias = join(base, "alias");
  mkdirSync(actual);
  symlinkSync(actual, alias);
  const platform = Registry.open(resolvePaths(actual, {}).registryDb);
  cleanups.push(() => platform.close());
  const accounts = platform.accounts();
  const invitation = accounts.createInvitation();
  const owner = await accounts.register({ username: "owner", password: "long-owner-password", invitationCode: invitation.code });
  const platformAgent = platform.createAgent({ displayName: "Platform", modelId: "local:model", pzoneAccess: "public" });
  const tenantRoot = join(actual, "users", owner.user.userId);
  mkdirSync(tenantRoot, { recursive: true });
  const tenant = Registry.open(join(tenantRoot, "registry.sqlite"));
  cleanups.push(() => tenant.close());
  const tenantAgent = tenant.createAgent({ displayName: "Tenant", modelId: "local:model", pzoneAccess: "public" });

  const directory = new TenantAgentDirectory(resolvePaths(alias, {}), accounts);
  expect(directory.list(null).map(agent => agent.agentId)).toEqual([platformAgent.agentId, tenantAgent.agentId]);
});
