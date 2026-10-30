import { afterEach, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PersonalControlStore } from '../src/accounts/personal-tools/control-store.ts';
import { PluginRegistry } from '../src/plugins/registry.ts';
import { writePluginPackage } from './helpers/plugin-package.ts';
const cleanups: (() => void)[] = [];
afterEach(() => { for (const fn of cleanups.splice(0).reverse())
    fn(); });
async function fixture() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'plugin-auth-')));
    cleanups.push(() => { const writable = (p: string) => { chmodSync(p, 0o700); for (const e of readdirSync(p, { withFileTypes: true }))
        if (e.isDirectory())
            writable(join(p, e.name)); }; writable(root); rmSync(root, { recursive: true, force: true }); });
    const store = PersonalControlStore.open(root, { isUserEnabled: () => true });
    cleanups.push(() => store.close());
    const registry = new PluginRegistry(store.plugins());
    const user = randomUUID();
    async function version(version: string, cap = 'example.read') {
        const source = writePluginPackage(root, { id: 'example', version });
        const path = join(source, 'plugin.json');
        writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), capabilities: [cap] }));
        const pkg = await registry.installDirectory(source);
        await registry.activate(pkg.ref, store.plugins().active('example')?.revision ?? 0);
        return pkg;
    }
    const pkg = await version('1.0.0');
    store.installations().setInstalled(user, 'example', { installed: true, expectedRevision: 0, idempotencyKey: randomUUID() });
    return { root, store, registry, user, pkg, version };
}
const identity = { subjectId: 'fixture', displayName: 'Fixture', organizationId: null };
const caps = [{ id: 'example.read', ready: true, reason: null }];
test('auth holds old package and captured capabilities during upgrade and global removal', async () => {
    const f = await fixture();
    const { claim, session } = f.store.reserveAuthSession(f.user, 'example', 60000);
    await f.version('2.0.0', 'example.changed');
    f.registry.remove('example', 2);
    expect(f.store.plugins().retained(f.pkg.ref)).toBe(true);
    expect(() => f.store.activateCandidate(claim, session.attemptId, session.generation, identity, caps)).not.toThrow();
    f.store.releaseClaim(claim);
    expect(f.store.plugins().retained(f.pkg.ref)).toBe(true);
});
test('uninstall then reinstall cannot revive a captured health intent', async () => {
    const f = await fixture();
    const { claim, session } = f.store.reserveAuthSession(f.user, 'example', 60000);
    f.store.activateCandidate(claim, session.attemptId, session.generation, identity, caps);
    f.store.releaseClaim(claim);
    for (const purpose of ['health'] as const) {
        const c = f.store.claimProvider(f.user, 'example', purpose);
        const intent = f.store.armHealth(c, session.generation);
        const current = f.store.installations().get(f.user, 'example');
        f.store.installations().setInstalled(f.user, 'example', { installed: false, expectedRevision: current.revision, idempotencyKey: randomUUID() });
        f.store.installations().setInstalled(f.user, 'example', { installed: true, expectedRevision: current.revision + 1, idempotencyKey: randomUUID() });
        expect(f.store.readClaimAuthority(intent)).toBe('cancel');
        f.store.acknowledgeClaimClosed(intent);
        f.store.releaseClaim(c);
    }
});
test('generic host exposes the installed fourth-plugin factory lifecycle', async () => {
    const module = await import('../src/plugins/account-host.ts').catch(() => ({ PluginAccountHost: undefined }));
    expect(typeof module.PluginAccountHost).toBe('function');
});
import { createPersonalCredentialDirs } from '../src/accounts/personal-tools/credential-dirs.ts';
import { PersonalProcessHost, type PersonalProcessSupervisor } from '../src/accounts/personal-tools/process-host.ts';
import { createNativeAccountRuntime } from '../src/accounts/personal-tools/native-account-runtime.ts';
import { createHash } from 'node:crypto';
async function hosted(validator = 'if(value!=="valid") throw Error("private-input");', delay = 60000, supervisor?: PersonalProcessSupervisor, disconnect = 'return {providerRevoked:false};', prelude = '', pluginId = 'fourth', beginTwinChange?: (user: string, plugin: string, mode: "authorize" | "check" | "revoke") => Promise<() => void>) {
    const f = await fixture();
    const script = '#!/bin/sh\nset -eu\nprintf \'{"subjectId":"fourth","displayName":"Fourth","organizationId":null}\'\n';
    const source = writePluginPackage(f.root, { id: pluginId, files: { 'cli.sh': script, 'auth/adapter.ts': `export function createAuthAdapter(){return {
 async login(ctx){${prelude}const step=ctx.publishStep({kind:'browser_authorization',authorizationUrl:'https://example.com/auth',acceptsCallback:true,expiresAt:Date.now()+${delay}});await ctx.consumeInput(step.id,step.revision,(value)=>{${validator}});const result=await ctx.run(['identity']);return JSON.parse(result.stdout);},
 async check(ctx){const result=await ctx.run(['identity']);return {status:'verified',identity:JSON.parse(result.stdout),capabilities:[{id:'fourth.read',ready:true,reason:null}]};},
 async disconnect(ctx){${disconnect}}
}}` } });
    const file = join(source, 'plugin.json');
    const definition = JSON.parse(readFileSync(file, 'utf8'));
    Object.assign(definition, { auth: { adapter: 'auth/adapter.ts', kinds: ['browser_authorization'], allowedAuthorizationOrigins: ['https://example.com'] }, capabilities: ['fourth.read'], dependencies: [{ id: 'cli', source: 'package', path: 'cli.sh', sha256: createHash('sha256').update(script).digest('hex'), executable: true }] });
    writeFileSync(file, JSON.stringify(definition));
    chmodSync(join(source, 'cli.sh'), 0o700);
    const pkg = await f.registry.installDirectory(source);
    await f.registry.activate(pkg.ref, 0);
    f.store.installations().setInstalled(f.user, pluginId, { installed: true, expectedRevision: 0, idempotencyKey: randomUUID() });
    const runtime = createNativeAccountRuntime({ platformRoot: f.root, store: f.store, provider: 'github', ...(supervisor ? { supervisor } : {}), env: { VOXLOOM_GH_BINARY: join(source, 'cli.sh'), VOXLOOM_GH_SHA256: createHash('sha256').update(script).digest('hex') } });
    const { PluginAccountHost } = await import('../src/plugins/account-host.ts');
    const host = new PluginAccountHost(f.store, { dirs: runtime.dirs, processHost: runtime.host, ...(beginTwinChange ? { beginTwinChange } : {}),
        prepare: ({ userId, pluginId, generation, dependencies, argv }: any) => { const paths = runtime.dirs.ensureGenerationDir(userId, pluginId, generation); return { command: [dependencies.cli.path, ...argv], environment: { HOME: paths.home, PATH: '/usr/bin:/bin' }, cwd: paths.home }; }, shutdown: () => runtime.shutdown() });
    return { ...f, host, pkg, source, script };
}
test('account lifecycle holds a twin fence through authorization cancellation and health check', async () => {
    const events: string[] = [];
    let unblock!: () => void;
    let gate = new Promise<void>(resolve => { unblock = resolve; });
    const f = await hosted(undefined, undefined, undefined, undefined, undefined, undefined, async (_user, _plugin, mode) => {
        events.push('begin:' + mode); await gate; return () => events.push('end:' + mode);
    });
    try {
        const opening = f.host.authorize(f.user, 'fourth');
        expect(events).toEqual(['begin:authorize']);
        unblock(); const session = await opening; await prompt(f, session.sessionId);
        expect(events).toEqual(['begin:authorize']);
        await f.host.cancel(f.user, session.sessionId);
        expect(events).toEqual(['begin:authorize', 'end:authorize']);
        gate = Promise.resolve();
        const connected = await f.host.authorize(f.user, 'fourth'); const step = await prompt(f, connected.sessionId);
        await f.host.submitInput(f.user, connected.sessionId, step.id, step.revision, 'valid');
        for (let i = 0; i < 200 && f.host.session(f.user, connected.sessionId).status !== 'connected'; i++) await Bun.sleep(5);
        await f.host.check(f.user, 'fourth');
        expect(events).toContain('begin:check'); expect(events).toContain('end:check');
        await f.host.revoke(f.user, 'fourth');
        expect(events).toContain('begin:revoke'); expect(events).toContain('end:revoke');
    } finally { await f.host.drain(); }
});
test('concurrent authorization after a delayed twin fence reuses one live session and releases both fences', async () => {
    const gate=Promise.withResolvers<void>(); let begun=0, released=0;
    const f=await hosted(undefined,undefined,undefined,undefined,undefined,undefined,async()=>{begun++;await gate.promise;return()=>{released++;};});
    try {
        const first=f.host.authorize(f.user,'fourth'),second=f.host.authorize(f.user,'fourth');
        expect(begun).toBe(2);gate.resolve();
        const [a,b]=await Promise.all([first,second]);expect(a.sessionId).toBe(b.sessionId);
        expect(released).toBe(1);await prompt(f,a.sessionId);
        await f.host.cancel(f.user,a.sessionId);expect(released).toBe(2);
    } finally {gate.resolve();await f.host.drain();}
});
async function prompt(f: Awaited<ReturnType<typeof hosted>>, id: string) { for (let i = 0; i < 200; i++) {
    const view = f.host.session(f.user, id);
    if (view.status === 'awaiting_user')
        return view.step!;
    if (view.status === 'failed')
        throw Error(view.errorCode!);
    await Bun.sleep(5);
} throw Error('No prompt'); }
test('fourth factory rejects stale revisions and wrong input, then accepts input exactly once', async () => {
    const f = await hosted();
    try {
        const s = await f.host.authorize(f.user, 'fourth');
        const step = await prompt(f, s.sessionId);
        await expect(f.host.submitInput(randomUUID(), s.sessionId, step.id, step.revision, 'valid')).rejects.toThrow();
        await expect(f.host.submitInput(f.user, s.sessionId, step.id, step.revision + 1, 'valid')).rejects.toThrow();
        await expect(f.host.submitInput(f.user, s.sessionId, step.id, step.revision, 'bad')).rejects.toThrow('Invalid');
        expect(f.host.session(f.user, s.sessionId).step).toEqual(step);
        const results = await Promise.allSettled([f.host.submitInput(f.user, s.sessionId, step.id, step.revision, 'valid'), f.host.submitInput(f.user, s.sessionId, step.id, step.revision, 'valid')]);
        expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
        for (let i = 0; i < 200 && f.host.session(f.user, s.sessionId).status !== 'connected'; i++)
            await Bun.sleep(10);
        expect(f.host.session(f.user, s.sessionId).status).toBe('connected');
        expect(await f.host.check(f.user, 'fourth')).toMatchObject({ identity: { subjectId: 'fourth' } });
    }
    finally {
        await f.host.drain();
    }
});
test('uninstall then reinstall settles pending input and cannot activate old callback', async () => {
    const f = await hosted();
    try {
        const s = await f.host.authorize(f.user, 'fourth');
        const step = await prompt(f, s.sessionId);
        const before = f.store.accounts(f.user).find(a => a.provider === 'fourth')!;
        f.store.installations().setInstalled(f.user, 'fourth', { installed: false, expectedRevision: 1, idempotencyKey: randomUUID() });
        f.store.installations().setInstalled(f.user, 'fourth', { installed: true, expectedRevision: 2, idempotencyKey: randomUUID() });
        expect(f.host.session(f.user, s.sessionId).status).toBe('cancelled');
        await expect(f.host.submitInput(f.user, s.sessionId, step.id, step.revision, 'valid')).rejects.toThrow();
        await f.host.drain();
        expect(f.store.accounts(f.user).find(a => a.provider === 'fourth')!.generation).toBe(before.generation);
        expect(f.store.hasUnreleasedProviderClaim(f.user, 'fourth')).toBe(false);
    }
    finally {
        await f.host.drain();
    }
});
test('expired step and synchronous validator that crosses its deadline cannot consume input', async () => {
    const f = await hosted('const end=Date.now()+150;while(Date.now()<end){}', 100);
    try {
        const s = await f.host.authorize(f.user, 'fourth');
        const step = await prompt(f, s.sessionId);
        await expect(f.host.submitInput(f.user, s.sessionId, step.id, step.revision, 'valid')).rejects.toThrow();
        await Bun.sleep(40);
        expect(f.host.session(f.user, s.sessionId).status).toBe('expired');
        expect(f.store.accounts(f.user).find(a => a.provider === 'fourth')!.generation).toBe(0);
    }
    finally {
        await f.host.drain();
    }
});
test.each(['return Promise.reject(Error("private"));', 'return true;', 'try{ctx.publishStep({kind:"browser_authorization",authorizationUrl:"https://example.com/other",acceptsCallback:true,expiresAt:ctx.deadline});}catch{}'])('invalid synchronous validator contract leaves input unconsumed: %s', async (validator) => {
    const f = await hosted(validator);
    try {
        const s = await f.host.authorize(f.user, 'fourth');
        const step = await prompt(f, s.sessionId);
        await expect(f.host.submitInput(f.user, s.sessionId, step.id, step.revision, 'valid')).rejects.toThrow('Invalid');
        expect(f.host.session(f.user, s.sessionId).step).toEqual(step);
        await f.host.cancel(f.user, s.sessionId);
        expect(f.store.hasUnreleasedProviderClaim(f.user, 'fourth')).toBe(false);
    }
    finally {
        await f.host.drain();
    }
});
test('fresh candidate refuses a preexisting generation tree without deleting it', async () => {
    const f = await hosted();
    try {
        const paths = f.host.options.dirs.ensureGenerationDir(f.user, 'fourth', 1);
        writeFileSync(join(paths.dir, 'existing'), 'preserve');
        const s = await f.host.authorize(f.user, 'fourth');
        for (let i = 0; i < 100 && f.host.session(f.user, s.sessionId).status === 'starting'; i++)
            await Bun.sleep(5);
        expect(f.host.session(f.user, s.sessionId).status).toBe('failed');
        expect(readFileSync(join(paths.dir, 'existing'), 'utf8')).toBe('preserve');
    }
    finally {
        await f.host.drain();
    }
});
test('binding maintenance after uninstall and global removal uses retained adapter without business authority', async () => {
    const f = await hosted();
    try {
        const s = await f.host.authorize(f.user, 'fourth');
        const step = await prompt(f, s.sessionId);
        await f.host.submitInput(f.user, s.sessionId, step.id, step.revision, 'valid');
        for (let i = 0; i < 200 && f.host.session(f.user, s.sessionId).status !== 'connected'; i++)
            await Bun.sleep(10);
        f.store.installations().setInstalled(f.user, 'fourth', { installed: false, expectedRevision: 1, idempotencyKey: randomUUID() });
        f.registry.remove('fourth', 1);
        expect(await f.host.check(f.user, 'fourth')).toMatchObject({ state: 'connected', identity: { subjectId: 'fourth' } });
        expect(() => f.store.claimProvider(f.user, 'fourth', 'operation')).toThrow();
        expect(await f.host.revoke(f.user, 'fourth')).toMatchObject({ state: 'not_connected', identity: null });
        expect(f.store.plugins().retained(f.pkg.ref)).toBe(false);
    }
    finally {
        await f.host.drain();
    }
});
test('in-flight auth uses its old executable and adapter after a new global version is activated', async () => {
    const f = await hosted();
    try {
        const s = await f.host.authorize(f.user, 'fourth');
        const step = await prompt(f, s.sessionId);
        const manifest = JSON.parse(readFileSync(join(f.source, 'plugin.json'), 'utf8'));
        manifest.version = '2.0.0';
        const replacement = f.script.replaceAll('fourth', 'new-version');
        writeFileSync(join(f.source, 'cli.sh'), replacement);
        manifest.dependencies[0].sha256 = createHash('sha256').update(replacement).digest('hex');
        writeFileSync(join(f.source, 'plugin.json'), JSON.stringify(manifest));
        const next = await f.registry.installDirectory(f.source);
        await f.registry.activate(next.ref, 1);
        await f.host.submitInput(f.user, s.sessionId, step.id, step.revision, 'valid');
        for (let i = 0; i < 200 && f.host.session(f.user, s.sessionId).status !== 'connected'; i++)
            await Bun.sleep(10);
        const account = f.store.accounts(f.user).find(a => a.provider === 'fourth')!;
        expect(account.identity?.subjectId).toBe('fourth');
        expect(f.store.bindingPluginResources(f.user, 'fourth', account.generation)?.selection.ref).toEqual(f.pkg.ref);
    }
    finally {
        await f.host.drain();
    }
});
test('documents-only admission never grants an auth or command capture', async () => {
    const f = await fixture();
    await f.registry.admitDocuments(f.pkg.ref, 1);
    expect(() => f.store.reserveAuthSession(f.user, 'example', 60000)).toThrow();
    expect(f.store.hasUnreleasedProviderClaim(f.user, 'example')).toBe(false);
});
test('claim resource retention rolls back together with auth reservation', async () => {
    const f = await fixture();
    expect(() => f.store.plugins().transaction(() => { f.store.reserveAuthSession(f.user, 'example', 60000); throw Error('rollback'); })).toThrow('rollback');
    expect(f.store.hasUnreleasedProviderClaim(f.user, 'example')).toBe(false);
    expect(f.store.plugins().retained(f.pkg.ref)).toBe(false);
    expect(f.store.liveAuthSession(f.user, 'example')).toBeNull();
});
test('unknown synthetic process closure keeps the candidate directory, occupation and package reference', async () => {
    let starts = 0;
    const f = await hosted(undefined, 60000, { start() { starts++; return { process_id: 'synthetic_process_123456789' }; }, wait: async () => { throw Error('No closure evidence'); }, terminate() { } });
    try {
        const s = await f.host.authorize(f.user, 'fourth');
        const step = await prompt(f, s.sessionId);
        await f.host.submitInput(f.user, s.sessionId, step.id, step.revision, 'valid');
        for (let i = 0; i < 100 && f.host.session(f.user, s.sessionId).status !== 'failed'; i++)
            await Bun.sleep(5);
        expect(starts).toBe(1);
        expect(f.store.hasUnreleasedProviderClaim(f.user, 'fourth')).toBe(true);
        expect(f.store.plugins().retained(f.pkg.ref)).toBe(true);
        expect(readFileSync(join(f.pkg.root, 'plugin.json'), 'utf8')).toContain('fourth');
        expect(readdirSync(join(f.host.options.dirs.root, f.user, 'fourth'))).toContain('generation-1');
        await expect(f.host.authorize(f.user, 'fourth')).rejects.toThrow();
    }
    finally {
        await f.host.drain();
    }
});
test('revoke fences business before a failing disconnect and finishes local cleanup without a CLI', async () => {
    const f = await hosted(undefined, 60000, undefined, 'await ctx.credentials.writeText("disconnect-started","yes"); await new Promise(resolve=>setTimeout(resolve,150)); await ctx.run(["should-never-run"]);');
    try {
        const s = await f.host.authorize(f.user, 'fourth');
        const step = await prompt(f, s.sessionId);
        await f.host.submitInput(f.user, s.sessionId, step.id, step.revision, 'valid');
        for (let i = 0; i < 200 && f.host.session(f.user, s.sessionId).status !== 'connected'; i++)
            await Bun.sleep(10);
        const revoke = f.host.revoke(f.user, 'fourth');
        expect(f.store.accounts(f.user).find(a => a.provider === 'fourth')?.state).toBe('revoking');
        expect(() => f.store.claimProvider(f.user, 'fourth', 'operation')).toThrow();
        expect(await revoke).toMatchObject({ state: 'not_connected', identity: null });
        expect(() => readdirSync(join(f.host.options.dirs.root, f.user, 'fourth'))).toThrow();
    }
    finally {
        await f.host.drain();
    }
});
test('local revoke completes even when the retained adapter bytes cannot be loaded', async () => {
    const f = await hosted();
    try {
        const s = await f.host.authorize(f.user, 'fourth');
        const step = await prompt(f, s.sessionId);
        await f.host.submitInput(f.user, s.sessionId, step.id, step.revision, 'valid');
        for (let i = 0; i < 200 && f.host.session(f.user, s.sessionId).status !== 'connected'; i++)
            await Bun.sleep(10);
        const adapter = join(f.pkg.root, 'auth/adapter.ts');
        chmodSync(adapter, 0o644);
        writeFileSync(adapter, 'throw Error("missing-package-fixture")');
        expect(await f.host.revoke(f.user, 'fourth')).toMatchObject({ state: 'not_connected', identity: null });
        expect(f.store.plugins().retained(f.pkg.ref)).toBe(false);
    }
    finally {
        await f.host.drain();
    }
});
test.each(['async(value)=>{}', '(async(value)=>{}).bind(null)', 'new Proxy(()=>{throw Error("invoked")},{apply(){throw Error("proxy invoked")}})'])('async or proxy validator is rejected before calling it: %s', async (expression) => {
    const f = await hosted(undefined, 60000, undefined, undefined, `const early=ctx.publishStep({kind:'browser_authorization',authorizationUrl:'https://example.com/auth',acceptsCallback:true,expiresAt:ctx.deadline});ctx.consumeInput(early.id,early.revision,${expression});`);
    try {
        const s = await f.host.authorize(f.user, 'fourth');
        for (let i = 0; i < 100 && f.host.session(f.user, s.sessionId).status !== 'failed'; i++)
            await Bun.sleep(5);
        expect(f.host.session(f.user, s.sessionId)).toMatchObject({ status: 'failed', errorCode: 'fourth_auth_failed', step: null });
        expect(f.store.hasUnreleasedProviderClaim(f.user, 'fourth')).toBe(false);
    }
    finally {
        await f.host.drain();
    }
});
test('generation-scoped credential access bounds paths and truncates replacement text', async () => {
    const prelude = `for(const path of ['../escape','/tmp/escape','a/../../escape']){let denied=false;try{await ctx.credentials.writeText(path,'bad');}catch{denied=true;}if(!denied)throw Error('escaped');}
 await ctx.credentials.mkdir('nested');await ctx.credentials.writeText('nested/value','longer');await ctx.credentials.writeText('nested/value','x');if(await ctx.credentials.readText('nested/value')!=='x')throw Error('not truncated');`;
    const f = await hosted(undefined, 60000, undefined, undefined, prelude);
    try {
        const s = await f.host.authorize(f.user, 'fourth');
        await prompt(f, s.sessionId);
        expect(readFileSync(join(f.host.options.dirs.root, f.user, 'fourth', 'generation-1', 'nested/value'), 'utf8')).toBe('x');
        await f.host.cancel(f.user, s.sessionId);
    }
    finally {
        await f.host.drain();
    }
});
test('native rejected Promise validator is observed in an isolated process', async () => {
    if (process.env.VOXLOOM_AUTH_PROMISE_TEST !== 'child') {
        const child = Bun.spawn([process.execPath, 'test', import.meta.filename, '--test-name-pattern', 'native rejected Promise validator is observed in an isolated process'], { env: { ...process.env, VOXLOOM_AUTH_PROMISE_TEST: 'child' }, stdout: 'pipe', stderr: 'pipe' });
        const [exit, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
        expect({ exit, output: exit === 0 ? '' : stdout + stderr }).toEqual({ exit: 0, output: '' });
        return;
    }
    const unhandled = () => process.exit(99);
    process.on('unhandledRejection', unhandled);
    const f = await hosted('return Promise.reject(Error("private-value"));');
    try {
        const s = await f.host.authorize(f.user, 'fourth');
        const step = await prompt(f, s.sessionId);
        await expect(f.host.submitInput(f.user, s.sessionId, step.id, step.revision, 'private-input')).rejects.toThrow('Invalid');
        await Bun.sleep(30);
        expect(f.host.session(f.user, s.sessionId).step).toEqual(step);
    }
    finally {
        await f.host.drain();
        process.removeListener('unhandledRejection', unhandled);
    }
});
test.each(['fourth-plugin','a'.repeat(64)])('generic plugin IDs always produce bounded terminal errors: %s',async pluginId=>{
 const f=await hosted(undefined,60000,undefined,undefined,'throw Error("private-error");',pluginId);
 try{const s=await f.host.authorize(f.user,pluginId);for(let i=0;i<100&&f.host.session(f.user,s.sessionId).status==='starting';i++)await Bun.sleep(5);
 expect(f.host.session(f.user,s.sessionId)).toMatchObject({status:'failed',errorCode:'plugin_auth_failed',step:null});expect(f.store.hasUnreleasedProviderClaim(f.user,pluginId)).toBe(false);
 }finally{await f.host.drain();}
});
test('candidate generation allocation is exclusive and never adopts a competing directory',async()=>{
 const f=await fixture();const dirs=createPersonalCredentialDirs(f.root);
 dirs.createGenerationDir(f.user,'example',1);const path=join(dirs.root,f.user,'example','generation-1');writeFileSync(join(path,'existing'),'keep');
 expect(()=>dirs.createGenerationDir(f.user,'example',1)).toThrow();expect(readFileSync(join(path,'existing'),'utf8')).toBe('keep');
 expect(dirs.ensureGenerationDir(f.user,'example',1).dir).toBe(path);
});
test('positive operator recovery releases auth resources with the recovered claim',async()=>{
 const f=await fixture();f.store.reserveAuthSession(f.user,'example',60000,1000);
 const plan=f.store.inspectProviderClaim(f.user,'example')!;expect(f.store.plugins().retained(f.pkg.ref)).toBe(true);
 f.store.recoverProviderClaim(f.user,'example',{ticket:plan.ticket,bootTimeMs:2000,processes:[]});
 expect(f.store.hasUnreleasedProviderClaim(f.user,'example')).toBe(false);expect(f.store.plugins().retained(f.pkg.ref)).toBe(false);
});
test('cancel settles the host even when an adapter awaits outside consumeInput',async()=>{
 const f=await hosted(undefined,60000,undefined,undefined,'await new Promise(()=>{});');
 const s=await f.host.authorize(f.user,'fourth');await Bun.sleep(25);
 const cancelled=f.host.cancel(f.user,s.sessionId).then(()=> 'cancelled');
 const result=await Promise.race([cancelled,Bun.sleep(150).then(()=> 'hung')]);
 expect(result).toBe('cancelled');expect(f.store.hasUnreleasedProviderClaim(f.user,'fourth')).toBe(false);await f.host.drain();
});
