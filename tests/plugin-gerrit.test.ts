import { expect, test } from 'bun:test';
import { mkdtempSync, realpathSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeBuiltinFixture } from './helpers/plugin-builtins.ts';

const protocol = () => import('../plugins/gerrit/protocol.ts');
test('Gerrit requests keep credentials on the configured HTTPS instance and preserve context paths', async () => {
  const { parseConnection, apiUrl } = await protocol();
  const connection = parseConnection({baseUrl: 'https://review.example/gerrit/', username: 'alice'});
  expect(apiUrl(connection.baseUrl, 'changes/?q=status:open').href).toBe('https://review.example/gerrit/a/changes/?q=status:open');
  expect(apiUrl(connection.baseUrl, '/projects/team%2Frepo/').href).toBe('https://review.example/gerrit/a/projects/team%2Frepo/');
  for (const filename of ['docs%2F100%25.txt', 'docs%2F100%25bar.txt', 'docs%2F%E4%B8%AD%E6%96%87.txt'])
    expect(apiUrl(connection.baseUrl, `changes/42/revisions/current/files/${filename}/diff`).pathname)
      .toBe(`/gerrit/a/changes/42/revisions/current/files/${filename}/diff`);
  for (const path of ['https://evil.example/', '//evil.example/', '../secret', '%2e%2e/secret', 'changes/../../secret', 'changes\\evil', 'changes/#fragment', 'changes/?access_token=x', 'changes/?%24m=DELETE'])
    expect(() => apiUrl(connection.baseUrl, path)).toThrow();
  for (const baseUrl of ['http://review.example', 'https://user:pass@review.example', 'https://review.example/?x=1', 'https://review.example/#x'])
    expect(() => parseConnection({baseUrl, username: 'alice'})).toThrow();
});
test('Gerrit REST client strips XSSI, sends explicit JSON mutations and refuses redirects', async () => {
  const { requestGerrit } = await import('../plugins/gerrit/client.ts');
  const credentials = {baseUrl: 'https://review.example/gerrit/', username: 'alice', token: 'synthetic-token'};
  let captured: Request | undefined;
  const transport = async (input: string | URL | Request, init?: RequestInit) => {
    captured = new Request(String(input), init);
    return new Response(")]}'\n{\"labels\":{\"Code-Review\":1}}", {headers: {'content-type': 'application/json'}});
  };
  const result = await requestGerrit(credentials, ['api', 'changes/42/revisions/current/review', '--method', 'POST', '--data', '{"labels":{"Code-Review":1}}'], transport);
  expect(result).toEqual({labels: {'Code-Review': 1}});
  expect(captured!.url).toBe('https://review.example/gerrit/a/changes/42/revisions/current/review');
  expect(captured!.method).toBe('POST');
  expect(await captured!.text()).toBe('{"labels":{"Code-Review":1}}');
  expect(captured!.headers.get('authorization')).toBe('Basic YWxpY2U6c3ludGhldGljLXRva2Vu');
  expect(captured!.redirect).toBe('error');
  await expect(requestGerrit(credentials, ['api', 'changes/', '--data', '{}'], transport)).rejects.toThrow();
  await expect(requestGerrit(credentials, ['api', 'changes/', '--host', 'evil'], transport)).rejects.toThrow();
  await expect(requestGerrit(credentials, ['api', 'changes/'], async () => new Response('private detail', {status: 403}))).rejects.toThrow('gerrit_http_403');
});
test('Gerrit login validates self identity before activation and pins connection alongside token', async () => {
  const { createAuthAdapter } = await import('../plugins/gerrit/auth/adapter.ts');
  const files = new Map<string, string>(); let step: any;
  const ctx: any = {config: {baseUrl: 'https://review.example/', username: 'alice'}, signal: new AbortController().signal,
    deadline: Date.now() + 60000, credentialGeneration: 1,
    credentials: {readText: async (p: string) => files.get(p) ?? null, writeText: async (p: string, t: string) => { files.set(p, t); }},
    publishStep: (prompt: any) => step = {...prompt, id: 'step', revision: 1},
    consumeInput: async (_id: string, _rev: number, validate: (s: string) => void) => { validate('synthetic-token'); return 'synthetic-token'; },
    run: async (args: string[]) => { expect(args).toEqual(['api', 'accounts/self/detail']); return {processStatus: 'completed', returncode: 0, truncated: false, stdout: '{"_account_id":42,"username":"alice","name":"Alice"}'}; }};
  expect(await createAuthAdapter().login(ctx)).toEqual({subjectId: '42', displayName: 'Alice', organizationId: 'https://review.example/'});
  expect(step.kind).toBe('credential_input');
  expect(JSON.stringify(step)).not.toContain('synthetic-token');
  expect(JSON.parse(files.get('connection.json')!)).toEqual({baseUrl: 'https://review.example/', username: 'alice', token: 'synthetic-token'});
  ctx.run = async () => ({processStatus: 'completed', returncode: 0, truncated: false, stdout: '{}'});
  await expect(createAuthAdapter().login(ctx)).rejects.toThrow('gerrit_identity_unparsed');
});
test('Gerrit command launch uses fixed packaged CLI and stored connection, masking raw and encoded token', async () => {
  const { createCommandAdapter } = await import('../plugins/gerrit/commands/adapter.ts');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gerrit-command-')));
  try {
    writeFileSync(join(root, 'connection.json'), JSON.stringify({baseUrl: 'https://review.example/', username: 'alice', token: 'synthetic-token'}), {mode: 0o600});
    const ctx: any = {config: {baseUrl: 'https://evil.example/', username: 'other'}, identity: {subjectId: '42'}, credentialGeneration: 1,
      dependencies: {script: {path: '/fixed/scripts/cli.js', executable: false}}, deadline: Date.now()+60000,
      launchScope: {purpose: 'command', credentialRoot: root, prepare: (input: any) => ({command: ['/fixed/bun', ...input.argv], environment: input.environment, cwd: input.cwd})}};
    const launch = await createCommandAdapter().prepare(ctx, ['api', 'changes/?q=status:open']);
    expect(launch.prepared.command).toEqual(['/fixed/bun', '/fixed/scripts/cli.js', 'api', 'changes/?q=status:open']);
    expect(launch.credentialMasks).toContain('synthetic-token');
    expect(launch.credentialMasks).toContain('YWxpY2U6c3ludGhldGljLXRva2Vu');
    expect(JSON.stringify(launch.prepared.command)).not.toContain('synthetic-token');
    expect(launch.prepared.environment.GERRIT_CREDENTIAL_FILE).toBe(join(root, 'connection.json'));
    expect(readFileSync(join(root, 'connection.json'), 'utf8')).not.toContain('evil');
    await expect(createCommandAdapter().prepare(ctx, ['api', 'https://evil.example/'])).rejects.toThrow();
  } finally { removeBuiltinFixture(root); }
});

