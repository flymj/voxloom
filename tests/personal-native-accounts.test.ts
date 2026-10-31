import {runOfflineGateForTest} from '../src/accounts/personal-tools/digital-twin/offline-upgrade-gate.ts';
import { pluginRunScope } from "./helpers/plugin-run.ts";
import {bootstrapBuiltinPlugins} from '../src/plugins/builtin-packages.ts';
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { PersonalControlError, PersonalControlStore, migratePersonalControlToCurrent } from "../src/accounts/personal-tools/control-store.ts";
import { PluginRegistry } from "../src/plugins/registry.ts";
import { createPersonalCredentialDirs } from "../src/accounts/personal-tools/credential-dirs.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "native-accounts-")));
  cleanup.push(() => { const writable=(p:string)=>{chmodSync(p,0o700);for(const e of readdirSync(p,{withFileTypes:true}))if(e.isDirectory())writable(join(p,e.name));};writable(root);rmSync(root, { recursive: true, force: true }); });
  const store = PersonalControlStore.open(root, { isUserEnabled: () => true });
  cleanup.push(() => store.close());
  return { root, store };
}
test("GitHub is an independent account, and old a1/DWS generations remain separate", async () => {
  const f=await nativeFixture("github","exit 0\n");const {store}=f;const user=randomUUID();f.install(user);
  expect(store.accounts(user).map(a => a.provider)).toEqual(["a1", "dws", "github"]);
  const { session } = store.reserveAuthSession(user, "github", 60_000);
  expect(session.provider).toBe("github");
  expect(store.accounts(user).every(a => a.generation === 0)).toBe(true);
});
test("a1 and GitHub auth directories are private and separated by user and generation", () => {
  const { root } = fixture(); const dirs = createPersonalCredentialDirs(root); const a = randomUUID(), b = randomUUID();
  const paths = [dirs.ensureGenerationDir(a, "a1", 1), dirs.ensureGenerationDir(a, "github", 1), dirs.ensureGenerationDir(b, "github", 1)];
  expect(new Set(paths.map(p => p.dir)).size).toBe(3);
  for (const p of paths) expect(statSync(p.dir).mode & 0o777).toBe(0o700);
});

import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { Database } from "bun:sqlite";
import { createNativeAccountRuntime } from "../src/accounts/personal-tools/native-account-runtime.ts";
import { NativeAccountLifecycle } from "../src/accounts/personal-tools/native-account-auth.ts";
import { parseA1Identity } from "../plugins/a1/auth/adapter.ts";
import { parseGithubIdentity, parseGithubCode } from "../plugins/github/auth/adapter.ts";

test("native identity and device prompts accept provider evidence without treating login text as identity", () => {
  expect(parseA1Identity('{"emp_id":"181906","name":"Fixture"}')).toMatchObject({ subjectId: "181906", displayName: "Fixture" });
  expect(parseGithubIdentity('{"id":123,"login":"fixture"}')).toMatchObject({ subjectId: "123", displayName: "fixture" });
  expect(() => parseGithubIdentity('{"success":true}')).toThrow();
  expect(parseGithubCode('! First copy your one-time code: ABCD-1234')).toBe("ABCD-1234");
});

