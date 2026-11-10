import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PersonalControlStore } from '../src/accounts/personal-tools/control-store.ts';
import { createPersonalCredentialDirs } from '../src/accounts/personal-tools/credential-dirs.ts';
import { PersonalProcessHost } from '../src/accounts/personal-tools/process-host.ts';
import { PluginAccountHost } from '../src/plugins/account-host.ts';
import { createCommandAdapter } from './fixtures/plugins/echo-work/commands/adapter.ts';
import type { PluginCommandContext } from '../src/plugins/command-host.ts';
import { pluginRunScope } from './helpers/plugin-run.ts';
import { PluginCommandHost } from '../src/plugins/command-host.ts';
import { parsePluginDefinition } from '../src/plugins/manifest.ts';
import { verifyPluginPackage, verifyPluginPackageSync } from '../src/plugins/package-store.ts';
import { PluginRegistry } from '../src/plugins/registry.ts';
import { buildPluginResourceTransfer, preparePluginResources } from '../src/executor/plugin-resources.ts';
import { removeBuiltinFixture } from './helpers/plugin-builtins.ts';

async function fixture() {
    const { assembleEchoWorkFixture } = await import('./helpers/echo-work-fixture.ts');
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'echo-work-fixture-')));
    const store = PersonalControlStore.open(root, { isUserEnabled: () => true });
    const registry = new PluginRegistry(store.plugins());
    const dirs = createPersonalCredentialDirs(root);
    const commands = new PluginCommandHost(store, { dirs });
    const accounts = new PluginAccountHost(store, { dirs, commandHost: commands, processHost: new PersonalProcessHost({ store, assertReady: () => dirs.assertRootValid() }) });
    const userA = randomUUID(), userB = randomUUID();
    async function install(version: '1.0.0' | '2.0.0') {
        const assembled = await assembleEchoWorkFixture(join(root, `assembly-${version}`), version);
        parsePluginDefinition(JSON.parse(await Bun.file(join(assembled.directory, 'plugin.json')).text()));
        const pkg = await registry.installDirectory(assembled.directory);
        registry.bind(pkg.ref, assembled.bindings, store.plugins().selectedDependencyBinding(pkg.ref).revision);
        await registry.activate(pkg.ref, store.plugins().active('echo-work')?.revision ?? 0);
        rmSync(assembled.directory, { recursive: true });
        await verifyPluginPackage(pkg);
        verifyPluginPackageSync(pkg);
        return pkg;
    }
    async function grant(user: string, owner: string) {
        const installed = store.installations().setInstalled(user, 'echo-work', { installed: true, expectedRevision: 0, idempotencyKey: randomUUID() });
        store.installations().configure(user, 'echo-work', { fixtureOwner: owner }, installed.revision);
    }
    async function until(user: string, sessionId: string, status: string) {
        for (let i = 0; i < 200; i++) {
            const view = accounts.session(user, sessionId);
            if (view.status === status) return view;
            if (view.status === 'failed') throw Error(view.errorCode!);
            await Bun.sleep(5);
        }
        throw Error(`echo-work session did not reach ${status}`);
    }
    async function login(user: string) {
        const session = await accounts.authorize(user, 'echo-work');
        const step = (await until(user, session.sessionId, 'awaiting_user')).step!;
        await accounts.submitInput(user, session.sessionId, step.id, step.revision, 'complete');
        await until(user, session.sessionId, 'connected');
        return store.accounts(user).find(a => a.provider === 'echo-work')!;
    }
    async function run(user: string, argv: string[]) {
        const account = store.accounts(user).find(a => a.provider === 'echo-work')!;
        // Existing helper supplies a synthetic manager admission with real opaque
        // consumer handles; package preparation and subprocess execution remain real.
        const runScope = pluginRunScope(store, user);
        const consumer = store.assertRuntimeConnection(runScope.runtimeClaim, runScope.connection);
        try {
            const snapshot = store.snapshots().get(consumer.requestId)!;
            const transfers = await Promise.all(snapshot.entries.map(entry => buildPluginResourceTransfer(store.plugins().version(entry.ref).pkg)));
            const preparation = { sessionId: randomUUID(), preparationId: randomUUID() };
            const prepared = await preparePluginResources({ root: join(root, `prepared-${consumer.requestId}`), preparationId: preparation.preparationId, packages: transfers });
            store.snapshots().recordPreparation(consumer.requestId, transfers, { ...preparation, receipts: prepared.receipts });
            const bound = store.snapshots().prepared(consumer.requestId, preparation.sessionId, preparation.preparationId);
            if (!bound?.entries.find(entry => entry.ref.pluginId === 'echo-work')?.preparation?.documentsReady)
                throw Error('echo_work_fixture_preparation_missing');
            const claim = store.claimProvider(user, 'echo-work', 'operation', undefined, runScope);
            try {
                const capture = store.claimPluginResources(claim)!;
                const launch = await commands.prepare({ userId: user, pluginId: 'echo-work', alias: 'echo-work', generation: account.generation, claim, selection: capture.selection, identity: account.identity, config: capture.config, purpose: 'command', signal: new AbortController().signal, deadline: Date.now() + 60000, argv });
                return await commands.runPrepared(launch, () => store.armExec(claim, account.generation, runScope));
            } finally {
                store.releaseClaim(claim);
            }
        } finally {
            // The manager scope has no OS Runtime child. All real command intents
            // must be positively closed before its consumer/snapshot can retire.
            store.fenceRuntimeConsumers(runScope.runtimeClaim);
            store.acknowledgeRuntimeClosed(runScope.runtimeClaim);
            store.snapshots().release(consumer.requestId);
        }
    }
    return { root, store, registry, accounts, userA, userB, install, grant, until, login, run, async close() {
        await accounts.drain();
        await commands.shutdown();
        // Unknown closure must preserve diagnostic state and deployment bytes.
        expect(store.hasUnreleasedProviderClaim(userA, 'echo-work')).toBe(false);
        expect(store.hasUnreleasedProviderClaim(userB, 'echo-work')).toBe(false);
        store.close();
        removeBuiltinFixture(root);
    } };
}

