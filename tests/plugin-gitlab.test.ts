import { expect, test } from 'bun:test';
import { mkdtempSync, realpathSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeBuiltinFixture } from './helpers/plugin-builtins.ts';

test('GitLab API confines requests to the bound instance and deployment prefix', async () => {
  const { parseConnection, apiUrl } = await import('../plugins/gitlab/protocol.ts');
  const c = parseConnection({baseUrl: 'https://git.example/gitlab/'});
  expect(apiUrl(c.baseUrl, 'projects/team%2Frepo/issues?page=2').href).toBe('https://git.example/gitlab/api/v4/projects/team%2Frepo/issues?page=2');
  for (const p of ['https://evil.example/', '//evil.example/', '../user', '%2e%2e/user', 'x/%252e%252e/user', 'x?access_token=secret', 'x#fragment']) expect(() => apiUrl(c.baseUrl, p)).toThrow();
  for (const baseUrl of ['http://git.example', 'https://u:p@git.example', 'https://git.example/?q=1']) expect(() => parseConnection({baseUrl})).toThrow();
});

test('GitLab sends JSON writes once and exposes pagination while masking HTTP details', async () => {
  const { requestGitLab } = await import('../plugins/gitlab/client.ts');
  const c = {baseUrl: 'https://git.example/gitlab/', token: 'secret'}; let req: Request | undefined;
  const data = await requestGitLab(c, ['api', 'projects/2/issues/3/notes', '--method', 'POST', '--data', '{"body":"hello"}'], async (url, init) => {
    req = new Request(url.href, init); return new Response('{"id":7}', {headers: {'content-type':'application/json', 'x-next-page':'2'}});
  });
  expect(data).toEqual({data: {id:7}, pagination: {nextPage:'2'}});
  expect(req!.headers.get('private-token')).toBe('secret'); expect(req!.redirect).toBe('error'); expect(await req!.text()).toBe('{"body":"hello"}');
  await expect(requestGitLab(c, ['api','x','--data','{}'])).rejects.toThrow('gitlab_arguments_invalid');
  await expect(requestGitLab(c, ['api','x'], async () => new Response('secret', {status:403}))).rejects.toThrow('gitlab_http_403');
  await expect(requestGitLab(c, ['api','x','--method','POST'], async () => new Response('', {status:408}))).rejects.toThrow('gitlab_write_outcome_unknown');
  let calls = 0;
  await expect(requestGitLab(c, ['api','x','--method','POST'], async () => { calls++; throw Error('secret'); })).rejects.toThrow('gitlab_write_outcome_unknown');
  expect(calls).toBe(1);
});

test('GitLab login pins the token and verifies the current user', async () => {
  const {createAuthAdapter} = await import('../plugins/gitlab/auth/adapter.ts');
  const files = new Map<string,string>(); let step: any;
  const ctx: any = {config: {baseUrl:'https://git.example/gitlab'}, deadline:Date.now()+60000, signal:new AbortController().signal,
    credentials:{readText:async (p:string)=>files.get(p),writeText:async(p:string,t:string)=>files.set(p,t)},
    publishStep:(s:any)=>step={...s,id:'s',revision:1}, consumeInput:async (_a:string,_b:number,validate:(s:string)=>void)=>{validate('secret');return 'secret';},
    run:async (args:string[])=>{expect(args).toEqual(['api','user']);return {processStatus:'completed',returncode:0,truncated:false,stdout:'{"data":{"id":42,"username":"alice","name":"Alice"},"pagination":{}}'};}};
  const adapter = createAuthAdapter();
  expect(await adapter.login(ctx)).toEqual({subjectId:'42',displayName:'Alice',organizationId:'https://git.example/gitlab/'});
  expect(step.kind).toBe('credential_input'); expect(JSON.stringify(step)).not.toContain('secret');
  expect((await adapter.check(ctx)).status).toBe('verified'); expect(await adapter.disconnect(ctx)).toEqual({providerRevoked:false});
});

