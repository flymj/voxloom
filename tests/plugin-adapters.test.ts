import { pluginRunScope } from "./helpers/plugin-run.ts";
import { test, expect } from 'bun:test';
import { createCommandAdapter as a1 } from '../plugins/a1/commands/adapter.ts';
import { createCommandAdapter as dws } from '../plugins/dws/commands/adapter.ts';
import { createCommandAdapter as github } from '../plugins/github/commands/adapter.ts';
import type { PluginCommandContext } from '../src/plugins/command-host.ts';
function context(purpose: 'auth' | 'health' | 'command' = 'command'): PluginCommandContext {
    return { identity: { subjectId: 'user', organizationId: 'corp', displayName: 'Fixture' }, credentialGeneration: 1, dependencies: {}, config: {}, signal: new AbortController().signal, deadline: Date.now() + 60000, launchScope: { purpose, isolation: 'unsandboxed', credentialRoot: '/private/tmp/plugin-adapter-fixture', temporaryRoot: null, prepare: input => ({ command: ['fixed', ...input.argv], environment: { ...input.environment }, cwd: input.cwd }) } };
}
test('DWS command purpose pins organization profile and refuses auth mutation', async () => {
    await expect(dws().prepare(context(), ['auth', 'login'])).rejects.toThrow('dws_auth_managed_in_accounts');
    await expect(dws().prepare(context(), ['--profile', 'other:person', 'contact', 'user', 'get-self'])).rejects.toThrow();
});
test('GitHub command purpose refuses aliases extensions and token output', async () => {
    for (const argv of [['alias', 'list'], ['extension', 'exec', 'bad'], ['auth', 'status', '--show-token']])
        await expect(github().prepare(context(), argv)).rejects.toThrow();
});
import { randomUUID, createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PersonalControlStore } from '../src/accounts/personal-tools/control-store.ts';
import { stageEmbeddedPluginPackageSync } from '../src/plugins/package-store.ts';
import { PluginRegistry } from '../src/plugins/registry.ts';
import { PluginCommandHost } from '../src/plugins/command-host.ts';
import { createPersonalCredentialDirs } from '../src/accounts/personal-tools/credential-dirs.ts';
import type { PersonalProcessHost } from '../src/accounts/personal-tools/process-host.ts';
import { removeBuiltinFixture } from './helpers/plugin-builtins.ts';
import { PluginReferences } from '../src/plugins/references.ts';
async function commandFixture(body: string, hostOverride?: PersonalProcessHost) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'plugin-command-'))), store = PersonalControlStore.open(root, { isUserEnabled: () => true }), user = randomUUID();
    const binary = join(root, 'fixture-cli'), script = '#!/bin/sh\nprintf "ok"\n';
    writeFileSync(binary, script, { mode: 0o700 });
    const definition = { id: 'fourth', version: '0.1.0', hostApiVersion: 1, display: { name: 'Fourth', description: 'Fixture', icon: 'code' }, configFields: [], auth: { adapter: 'adapter.js', kinds: ['device_code'], allowedAuthorizationOrigins: ['https://example.com'] }, capabilities: ['fourth'], skills: [], scripts: [], commands: [{ alias: 'fourth', adapter: 'adapter.js', executable: 'cli', platforms: [process.platform] }], dependencies: [{ id: 'cli', source: 'deployment', verification: 'sha256', executable: true }], credentialFormat: 'fourth-v1' };
    const pkg = stageEmbeddedPluginPackageSync({ files: { 'plugin.json': { text: JSON.stringify(definition), executable: false }, 'adapter.js': { text: `export function createCommandAdapter(){return {async prepare(ctx,argv){const prepared=ctx.launchScope.prepare({dependencyId:'cli',argv,environment:{HOME:ctx.launchScope.credentialRoot+'/home',PATH:'/usr/bin:/bin'},cwd:ctx.launchScope.credentialRoot+'/home'});${body}}}}`, executable: false } } }, store.plugins().packagesRoot);
    const registry = new PluginRegistry(store.plugins());
    registry.bootstrap(pkg, { bindings: { cli: { source: 'external', path: binary, sha256: createHash('sha256').update(script).digest('hex'), executable: true, platform: process.platform, arch: process.arch } } });
    store.installations().setInstalled(user, 'fourth', { installed: true, expectedRevision: 0, idempotencyKey: randomUUID() });
    const auth = store.claimProvider(user, 'fourth', 'auth');
    const candidate = store.beginCandidate(auth, 'fixture');
    store.activateCandidate(auth, 'fixture', candidate.generation, { subjectId: 'fixture', displayName: 'Fixture', organizationId: null }, [{ id: 'fourth', ready: true, reason: null }]);
    store.releaseClaim(auth);
    const dirs = createPersonalCredentialDirs(root);
    dirs.ensureGenerationDir(user, 'fourth', candidate.generation);
    const runScope=pluginRunScope(store,user);
    const claim = store.claimProvider(user, 'fourth', 'operation',undefined,runScope), capture = store.claimPluginResources(claim)!;
    const host = new PluginCommandHost(store, { dirs, ...(hostOverride ? { processHost: hostOverride } : {}) });
    const request = { userId: user, pluginId: 'fourth', generation: candidate.generation, claim, selection: capture.selection, config: {}, identity: { subjectId: 'fixture', displayName: 'Fixture', organizationId: null }, purpose: 'command' as const, signal: new AbortController().signal, deadline: Date.now() + 60000, argv: ['sample'] };
    return { root, store, user, pkg, registry, host, request, claim, runScope, close: async () => { await host.shutdown(); store.close(); removeBuiltinFixture(root); } };
}
const returned = "return {prepared,deadlineAt:ctx.deadline,cleanup(){},credentialMasks:[]};";
test('plugin host launches a multiline body as a single literal argument', async () => {
    const f = await commandFixture(returned);
    try {
        const body = '雪君你好\n1. 注册\r\n2. 绑定\n\t完整指南';
        const launch = await f.host.prepare({ ...f.request, argv: ['chat', '--markdown', body] });
        expect(launch.prepared.command.slice(1)).toEqual(['chat', '--markdown', body]);
        const result = await f.host.runPrepared(launch, () => f.store.armExec(f.claim, f.request.generation, f.runScope));
        expect(result).toMatchObject({ stdout: 'ok', returncode: 0, cleanup: 'confirmed' });
        f.store.releaseClaim(f.claim);
    } finally { await f.close(); }
});
for (const [name, body] of [['copied', 'return {prepared:{...prepared},deadlineAt:ctx.deadline,cleanup(){},credentialMasks:[]};'], ['altered', "prepared.command[0]='/bin/echo';" + returned]] as const)
    test(`host rejects ${name} plans before arming`, async () => { const f = await commandFixture(body); try {
        await expect(f.host.prepare(f.request)).rejects.toThrow('plugin_launch_plan_invalid');
        expect(f.store.inspectProviderClaim(f.user, 'fourth')!.intents).toHaveLength(0);
        f.store.releaseClaim(f.claim);
    }
    finally {
        await f.close();
    } });