test('assembled echo-work transfers its qualified skill and runs JS after assembly removal', async () => {
    const f = await fixture();
    try {
        const pkg = await f.install('1.0.0');
        expect((await f.install('1.0.0')).ref).toEqual(pkg.ref);
        expect(readdirSync(f.root).filter(name => name.startsWith('assembly-') || name.startsWith('.echo-work-source-'))).toEqual([]);
        expect(existsSync(join(f.root, 'echo-work-runtime'))).toBe(true);
        const walk = (path: string): string[] => readdirSync(path, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(join(path, e.name)) : [e.name]);
        expect(walk(pkg.root).some(name => name.endsWith('.ts'))).toBe(false);
        const transfer = await buildPluginResourceTransfer(pkg);
        expect(transfer.skillIds).toEqual(['echo-work:usage']);
        const result = await preparePluginResources({ root: join(f.root, 'receiver'), preparationId: 'echo-work', packages: [transfer], selectedRoots: [] });
        expect(result.receipts[0]!.documentsReady).toBe(true);
        await f.grant(f.userA, 'userA');
        expect((await f.login(f.userA)).identity).toEqual({ subjectId: 'echo-work:userA', displayName: 'userA', organizationId: null });
        expect(await f.run(f.userA, ['whoami'])).toMatchObject({ stdout: '{"subjectId":"echo-work:userA","displayName":"userA","organizationId":null}\n', stderr: '', returncode: 0, cleanup: 'confirmed' });
        expect(await f.run(f.userA, ['echo', 'fixture', 'text'])).toMatchObject({ stdout: 'fixture text\n', returncode: 0, cleanup: 'confirmed' });
        await expect(f.run(f.userA, ['summarize'])).rejects.toThrow('echo_work_command_unavailable');
        await expect(f.run(f.userA, ['/tmp/caller-script'])).rejects.toThrow('echo_work_command_unavailable');
        expect(await f.accounts.check(f.userA, 'echo-work')).toMatchObject({ identity: { displayName: 'userA' }, capabilities: [{ id: 'echo-work.commands', ready: true, reason: null }] });
        expect(await f.accounts.revoke(f.userA, 'echo-work')).toMatchObject({ state: 'not_connected', identity: null });
    } finally { await f.close(); }
}, 30_000);