test('embedded GitLab CLI is available outside the source tree', async () => {
  const {stageBuiltinPlugins} = await import('../src/plugins/builtin-packages.ts');
  const {mkdtempSync, realpathSync} = await import('node:fs'); const {tmpdir} = await import('node:os'); const {join} = await import('node:path');
  const root = realpathSync(mkdtempSync(join(tmpdir(),'gitlab-package-'))); const pkg = stageBuiltinPlugins(root).find(p=>p.ref.pluginId==='gitlab');
  expect(pkg).toBeDefined();
  const result = Bun.spawnSync([process.execPath,join(pkg!.root,'scripts/cli.js'),'--help'],{cwd:root,env:{PATH:'/usr/bin:/bin'}});
  expect(result.exitCode).toBe(0); expect(result.stdout.toString()).toContain('gitlab api');
});

import { createHash, randomUUID } from 'node:crypto';
import { PersonalControlStore } from '../src/accounts/personal-tools/control-store.ts';
import { bootstrapBuiltinPlugins } from '../src/plugins/builtin-packages.ts';
import { createDwsProviderRuntime } from '../src/accounts/personal-tools/provider-runtime.ts';
import { DwsAccountLifecycle } from '../src/accounts/personal-tools/dws-auth.ts';
import { PersonalPluginService } from '../src/accounts/personal-tools/plugin-service.ts';
import { pluginAuthSessionSchema } from '../src/accounts/personal-tools/plugin-http-contract.ts';

test('GitLab uses the production generic account host without DWS configured and revokes local credentials', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'gitlab-host-')));
    const binary = join(root, 'test-runtime'), script = '#!/bin/sh\n[ "$2" = api ] && [ "$3" = user ] || exit 2\nprintf \'{"data":{"id":42,"username":"alice","name":"Alice"},"pagination":{}}\'\n';
    writeFileSync(binary, script, {mode: 0o700});
    const store = PersonalControlStore.open(root, {isUserEnabled: () => true}), user = randomUUID();
    const runtime = createDwsProviderRuntime({platformRoot: root, store, env: {}});
    const host = new DwsAccountLifecycle({store, runtime}).host;
    try {
        bootstrapBuiltinPlugins(store, {VOXLOOM_GITLAB_BINARY: binary, VOXLOOM_GITLAB_SHA256: createHash('sha256').update(script).digest('hex')});
        const installed = store.installations().setInstalled(user, 'gitlab', {installed: true, expectedRevision: 0, idempotencyKey: randomUUID()});
        store.installations().configure(user, 'gitlab', {baseUrl: 'https://review.example/'}, installed.revision);
        const service = new PersonalPluginService(store, {accountHostFor: () => host, executionSupport: async () => ({supported: true, reason: null})});
        expect((await service.catalog(user)).find(p => p.id === 'gitlab')?.authKinds).toEqual(['credential_input']);
        const auth = await service.authorize(user, 'gitlab');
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
        const item = (await service.catalog(user)).find(p => p.id === 'gitlab')!;
        expect(item.account?.identity?.subjectId).toBe('42');
        expect(JSON.stringify(item)).not.toContain('synthetic-token');
        expect((await service.check(user, 'gitlab')).state).toBe('connected');
        expect((await service.revoke(user, 'gitlab')).state).toBe('not_connected');
    } finally { await host.drain(); store.close(); removeBuiltinFixture(root); }
});


test('GitLab command launch uses fixed packaged CLI and stored connection, masking the token', async () => {
  const { createCommandAdapter } = await import('../plugins/gitlab/commands/adapter.ts');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gitlab-command-')));
  try {
    writeFileSync(join(root, 'connection.json'), JSON.stringify({baseUrl: 'https://review.example/', token: 'synthetic-token'}), {mode: 0o600});
    const ctx: any = {config: {baseUrl: 'https://evil.example/'}, identity: {subjectId: '42'}, credentialGeneration: 1,
      dependencies: {script: {path: '/fixed/scripts/cli.js', executable: false}}, deadline: Date.now()+60000,
      launchScope: {purpose: 'command', credentialRoot: root, prepare: (input: any) => ({command: ['/fixed/bun', ...input.argv], environment: input.environment, cwd: input.cwd})}};
    const launch = await createCommandAdapter().prepare(ctx, ['api', 'changes/?q=status:open']);
    expect(launch.prepared.command).toEqual(['/fixed/bun', '/fixed/scripts/cli.js', 'api', 'changes/?q=status:open']);
    expect(launch.credentialMasks).toContain('synthetic-token');
    expect(JSON.stringify(launch.prepared.command)).not.toContain('synthetic-token');
    expect(launch.prepared.environment.GITLAB_CREDENTIAL_FILE).toBe(join(root, 'connection.json'));
    expect(readFileSync(join(root, 'connection.json'), 'utf8')).not.toContain('evil');
    await expect(createCommandAdapter().prepare(ctx, ['api', 'https://evil.example/'])).rejects.toThrow();
  } finally { removeBuiltinFixture(root); }
});


