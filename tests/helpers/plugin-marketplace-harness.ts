import { expect } from 'bun:test';
import { checkedDeliveryAnswer } from './checked-delivery.ts';
import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Registry } from '../../src/storage/registry.ts';
import { resolvePaths } from '../../src/config/paths.ts';
import { writeProvisionsRoot } from '../../src/config/provisions.ts';
import { assembleEchoWorkFixture } from './echo-work-fixture.ts';
import type { PluginCatalogItem } from '../../src/accounts/personal-tools/plugin-http-contract.ts';
import type { PluginAuthSessionView } from '../../src/plugins/auth-contract.ts';
import type { PersonalTaskView } from '../../src/accounts/personal-tools/http-contract.ts';

function textLeaves(value: unknown): string[] {
  if (typeof value === 'string') {
    try { return textLeaves(JSON.parse(value)); } catch { return [value]; }
  }
  if (value && typeof value === 'object') return Object.values(value).flatMap(textLeaves);
  return [];
}

export const marketplaceRepo = join(import.meta.dir, '../..');
export type ModelStep = { tool: RegExp; args: Record<string, unknown> };
type Session = { user: { userId: string }; sessionToken: string };
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

/** Real administrator CLI, Console, cookies, LLM proxy and executor. Only the
 * upstream model is scripted. Compiled children get no source entry/module path. */