test('echo-work holds a current v1 auth step across v2 upgrade without crossing host owners', async () => {
    const f = await fixture();
    try {
        const v1 = await f.install('1.0.0');
        await f.grant(f.userA, 'userA');
        await f.grant(f.userB, 'userB');
        const session = await f.accounts.authorize(f.userA, 'echo-work');
        const step = (await f.until(f.userA, session.sessionId, 'awaiting_user')).step!;
        const v2 = await f.install('2.0.0');
        expect(v2.ref.digest).not.toBe(v1.ref.digest);
        expect(f.store.plugins().retained(v1.ref)).toBe(true);
        await expect(f.accounts.submitInput(f.userB, session.sessionId, step.id, step.revision, 'complete')).rejects.toThrow();
        await expect(f.accounts.submitInput(f.userA, session.sessionId, step.id, step.revision + 1, 'complete')).rejects.toThrow();
        await expect(f.accounts.submitInput(f.userA, session.sessionId, step.id, step.revision, 'wrong')).rejects.toThrow();
        expect(f.accounts.session(f.userA, session.sessionId).step).toEqual(step);
        await f.accounts.submitInput(f.userA, session.sessionId, step.id, step.revision, 'complete');
        await f.until(f.userA, session.sessionId, 'connected');
        expect(await f.run(f.userA, ['whoami'])).toMatchObject({ stdout: '{"subjectId":"echo-work:userA","displayName":"userA","organizationId":null}\n', returncode: 0 });
        const account = f.store.accounts(f.userA).find(a => a.provider === 'echo-work')!;
        expect(f.store.bindingPluginResources(f.userA, 'echo-work', account.generation)?.selection.ref).toEqual(v1.ref);
        expect(await f.run(f.userA, ['summarize'])).toMatchObject({ stdout: 'summary: fixture\n', stderr: '', returncode: 0, cleanup: 'confirmed' });
        expect((await f.login(f.userB)).identity?.displayName).toBe('userB');
    } finally { await f.close(); }
});

test('echo-work cancellation closes its pending current step and candidate', async () => {
    const f = await fixture();
    try {
        await f.install('1.0.0');
        await f.grant(f.userA, 'userA');
        const session = await f.accounts.authorize(f.userA, 'echo-work');
        const step = (await f.until(f.userA, session.sessionId, 'awaiting_user')).step!;
        await f.accounts.cancel(f.userA, session.sessionId);
        expect(f.accounts.session(f.userA, session.sessionId)).toMatchObject({ status: 'cancelled', step: null });
        await expect(f.accounts.submitInput(f.userA, session.sessionId, step.id, step.revision, 'complete')).rejects.toThrow();
        expect(f.store.hasUnreleasedProviderClaim(f.userA, 'echo-work')).toBe(false);
    } finally { await f.close(); }
});

test('auth-required echo-work refuses nullable credential context before preparing a process', async () => {
    for (const missing of ['root', 'generation'] as const) {
        const context: PluginCommandContext = {
            identity: { subjectId: 'echo-work:userA', displayName: 'userA', organizationId: null },
            credentialGeneration: missing === 'generation' ? null : 1,
            dependencies: {}, config: {}, signal: new AbortController().signal, deadline: Date.now() + 60000,
            launchScope: { purpose: 'command', isolation: 'unsandboxed', credentialRoot: missing === 'root' ? null : '/private/tmp/unused-fixture-root', temporaryRoot: null,
                prepare() { throw Error('unexpected_process_preparation'); } },
        };
        await expect(createCommandAdapter().prepare(context, ['whoami'])).rejects.toThrow('echo_work_identity_required');
    }
});
