import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Registry } from '../src/storage/registry.ts';
import { resolvePaths } from '../src/config/paths.ts';
import { readSettings, writeSettings } from '../src/config/settings.ts';
import { runChannelUsers } from '../src/accounts/personal-tools/channel-cli.ts';
import { decideChannelAdmission } from '../src/accounts/personal-tools/channel-admission.ts';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'voxloom-auto-activation-'))); roots.push(root);
  return resolvePaths(root);
}
test('registration grants tasks even with a full legacy list; revocation overrides that list and survives reopen', async () => {
  const paths = fixture();
  const legacy = Array.from({ length: 100 }, () => crypto.randomUUID());
  writeSettings(paths, { channelTaskUsers: legacy });
  let registry = Registry.open(paths.registryDb);
  const session = await registry.accounts().register({ username: 'automatic', password: 'Account-password-123' });
  const id = session.user.userId;
  expect(registry.accounts().channelTaskPermission(id)).toBe(true);
  expect(readSettings(paths).channelTaskUsers).toEqual(legacy);
  expect(decideChannelAdmission({ userId: id, intake: { hostAccountId: id, ingressIsolated: false },
    settings: readSettings(paths), accountTaskPermission: registry.accounts().channelTaskPermission(id), consoleIsolated: false,
    isolation: { dedicated: false, live: false, boundaryVerified: false }, approved: false })).toEqual({ allowed: true });
  registry.close();
  expect(runChannelUsers({ paths, action: 'list' }).users).toContain(id);
  expect(runChannelUsers({ paths, action: 'remove', user: id }).users).not.toContain(id);
  registry = Registry.open(paths.registryDb);
  expect(registry.accounts().channelTaskPermission(id)).toBe(false);
  registry.close();
  expect(runChannelUsers({ paths, action: 'add', user: id }).users).toContain(id);
});

test('registration rolls back the account and session when its automatic grant cannot commit', async () => {
  const paths = fixture(); const registry = Registry.open(paths.registryDb);
  try {
    const db = new Database(paths.registryDb);
    try { db.exec("CREATE TRIGGER fail_grant BEFORE INSERT ON account_channel_task_permissions BEGIN SELECT RAISE(ABORT,'synthetic failure'); END"); } finally { db.close(); }
    await expect(registry.accounts().register({ username: 'rollback', password: 'Account-password-123' })).rejects.toThrow();
    expect(registry.accounts().listUsers()).toEqual([]);
  } finally { registry.close(); }
});

test('CLI can read the legacy policy before an old registry has been migrated, then upgrade on write', async () => {
  const paths = fixture(); const registry = Registry.open(paths.registryDb);
  const session = await registry.accounts().register({ username: 'old-registry', password: 'Account-password-123' });
  registry.close();
  const id = session.user.userId; writeSettings(paths, { channelTaskUsers: [id] });
  const db = new Database(paths.registryDb); db.exec('DROP TABLE account_channel_task_permissions'); db.close();
  expect(runChannelUsers({ paths, action: 'list' }).users).toEqual([id]);
  expect(runChannelUsers({ paths, action: 'remove', user: id }).users).toEqual([]);
  expect(runChannelUsers({ paths, action: 'list' }).users).toEqual([]);
  expect(runChannelUsers({ paths, action: 'add', user: id }).users).toEqual([id]);
});

test('existing accounts retain legacy policy and disabled accounts are never reactivated by migration', () => {
  const paths = fixture(); Registry.open(paths.registryDb).close();
  const db = new Database(paths.registryDb);
  db.query("INSERT INTO app_users(user_id,username,display_name,password_hash,enabled,created_at) VALUES(?,?,?,?,?,?)").run('old-enabled', 'old-enabled', 'Old', 'unused', 1, 0);
  db.query("INSERT INTO app_users(user_id,username,display_name,password_hash,enabled,created_at) VALUES(?,?,?,?,?,?)").run('old-disabled', 'old-disabled', 'Old', 'unused', 0, 0);
  db.close();
  const registry = Registry.open(paths.registryDb);
  try {
    expect(registry.accounts().channelTaskPermission('old-enabled')).toBeNull();
    expect(registry.accounts().channelTaskPermission('old-disabled')).toBeNull();
    expect(registry.accounts().getUser('old-disabled')?.enabled).toBe(false);
  } finally { registry.close(); }
});

test('parallel registration processes retain all default task grants', async () => {
  const paths = fixture(); Registry.open(paths.registryDb).close();
  const module = new URL('../src/storage/registry.ts', import.meta.url).href;
  const children = [0, 1].map(index => Bun.spawn([process.execPath, '--eval',
    `import { Registry } from ${JSON.stringify(module)};
     const registry=Registry.open(${JSON.stringify(paths.registryDb)});
     for(let n=0;n<3;n++) await registry.accounts().register({username:'parallel-${index}-'+n,password:'Account-password-123'});
     registry.close();`], { stdout: 'pipe', stderr: 'pipe' }));
  for (const child of children) expect(await child.exited, await new Response(child.stderr).text()).toBe(0);
  const registry = Registry.open(paths.registryDb);
  try {
    const accounts = registry.accounts(); const users = accounts.listUsers();
    expect(users).toHaveLength(6);
    for (const user of users) expect(accounts.channelTaskPermission(user.userId)).toBe(true);
  } finally { registry.close(); }
});