async function nativeFixture(provider: "a1" | "github", script: string) {
  const { root, store } = fixture();
  const binary = join(root, "fake-cli"); writeFileSync(binary, '#!/bin/sh\nset -eu\n' + script, { mode: 0o700 });
  const prefix = provider === "a1" ? "A1" : "GH";
  const runtime = createNativeAccountRuntime({ platformRoot: root, store, provider, env: {
    [`VOXLOOM_${prefix}_BINARY`]: binary, [`VOXLOOM_${prefix}_SHA256`]: createHash("sha256").update(readFileSync(binary)).digest("hex"),
  } });
  const registry = new PluginRegistry(store.plugins());
  bootstrapBuiltinPlugins(store,{}, {[provider]:runtime.binary()});
  const selected=registry.capture(provider)!;const pkg=await registry.resolve(selected.selection.ref);

  const install=(user:string)=>store.installations().setInstalled(user,provider,{installed:true,expectedRevision:0,idempotencyKey:randomUUID()});
  const lifecycle = new NativeAccountLifecycle(store, runtime);
  return { root, store, lifecycle, runtime, install };
}
async function connected(lifecycle: NativeAccountLifecycle, user: string, session: string) {
  const end = Date.now() + 8000;
  for (;;) {
    const view = lifecycle.authSession(user, session);
    if (view.status === "connected" || view.status === "failed" || view.status === "cancelled") return view;
    if (Date.now() > end) throw new Error("login timeout");
    await Bun.sleep(10);
  }
}
test("real native GitHub child binds only its user's generation and supports check and revoke", async () => {
  const f = await nativeFixture("github", `case "$1 $2" in
    'auth login') printf '! First copy your one-time code: ABCD-1234\\n' >&2; printf 'github-private-fixture' > "$GH_CONFIG_DIR/hosts.yml" ;;
    'api --hostname') printf '{"id":123,"login":"fixture"}' ;;
    *) exit 4 ;;
  esac\n`);
  try {
    const a = randomUUID(), b = randomUUID();
    f.install(a);const session = await f.lifecycle.authorize(a);
    expect((await connected(f.lifecycle, a, session.sessionId)).status).toBe("connected");
    expect(f.store.accounts(a).find(account => account.provider === "github")).toMatchObject({ state: "connected", identity: { subjectId: "123" } });
    expect(f.store.accounts(b).find(account => account.provider === "github")).toMatchObject({ state: "not_connected" });
    expect(await f.lifecycle.check(a)).toMatchObject({ state: "connected", capabilities: [{ id: "github", ready: true }] });
    expect(await f.lifecycle.revoke(a)).toMatchObject({ state: "not_connected", identity: null });
  } finally { await f.lifecycle.drain(); }
});
test("failed native login preserves the previous account and returns a concrete failure code", async () => {
  const f = await nativeFixture("github", 'exit 7\n');
  try {
    const user = randomUUID(); f.install(user);const session = await f.lifecycle.authorize(user);
    expect(await connected(f.lifecycle, user, session.sessionId)).toMatchObject({ status: "failed", errorCode: "github_login_exit_7" });
    expect(f.store.hasUnreleasedProviderClaim(user, "github")).toBe(false);
    expect(f.store.accounts(user).find(a => a.provider === "github")!.state).toBe("not_connected");
  } finally { await f.lifecycle.drain(); }
});

test("v7 migration retains active generations and foreign-key references", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "native-account-migration-"))); cleanup.push(() => { const writable=(p:string)=>{chmodSync(p,0o700);for(const e of readdirSync(p,{withFileTypes:true}))if(e.isDirectory())writable(join(p,e.name));};writable(root);rmSync(root, { recursive: true, force: true }); });
  // Frozen pre-extension schema also works in fresh clones of either independent history.
  const schema = readFileSync(new URL('./fixtures/personal-control-v7.sql', import.meta.url), 'utf8');
  const dir = join(root, 'control'); mkdirSync(dir, { mode: 0o700 });
  const actual = join(dir, 'personal-tools.sqlite');
  const user = randomUUID(), identity = JSON.stringify({ subjectId: "original", displayName: "Original", organizationId: null });
  const db = new Database(actual); db.exec(schema);
  db.query("INSERT INTO personal_accounts(user_id,provider,counter,generation,state,identity_json,capabilities_json) VALUES(?,'a1',1,1,'connected',?,?)").run(user, identity, JSON.stringify([{ id: "a1", ready: true, reason: null }, { id: "acode", ready: true, reason: null }]));
  db.query("INSERT INTO personal_provider_fences(user_id,provider,counter) VALUES(?,'a1',1)").run(user);
  db.query("INSERT INTO personal_provider_claims(ticket,owner_nonce,user_id,provider,fence,purpose,phase,created_at) VALUES('old-ticket','old-owner',?,'a1',1,'health','reserved',1)").run(user);
  const before=db.serialize();
  expect(()=>runOfflineGateForTest(db,root,()=>({supported:true,servicesDisabledAndStopped:true,otherDatabaseHolders:[],oldWorkers:[]}),()=>migratePersonalControlToCurrent(db))).toThrow('twin_upgrade_durable_work_outstanding');
  expect(db.serialize()).toEqual(before);
  // Pure SQL preservation test only; an occupied production database remains ineligible for upgrade.
  db.transaction(()=>migratePersonalControlToCurrent(db)).immediate();
  db.close(); chmodSync(actual, 0o600);
  const store = PersonalControlStore.open(root, { isUserEnabled: () => true });
  try {
    expect(store.accounts(user).map(a => a.provider)).toContain("github");
    expect(store.accounts(user).find(a => a.provider === "a1")).toMatchObject({ state: "connected", generation: 1, identity: { subjectId: "original" } });
    expect(store.hasUnreleasedProviderClaim(user, "a1")).toBe(true);
    const check = new Database(actual, { readonly: true }); try { expect(check.query("PRAGMA foreign_key_check").all()).toEqual([]); } finally { check.close(); }
  } finally { store.close(); }
});

