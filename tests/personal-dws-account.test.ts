import {removeBuiltinFixture} from './helpers/plugin-builtins.ts';
import {PersonalControlStore} from '../src/accounts/personal-tools/control-store.ts';
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlError } from "../src/accounts/personal-tools/control-store.ts";
import { createPersonalCredentialDirs } from "../src/accounts/personal-tools/credential-dirs.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { createDwsProviderRuntime } from "../src/accounts/personal-tools/provider-runtime.ts";

const USER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const CODE = "ABCD-EFGH";
const roots: string[] = [];
const services: PersonalToolsService[] = [];
const pinnedEnv: Array<Record<string, string | undefined>> = [];

/**
 * FAKE DWS binary. The script is fixed (its SHA-256 is computed in the test); behaviour comes from tiny mode files
 * next to it: login / self / status / profile. Every call is appended to calls.log as "<argv>|<DWS_CONFIG_DIR>".
 */
function fakeScript(dir: string): string {
  return `#!/bin/sh
D="${dir}"
echo "$*|$DWS_CONFIG_DIR" >> "$D/calls.log"
mode() { cat "$D/$1" 2>/dev/null || echo ok; }
if [ "$1" = "--profile" ]; then PROFILE="$2"; shift 2; fi
prompt() { cat <<'PROMPT' >&2
● Step 1: Requesting device authorization code...

  authorization code: ${CODE}
  Authorization code will expire in 300 seconds.

  Authorization link (code included):
https://login.dingtalk.com/oauth2/device/verify.htm?user_code=${CODE}&caller=dws

  Link for entering the code manually:
https://login.dingtalk.com/oauth2/device/verify.htm

● Step 2: Waiting for user authorization...
  (polling every 2 seconds)

PROMPT
}
case "$1 $2" in
  "auth login")
    prompt
    case "$(mode login)" in
      renewed) sleep 0.3
        printf '● Step 1: Requesting device authorization code...\\n\\n  authorization code: WXYZ-9999\\n' >&2
        sleep 20 ;;
      slow) sleep 30 ;;
      fail) sleep 0.2; echo "login failed (secret-ish detail)" >&2; exit 3 ;;
      badjson) sleep 0.2; echo 'not json' ;;
      *) sleep 0.4; echo '{"success":true,"authenticated":true,"corp_id":"corp1","user_id":"user1"}' ;;
    esac ;;
  "profile list")
    case "$(mode profile)" in
      fail) exit 4 ;;
      *) echo '{"success":true,"currentProfile":"corp1:user1","profiles":[{"profile":"corp1:user1","corpId":"corp1","userId":"user1","isCurrent":true}]}' ;;
    esac ;;
  "auth status")
    case "$(mode status)" in
      fail) echo "expired" >&2; exit 2 ;;
      *) echo '{"authenticated":true,"profile":"'"$PROFILE"'"}' ;;
    esac ;;
  "contact user")
    case "$(mode self)" in
      mismatch) echo '{"result":[{"corpId":"corp1","userId":"user2","orgUserName":"别人"}]}' ;;
      fail) exit 5 ;;
      *) echo '{"result":[{"corpId":"corp1","userId":"user1","orgUserName":"林舟"}]}' ;;
    esac ;;
  *) echo "unexpected: $*" >&2; exit 9 ;;
esac
`;
}
function setup(options: { configured?: boolean; lifetimeMs?: number; mutate?: (script: string) => string } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-dws-account-"))); roots.push(root);
  const fake = join(root, "fake"); mkdirSync(fake, { mode: 0o755 });
  const body = (options.mutate ?? ((s) => s))(fakeScript(fake));
  const binary = join(fake, "dws"); writeFileSync(binary, body); chmodSync(binary, 0o755);
  const sha = createHash("sha256").update(fakeScript(fake)).digest("hex");
  const env: Record<string, string> = options.configured === false ? {} : { VOXLOOM_DWS_BINARY: binary, VOXLOOM_DWS_SHA256: sha };
  // The service bootstraps builtin plugins from process.env, so a real a1/github/dws on this
  // machine would be discovered and make the unconfigured expectations unreachable.
  const absent = join(root, "absent");
  const pinned: Record<string, string> = { VOXLOOM_A1_BINARY: absent, VOXLOOM_GH_BINARY: absent };
  if (options.configured === false || options.mutate !== undefined) pinned.VOXLOOM_DWS_BINARY = absent;
  const prior: Record<string, string | undefined> = {};
  for (const key of Object.keys(pinned)) { prior[key] = process.env[key]; process.env[key] = pinned[key]; }
  pinnedEnv.push(prior);
  const outcomes: Array<Record<string, unknown>> = [];
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true, resolveAgent: () => null,
    dws: { create: (store) => {
      const runtime = createDwsProviderRuntime({ platformRoot: root, store, env });
      for (const host of new Set([runtime.host, runtime.capturedHost].filter((host) => host !== undefined))) {
        const run = host.run.bind(host);
        host.run = async (input) => {
          try {
            const outcome = await run(input);
            outcomes.push({ ...outcome, stdout: outcome.stdout.slice(-1600), stderr: outcome.stderr.slice(-1600) });
            return outcome;
          } catch (error) { outcomes.push({ error: String(error) }); throw error; }
        };
      }
      return runtime;
    }, ...(options.lifetimeMs ? { lifetimeMs: options.lifetimeMs } : {}) },
  });
  const grants=PersonalControlStore.open(root,{isUserEnabled:()=>true});
  for(const user of [USER,OTHER])for(const plugin of ['a1','github','dws'])grants.installations().setInstalled(user,plugin,{installed:true,expectedRevision:0,idempotencyKey:'fixture-install'});grants.close();
  services.push(service);
  const mode = (name: string, value: string) => writeFileSync(join(fake, name), value);
  const calls = () => (existsSync(join(fake, "calls.log")) ? readFileSync(join(fake, "calls.log"), "utf8").split("\n").filter(Boolean) : []);
  const genDir = (user: string, n: number) => join(root, "personal-auth", user, "dws", `generation-${n}`);
  return { root, service, mode, calls, genDir, fake, diagnostics: () => JSON.stringify({ calls: calls(), outcomes: outcomes.slice(-3) }) };
}
async function until<T>(read: () => Promise<T> | T, done: (value: T) => boolean, label: string, timeout = 8000): Promise<T> {
  const end = Date.now() + timeout; let value = await read();
  while (!done(value)) {
    if (Date.now() > end) throw new Error("timeout waiting for " + label + ": " + JSON.stringify(value));
    await new Promise((resolve) => setTimeout(resolve, 25)); value = await read();
  }
  return value;
}
const TERMINAL = new Set(["connected", "failed", "expired", "cancelled"]);
const settle = (s: PersonalToolsService, user: string, id: string) => until(() => s.authSession(user, id), (v) => TERMINAL.has(v.status), "terminal session");
const dws = async (s: PersonalToolsService, user = USER) => (await s.accounts(user)).find((a) => a.provider === "dws")!;
async function connect(t: ReturnType<typeof setup>) {
  const session = await t.service.authorize(USER, "dws");
  return settle(t.service, USER, session.sessionId);
}
async function denied(promise: Promise<unknown>, code: PersonalControlError["code"]) {
  const error = await promise.then(() => null, (caught) => caught);
  expect(error).toBeInstanceOf(PersonalControlError);
  expect((error as PersonalControlError).code).toBe(code);
}
afterEach(async () => {
  for (const prior of pinnedEnv.splice(0)) {
    for (const [key, value] of Object.entries(prior)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
  for (const service of services.splice(0)) { await service.drain(); service.close(); }
  for (const root of roots.splice(0)) removeBuiltinFixture(root);
});

describe("DWS connect", () => {
  test("device code flow reaches connected with a verified identity", async () => {
    const t = setup();
    const started = await t.service.authorize(USER, "dws");
    expect(started).toMatchObject({ provider: "dws", step: null, errorCode: null });
    expect(["starting", "awaiting_user"]).toContain(started.status);
    const waiting = await until(() => t.service.authSession(USER, started.sessionId), (v) => v.status === "awaiting_user", "awaiting_user");
    expect(waiting.step).toEqual({
      kind: "dws_device", userCode: CODE, verificationUrl: "https://login.dingtalk.com/oauth2/device/verify.htm",
      verificationCompleteUrl: `https://login.dingtalk.com/oauth2/device/verify.htm?user_code=${CODE}&caller=dws`,
    });
    // expiresAt = min(session deadline, now + challenge expiry): about five minutes, never beyond fifteen.
    expect(waiting.expiresAt).toBeGreaterThan(Date.now() + 200_000);
    expect(waiting.expiresAt).toBeLessThanOrEqual(Date.now() + 301_000);
    const done = await settle(t.service, USER, started.sessionId);
    expect(done).toEqual({ sessionId: started.sessionId, provider: "dws", status: "connected", expiresAt: expect.any(Number), step: null, errorCode: null });
    const account = await dws(t.service);
    expect(account).toMatchObject({
      state: "connected", generation: 1, identity: { subjectId: "user1", displayName: "林舟", organizationId: "corp1" },
      capabilities: [{ id: "dws", ready: true, reason: null }], runtime: { runMode: "unsandboxed", ready: true, reason: null },
    });
    const calls = t.calls();
    expect(calls).toHaveLength(3);
    expect(calls[0]).toBe(`auth login --device --no-browser --format json|${t.genDir(USER, 1)}/config`);
    expect(calls[1]).toBe(`profile list --format json|${t.genDir(USER, 1)}/config`);
    expect(calls[2]).toBe(`--profile corp1:user1 contact user get-self --format json|${t.genDir(USER, 1)}/config`);
    expect(existsSync(t.genDir(USER, 1))).toBe(true);
    // No raw challenge in the durable store.
    expect(readFileSync(join(t.root, "control/personal-tools.sqlite")).toString("latin1")).not.toContain(CODE);
  });

  test("a double authorize returns the existing live session and starts one login", async () => {
    const t = setup(); t.mode("login", "slow");
    const [a, b] = await Promise.all([t.service.authorize(USER, "dws"), t.service.authorize(USER, "dws")]);
    expect(b.sessionId).toBe(a.sessionId);
    await until(() => t.service.authSession(USER, a.sessionId), (v) => v.status === "awaiting_user", "awaiting_user");
    expect((await t.service.authorize(USER, "dws")).sessionId).toBe(a.sessionId);
    expect(t.calls().filter((c) => c.startsWith("auth login"))).toHaveLength(1);
    await t.service.cancelAuth(USER, a.sessionId);
  });

  test("a session is invisible to other users", async () => {
    const t = setup(); t.mode("login", "slow");
    const mine = await t.service.authorize(USER, "dws");
    await denied(t.service.authSession(OTHER, mine.sessionId), "NOT_FOUND");
    await denied(t.service.cancelAuth(OTHER, mine.sessionId), "NOT_FOUND");
    expect((await t.service.authSession(USER, mine.sessionId)).status).not.toBe("cancelled");
    await t.service.cancelAuth(USER, mine.sessionId);
  });

  test.each(["a1", "github"] as const)("unconfigured %s cannot authorize or check, but revoke remains idempotent", async (provider) => {
    const t = setup();
    await denied(t.service.authorize(USER, provider), "UNAVAILABLE");
    await denied(t.service.check(USER, provider), "CONFLICT");
    for (let retry = 0; retry < 2; retry++) {
      expect(await t.service.revoke(USER, provider)).toMatchObject({
        provider, state: "not_connected", identity: null,
        capabilities: (provider === "a1" ? ["a1", "acode"] : ["github"]).map(id => ({ id, ready: false, reason: "not_connected" })),
        runtime: { ready: false, runMode: "unsandboxed", reason: `${provider}_binary_unconfigured` },
      });
    }
    expect(t.calls()).toEqual([]);
  });

  test.each([
    ["renewed code", { login: "renewed" }, "dws_device_code_renewed"],
    ["login failure", { login: "fail" }, "dws_login_failed"],
    ["unparsable login output", { login: "badjson" }, "dws_login_failed"],
    ["profile list failure", { profile: "fail" }, "dws_profile_failed"],
    ["identity mismatch", { self: "mismatch" }, "dws_identity_mismatch"],
    ["get-self failure", { self: "fail" }, "dws_identity_failed"],
  ] as const)("%s fails the session, removes the new directory and leaves the prior binding", async (_name, modes, code) => {
    const t = setup();
    const initial = await connect(t);
    expect(initial.status, JSON.stringify(initial) + " " + t.diagnostics()).toBe("connected");
    for (const [name, value] of Object.entries(modes)) t.mode(name, value);
    const second = await t.service.authorize(USER, "dws");
    const failed = await settle(t.service, USER, second.sessionId);
    expect(failed).toMatchObject({ status: "failed", errorCode: code, step: null });
    expect(JSON.stringify(failed)).not.toContain("secret-ish");
    await until(() => existsSync(t.genDir(USER, 2)), (exists) => !exists, "new directory removal");
    expect(existsSync(t.genDir(USER, 1))).toBe(true);
    expect(await dws(t.service)).toMatchObject({ state: "connected", generation: 1, identity: { subjectId: "user1" } });
    // The provider is free again: a clean retry connects as generation 3 and retires generation 1.
    for (const name of Object.keys(modes)) t.mode(name, "ok");
    const retry = await settle(t.service, USER, (await t.service.authorize(USER, "dws")).sessionId);
    expect(retry.status).toBe("connected");
    expect(await dws(t.service)).toMatchObject({ state: "connected", generation: 3 });
    expect(existsSync(t.genDir(USER, 3))).toBe(true);
    expect(existsSync(t.genDir(USER, 1))).toBe(false);
  }, 20_000);

  test("a failure on a first connection leaves the account not connected", async () => {
    const t = setup(); t.mode("login", "fail");
    const failed = await settle(t.service, USER, (await t.service.authorize(USER, "dws")).sessionId);
    expect(failed.status).toBe("failed");
    expect(await dws(t.service)).toMatchObject({ state: "not_connected", generation: 0, identity: null });
    await until(() => existsSync(t.genDir(USER, 1)), (exists) => !exists, "directory removal");
  });

  test("cancel kills the login, removes the directory and frees the provider", async () => {
    const t = setup(); t.mode("login", "slow");
    const started = await t.service.authorize(USER, "dws");
    await until(() => t.service.authSession(USER, started.sessionId), (v) => v.status === "awaiting_user", "awaiting_user");
    expect(existsSync(t.genDir(USER, 1))).toBe(true);
    await t.service.cancelAuth(USER, started.sessionId);
    expect(await t.service.authSession(USER, started.sessionId)).toMatchObject({ status: "cancelled", step: null, errorCode: null });
    expect(existsSync(t.genDir(USER, 1))).toBe(false);
    t.mode("login", "ok");
    expect((await settle(t.service, USER, (await t.service.authorize(USER, "dws")).sessionId)).status).toBe("connected");
    // Cancelling a finished session is harmless.
    await t.service.cancelAuth(USER, started.sessionId);
  });

  test("the absolute deadline expires a stuck login", async () => {
    const t = setup({ lifetimeMs: 1200 }); t.mode("login", "slow");
    const started = await t.service.authorize(USER, "dws");
    const view = await settle(t.service, USER, started.sessionId);
    expect(view).toMatchObject({ status: "expired", step: null, errorCode: "dws_auth_expired" });
    await until(() => existsSync(t.genDir(USER, 1)), (exists) => !exists, "directory removal");
    expect(await dws(t.service)).toMatchObject({ state: "not_connected" });
  });

  test("a pre-existing generation directory is refused and left alone", async () => {
    const t = setup();
    createPersonalCredentialDirs(t.root).ensureGenerationDir(USER, "dws", 1);
    const view = await settle(t.service, USER, (await t.service.authorize(USER, "dws")).sessionId);
    expect(view).toMatchObject({ status: "failed", errorCode: "dws_credential_dir_exists" });
    expect(existsSync(t.genDir(USER, 1))).toBe(true);
    expect(t.calls()).toEqual([]);
  });
});

describe("DWS readiness", () => {
  test("an unconfigured binary is shown as not ready with its reason and cannot authorize", async () => {
    const t = setup({ configured: false });
    expect(await dws(t.service)).toMatchObject({ state: "not_connected", runtime: { runMode: "unsandboxed", ready: false, reason: "dws_binary_unconfigured" } });
    await denied(t.service.authorize(USER, "dws"), "UNAVAILABLE");
    await denied(t.service.check(USER, "dws"), "CONFLICT");
    expect(existsSync(join(t.root, "personal-auth"))).toBe(false);
  });

  test("a binary that no longer matches its pinned hash makes DWS not ready", async () => {
    const t = setup({ mutate: (s) => s + "# tampered\n" });
    expect((await dws(t.service)).runtime).toEqual({ runMode: "unsandboxed", ready: false, reason: "dws_binary_mismatch" });
    await denied(t.service.authorize(USER, "dws"), "UNAVAILABLE");
  });

  test("all providers expose their own capabilities and configured runtime readiness", async () => {
    const t = setup();
    expect((await t.service.accounts(USER)).map(({ provider, state, capabilities, runtime }) => ({ provider, state, capabilities, runtime }))).toEqual([
      { provider: "a1", state: "not_connected", capabilities: [{ id: "a1", ready: false, reason: "not_connected" }, { id: "acode", ready: false, reason: "not_connected" }], runtime: { ready: false, runMode: "unsandboxed", reason: "a1_binary_unconfigured" } },
      { provider: "dws", state: "not_connected", capabilities: [{ id: "dws", ready: false, reason: "not_connected" }], runtime: { ready: true, runMode: "unsandboxed", reason: null } },
      { provider: "github", state: "not_connected", capabilities: [{ id: "github", ready: false, reason: "not_connected" }], runtime: { ready: false, runMode: "unsandboxed", reason: "github_binary_unconfigured" } },
    ]);
  });
});

describe("DWS check", () => {
  test("verified refreshes health through auth status and get-self", async () => {
    const t = setup(); await connect(t);
    const view = await t.service.check(USER, "dws");
    expect(view).toMatchObject({ state: "connected", generation: 1, capabilities: [{ id: "dws", ready: true, reason: null }], runtime: { ready: true } });
    expect(t.calls().slice(3)).toEqual([
      `--profile corp1:user1 auth status --format json|${t.genDir(USER, 1)}/config`,
      `--profile corp1:user1 contact user get-self --format json|${t.genDir(USER, 1)}/config`,
    ]);
    // The provider claim was released: a second check works.
    await t.service.check(USER, "dws");
  });

  test("a different principal records identity_mismatch and keeps the binding", async () => {
    const t = setup(); await connect(t); t.mode("self", "mismatch");
    const view = await t.service.check(USER, "dws");
    expect(view.capabilities).toEqual([{ id: "dws", ready: false, reason: "identity_mismatch" }]);
    expect(view).toMatchObject({ state: "connected", generation: 1, identity: { subjectId: "user1" } });
  });

  test("a failing auth status marks the capability unavailable", async () => {
    const t = setup(); await connect(t); t.mode("status", "fail");
    const view = await t.service.check(USER, "dws");
    expect(view.capabilities).toEqual([{ id: "dws", ready: false, reason: "unavailable" }]);
    t.mode("status", "ok");
    expect((await t.service.check(USER, "dws")).capabilities[0]!.ready).toBe(true);
  });

  test("an account that is not connected cannot be checked", async () => {
    const t = setup();
    await denied(t.service.check(USER, "dws"), "CONFLICT");
  });
});

describe("DWS revoke", () => {
  test("removes the credential directories and returns to not connected", async () => {
    const t = setup(); await connect(t);
    expect(existsSync(join(t.root, "personal-auth", USER, "dws"))).toBe(true);
    const view = await t.service.revoke(USER, "dws");
    expect(view).toMatchObject({ state: "not_connected", identity: null });
    expect(existsSync(join(t.root, "personal-auth", USER, "dws"))).toBe(false);
    // Reconnecting uses a fresh, higher generation.
    expect((await connect(t)).status).toBe("connected");
    expect((await dws(t.service)).generation).toBeGreaterThan(1);
  });

  test("revoking during a live connection stops it and cleans up", async () => {
    const t = setup(); t.mode("login", "slow");
    const started = await t.service.authorize(USER, "dws");
    await until(() => t.service.authSession(USER, started.sessionId), (v) => v.status === "awaiting_user", "awaiting_user");
    const view = await t.service.revoke(USER, "dws");
    expect(view).toMatchObject({ state: "not_connected" });
    expect((await t.service.authSession(USER, started.sessionId)).status).toBe("cancelled");
    expect(existsSync(join(t.root, "personal-auth", USER, "dws"))).toBe(false);
  });

  test("revoking an account that was never connected is harmless", async () => {
    const t = setup();
    expect(await t.service.revoke(USER, "dws")).toMatchObject({ state: "not_connected" });
  });
});

test('a corrupt retained adapter still permits local revoke through the service facade',async()=>{
 const t=setup();expect((await connect(t)).status).toBe('connected');
 const store=PersonalControlStore.open(t.root,{isUserEnabled:()=>true});
 const active=store.plugins().active('dws')!,pkg=store.plugins().version({pluginId:'dws',version:active.version!,digest:active.digest!}).pkg;store.close();
 const adapter=join(pkg.root,pkg.definition.auth!.adapter);chmodSync(adapter,0o600);writeFileSync(adapter,'corrupt synthetic adapter');
 expect(await t.service.revoke(USER,'dws')).toMatchObject({state:'not_connected',identity:null});expect(existsSync(t.genDir(USER,1))).toBe(false);
});