test('fourth manifest command runs the immutable saved host plan and a replaced dependency stays usable', async () => {
    const f = await commandFixture(returned);
    try {
        const launch = await f.host.prepare(f.request);
        launch.prepared.command[0] = '/definitely-not-executable';
        const result = await f.host.runPrepared(launch, () => f.store.armExec(f.claim, f.request.generation,f.runScope));
        expect(result.stdout).toBe('ok');
        expect(result.cleanup).toBe('confirmed');
        f.store.releaseClaim(f.claim);
        const claim = f.store.claimProvider(f.user, 'fourth', 'operation',undefined,f.runScope);
        // Deployment readiness is existence + safety + executability: changed bytes are not a refusal.
        writeFileSync(join(f.root, 'fixture-cli'), '#!/bin/sh\nexit 9\n');
        await expect(f.host.prepare({ ...f.request, claim })).resolves.toBeDefined();
        expect(f.store.inspectProviderClaim(f.user, 'fourth')!.intents).toHaveLength(0);
        f.store.releaseClaim(claim);
    }
    finally {
        await f.close();
    }
});
test('command cleanup retains unclosed claims and exact resources until positive closure', async () => {
    const pending = { cleanup: 'pending', processStatus: 'failed', stdout: '', stderr: '', returncode: null, truncated: false };
    const synthetic = { run: async () => pending, reconcile: async () => pending } as unknown as PersonalProcessHost;
    const f = await commandFixture(returned, synthetic);
    try {
        const launch = await f.host.prepare(f.request);
        const result = await f.host.runPrepared(launch, () => f.store.armExec(f.claim, f.request.generation,f.runScope));
        expect(result.cleanup).toBe('pending');
        expect(f.store.hasUnreleasedProviderClaim(f.user, 'fourth')).toBe(true);
        await expect(launch.cleanup()).rejects.toThrow('plugin_cleanup_requires_closure');
        expect(() => f.store.releaseClaim(f.claim)).toThrow();
        f.registry.remove('fourth', f.store.plugins().active('fourth')!.revision);
        expect(await new PluginReferences(f.store.plugins()).collectUnreferencedPluginPackages()).toEqual([]);
        expect(existsSync(f.pkg.root)).toBe(true);
    }
    finally {
        await f.close();
    }
});
test('a retained launch cleans exactly once after later positive reconciliation', async () => {
    let closed = false, fixture: Awaited<ReturnType<typeof commandFixture>>, intent: any;
    const pending = { cleanup: 'pending', processStatus: 'failed', stdout: '', stderr: '', returncode: null, truncated: false };
    const synthetic = { run: async (input: any) => { intent = input.intent; return pending; }, reconcile: async () => { if (!closed)
            return pending; fixture.store.acknowledgeClaimClosed(intent); return { ...pending, cleanup: 'confirmed' }; } } as unknown as PersonalProcessHost;
    fixture = await commandFixture(returned, synthetic);
    try {
        const launch = await fixture.host.prepare(fixture.request);
        await fixture.host.runPrepared(launch, () => fixture.store.armExec(fixture.claim, fixture.request.generation,fixture.runScope));
        expect(typeof (fixture.host as any).reconcilePrepared).toBe('function');
        closed = true;
        expect((await (fixture.host as any).reconcilePrepared(launch)).cleanup).toBe('confirmed');
        fixture.store.releaseClaim(fixture.claim);
        expect(fixture.store.hasUnreleasedProviderClaim(fixture.user, 'fourth')).toBe(false);
    }
    finally {
        await fixture.close();
    }
});
test('launch scope cannot borrow another user generation or authentication purpose', async () => {
    const f = await commandFixture(returned);
    try {
        const other = randomUUID();
        f.host.dirs.ensureGenerationDir(other, 'fourth', f.request.generation);
        await expect(f.host.prepare({ ...f.request, userId: other })).rejects.toThrow();
        await expect(f.host.prepare({ ...f.request, purpose: 'auth' })).rejects.toThrow();
    }
    finally {
        await f.close();
    }
});