export async function marketplaceHarness(binary?: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'plugin-market-e2e-')));
  chmodSync(root, 0o700);
  const data = join(root, 'data'), cwd = join(root, 'empty'), home = join(root, 'home');
  for (const dir of [data, cwd, home]) mkdirSync(dir, { mode: 0o700 });
  const entry = binary ? [binary] : [process.execPath, join(marketplaceRepo, 'src/main.ts')];
  const spawnMarker = join(root, 'spawn.log'), ambientMarker = join(root, 'ambient.log');
  const ambient = join(root, 'ambient'); mkdirSync(ambient, { mode: 0o700 });
  writeFileSync(join(ambient, 'echo-work'), `#!/bin/sh\nprintf 'ambient\\n' >> ${quote(ambientMarker)}\nexit 77\n`, { mode: 0o500 });
  const env = { PATH: `${ambient}:${process.env.PATH ?? ''}`, HOME: home, XDG_CONFIG_HOME: home, AERIE_HOME: home };
  const scripts = new Map<string, ModelStep[]>(), results = new Map<string, string[]>(), requests = new Map<string, string>();
  const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    if (new URL(request.url).pathname !== '/chat/completions') return new Response(null, { status: 404 });
    const body = await request.json() as { messages: Array<{ role: string; content?: unknown }>; tools?: Array<{ function?: { name?: string } }>; stream?: boolean };
    const delivery = checkedDeliveryAnswer(body.messages, body.tools);
    if (delivery !== null) {
      const message = { role: 'assistant', content: delivery };
      if (body.stream === false) return Response.json({ id: 'delivery', object: 'chat.completion', model: 'model', choices: [{ index: 0, message, finish_reason: 'stop' }] });
      const event = { id: 'delivery', object: 'chat.completion.chunk', model: 'model', choices: [{ index: 0, delta: message, finish_reason: null }] };
      return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
    }
    let confirmation: Record<string, unknown> | null = null;
    try { confirmation = JSON.parse(String(body.messages.findLast(message => message.role === 'user')?.content)); } catch {}
    if ((body.tools?.length ?? 0) === 0 && typeof confirmation?.final_answer === 'string' && Array.isArray(confirmation?.goals) && Array.isArray(confirmation?.actions)) {
      const message = { role: 'assistant', content: '{"aligned":true,"gaps":[]}' };
      if (body.stream === false) return Response.json({ id: 'confirmation', object: 'chat.completion', model: 'model', choices: [{ index: 0, message, finish_reason: 'stop' }] });
      const event = { id: 'confirmation', object: 'chat.completion.chunk', model: 'model', choices: [{ index: 0, delta: message, finish_reason: null }] };
      return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
    }
    // VoxLoom's own post-run fact extraction is not a scripted Agent turn: answer it with zero facts
    // and never let it overwrite the recorded requests/results of the task under test.
    if (body.tools === undefined && String(body.messages?.[0]?.content ?? "").startsWith("你是记忆整理器")) {
      return Response.json({ id: "memory", object: "chat.completion", model: "model", choices: [{ index: 0, message: { role: "assistant", content: '{"facts":[]}' }, finish_reason: "stop" }] });
    }
    const marker = [...scripts.keys()].find(key => JSON.stringify(body.messages).includes(key));
    const toolMessages = body.messages.filter(message => message.role === 'tool').map(message => JSON.stringify(message.content));
    if (marker) { results.set(marker, toolMessages); requests.set(marker, JSON.stringify(body)); }
    const step = marker ? scripts.get(marker)?.[toolMessages.length] : undefined;
    const name = step && body.tools?.map(tool => tool.function?.name).find(name => name && step.tool.test(name));
    if (step && !name) throw Error(`Missing actual Runtime tool ${step.tool}: ${JSON.stringify(body.tools)}`);
    const message = step ? { role: 'assistant', tool_calls: [{ id: `call-${toolMessages.length}`, type: 'function', function: { name, arguments: JSON.stringify(step.args) } }] } : { role: 'assistant', content: 'Done.' };
    if (body.stream === false) return Response.json({ id: 'fixture', object: 'chat.completion', created: 1, model: 'model', choices: [{ index: 0, message, finish_reason: step ? 'tool_calls' : 'stop' }] });
    const delta = step ? { role: 'assistant', tool_calls: message.tool_calls!.map(call => ({ index: 0, ...call })) } : message;
    const chunk = (delta: unknown, finish: string | null) => ({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'model', choices: [{ index: 0, delta, finish_reason: finish }] });
    return new Response([chunk(delta, null), chunk({}, step ? 'tool_calls' : 'stop')].map(value => `data: ${JSON.stringify(value)}\n\n`).join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  } });
  writeProvisionsRoot(data, { schemaVersion: 1, revision: 1, channels: [], providers: [{ providerId: 'fixture', label: 'Fixture', baseUrl: upstream.url.origin, apiKey: 'synthetic-local-model-key', apiFormat: 'openai', models: ['model'], sharedModels: ['model'] }] });
  const registry = Registry.open(resolvePaths(data).registryDb), accounts = registry.accounts();
  const a = await accounts.register({ username: 'alice', password: 'Synthetic-password-123' });
  const b = await accounts.register({ username: 'bobby', password: 'Synthetic-password-123' });
  const tenantRoot = join(data, 'users', a.user.userId); mkdirSync(tenantRoot, { recursive: true, mode: 0o700 });
  const tenant = Registry.open(join(tenantRoot, 'registry.sqlite'));
  const agent = tenant.createAgent({ displayName: 'Shared fixture Agent', modelId: 'fixture.model', pzoneAccess: 'off' });
  const group = accounts.createGroup({ name: 'Fixture team' });
  accounts.setGroupMembers(group.groupId, [b.user.userId]);
  accounts.setGroupAgents(group.groupId, [{ ownerAccountId: a.user.userId, agentId: agent.agentId }]);
  let consoleProcess: ReturnType<typeof Bun.spawn> | undefined, executor: ReturnType<typeof Bun.spawn> | undefined;
  let origin = '', diagnostics = '', activationRevision = 0;
  const admitted: Array<{ who: Session; id: string }> = [];
  const linkDir = join(root, 'link'), executorRoot = join(root, 'executor'), secret = join(root, 'secret');
  mkdirSync(linkDir, { mode: 0o750 }); mkdirSync(executorRoot, { mode: 0o700 });
  writeFileSync(secret, 'synthetic-plugin-marketplace-secret-0123456789\n', { mode: 0o600 });
  async function command(args: string[]) {
    const child = Bun.spawn([...entry, '--data-dir', data, ...args, '--json'], { cwd, env, stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (exit !== 0) throw Error(`CLI ${args.join(' ')} failed (${exit}): ${stderr} ${stdout}`);
    return JSON.parse(stdout);
  }
  async function install(version: '1.0.0' | '2.0.0') {
    const fixture = await assembleEchoWorkFixture(join(root, `assembly-${version}`), version);
    const wrapper = join(root, 'marked-runtime');
    if (!existsSync(wrapper)) writeFileSync(wrapper, `#!/bin/sh\nprintf 'spawn\\n' >> ${quote(spawnMarker)}\nexec ${quote(join(root, 'echo-work-runtime'))} "$@"\n`, { mode: 0o500 });
    fixture.bindings.runtime = { source: 'external', path: wrapper, executable: true, platform: process.platform, arch: process.arch, sha256: createHash('sha256').update(readFileSync(wrapper)).digest('hex') };
    const bindingFile = join(root, 'bindings.json'); writeFileSync(bindingFile, JSON.stringify(fixture.bindings), { mode: 0o600 });
    const pkg = await command(['plugin', 'install', fixture.directory]);
    await command(['plugin', 'bind', 'echo-work', '--version', version, '--bindings', bindingFile, '--expected-revision', '0']);
    const activated = await command(['plugin', 'enable', 'echo-work', '--version', version, '--expected-revision', String(activationRevision)]);
    activationRevision = activated.revision;
    rmSync(fixture.directory, { recursive: true });
    expect(readdirSync(root).some(name => name.startsWith('.echo-work-source-') || name.startsWith('assembly-'))).toBe(false);
    return pkg;
  }
  async function call<T>(who: Session, path: string, method = 'GET', body?: unknown, status = 200): Promise<T> {
    const response = await fetch(`${origin}/api/auth/v1/${path}`, { method, headers: { cookie: `voxloom_session=${who.sessionToken}`, origin, 'x-voxloom-account-id': who.user.userId, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    if (response.status !== status) throw Error(`${method} ${path}: expected ${status}, got ${response.status}: ${text}`);
    return (text ? JSON.parse(text) : undefined) as T;
  }
  async function until<T>(read: () => Promise<T>, accept: (value: T) => boolean, label: string, timeout = 60_000): Promise<T> {
    const end = Date.now() + timeout; let value: T;
    do { value = await read(); if (accept(value)) return value; await Bun.sleep(25); } while (Date.now() < end);
    throw Error(`${label}: ${JSON.stringify(value)}; ${diagnostics.slice(-2500)}`);
  }
  async function stop() {
    if (consoleProcess) { consoleProcess.kill('SIGTERM'); await consoleProcess.exited; consoleProcess = undefined; }
    if (executor) { executor.kill('SIGTERM'); await executor.exited; executor = undefined; }
    const file = join(data, 'control/personal-tools.sqlite');
    if (existsSync(file)) {
      const db = new Database(file, { readonly: true }); db.exec('PRAGMA busy_timeout=5000');
      try {
        expect(db.query("SELECT count(*) AS n FROM personal_runtime_slots WHERE phase!='closed'").get()).toEqual({ n: 0 });
        expect(db.query('SELECT count(*) AS n FROM personal_provider_claims WHERE released_at IS NULL').get()).toEqual({ n: 0 });
        expect(db.query('SELECT count(*) AS n FROM personal_process_intents WHERE closed_at IS NULL').get()).toEqual({ n: 0 });
      } finally { db.close(); }
    }
  }
  async function start(who = a) {
    await stop(); diagnostics = '';
    const reservation = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('reserved') }); const port = reservation.port!; reservation.stop(true);
    consoleProcess = Bun.spawn([...entry, '--data-dir', data, 'console', '--port', String(port)], { cwd, env: { ...env, VOXLOOM_NATIVE_CLI_USER_ID: who.user.userId, VOXLOOM_EXECUTOR_MODE: 'local', VOXLOOM_EXECUTOR_LINK_DIR: linkDir, VOXLOOM_EXECUTOR_LINK_GROUP_GID: String(process.getgid!()), VOXLOOM_EXECUTOR_SECRET_FILE: secret }, stdout: 'pipe', stderr: 'pipe' });
    const capture = async (stream: ReadableStream<Uint8Array>) => { for await (const bytes of stream) diagnostics += new TextDecoder().decode(bytes); };
    void capture(consoleProcess.stdout as ReadableStream<Uint8Array>); void capture(consoleProcess.stderr as ReadableStream<Uint8Array>);
    origin = `http://127.0.0.1:${port}`;
    await until(async () => fetch(origin).then(response => response.ok, () => false), Boolean, 'Console startup');
    executor = Bun.spawn([...entry, 'agent-executor', '--data-dir', executorRoot, '--link', join(linkDir, 'executor.sock'), '--secret-file', secret], { cwd, env: { ...env, HOME: executorRoot, VOXLOOM_EXECUTOR_ALLOW_SAME_UID_LINK: '1' }, stdout: 'pipe', stderr: 'pipe' });
    void capture(executor.stderr as ReadableStream<Uint8Array>);
    await until(() => call<PluginCatalogItem[]>(who, 'plugins'), items => items.find(item => item.id === 'echo-work')?.availability.execution.supported === true, 'executor plugin negotiation');
  }
  const catalog = (who = a) => call<PluginCatalogItem[]>(who, 'plugins');
  async function installation(installed: boolean, who = a) {
    const current = (await catalog(who)).find(item => item.id === 'echo-work')!;
    return call<PluginCatalogItem>(who, 'plugins/echo-work/installation', 'PUT', { installed, expectedRevision: current.installation.revision, idempotencyKey: randomUUID() });
  }
  async function auth() {
    const session = await call<PluginAuthSessionView>(a, 'plugins/echo-work/auth', 'POST', {}, 201);
    return until(() => call<PluginAuthSessionView>(a, `plugin-auth-sessions/${session.sessionId}`), view => view.step !== null, 'auth current step');
  }
  async function complete(session: PluginAuthSessionView) {
    await call(a, `plugin-auth-sessions/${session.sessionId}/input`, 'POST', { stepId: session.step!.id, expectedRevision: session.step!.revision, value: 'complete' });
    return until(() => call<PluginAuthSessionView>(a, `plugin-auth-sessions/${session.sessionId}`), view => view.status === 'connected', 'connected account');
  }
  async function task(who: Session, steps: ModelStep[], expectedStatus = 201) {
    const marker = `MARK-${randomUUID()}`; scripts.set(marker, steps);
    const view = await call<PersonalTaskView>(who, 'personal-tasks', 'POST', { agent: { ownerAccountId: a.user.userId, agentId: agent.agentId, revision: agent.revision }, input: marker, idempotencyKey: randomUUID() }, expectedStatus);
    if (expectedStatus === 201) admitted.push({ who, id: view.request.requestId });
    return { marker, view };
  }
  const taskUntil = (who: Session, id: string, status: string) => until(() => call<PersonalTaskView>(who, `personal-tasks/${id}`), view => view.status === status, `task ${status}`, 90_000);
  const countSpawns = () => existsSync(spawnMarker) ? readFileSync(spawnMarker, 'utf8').trim().split('\n').length : 0;
  async function close() {
    let closureError: unknown;
    try {
    if (consoleProcess) {
      for (const { who, id } of admitted) {
        const view = await call<PersonalTaskView>(who, `personal-tasks/${id}`);
        if (!['completed', 'failed', 'cancelled', 'unavailable'].includes(view.status)) await call(who, `personal-tasks/${id}/cancel`, 'POST', {}, 204);
      }
      for (const who of [a, b]) {
        const items = await catalog(who).catch(() => []);
        for (const item of items) if (item.activeAuthSessionId) await call(who, `plugin-auth-sessions/${item.activeAuthSessionId}`, 'DELETE', undefined, 204);
      }
      const db = new Database(join(data, 'control/personal-tools.sqlite'), { readonly: true }); db.exec('PRAGMA busy_timeout=5000');
      try { await until(async () => db.query<{ n: number }, []>("SELECT count(*) AS n FROM personal_runtime_slots WHERE phase!='closed'").get()!.n, n => n === 0, 'positive Runtime closure', 15_000); }
      finally { db.close(); }
    }
    } catch (error) { closureError = error; }
    try { await stop(); } catch (error) { closureError ??= error; }
    finally { tenant.close(); registry.close(); upstream.stop(true); }
    if (closureError) throw closureError; // Keep exact deployment bytes if positive closure is unknown.
    function writable(path: string) { chmodSync(path, 0o700); for (const entry of readdirSync(path, { withFileTypes: true })) if (entry.isDirectory()) writable(join(path, entry.name)); }
    writable(root); rmSync(root, { recursive: true });
  }
  return { root, data, cwd, a, b, until, command, install, start, stop, close, call, catalog, installation, auth, complete, task, taskUntil, results, requests, countSpawns, ambientMarker, remove: () => command(['plugin', 'remove', 'echo-work', '--expected-revision', String(activationRevision)]) };
}

export const cliStep = (...argv: string[]): ModelStep => ({ tool: /^bash$/, args: { argv: ['echo-work', ...argv], purpose: 'Verify installed fixture command', environment: { PATH: '' } } });
export const readSkillStep: ModelStep = { tool: /skill_read_resource/, args: { resource_ref: 'echo-work:usage:references/package/skills/usage/SKILL.md' } };
export const askStep: ModelStep = { tool: /^ask_user_question$/, args: { prompt: 'Continue fixture acceptance?' } };

/** Identical behavior is required of source entry and shipped executable. */
export async function marketplaceAcceptance(binary?: string) {
  const f = await marketplaceHarness(binary);
  let failure: unknown;
  try {
    await f.install('1.0.0');
    await f.start();
    const installed = await f.installation(true);
    expect(installed.installation.installed).toBe(true);
    await f.call(f.a, 'plugins/echo-work/config', 'PUT', { config: { fixtureOwner: 'userA' }, expectedRevision: installed.installation.revision });
    await f.complete(await f.auth());
    expect((await f.catalog()).find(item => item.id === 'echo-work')?.account?.identity?.displayName).toBe('userA');
    const happy = await f.task(f.a, [readSkillStep, cliStep('whoami'), cliStep('echo', 'fixture')]);
    await f.taskUntil(f.a, happy.view.request.requestId, 'completed');
    const output = f.results.get(happy.marker)!.join('\n');
    expect(textLeaves(f.results.get(happy.marker)![0]).join('\n')).toContain(readFileSync(join(import.meta.dir, '../fixtures/plugins/echo-work/skills/usage/SKILL.md'), 'utf8'));
    expect(output).toContain('The qualified Skill ID is');
    expect(output).toContain('echo-work:usage');
    expect(output).toContain('userA');
    expect(output).toContain('fixture');
    expect(f.countSpawns()).toBe(2);
    expect(existsSync(f.ambientMarker)).toBe(false);
    // Drain before switching the administrator pin. B is now eligible to execute,
    // but still has no installation, despite permission to use the exact same Agent.
    await f.start(f.b);
    expect((await f.catalog(f.b)).find(item => item.id === 'echo-work')?.installation.installed).toBe(false);
    const before = f.countSpawns();
    const denied = await f.task(f.b, [cliStep('whoami')]);
    await f.taskUntil(f.b, denied.view.request.requestId, 'completed');
    expect(f.requests.get(denied.marker)).not.toContain('echo-work:usage');
    expect(f.results.get(denied.marker)!.join('\n')).not.toContain('echo-work:userA');
    expect(f.countSpawns()).toBe(before);
    expect(existsSync(f.ambientMarker)).toBe(false);
    await f.start(f.a);
    const parked = await f.task(f.a, [askStep, cliStep('echo', 'held-v1')]);
    const waiting = await f.taskUntil(f.a, parked.view.request.requestId, 'waiting_for_input');
    const db = new Database(join(f.data, 'control/personal-tools.sqlite'), { readonly: true }); db.exec('PRAGMA busy_timeout=5000');
    const snapshot = () => db.query<{ snapshot_json: string }, [string]>('SELECT snapshot_json FROM personal_plugin_snapshots WHERE request_id=?').get(parked.view.request.requestId)!.snapshot_json;
    try {
      const frozen = snapshot(); expect(frozen).toContain('1.0.0');
      const preparation = db.query<{ selection_json: string; receipt_json: string; session_id: string; preparation_id: string }, [string]>(
        'SELECT selection_json,receipt_json,session_id,preparation_id FROM personal_plugin_preparations WHERE request_id=?').get(parked.view.request.requestId)!;
      const captured = JSON.parse(frozen).entries[0];
      expect(JSON.parse(preparation.selection_json)).toEqual({ ref: captured.ref, dependencyBindingRef: captured.dependencyBindingRef });
      expect(JSON.parse(preparation.receipt_json)).toMatchObject({ ref: captured.ref, documentsReady: true, reason: null });
      expect(JSON.parse(preparation.receipt_json).resourcesDigest).toMatch(/^[a-f0-9]{64}$/);
      expect(captured.skillIds).toEqual(['echo-work:usage']);
      expect(preparation.session_id.length).toBeGreaterThan(0);
      expect(preparation.preparation_id.length).toBeGreaterThan(0);
      const heldAuth = await f.auth();
      await f.install('2.0.0');
      expect(snapshot()).toBe(frozen);
      await f.complete(heldAuth);
      const retained = db.query<{ capture_json: string }, [string]>("SELECT capture_json FROM personal_plugin_binding_resources WHERE user_id=? AND plugin_id='echo-work' ORDER BY generation DESC LIMIT 1").get(f.a.user.userId)!;
      expect(JSON.parse(retained.capture_json).selection.ref).toEqual(captured.ref);
      const upgraded = await f.task(f.a, [cliStep('summarize')]);
      await f.taskUntil(f.a, upgraded.view.request.requestId, 'completed');
      expect(f.results.get(upgraded.marker)!.join('\n')).toContain('summary: fixture');
      const beforeOldResume = f.countSpawns();
      // Re-authentication changes credential generation; an old run may refuse,
      // but must never acquire v2 authority or switch its frozen package selection.
      expect(snapshot()).toBe(frozen);
      await f.call(f.a, `personal-tasks/${waiting.request.requestId}/reply`, 'POST', { expectedRevision: waiting.request.revision, message: 'Continue' });
      await f.taskUntil(f.a, waiting.request.requestId, 'completed');
      expect(f.results.get(parked.marker)!.join('\n')).toContain('plugin_account_unavailable');
      expect(f.countSpawns()).toBe(beforeOldResume);
    } finally { db.close(); }
    const guardedCli = cliStep('whoami');
    guardedCli.args.environment = { PATH: join(f.root, 'ambient') };
    const old = await f.task(f.a, [askStep, guardedCli]);
    const oldWaiting = await f.taskUntil(f.a, old.view.request.requestId, 'waiting_for_input');
    const oldAuth = await f.auth();
    await f.installation(false);
    await f.installation(true);
    const afterReinstall = f.countSpawns();
    const grantDb = new Database(join(f.data, 'control/personal-tools.sqlite'), { readonly: true }); grantDb.exec('PRAGMA busy_timeout=5000');
    try {
      const oldSnapshot = grantDb.query<{ snapshot_json: string }, [string]>('SELECT snapshot_json FROM personal_plugin_snapshots WHERE request_id=?').get(old.view.request.requestId)!;
      const current = grantDb.query<{ grant_generation: number }, [string]>("SELECT grant_generation FROM personal_plugin_installations WHERE user_id=? AND plugin_id='echo-work'").get(f.a.user.userId)!;
      expect(current.grant_generation).toBeGreaterThan(JSON.parse(oldSnapshot.snapshot_json).entries[0].installationGrantGeneration);
    } finally { grantDb.close(); }
    await f.call(f.a, `plugin-auth-sessions/${oldAuth.sessionId}/input`, 'POST', { stepId: oldAuth.step!.id, expectedRevision: oldAuth.step!.revision, value: 'complete' }, 409);
    await f.call(f.a, `personal-tasks/${oldWaiting.request.requestId}/reply`, 'POST', { expectedRevision: oldWaiting.request.revision, message: 'Continue' });
    await f.taskUntil(f.a, oldWaiting.request.requestId, 'completed');
    // Public broker refusal intentionally masks the internal installation-revoked reason.
    expect(f.results.get(old.marker)!.join('\n')).toContain('plugin_command_refused');
    expect(f.countSpawns()).toBe(afterReinstall);
    expect(existsSync(f.ambientMarker)).toBe(false);
    await f.remove();
    expect((await f.catalog()).find(item => item.id === 'echo-work')?.availability.global).toBe('removed');
    expect(await f.call(f.a, 'plugins/echo-work/account', 'DELETE')).toMatchObject({ state: 'not_connected' });
    expect((await f.catalog()).find(item => item.id === 'echo-work')).toMatchObject({ account: null, activeAuthSessionId: null, availability: { global: 'removed' } });
    await builtinFactoryAcceptance(f);
  } catch (error) { failure = error; throw error; } finally {
    try { await f.close(); } catch (cleanup) { if (failure) throw new AggregateError([failure, cleanup], 'Acceptance and positive cleanup failed'); throw cleanup; }
  }
}

/** Exercise factories materialized by the running product, with a pinned local
 * synthetic CLI; this is not a real GitHub service login. */
async function builtinFactoryAcceptance(f: Awaited<ReturnType<typeof marketplaceHarness>>) {
  const executable = join(f.root, 'synthetic-gh');
  writeFileSync(executable, `#!/bin/sh\nif [ "$1" = auth ]; then printf 'code: ABCD-EFGH\\n'; else printf '{"id":42,"login":"compiled-fixture"}\\n'; fi\n`, { mode: 0o500 });
  const bindings = join(f.root, 'github-bindings.json');
  writeFileSync(bindings, JSON.stringify({ cli: { source: 'external', path: executable, executable: true, platform: process.platform, arch: process.arch, sha256: createHash('sha256').update(readFileSync(executable)).digest('hex') } }), { mode: 0o600 });
  const item = (await f.command(['plugin', 'list'])).find((item: { ref: { pluginId: string } }) => item.ref.pluginId === 'github');
  const packageRoot = join(f.data, 'plugins/packages/github', item.ref.version, item.ref.digest);
  const definition = JSON.parse(readFileSync(join(packageRoot, 'plugin.json'), 'utf8'));
  expect(definition.auth.adapter).toBe('auth/adapter.js');
  expect(definition.commands[0].adapter).toBe('commands/adapter.js');
  expect(readdirSync(join(packageRoot, 'auth'))).toEqual(['adapter.js']);
  await f.command(['plugin', 'bind', 'github', '--version', item.ref.version, '--bindings', bindings, '--expected-revision', String(item.bindingRevision)]);
  await f.command(['plugin', 'enable', 'github', '--version', item.ref.version, '--expected-revision', String(item.revision)]);
  await f.call(f.a, 'plugins/github/installation', 'PUT', { installed: true, expectedRevision: 0, idempotencyKey: randomUUID() });
  const session = await f.call<PluginAuthSessionView>(f.a, 'plugins/github/auth', 'POST', {}, 201);
  await f.until(() => f.call<PluginAuthSessionView>(f.a, `plugin-auth-sessions/${session.sessionId}`), value => value.status === 'connected', 'embedded GitHub auth factory');
  const result = await f.call<{ identity: { displayName: string } }>(f.a, 'plugins/github/check', 'POST', {});
  expect(result.identity.displayName).toBe('compiled-fixture');
  const task = await f.task(f.a, [{ tool: /^bash$/, args: { argv: ['gh', 'api', 'user'], purpose: 'Verify embedded command factory', environment: { PATH: '' } } }]);
  await f.taskUntil(f.a, task.view.request.requestId, 'completed');
  expect(f.results.get(task.marker)!.join('\n')).toContain('compiled-fixture');
  await f.call(f.a, 'plugins/github/account', 'DELETE');
}

/** Actual Console producer must reject a missing immutable Skill before any
 * executor model turn or plugin process, complementing transfer unit matrices. */
export async function marketplaceMissingResourceAcceptance() {
  const f = await marketplaceHarness();
  let restore: (() => void) | undefined;
  try {
    const pkg = await f.install('1.0.0');
    await f.start();
    const installed = await f.installation(true);
    await f.call(f.a, 'plugins/echo-work/config', 'PUT', { config: { fixtureOwner: 'userA' }, expectedRevision: installed.installation.revision });
    await f.complete(await f.auth());
    const directory = join(f.data, 'plugins/packages/echo-work', pkg.ref.version, pkg.ref.digest, 'skills/usage');
    const path = join(directory, 'SKILL.md'), original = readFileSync(path);
    chmodSync(directory, 0o700); rmSync(path); chmodSync(directory, 0o555);
    restore = () => { chmodSync(directory, 0o700); writeFileSync(path, original, { mode: 0o444 }); chmodSync(directory, 0o555); };
    const task = await f.task(f.a, [readSkillStep, cliStep('whoami')], 503);
    expect(task.view).toMatchObject({ code: 'UNAVAILABLE' });
    expect(f.requests.has(task.marker)).toBe(false);
    expect(f.countSpawns()).toBe(0);
    expect(existsSync(f.ambientMarker)).toBe(false);
    restore(); restore = undefined;
    await f.call(f.a, 'plugins/echo-work/account', 'DELETE');
  } finally { restore?.(); await f.close(); }
}
