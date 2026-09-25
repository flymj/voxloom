import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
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