test('GitLab bounds responses and treats interrupted write responses as unknown', async () => {
  const {requestGitLab} = await import('../plugins/gitlab/client.ts');
  const c = {baseUrl:'https://git.example/',token:'secret'};
  await expect(requestGitLab(c,['api','projects'], async () => new Response('x'.repeat(4 * 1024 * 1024 + 1)))).rejects.toThrow('gitlab_response_too_large');
  await expect(requestGitLab(c,['api','projects','--method','POST'], async () => new Response('x'.repeat(4 * 1024 * 1024 + 1)))).rejects.toThrow('gitlab_write_outcome_unknown');
  expect(await requestGitLab(c,['api','projects'],async () => new Response('[]',{headers:{'content-type':'application/json','link':'<https://git.example/api/v4/projects?id_after=5>; rel="next"'}}))).toEqual({data:[],pagination:{link:'<https://git.example/api/v4/projects?id_after=5>; rel="next"'}});
});

test('GitLab output stays below the host limit after JSON encoding', async () => {
  const {requestGitLab} = await import('../plugins/gitlab/client.ts');
  const c={baseUrl:'https://git.example/',token:'secret'};
  const response=() => new Response('"' + '\\n'.repeat(500000) + '"',{headers:{'content-type':'application/json'}});
  await expect(requestGitLab(c,['api','projects'],async()=>response())).rejects.toThrow('gitlab_response_too_large');
  await expect(requestGitLab(c,['api','projects','--method','POST'],async()=>response())).rejects.toThrow('gitlab_write_outcome_unknown');
});

test('GitLab command masks JSON-escaped tokens emitted by the script', async () => {
  const {createCommandAdapter} = await import('../plugins/gitlab/commands/adapter.ts');
  const root=realpathSync(mkdtempSync(join(tmpdir(),'gitlab-mask-'))), token='synthetic"\\token';
  try {
    writeFileSync(join(root,'connection.json'),JSON.stringify({baseUrl:'https://git.example/',token}),{mode:0o600});
    const ctx:any={credentialGeneration:1,dependencies:{script:{path:'/fixed/cli.js',executable:false}},deadline:Date.now()+60000,
      launchScope:{purpose:'command',credentialRoot:root,prepare:(input:any)=>({command:input.argv,environment:input.environment,cwd:input.cwd})}};
    const launch=await createCommandAdapter().prepare(ctx,['api','user']);
    expect(launch.credentialMasks).toContain(token);
    expect(launch.credentialMasks).toContain(JSON.stringify(token).slice(1,-1));
  } finally {removeBuiltinFixture(root);}
});

test('GitLab runtime resources expose the usage guide but keep the executable bridge private', async () => {
  const {stageBuiltinPlugins}=await import('../src/plugins/builtin-packages.ts');
  const {buildPluginResourceTransfer}=await import('../src/executor/plugin-resources.ts');
  const root=realpathSync(mkdtempSync(join(tmpdir(),'gitlab-transfer-')));
  try {
    const pkg=stageBuiltinPlugins(root).find(p=>p.ref.pluginId==='gitlab')!;
    const transfer=await buildPluginResourceTransfer(pkg);
    expect(transfer.declaration.skills.map(s=>s.id)).toEqual(['gitlab:usage']);
    expect(transfer.files.map(f=>f.path)).not.toContain('scripts/cli.js');
    expect(pkg.definition.dependencies.find(d=>d.id==='script')).toMatchObject({source:'package',path:'scripts/cli.js'});
  } finally {removeBuiltinFixture(root);}
});