for (const [name, factory, ordinary, auth, health] of [
    ['a1', a1, ['app', 'list', '--format', 'json'], [['auth', 'login', '--buc', '--format', 'json'], ['auth', 'whoami', '--format', 'json']], [['auth', 'whoami', '--format', 'json']]],
    ['github', github, ['issue', 'list', '--repo', 'owner/repository'], [['auth', 'login', '--web', '--hostname', 'github.com', '--git-protocol', 'https', '--insecure-storage', '--skip-ssh-key'], ['api', '--hostname', 'github.com', 'user']], [['api', '--hostname', 'github.com', 'user']]],
    ['dws', dws, ['contact', 'user', 'get-self', '--format', 'json'], [['auth', 'login', '--device', '--no-browser', '--format', 'json'], ['profile', 'list', '--format', 'json'], ['--profile', 'corp:user', 'contact', 'user', 'get-self', '--format', 'json']], [['auth', 'status', '--format', 'json'], ['contact', 'user', 'get-self', '--format', 'json']]],
] as const) {
    test(`${name} package rejects identity and confirmation overrides before launch`, async () => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), 'plugin-policy-')));
        try {
            for (const purpose of ['command', 'health', 'auth'] as const) {
                const base = context(purpose);
                let prepared = false;
                const ctx: PluginCommandContext = { ...base, launchScope: { ...base.launchScope, credentialRoot: root, prepare: input => { prepared = true; return { command: ['fixed', ...input.argv], environment: { ...input.environment }, cwd: input.cwd }; } } };
                for (const flag of ['--config', '--yes', '-y', '--assume-yes', '--no-confirm', '--skip-confirm', '--auto-confirm', '--profile']) {
                    if (name === 'dws' && purpose === 'auth' && flag === '--profile') continue;
                    for (const argv of [['status', flag, '/outside/credentials'], ['status', `${flag}=/outside/credentials`]])
                        await expect(factory().prepare(ctx, argv)).rejects.toThrow();
                }
                expect(prepared).toBe(false);
            }
        } finally { removeBuiltinFixture(root); }
    });
    test(`${name} package permits ordinary commands and trusted auth and health arguments`, async () => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), 'plugin-policy-')));
        try {
            for (const [purpose, commands] of [['command', [ordinary]], ['auth', auth], ['health', health]] as const) {
                const base = context(purpose);
                const ctx: PluginCommandContext = { ...base, launchScope: { ...base.launchScope, credentialRoot: root } };
                for (const argv of commands) {
                    const result = await factory().prepare(ctx, argv);
                    const prefix = name === 'dws' && purpose !== 'auth' ? ['--profile', 'corp:user'] : [];
                    expect(result.prepared.command).toEqual(['fixed', ...prefix, ...argv]);
                }
            }
        } finally { removeBuiltinFixture(root); }
    });
}
