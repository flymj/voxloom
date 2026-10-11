import { afterEach, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PersonalControlStore } from '../src/accounts/personal-tools/control-store.ts';
import { PluginRegistry } from '../src/plugins/registry.ts';
import { writePluginPackage } from './helpers/plugin-package.ts';
const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222';
const roots: string[] = [], stores: PersonalControlStore[] = [];
afterEach(() => {
    for (const s of stores.splice(0))
        s.close();
    for (const r of roots.splice(0)) {
        const writable = (p: string) => {
            chmodSync(p, 0o700);
            for (const e of readdirSync(p, { withFileTypes: true }))
                if (e.isDirectory())
                    writable(join(p, e.name));
        };
        writable(r);
        rmSync(r, { recursive: true, force: true });
    }
});
async function fixture() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'installations-')));
    roots.push(root);
    const store = PersonalControlStore.open(root, { isUserEnabled: () => true });
    stores.push(store);
    const registry = new PluginRegistry(store.plugins());
    const source = writePluginPackage(root, { id: 'example' });
    const path = join(source, 'plugin.json');
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), capabilities: ['example.read'], configFields: [{ key: 'region', label: 'Region', type: 'select', required: true, default: 'us', options: [{ value: 'us', label: 'US' }, { value: 'eu', label: 'EU' }] }, { key: 'debug', label: 'Debug', type: 'boolean', required: false }] }));
    const pkg = await registry.installDirectory(source);
    await registry.activate(pkg.ref, 0);
    return { store, registry, root, installations: store.installations() };
}
test('user grants, tombstones, CAS, exact replay and drift conflicts', async () => {
    const { installations: i } = await fixture();
    expect(i.get(A, 'example')).toMatchObject({ installed: false, revision: 0, grantGeneration: 0 });
    const cmd = { installed: true, expectedRevision: 0, idempotencyKey: 'first' };
    const first = i.setInstalled(A, 'example', cmd);
    expect(first).toMatchObject({ installed: true, revision: 1, grantGeneration: 1, config: { region: 'us' } });
    expect(i.get(B, 'example').installed).toBe(false);
    const removed = i.setInstalled(A, 'example', { installed: false, expectedRevision: 1, idempotencyKey: 'remove' });
    expect(() => i.assertGrant(A, 'example', 1)).toThrow();
    const second = i.setInstalled(A, 'example', { installed: true, expectedRevision: removed.revision, idempotencyKey: 'second' });
    expect(second.grantGeneration).toBeGreaterThan(first.grantGeneration);
    expect(i.setInstalled(A, 'example', cmd)).toEqual(first);
    expect(() => i.setInstalled(A, 'example', { ...cmd, installed: false })).toThrow();
    expect(() => i.setInstalled(A, 'example', { installed: false, expectedRevision: 1, idempotencyKey: 'stale' })).toThrow();
    expect(() => i.assertGrant(A, 'example', 1)).toThrow();
    i.assertGrant(A, 'example', second.grantGeneration);
    expect(i.listInstalled(A)).toEqual([second]);
    expect(i.listInstalled(B)).toEqual([]);
});
test('configuration validates manifest fields without changing grant', async () => {
    const { installations: i } = await fixture();
    const first = i.setInstalled(A, 'example', { installed: true, expectedRevision: 0, idempotencyKey: 'first' });
    const updated = i.configure(A, 'example', { region: 'eu', debug: true }, first.revision);
    expect(updated.grantGeneration).toBe(first.grantGeneration);
    expect(updated.revision).toBe(first.revision + 1);
    for (const config of [{ region: 'bad' }, { region: true }, { unknown: 'x' }, { debug: true }])
        expect(() => i.configure(A, 'example', config, updated.revision)).toThrow();
    expect(() => i.configure(A, 'example', { region: 'us' }, first.revision)).toThrow();
    expect(first.config).toEqual({ region: 'us' });
});
test('removed packages retain reads and captured grants but reject config and new installs', async () => {
    const { registry, installations: i, store } = await fixture();
    i.setInstalled(A, 'example', { installed: true, expectedRevision: 0, idempotencyKey: 'first' });
    registry.remove('example', 1);
    expect(i.get(A, 'example').installed).toBe(true);
    i.assertGrant(A, 'example', 1);
    expect(() => i.configure(A, 'example', { region: 'us' }, 1)).toThrow();
    expect(() => i.setInstalled(B, 'example', { installed: true, expectedRevision: 0, idempotencyKey: 'new' })).toThrow();
    expect(() => store.claimProvider(B, 'removed', 'auth')).toThrow();
    expect(i.setInstalled(A, 'example', { installed: false, expectedRevision: 1, idempotencyKey: 'remove' }).installed).toBe(false);
});
test('uninstall fences live auth without changing credentials or releasing claims', async () => {
    const { store, installations: i } = await fixture();
    i.setInstalled(A, 'example', { installed: true, expectedRevision: 0, idempotencyKey: 'first' });
    const { session } = store.reserveAuthSession(A, 'example', 60000, 1000);
    i.setInstalled(A, 'example', { installed: false, expectedRevision: 1, idempotencyKey: 'remove' });
    expect(store.readAuthSession(A, session.sessionId, 1001).status).toBe('cancelled');
    expect(store.hasUnreleasedProviderClaim(A, 'example')).toBe(true);
    expect(store.accounts(A).find(a => a.provider === 'example')?.generation).toBe(0);
});
test('disable preserves captured grant but blocks new admission; saved-only installation has no guessed defaults', async () => {
    const { store, registry, installations: i, root } = await fixture();
    i.setInstalled(A, 'example', { installed: true, expectedRevision: 0, idempotencyKey: 'first' });
    registry.disable('example', 1);
    i.assertGrant(A, 'example', 1);
    expect(() => store.claimProvider(A, 'example', 'auth')).toThrow();
    expect(i.configure(A, 'example', { region: 'eu' }, 1).config).toEqual({ region: 'eu' });
    const source = writePluginPackage(root, { id: 'saved-only' });
    await registry.installDirectory(source);
    expect(i.setInstalled(A, 'saved-only', { installed: true, expectedRevision: 0, idempotencyKey: 'saved' }).config).toEqual({});
    expect(() => i.configure(A, 'saved-only', {}, 1)).toThrow();
    expect(() => store.claimProvider(A, 'saved-only', 'auth')).toThrow();
    i.setInstalled(A, 'example', { installed: false, expectedRevision: 2, idempotencyKey: 'remove' });
    expect(() => i.assertGrant(A, 'example', 1)).toThrow();
});
test('configuration refuses proxies/accessors without invoking caller code', async () => {
    const { installations: i } = await fixture();
    i.setInstalled(A, 'example', { installed: true, expectedRevision: 0, idempotencyKey: 'first' });
    let calls = 0;
    const proxy = new Proxy({ region: 'us' }, { ownKeys() {
            calls++;
            return ['region'];
        } });
    expect(() => i.configure(A, 'example', proxy, 1)).toThrow();
    expect(() => i.configure(A, 'example', { get region() {
            calls++;
            return 'us';
        } }, 1)).toThrow();
    expect(calls).toBe(0);
});
test('fourth plugin publishes only declared capabilities and cannot publish after uninstall', async () => {
    const { store, installations: i } = await fixture();
    i.setInstalled(A, 'example', { installed: true, expectedRevision: 0, idempotencyKey: 'first' });
    const claim = store.claimProvider(A, 'example', 'auth');
    const candidate = store.beginCandidate(claim, 'attempt');
    const identity = { subjectId: 'external', displayName: 'Example user', organizationId: null };
    expect(() => store.activateCandidate(claim, 'attempt', candidate.generation, identity, [{ id: 'example', ready: true, reason: null }])).toThrow();
    const account = store.activateCandidate(claim, 'attempt', candidate.generation, identity, [{ id: 'example.read', ready: true, reason: null }]);
    expect(account.capabilities).toEqual([{ id: 'example.read', ready: true, reason: null }]);
    store.releaseClaim(claim);
    const second = store.reserveAuthSession(A, 'example', 60000);
    i.setInstalled(A, 'example', { installed: false, expectedRevision: 1, idempotencyKey: 'remove' });
    expect(() => store.activateCandidate(second.claim, second.session.attemptId, second.session.generation, identity, [{ id: 'example.read', ready: true, reason: null }])).toThrow();
    expect(store.accounts(A).find(account => account.provider === 'example')?.generation).toBe(candidate.generation);
});
test('cross-connection stale uninstall cannot overwrite reinstallation and replay stays original', async () => {
    const { store, root, installations: i } = await fixture();
    i.setInstalled(A, 'example', { installed: true, expectedRevision: 0, idempotencyKey: 'first' });
    // Administration opening does not expire sessions; these connections are only exercising installation CAS.
    const other = PersonalControlStore.open(root, { isUserEnabled: () => true });
    stores.push(other);
    const command = { installed: false, expectedRevision: 1, idempotencyKey: 'remove' };
    const removed = i.setInstalled(A, 'example', command);
    other.installations().setInstalled(A, 'example', { installed: true, expectedRevision: removed.revision, idempotencyKey: 'again' });
    expect(i.setInstalled(A, 'example', command)).toEqual(removed);
    expect(() => i.setInstalled(A, 'example', { ...command, idempotencyKey: 'stale' })).toThrow();
    expect(store.installations().get(A, 'example').installed).toBe(true);
});