async function waiting(lifecycle: NativeAccountLifecycle, user: string, id: string) {
  for (let n = 0; n < 500; n++) {
    const view = lifecycle.authSession(user, id);
    if (view.status === "awaiting_user") return view;
    if (view.status === "failed") throw new Error(view.errorCode!);
    await Bun.sleep(10);
  }
  throw new Error("prompt timeout");
}
test("a1 callback is owner-bound, once-only, and cancellation closes the native child", async () => {
  let calls = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => { calls++; return new Response("ok"); } });
  const redirect = `http://127.0.0.1:${server.port}/callback`;
  const query = new URLSearchParams({ client_id: "fixture", code_challenge: "a".repeat(43), code_challenge_method: "S256", redirect_uri: redirect, response_type: "code", scope: "fixture", state: "fixture-state" });
  const f = await nativeFixture("a1", `printf '%s\\n' 'Opening browser for BUC login...' 'Could not open browser. Please visit:' 'https://login.alibaba-inc.com/oauth2/auth.htm?${query}' 'Waiting for authorization...'\nsleep 60\n`);
  try {
    const user = randomUUID(); f.install(user);const session = await f.lifecycle.authorize(user);
    await waiting(f.lifecycle, user, session.sessionId);
    const callback = `${redirect}?state=fixture-state&code=fixture-code`;
    await expect(f.lifecycle.callback(randomUUID(), session.sessionId, callback)).rejects.toThrow();
    await expect(f.lifecycle.callback(user, session.sessionId, `${redirect}?state=wrong&code=fixture-code`)).rejects.toThrow();
    expect(calls).toBe(0);
    await f.lifecycle.callback(user, session.sessionId, callback);
    const replay = f.lifecycle.callback(user, session.sessionId, callback);
    await expect(replay).rejects.toBeInstanceOf(PersonalControlError);
    await expect(replay).rejects.toMatchObject({ code: "CONFLICT" });
    expect(calls).toBe(1);
    await f.lifecycle.cancelAuth(user, session.sessionId);
    expect(f.store.hasUnreleasedProviderClaim(user, "a1")).toBe(false);
    expect(f.lifecycle.authSession(user, session.sessionId).status).toBe("cancelled");
    await expect(f.lifecycle.callback(user, session.sessionId, callback)).rejects.toThrow();
  } finally { server.stop(true); await f.lifecycle.drain(); }
});
test("native facade rejects another provider's session with typed control errors", async () => {
  const f = await nativeFixture("github", "exit 0\n");
  const runtime = createNativeAccountRuntime({ platformRoot: f.root, store: f.store, provider: "a1", env: {} });
  const a1 = new NativeAccountLifecycle(f.store, runtime);
  try {
    const user = randomUUID(); f.install(user);
    const { session } = f.store.reserveAuthSession(user, "github", 60_000);
    let error: unknown;
    try { a1.authSession(user, session.sessionId); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(PersonalControlError);
    expect(error).toMatchObject({ code: "NOT_FOUND" });
    const callback = a1.callback(user, session.sessionId, "unused");
    await expect(callback).rejects.toBeInstanceOf(PersonalControlError);
    await expect(callback).rejects.toMatchObject({ code: "CONFLICT" });
  } finally { await a1.drain(); await f.lifecycle.drain(); }
});
test("expired a1 authorization cannot forward a callback", async () => {
  const query = new URLSearchParams({ client_id: "fixture", code_challenge: "a".repeat(43), code_challenge_method: "S256", redirect_uri: "http://127.0.0.1:12345/callback", response_type: "code", scope: "fixture", state: "fixture-state" });
  const f = await nativeFixture("a1", `printf '%s\\n' 'Opening browser for BUC login...' 'Could not open browser. Please visit:' 'https://login.alibaba-inc.com/oauth2/auth.htm?${query}' 'Waiting for authorization...'\nsleep 60\n`);
  try {
    const user = randomUUID(); f.install(user);const session = await f.lifecycle.authorize(user);
    await waiting(f.lifecycle, user, session.sessionId);
    f.store.stopAuthSession(user, session.sessionId, "expired", "a1_auth_expired");
    await expect(f.lifecycle.callback(user, session.sessionId, "http://127.0.0.1:12345/callback?state=fixture-state&code=fixture-code")).rejects.toThrow();
    expect(f.lifecycle.authSession(user, session.sessionId)).toMatchObject({ status: "expired", errorCode: "a1_auth_expired" });
  } finally { await f.lifecycle.drain(); }
});

test("revoke waits for an aborted health check and still removes credentials", async () => {
  const f = await nativeFixture("github", `case "$1 $2" in
    'auth login') printf 'fixture' > "$GH_CONFIG_DIR/hosts.yml" ;;
    'api --hostname') if [ -f "$GH_CONFIG_DIR/checked" ]; then printf 'started' > "$GH_CONFIG_DIR/check-started"; sleep 60; fi; touch "$GH_CONFIG_DIR/checked"; printf '{"id":123,"login":"fixture"}' ;;
  esac\n`);
  try {
    const user = randomUUID(); f.install(user);const session = await f.lifecycle.authorize(user);
    expect((await connected(f.lifecycle, user, session.sessionId)).status).toBe("connected");
    const directory = f.runtime.dirs.ensureGenerationDir(user, "github", 1);
    const check = f.lifecycle.check(user).catch(() => {});
    for (let i = 0; i < 500; i++) {
      try { readFileSync(join(directory.config, "check-started")); break; } catch { await Bun.sleep(10); }
    }
    expect(await f.lifecycle.revoke(user)).toMatchObject({ state: "not_connected" });
    await check;
    expect(f.store.hasUnreleasedProviderClaim(user, "github")).toBe(false);
    expect(() => statSync(directory.dir)).toThrow();
  } finally { await f.lifecycle.drain(); }
});

import { createNativeCliHost } from "../src/accounts/personal-tools/native-cli-host.ts";
import { createDwsProviderRuntime } from "../src/accounts/personal-tools/provider-runtime.ts";
test("bound a1 executes native commands in each user's generation and returns concrete failures", async () => {
  const f = await nativeFixture("a1", `case "$1" in
    inspect) cat "$A1_CONFIG_DIR/marker"; printf '%s' "$A1_AUTH_PROVIDER" >&2 ;;
    fail) echo 'workitem_not_found: fixture-123' >&2; exit 23 ;;
    *) exit 9 ;;
  esac\n`);
  const dws = createDwsProviderRuntime({ platformRoot: f.root, store: f.store, env: {} });
  const host = createNativeCliHost({ store: f.store, runtime: dws, a1: () => f.runtime });
  const users = [randomUUID(), randomUUID()];
  for (const [index, user] of users.entries()) {
    f.install(user);const claim = f.store.claimProvider(user, "a1", "auth");
    const attempt = randomUUID(), candidate = f.store.beginCandidate(claim, attempt);
    const paths=f.runtime.dirs.ensureGenerationDir(user,"a1",candidate.generation);mkdirSync(join(paths.dir,"a1"),{mode:0o700});
    writeFileSync(join(f.runtime.dirs.root, user, "a1", `generation-${candidate.generation}`, "a1", "marker"), `user-${index}`, { mode: 0o600 });
    f.store.activateCandidate(claim, attempt, candidate.generation, { subjectId: `subject-${index}`, displayName: "Fixture", organizationId: null }, [{ id: "a1", ready: true, reason: null }, { id: "acode", ready: true, reason: null }]);
    f.store.releaseClaim(claim);
  }
  const execute = (userId: string, argv: string[]) => host.execute({ userId, cli: "a1", argv, signal: new AbortController().signal, deadlineAt: Date.now() + 8000, runTag: randomUUID(), runScope:pluginRunScope(f.store,userId) });
  try {
    for (const [index, user] of users.entries()) {
      expect(await execute(user, ["inspect"])).toMatchObject({ status: "completed", returncode: 0, stdout: `user-${index}`, stderr: "buc" });
      expect(f.store.hasUnreleasedProviderClaim(user, "a1")).toBe(false);
    }
    expect(await execute(users[0]!, ["fail"])).toMatchObject({ status: "failed", returncode: 23, stderr: "workitem_not_found: fixture-123\n" });
    expect(await execute(randomUUID(), ["inspect"])).toMatchObject({ status: "failed", reason: "plugin_command_refused" });
    expect(await execute(users[0]!, ["--profile=someone-else", "inspect"])).toMatchObject({ reason: "native_cli_arg_forbidden" });
  } finally { await f.runtime.shutdown(); await dws.shutdown(); }
});

test("bound GitHub runs arbitrary native gh commands with isolated credentials and concrete errors", async () => {
  const f = await nativeFixture("github", `case "$1" in
    inspect) sed -n 's/.*oauth_token: //p' "$GH_CONFIG_DIR/hosts.yml" | head -1; printf '%s' "$GH_PROMPT_DISABLED" >&2 ;;
    fail) echo 'GraphQL: Could not resolve repository fixture/missing' >&2; exit 4 ;;
    *) exit 9 ;;
  esac\n`);
  const dws = createDwsProviderRuntime({ platformRoot: f.root, store: f.store, env: {} });
  const host = createNativeCliHost({ store: f.store, runtime: dws, github: () => f.runtime });
  const users = [randomUUID(), randomUUID()];
  for (const [index, user] of users.entries()) {
    f.install(user);const claim = f.store.claimProvider(user, "github", "auth");
    const attempt = randomUUID(), candidate = f.store.beginCandidate(claim, attempt);
    const environment = {XDG_CONFIG_HOME:f.runtime.dirs.ensureGenerationDir(user,"github",candidate.generation).config};
    writeFileSync(join(environment.XDG_CONFIG_HOME, "hosts.yml"), `github.com:\n  oauth_token: fake-github-secret-${index}\n  users:\n    fixture:\n      oauth_token: fake-github-secret-${index}\n`, { mode: 0o600 });
    f.store.activateCandidate(claim, attempt, candidate.generation, { subjectId: `github-${index}`, displayName: "Fixture", organizationId: null }, [{ id: "github", ready: true, reason: null }]);
    f.store.releaseClaim(claim);
  }
  const execute = (userId: string, argv: string[]) => host.execute({ userId, cli: "gh", argv, signal: new AbortController().signal, deadlineAt: Date.now() + 8000, runTag: randomUUID(), runScope:pluginRunScope(f.store,userId) });
  try {
    for (const [index, user] of users.entries()) {
      expect(await execute(user, ["inspect"])).toMatchObject({ status: "completed", returncode: 0, stdout: "[redacted]\n", stderr: "1" });
      expect(f.store.hasUnreleasedProviderClaim(user, "github")).toBe(false);
    }
    expect(await execute(users[0]!, ["fail"])).toMatchObject({ status: "failed", returncode: 4, stderr: "GraphQL: Could not resolve repository fixture/missing\n" });
    expect(await execute(randomUUID(), ["inspect"])).toMatchObject({ reason: "plugin_command_refused" });
    expect(await execute(users[0]!, ["auth", "token"])).toMatchObject({ reason: "github_auth_managed_in_accounts" });
    expect(await execute(users[0]!, ["auth", "status", "--show-token"])).toMatchObject({ reason: "github_auth_managed_in_accounts" });
    expect(await execute(users[0]!, ["auth", "switch", "--user", "another"])).toMatchObject({ reason: "github_auth_managed_in_accounts" });
    for (const argv of [["auth", "status", "--show-token=true"], ["auth", "status", "-at"]]) expect(await execute(users[0]!, argv)).toMatchObject({ reason: "github_auth_managed_in_accounts" });
    expect(await execute(users[0]!, ["alias", "set", "reveal", "auth token"])).toMatchObject({ reason: "github_host_extension_unavailable" });
    const environment = {XDG_CONFIG_HOME:f.runtime.dirs.ensureGenerationDir(users[0]!,"github",1).config};
    writeFileSync(join(environment.XDG_CONFIG_HOME, "config.yml"), "aliases:\n  reveal: auth token\n  issue mine: auth logout\n", { mode: 0o600 });
    expect(await execute(users[0]!, ["reveal"])).toMatchObject({ reason: "github_host_extension_unavailable" });
    expect(await execute(users[0]!, ["issue", "mine"])).toMatchObject({ reason: "github_host_extension_unavailable" });
  } finally { await f.runtime.shutdown(); await dws.shutdown(); }
});
test('native CLI login success without verified identity preserves the previous binding',async()=>{
 const f=await nativeFixture('github',`case "$1 $2" in
  'auth login') exit 0 ;;
  'api --hostname') case "$HOME" in *generation-2*) printf '{"success":true}' ;; *) printf '{"id":123,"login":"fixture"}' ;; esac ;;
 esac\n`);
 try{const user=randomUUID();f.install(user);const first=await f.lifecycle.authorize(user);
 expect((await connected(f.lifecycle,user,first.sessionId)).status).toBe('connected');
 const previous=f.store.accounts(user).find(a=>a.provider==='github')!;
 const second=await f.lifecycle.authorize(user);expect(await connected(f.lifecycle,user,second.sessionId)).toMatchObject({status:'failed',errorCode:'github_identity_unparsed'});
 expect(f.store.accounts(user).find(a=>a.provider==='github')!.generation).toBe(previous.generation);
 }finally{await f.lifecycle.drain();}
});