import { createHash, randomUUID } from 'node:crypto';
import { PersonalControlStore } from '../src/accounts/personal-tools/control-store.ts';
import { bootstrapBuiltinPlugins } from '../src/plugins/builtin-packages.ts';
import { createDwsProviderRuntime } from '../src/accounts/personal-tools/provider-runtime.ts';
import { DwsAccountLifecycle } from '../src/accounts/personal-tools/dws-auth.ts';
import { PersonalPluginService } from '../src/accounts/personal-tools/plugin-service.ts';
import { pluginAuthSessionSchema } from '../src/accounts/personal-tools/plugin-http-contract.ts';

test('Gerrit uses the production generic account host without DWS configured and revokes local credentials', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'gerrit-host-')));
    const binary = join(root, 'test-runtime'), script = '#!/bin/sh\n[ "$2" = api ] && [ "$3" = accounts/self/detail ] || exit 2\nprintf \'{"_account_id":42,"username":"alice","name":"Alice"}\'\n';
    writeFileSync(binary, script, {mode: 0o700});
    const store = PersonalControlStore.open(root, {isUserEnabled: () => true}), user = randomUUID();
    const runtime = createDwsProviderRuntime({platformRoot: root, store, env: {}});
    const host = new DwsAccountLifecycle({store, runtime}).host;
    try {
        bootstrapBuiltinPlugins(store, {VOXLOOM_GERRIT_BINARY: binary, VOXLOOM_GERRIT_SHA256: createHash('sha256').update(script).digest('hex')});
        const installed = store.installations().setInstalled(user, 'gerrit', {installed: true, expectedRevision: 0, idempotencyKey: randomUUID()});
        store.installations().configure(user, 'gerrit', {baseUrl: 'https://review.example/', username: 'alice'}, installed.revision);
        const service = new PersonalPluginService(store, {accountHostFor: () => host, executionSupport: async () => ({supported: true, reason: null})});
        expect((await service.catalog(user)).find(p => p.id === 'gerrit')?.authKinds).toEqual(['credential_input']);
        const auth = await service.authorize(user, 'gerrit');
        let view = auth;
        for (let i = 0; i < 100 && view.status === 'starting'; i++) { await Bun.sleep(5); view = host.session(user, auth.sessionId); }
        expect(view.status).toBe('awaiting_user');
        expect(pluginAuthSessionSchema.parse(view).step?.kind).toBe('credential_input');
        const step = view.step!;
        await expect(host.submitInput(randomUUID(), auth.sessionId, step.id, step.revision, 'synthetic-token')).rejects.toThrow();
        await expect(host.submitInput(user, auth.sessionId, step.id, step.revision, 'bad\ntoken')).rejects.toThrow();
        await host.submitInput(user, auth.sessionId, step.id, step.revision, 'synthetic-token');
        for (let i = 0; i < 200; i++) {
            view = host.session(user, auth.sessionId);
            if (['connected', 'failed'].includes(view.status)) break;
            await Bun.sleep(10);
        }
        expect(view).toMatchObject({status: 'connected', errorCode: null});
        expect(view.step).toBe(null);
        expect(JSON.stringify(view)).not.toContain('synthetic-token');
        const item = (await service.catalog(user)).find(p => p.id === 'gerrit')!;
        expect(item.account?.identity?.subjectId).toBe('42');
        expect(JSON.stringify(item)).not.toContain('synthetic-token');
        expect((await service.check(user, 'gerrit')).state).toBe('connected');
        expect((await service.revoke(user, 'gerrit')).state).toBe('not_connected');
    } finally { await host.drain(); store.close(); removeBuiltinFixture(root); }
});

test('packaged Gerrit CLI runs standalone with the pinned runtime and help needs no credentials', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'gerrit-standalone-')));
    try {
        const {stageBuiltinPlugins} = await import('../src/plugins/builtin-packages.ts');
        const pkg = stageBuiltinPlugins(root).find(p => p.ref.pluginId === 'gerrit')!;
        const result = Bun.spawnSync([process.execPath, join(pkg.root, 'scripts/cli.js'), '--help'], {cwd: root, env: {PATH: '/usr/bin:/bin'}});
        expect(result.exitCode).toBe(0);
        expect(result.stdout.toString()).toContain('gerrit api');
        const missing = Bun.spawnSync([process.execPath, join(pkg.root, 'scripts/cli.js'), 'api', 'changes/'], {cwd: root, env: {PATH: '/usr/bin:/bin'}});
        expect(missing.exitCode).toBe(1);
        expect(missing.stderr.toString()).toContain('gerrit_credentials_missing');
    } finally { removeBuiltinFixture(root); }
});
