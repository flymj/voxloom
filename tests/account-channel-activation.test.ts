import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Registry } from '../src/storage/registry.ts';
import { resolvePaths } from '../src/config/paths.ts';
import { readSettings } from '../src/config/settings.ts';
import { runChannelUsers } from '../src/accounts/personal-tools/channel-cli.ts';
import { decideChannelAdmission } from '../src/accounts/personal-tools/channel-admission.ts';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'voxloom-auto-activation-'))); roots.push(root);
  return resolvePaths(root);
}
test('registration grants tasks; revocation overrides the default and survives reopen', async () => {
  const paths = fixture();
  let registry = Registry.open(paths.registryDb);
  const session = await registry.accounts().register({ username: 'automatic', password: 'Account-password-123' });
  const id = session.user.userId;
  expect(registry.accounts().channelTaskPermission(id)).toBe(true);
  expect(decideChannelAdmission({ userId: id, intake: { ingressIsolated: false },
    settings: readSettings(paths), accountTaskPermission: registry.accounts().channelTaskPermission(id), consoleIsolated: false,
    isolation: { dedicated: false, live: false, boundaryVerified: false } })).toEqual({ allowed: true });
  registry.close();
  expect(runChannelUsers({ paths, action: 'list' }).users).toMatchObject([{ userId: id, taskPermission: 'enabled', source: 'row' }]);
  expect(runChannelUsers({ paths, action: 'disable', user: id }).users).toMatchObject([{ userId: id, taskPermission: 'disabled' }]);
  registry = Registry.open(paths.registryDb);
  expect(registry.accounts().channelTaskPermission(id)).toBe(false);
  registry.close();
  expect(runChannelUsers({ paths, action: 'enable', user: id }).users).toMatchObject([{ userId: id, taskPermission: 'enabled' }]);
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

test('CLI lists an old registry (no permission table yet) as default-enabled, then upgrades on write', async () => {
  const paths = fixture(); const registry = Registry.open(paths.registryDb);
  const session = await registry.accounts().register({ username: 'old-registry', password: 'Account-password-123' });
  registry.close();
  const id = session.user.userId;
  const db = new Database(paths.registryDb); db.exec('DROP TABLE account_channel_task_permissions'); db.close();
  expect(runChannelUsers({ paths, action: 'list' }).users).toMatchObject([{ userId: id, taskPermission: 'enabled', source: 'default' }]);
  expect(runChannelUsers({ paths, action: 'disable', user: id }).users).toMatchObject([{ userId: id, taskPermission: 'disabled', source: 'row' }]);
  expect(runChannelUsers({ paths, action: 'list' }).users).toMatchObject([{ userId: id, taskPermission: 'disabled' }]);
  expect(runChannelUsers({ paths, action: 'enable', user: id }).users).toMatchObject([{ userId: id, taskPermission: 'enabled' }]);
});

test('existing accounts without a row stay row-less (default enabled) and disabled accounts are never reactivated by migration', () => {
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
