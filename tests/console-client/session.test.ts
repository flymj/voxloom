import { afterEach, describe, expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { LoginInput, SessionView, StoragePort } from "../../src/admin/console/client/core/session.ts";
import { readSnapshot, savedLoginMatches } from "../../src/admin/console/client/core/session-storage.ts";

const root = resolve(import.meta.dir, "../..");
const client = join(root, "src/admin/console/client");
const keys = { mode: "voxloom.console.auth-mode", token: "voxloom.console.token", epoch: "voxloom.console.logout-epoch", record: "voxloom.console.saved-login-epoch" };
const secret = "operator-secret-never-in-view";
const user = { userId: "account-a", username: "alice", displayName: "Alice", enabled: true };
const account = { operator: false, user };
const operator = { operator: true, user: null };
const temporary: string[] = [];
async function module() {
  // RED is an assertion about missing implementation, not an import failure.
  expect(await Bun.file(join(client, "core/session.ts")).exists()).toBe(true);
  expect(await Bun.file(join(client, "core/session-storage.ts")).exists()).toBe(true);
  return import("../../src/admin/console/client/core/session.ts");
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function storage() {
  const data = new Map<string, string>();
  const writes: string[] = [];
  // Attempt log with values: persistence order is asserted, not inferred.
  const ops: Array<{ op: "set" | "remove"; key: string; value: string | null }> = [];
  let readFault = "", writeFault = "";
  let hook: (key: string) => void = () => {};
  let intercept: (op: "set" | "remove", key: string, value: string | null) => void = () => {};
  let readHook: (key: string) => void = () => {};
  const port: StoragePort = {
    // readHook runs before the lookup so a reentrant read observes the switch.
    getItem(key) { if (readFault === key || readFault === "*") throw new Error(secret); readHook(key); return data.get(key) ?? null; },
    setItem(key, value) { writes.push(key); ops.push({ op: "set", key, value }); intercept("set", key, value); if (writeFault === key || writeFault === "*") throw new Error(secret); data.set(key, value); hook(key); },
    removeItem(key) { writes.push(key); ops.push({ op: "remove", key, value: null }); intercept("remove", key, null); if (writeFault === key || writeFault === "*") throw new Error(secret); data.delete(key); hook(key); },
  };
  return { data, writes, ops, port, failRead(key: string) { readFault = key; }, failWrite(key: string) { writeFault = key; }, onWrite(fn: typeof hook) { hook = fn; },
    beforeWrite(fn: typeof intercept) { intercept = fn; }, onRead(fn: typeof readHook) { readHook = fn; } };
}
const fingerprint = (value: string) => value ? new Bun.CryptoHasher("sha256").update(value).digest("hex") : "";
const plan = (s: ReturnType<typeof storage>) => s.ops.map(entry => [entry.op, entry.key, entry.value]);
const record = (epoch: string, mode: "account" | "operator", token: string, id: string) => JSON.stringify({ epoch, mode, tokenHash: mode === "operator" ? fingerprint(token) : "", id });
// "Armed but record missing" is the torn state auto-restore must never see.
const armedWithoutRecord = (s: ReturnType<typeof storage>) => {
  const snapshot = readSnapshot(s.port);
  return (snapshot.mode === "account" || snapshot.mode === "operator") && !snapshot.record;
};
function seed(s: ReturnType<typeof storage>, mode: "account" | "operator", token = secret, epoch = "epoch-1", id = "record-1") {
  s.data.set(keys.epoch, epoch);
  s.data.set(keys.mode, mode);
  if (mode === "operator") s.data.set(keys.token, token);
  s.data.set(keys.record, JSON.stringify({ epoch, mode, tokenHash: mode === "operator" ? new Bun.CryptoHasher("sha256").update(token).digest("hex") : "", id }));
}
async function harness(s = storage()) {
  const { createSessionController } = await module();
  let transport = async (_path: string, _init: RequestInit): Promise<Response> => Response.json(account);
  const calls: { path: string; init: RequestInit }[] = [];
  const events: string[] = [];
  const views: SessionView[] = [];
  let ids = 0;
  const controller = createSessionController({
    storage: s.port,
    fetch(path, init) { calls.push({ path, init }); return transport(path, init); },
    onReset() { events.push("reset"); },
    makeId: () => `id-${++ids}`,
  });
  controller.subscribe(view => { events.push(view.status); views.push(view); });
  return { ...controller, s, calls, views, events, get ids() { return ids; }, transport(fn: typeof transport) { transport = fn; } };
}
async function rejection(promise: Promise<unknown>) {
  const result = await promise.then(() => null, (error: unknown) => error);
  expect(result).toBeInstanceOf(Error);
  return result as Error & { code?: string };
}
async function signIn(h: Awaited<ReturnType<typeof harness>>, mode: "account" | "operator" = "account") {
  h.transport(async () => Response.json(mode === "account" ? account : operator));
  await h.login(mode === "account" ? { mode: "login", username: "alice", password: "password-secret" } : { mode: "operator", token: secret });
  expect(h.view().status).toBe("ready");
  h.calls.length = 0; h.s.writes.length = 0;
}
afterEach(async () => { await Promise.all(temporary.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

describe("session restore protocol", () => {
  for (const mode of ["account", "operator"] as const) test(`validated ${mode} restore is read-only and cookie/bearer exclusive`, async () => {
    const s = storage(); seed(s, mode);
    const h = await harness(s);
    h.transport(async () => Response.json(mode === "account" ? account : operator));
    const before = [...s.data];
    await h.restore();
    expect(h.view()).toMatchObject({ status: "ready", operator: mode === "operator", busy: false });
    expect(h.calls.map(c => c.path)).toEqual(["/api/admin/v1/session"]);
    expect(new Headers(h.calls[0]!.init.headers).get("authorization")).toBe(mode === "operator" ? `Bearer ${secret}` : null);
    expect([...s.data]).toEqual(before); expect(s.writes).toEqual([]); expect(h.ids).toBe(0);
  });
  test("two auto-restoring tabs never invalidate one another", async () => {
    const s = storage(); seed(s, "account");
    const a = await harness(s), b = await harness(s);
    await a.restore(); await b.restore(); await a.request("/agents"); await b.request("/agents");
    expect(a.view().status).toBe("ready"); expect(b.view().status).toBe("ready"); expect(s.writes).toEqual([]);
  });
  test("unknown legacy mode tries cookie only, retaining explicit saved operator choice", async () => {
    const s = storage(); s.data.set(keys.mode, "unknown"); s.data.set(keys.token, secret);
    const h = await harness(s); h.transport(async () => new Response(null, { status: 401 }));
    await h.restore();
    expect(h.calls).toHaveLength(1); expect(new Headers(h.calls[0]!.init.headers).has("authorization")).toBe(false);
    expect(h.view()).toMatchObject({ status: "signed_out", canUseSavedOperator: true });
    expect(s.writes).toEqual([]);
    h.transport(async () => Response.json(operator));
    await h.login({ mode: "operator", useSavedToken: true });
    expect(h.view().status).toBe("ready"); expect(new Headers(h.calls[1]!.init.headers).get("authorization")).toBe(`Bearer ${secret}`);
  });
  test("first legacy cookie migration is fenced and records account without secrets", async () => {
    const h = await harness(); h.s.data.set(keys.token, secret);
    await h.restore();
    expect(h.view().status).toBe("ready"); expect(h.s.data.get(keys.mode)).toBe("account");
    expect(JSON.parse(h.s.data.get(keys.record)!)).toEqual({ epoch: "", mode: "account", tokenHash: "", id: "id-1" });
    expect(h.s.data.has(keys.token)).toBe(false);
  });
  test("fragment is the only attempted candidate even with saved cookie/operator", async () => {
    const s = storage(); seed(s, "operator");
    const h = await harness(s); h.transport(async () => new Response(null, { status: 401 }));
    await h.restore("explicit-fragment");
    expect(h.calls).toHaveLength(1); expect(new Headers(h.calls[0]!.init.headers).get("authorization")).toBe("Bearer explicit-fragment");
    expect(h.view().status).toBe("signed_out");
  });
  test("signed_out never fetches, account never falls back to saved operator", async () => {
    const s = storage(); s.data.set(keys.mode, "signed_out"); s.data.set(keys.token, secret);
    const h = await harness(s); await h.restore(); expect(h.calls).toEqual([]);
    seed(s, "account"); h.transport(async () => new Response(null, { status: 401 }));
    await h.restore(); expect(h.calls).toHaveLength(1); expect(new Headers(h.calls[0]!.init.headers).has("authorization")).toBe(false);
  });
  for (const bad of ["{", "null", "{}", JSON.stringify({ epoch: "old", mode: "account", tokenHash: "", id: "x" }), JSON.stringify({ epoch: "epoch-1", mode: "operator", tokenHash: "wrong", id: "x" })]) test(`bad saved record fails closed: ${bad}`, async () => {
    const s = storage(); seed(s, "operator"); s.data.set(keys.record, bad);
    const h = await harness(s); await h.restore();
    expect(h.calls).toEqual([]); expect(h.view().status).toBe("signed_out"); expect(h.view().message).not.toBe(""); expect(s.writes).toEqual([]);
  });
  test("a logout epoch without its login record cannot restore", async () => {
    const h = await harness(); h.s.data.set(keys.epoch, "epoch"); await h.restore();
    expect(h.calls).toEqual([]);
  });
  for (const key of Object.values(keys)) test(`required saved-operator read failure stops restore: ${key}`, async () => {
    const s = storage(); seed(s, "operator"); s.failRead(key);
    const h = await harness(s); await h.restore();
    expect(h.calls).toEqual([]); expect(h.view().message).toContain("读取"); expect(h.view().busy).toBe(false);
  });
  test("explicit fragment keeps A0 unreadable-mode exception, never bypasses epoch or record", async () => {
    for (const key of [keys.mode, keys.epoch, keys.record, keys.token]) {
      const s = storage(); s.failRead(key);
      const h = await harness(s); h.transport(async () => Response.json(operator)); await h.restore(secret);
      expect(h.view().status).toBe(key === keys.epoch || key === keys.record ? "signed_out" : "ready");
      expect(h.calls.length).toBe(key === keys.epoch || key === keys.record ? 0 : 1);
    }
  });
});

describe("verified identity and secret-free view", () => {
  for (const payload of [null, {}, { operator: "true", user: null }, { operator: true, user }, { operator: false, user: null }, { operator: false, user: { ...user, enabled: "yes" } }, { operator: false, user: { ...user, userId: 1 } }, { operator: false, user: { ...user, username: null } }, { operator: false, user: { ...user, displayName: 2 } }]) test(`invalid identity cannot become ready: ${JSON.stringify(payload)}`, async () => {
    const h = await harness(); h.transport(async () => Response.json(payload)); await h.restore();
    expect(h.view().status).toBe("signed_out"); expect(h.view().user).toBeNull(); expect(h.s.writes).toEqual([]);
  });
  test("valid but wrong role cannot become ready", async () => {
    const h = await harness(); h.transport(async () => Response.json(account)); await h.restore(secret);
    expect(h.view().status).toBe("signed_out");
    h.transport(async () => Response.json(operator)); await h.login({ mode: "login", username: "alice", password: "password" });
    expect(h.view().status).toBe("signed_out"); expect(h.s.writes).toEqual([]);
  });
  test("register needs no invitation, trims non-password fields, and binds returned user id", async () => {
    const h = await harness();
    h.transport(async path => Response.json(path.endsWith("/register") ? { user } : { operator: false, user: { ...user, displayName: null, token: secret } }));
    await h.login({ mode: "register", username: " alice ", password: " password-secret ", displayName: " Alice " });
    expect(h.calls.map(c => c.path)).toEqual(["/api/auth/v1/register", "/api/admin/v1/session"]);
    expect(JSON.parse(h.calls[0]!.init.body as string)).toEqual({ username: "alice", password: " password-secret ", displayName: "Alice" });
    expect(h.calls[0]!.init.credentials).toBe("same-origin");
    expect(new Headers(h.calls[0]!.init.headers).has("authorization")).toBe(false);
    expect(new Headers(h.calls[1]!.init.headers).get("x-voxloom-account-id")).toBe(user.userId);
    expect(h.view().user).toEqual({ userId: user.userId, username: user.username, enabled: true });
    const publicData = JSON.stringify(h.views) + JSON.stringify([...h.s.data]);
    for (const value of [secret, "password-secret"]) expect(publicData).not.toContain(value);
    expect(Object.isFrozen(h.view())).toBe(true); expect(Object.isFrozen(h.view().user)).toBe(true);
  });
  test("register omits a blank optional display name and keeps the ten-character password minimum", async () => {
    const h = await harness();
    h.transport(async path => Response.json(path.endsWith("/register") ? { user } : account));
    await h.login({ mode: "register", username: "alice", password: "123456789", displayName: " " });
    expect(h.calls).toEqual([]); expect(h.view().status).toBe("signed_out");
    expect(h.view().message).toContain("10");
    await h.login({ mode: "register", username: "alice", password: "1234567890", displayName: " " });
    expect(JSON.parse(h.calls[0]!.init.body as string)).toEqual({ username: "alice", password: "1234567890" });
    expect(h.view().status).toBe("ready");
  });
  for (const shape of ["nested", "direct"] as const) test(`auth ${shape} userId rejects switched bootstrap account`, async () => {
    const h = await harness(); h.transport(async path => Response.json(path.endsWith("/login") ? shape === "nested" ? { user } : { userId: user.userId } : { operator: false, user: { ...user, userId: "other" } }));
    await h.login({ mode: "login", username: "alice", password: "password" });
    expect(h.view().status).toBe("signed_out"); expect(h.s.writes).toEqual([]);
  });
  test("operator input token is preferred and no implicit saved-token fallback exists", async () => {
    const h = await harness(); h.s.data.set(keys.token, secret); h.transport(async () => Response.json(operator));
    await h.login({ mode: "operator", token: "explicit", useSavedToken: true });
    expect(new Headers(h.calls[0]!.init.headers).get("authorization")).toBe("Bearer explicit");
    h.calls.length = 0; await h.login({ mode: "operator" }); expect(h.calls).toEqual([]);
    await h.login({ mode: "operator", token: "", useSavedToken: true }); expect(h.calls).toEqual([]);
  });
  test("external requests are closed until session verification finishes", async () => {
    const h = await harness(); expect((await rejection(h.request("/agents"))).code).toBe("session_not_ready");
    const pending = deferred<Response>(); h.transport(() => pending.promise);
    const login = h.restore(); expect(h.view().status).toBe("restoring");
    await rejection(h.request("/agents")); expect(h.calls.map(c => c.path)).toEqual(["/api/admin/v1/session"]);
    pending.resolve(Response.json(account)); await login;
    h.transport(async () => Response.json([])); await h.request("/agents");
  });
  test("throwing listeners cannot bypass reset or leak credentials; unsubscribe/dispose are final", async () => {
    const h = await harness(); let calls = 0;
    h.subscribe(() => { throw new Error(secret); });
    const off = h.subscribe(() => { calls++; }); off(); const before = calls;
    await signIn(h, "operator");
    h.events.length = 0; h.transport(async () => new Response(null, { status: 401 }));
    await rejection(h.request("/agents"));
    expect(h.events[0]).toBe("reset"); expect(h.view().user).toBeNull(); expect(h.view().operator).toBe(false);
    expect(JSON.stringify(h.views)).not.toContain(secret); expect(calls).toBe(before);
    h.dispose(); const count = h.views.length; await h.restore(); h.setMode("register");
    expect(h.views).toHaveLength(count);
  });
});

test("a wrong password publishes the server's credential copy, not an expired-login claim", async () => {
    const h = await harness();
    h.transport(async () => Response.json({ code: "INVALID_CREDENTIALS" }, { status: 401, headers: { "content-type": "application/json" } }));
    await h.login({ mode: "login", username: "alice", password: "wrong-password" });
    expect(h.view()).toMatchObject({ status: "signed_out", busy: false });
    expect(h.view().message).toBe("用户名或密码不正确，请重新登录。");
    expect(h.views.map(view => view.message).join("|")).not.toContain("登录已失效");
    // The auth body is parsed for the allowlisted code only; a hostile message
    // field can never become user-facing copy.
    h.transport(async () => Response.json({ code: "INVALID_CREDENTIALS", message: "INJECTED-COPY" }, { status: 401, headers: { "content-type": "application/json" } }));
    await h.login({ mode: "login", username: "alice", password: "wrong-password" });
    expect(h.view().message).toBe("用户名或密码不正确，请重新登录。");
    expect(JSON.stringify(h.views)).not.toContain("INJECTED-COPY");
  });
  test("an operator 401 without a body still reports an unusable token, and admin 401 bodies are never awaited", async () => {
    const h = await harness();
    h.transport(async () => new Response(null, { status: 401 }));
    await h.login({ mode: "operator", token: "explicit" });
    expect(h.view().message).toBe("登录已失效，请重新登录。");
  });
  test("an oversize auth 401 body is refused by encoded byte count, not parsed for its code", async () => {
    const h = await harness();
    // 2000 CJK characters are ~2000 chars but ~6000 UTF-8 bytes: a character
    // count would parse this and surface its code, a byte count refuses it.
    const padding = "凭".repeat(2000);
    h.transport(async () => Response.json({ code: "INVALID_CREDENTIALS", padding }, { status: 401, headers: { "content-type": "application/json" } }));
    await h.login({ mode: "login", username: "alice", password: "wrong-password" });
    expect(h.view().message).toBe("登录已失效，请重新登录。");
    const seen = JSON.stringify(h.views);
    expect(seen).not.toContain("用户名或密码不正确");
    expect(seen).not.toContain(padding);
  });

describe("storage persistence and lifetime fences", () => {
  for (const key of [keys.mode, keys.record, keys.token]) test(`failed login write keeps verified identity with warning: ${key}`, async () => {
    const h = await harness(); h.s.failWrite(key); h.transport(async () => Response.json(operator));
    await h.login({ mode: "operator", token: secret });
    expect(h.view()).toMatchObject({ status: "ready", busy: false }); expect(h.view().warning).toContain("保存");
    expect(JSON.stringify(h.views)).not.toContain(secret); expect(h.s.data.get(keys.mode)).not.toBe("operator");
  });
  test("failed final mode write remains disarmed and never auto-restores", async () => {
    const h = await harness(); let modes = 0;
    h.s.onWrite(key => { if (key === keys.mode && ++modes === 1) h.s.failWrite(keys.mode); });
    h.transport(async () => Response.json(operator)); await h.restore(secret);
    expect(h.view().status).toBe("ready"); expect(h.s.data.get(keys.mode)).toBe("signed_out"); expect(h.s.data.has(keys.token)).toBe(false);
    h.calls.length = 0; await h.restore(); expect(h.calls).toEqual([]);
  });
  for (const change of ["logout", "record", "mode"] as const) for (const status of [200, 401]) test(`${change} fences pending ${status} before accepting identity or deleting new token`, async () => {
    const s = storage(); seed(s, "operator");
    const h = await harness(s); const pending = deferred<Response>(); h.transport(() => pending.promise);
    const task = h.restore();
    if (change === "logout") seed(s, "operator", "new-token", "new-epoch", "new-record");
    else if (change === "record") seed(s, "operator", "new-token", "epoch-1", "new-record");
    else s.data.set(keys.mode, "signed_out");
    const before = [...s.data]; pending.resolve(Response.json(operator, { status })); await task;
    expect(h.view()).toMatchObject({ status: "signed_out", busy: false }); expect([...s.data]).toEqual(before); expect(s.writes).toEqual([]);
  });
  for (const status of [200, 401]) test(`ready request pending ${status} is fenced without storage events`, async () => {
    const h = await harness(); await signIn(h, "operator");
    const pending = deferred<Response>(); h.transport(() => pending.promise); const request = rejection(h.request("/agents"));
    seed(h.s, "operator", "new-token", "", "other-record"); const before = [...h.s.data];
    pending.resolve(Response.json({}, { status })); expect((await request).name).toBe("AbortError");
    expect(h.view().status).toBe("signed_out"); expect([...h.s.data]).toEqual(before); expect(h.s.writes).toEqual([]);
  });
  test("legacy migration refuses a replaced snapshot before persistence", async () => {
    const h = await harness(); const pending = deferred<Response>(); h.transport(() => pending.promise);
    const task = h.restore(); seed(h.s, "operator", "new-token", "", "other-record");
    pending.resolve(Response.json(account)); await task;
    expect(h.view().status).toBe("signed_out"); expect(h.s.writes).toEqual([]);
  });
  test("storage mutation during a write cannot be adopted as our login record", async () => {
    const h = await harness(); let switched = false;
    h.s.onWrite(key => { if (key === keys.token && !switched) { switched = true; seed(h.s, "operator", "new-token", "", "new-record"); } });
    h.transport(async () => Response.json(operator)); await h.restore(secret);
    expect(h.view().status).toBe("signed_out"); expect(h.s.data.get(keys.token)).toBe("new-token"); expect(JSON.parse(h.s.data.get(keys.record)!).id).toBe("new-record");
  });
  test("older same-storage login cannot clear newer busy state or message", async () => {
    const h = await harness(); const old = deferred<Response>(), current = deferred<Response>();
    h.transport(() => old.promise); const first = h.restore(secret);
    h.transport(() => current.promise); const next = h.login({ mode: "operator", token: "next" });
    old.resolve(new Response(null, { status: 401 })); await first;
    expect(h.view()).toMatchObject({ status: "authenticating", busy: true, mode: "operator", message: "" });
    current.resolve(Response.json(operator)); await next; expect(h.view().status).toBe("ready");
  });
  test("storage events read current values and do not replay against newer login/forms", async () => {
    const h = await harness(); await signIn(h, "operator");
    h.handleStorageChange(keys.epoch); expect(h.view().status).toBe("ready");
    seed(h.s, "operator", "next", "next", "next"); h.handleStorageChange(keys.record);
    expect(h.view().status).toBe("signed_out"); h.setMode("register");
    h.handleStorageChange(keys.epoch); h.handleStorageChange(null); expect(h.view().mode).toBe("register");
    await signIn(h, "operator"); h.handleStorageChange(keys.record); expect(h.view().status).toBe("ready");
  });
  test("dispose invalidates pending auth and resource requests", async () => {
    const h = await harness(); const pending = deferred<Response>(); h.transport(() => pending.promise);
    const task = h.restore(secret); h.dispose(); const count = h.views.length;
    pending.resolve(Response.json(operator)); await task; expect(h.views).toHaveLength(count); expect(h.s.writes).toEqual([]);
    await rejection(h.request("/agents"));
    const ready = await harness(); await signIn(ready); const p = deferred<Response>(); ready.transport(() => p.promise);
    const request = rejection(ready.request("/agents")); ready.dispose(); p.resolve(Response.json({})); expect((await request).name).toBe("AbortError");
  });
  test("caller abort cannot reject the current verified session", async () => {
    const h = await harness(); await signIn(h); const abort = new AbortController(); const p = deferred<Response>();
    h.transport(() => p.promise); const task = rejection(h.request("/agents", { signal: abort.signal })); abort.abort(secret);
    p.resolve(new Response(null, { status: 401 })); expect((await task).name).toBe("AbortError"); expect(h.view().status).toBe("ready");
  });
});

describe("logout and guarded retry", () => {
  test("logout clears domain synchronously and retry only uses original account with zero writes", async () => {
    const h = await harness(); await signIn(h); const p = deferred<Response>(); h.transport(() => p.promise); h.events.length = 0;
    const task = h.logout(); expect(h.events[0]).toBe("reset"); expect(h.view()).toMatchObject({ status: "logging_out", user: null, operator: false, busy: true });
    expect(h.s.data.get(keys.mode)).toBe("signed_out"); expect(h.s.data.has(keys.token)).toBe(false); expect(h.s.data.has(keys.record)).toBe(false);
    expect(new Headers(h.calls[0]!.init.headers).get("x-voxloom-account-id")).toBe(user.userId);
    p.reject(new Error(secret)); await task; expect(h.view().canRetryLogout).toBe(true);
    const before = [...h.s.data]; h.s.writes.length = 0; h.transport(async () => new Response(null, { status: 204 }));
    await h.retryLogout(); expect(h.s.writes).toEqual([]); expect([...h.s.data]).toEqual(before); expect(h.view().canRetryLogout).toBe(false);
    expect(new Headers(h.calls[1]!.init.headers).get("x-voxloom-account-id")).toBe(user.userId);
    expect(new Headers(h.calls[1]!.init.headers).has("authorization")).toBe(false);
  });
  test("unknown operator cookie failure permits manual cleanup only", async () => {
    const h = await harness(); await signIn(h, "operator"); h.transport(async () => { throw new Error(secret); });
    await h.logout(); expect(h.view().canRetryLogout).toBe(false); expect(h.view().message).toContain("手动清理");
    const before = h.calls.length; h.s.writes.length = 0; await h.retryLogout();
    expect(h.calls.length).toBe(before); expect(h.s.writes).toEqual([]);
  });
  for (const key of Object.values(keys)) test(`successful server logout plus failed ${key} needs manual cleanup, never repair retry`, async () => {
    const h = await harness(); await signIn(h, "operator"); h.s.failWrite(key);
    h.transport(async () => new Response(null, { status: 204 })); await h.logout();
    expect(h.view().message).toContain("手动清理"); expect(h.view().canRetryLogout).toBe(false);
    h.s.writes.length = 0; await h.retryLogout(); expect(h.s.writes).toEqual([]); expect(h.calls).toHaveLength(1);
  });
  for (const action of ["mode", "login", "storage", "silent-storage"] as const) test(`${action} invalidates old logout retry without adopting new storage`, async () => {
    const h = await harness(); await signIn(h); h.transport(async () => { throw new Error(secret); }); await h.logout();
    if (action === "mode") h.setMode("register");
    else if (action === "login") await signIn(h, "operator");
    else { seed(h.s, "operator", "new-token", h.s.data.get(keys.epoch)!, "new-record"); if (action === "storage") h.handleStorageChange(keys.record); }
    const before = [...h.s.data], calls = h.calls.length; h.s.writes.length = 0; await h.retryLogout();
    expect(h.s.writes).toEqual([]); expect([...h.s.data]).toEqual(before); expect(h.calls.length).toBe(calls); expect(h.view().canRetryLogout).toBe(false);
  });
  for (const status of [200, 401, 409]) test(`pending retry ${status} never clears another tab's same-epoch token`, async () => {
    const h = await harness(); await signIn(h); h.transport(async () => { throw new Error(secret); }); await h.logout();
    const p = deferred<Response>(); h.transport(() => p.promise); const task = h.retryLogout();
    seed(h.s, "operator", "new-token", h.s.data.get(keys.epoch)!, "other-record"); const before = [...h.s.data]; h.s.writes.length = 0;
    p.resolve(Response.json({ code: "account_changed" }, { status })); await task;
    expect([...h.s.data]).toEqual(before); expect(h.s.writes).toEqual([]); expect(h.view().canRetryLogout).toBe(false);
  });
  for (const status of [401, 409]) test(`current retry ${status} stops without clearing shared credentials`, async () => {
    const h = await harness(); await signIn(h); h.transport(async () => { throw new Error(secret); }); await h.logout();
    h.s.data.set(keys.token, "untouched"); h.s.writes.length = 0;
    h.transport(async () => Response.json({ code: "account_changed" }, { status })); await h.retryLogout();
    expect(h.s.data.get(keys.token)).toBe("untouched"); expect(h.s.writes).toEqual([]); expect(h.view().canRetryLogout).toBe(false);
  });
  test("retry never refreshes unreadable storage snapshot", async () => {
    const h = await harness(); await signIn(h); h.transport(async () => { throw new Error(secret); }); await h.logout();
    h.s.failRead(keys.record); h.s.writes.length = 0; await h.retryLogout();
    expect(h.calls).toHaveLength(1); expect(h.s.writes).toEqual([]); expect(h.view().canRetryLogout).toBe(false); expect(h.view().message).toContain("读取");
  });
});

describe("session adversarial boundaries", () => {
  for (const epoch of ["epoch-1", "new-epoch"]) test(`logout retains its pre-reset snapshot when onReset installs another tab's ${epoch} login`, async () => {
    const { createSessionController } = await module();
    const s = storage(); seed(s, "account");
    const calls: string[] = [];
    let inject = false, newer: Array<[string, string]> = [];
    const h = createSessionController({
      storage: s.port,
      fetch: async path => { calls.push(path); return path.endsWith("/session") ? Response.json(account) : new Response(null, { status: 204 }); },
      onReset() {
        if (!inject) return;
        inject = false;
        seed(s, "operator", "new-tab-token", epoch, "new-tab-record");
        newer = [...s.data];
      },
    });
    await h.restore(); expect(h.view().status).toBe("ready");
    calls.length = 0; s.writes.length = 0; inject = true;
    await h.logout();
    expect([...s.data]).toEqual(newer); expect(s.writes).toEqual([]); expect(calls).toEqual([]);
    expect(h.view()).toMatchObject({ status: "signed_out", user: null, operator: false, busy: false, canRetryLogout: false });
    expect(h.view().message).toContain("其他窗口");
    await h.retryLogout(); expect(s.writes).toEqual([]); expect(calls).toEqual([]);
  });
  for (const key of [keys.epoch, keys.record, keys.mode]) test(`logout never treats unreadable ${key} after onReset as permission to clean shared storage`, async () => {
    const { createSessionController } = await module();
    const s = storage(); seed(s, "account");
    const calls: string[] = [];
    let inject = false;
    const h = createSessionController({
      storage: s.port,
      fetch: async path => { calls.push(path); return path.endsWith("/session") ? Response.json(account) : new Response(null, { status: 204 }); },
      onReset() { if (inject) { inject = false; s.failRead(key); } },
    });
    await h.restore(); expect(h.view().status).toBe("ready");
    const before = [...s.data]; calls.length = 0; s.writes.length = 0; inject = true;
    await h.logout();
    expect([...s.data]).toEqual(before); expect(s.writes).toEqual([]); expect(calls).toEqual([]);
    expect(h.view()).toMatchObject({ status: "signed_out", busy: false, canRetryLogout: false });
    expect(h.view().message).toContain("读取");
  });
  test("logout without an active context does not replace an unreadable pre-reset snapshot", async () => {
    const { createSessionController } = await module();
    const s = storage(); s.failRead(keys.record);
    const calls: string[] = [];
    let newer: Array<[string, string]> = [];
    const h = createSessionController({
      storage: s.port,
      fetch: async path => { calls.push(path); return new Response(null, { status: 204 }); },
      onReset() { s.failRead(""); seed(s, "operator", "new-tab-token", "new-epoch", "new-tab-record"); newer = [...s.data]; },
    });
    await h.logout();
    expect([...s.data]).toEqual(newer); expect(s.writes).toEqual([]); expect(calls).toEqual([]);
    expect(h.view()).toMatchObject({ status: "signed_out", busy: false, canRetryLogout: false });
    expect(h.view().message).toContain("读取");
  });
  test("login retains the original input mode while its auth response is pending", async () => {
    const h = await harness(); const p = deferred<Response>();
    h.transport(path => path.endsWith("/login") ? p.promise : Promise.resolve(Response.json(account)));
    const input: LoginInput = { mode: "login", username: "alice", password: "password" };
    const task = h.login(input);
    (input as { mode: string }).mode = "operator";
    p.resolve(Response.json({ user })); await task;
    expect(h.view()).toMatchObject({ status: "ready", operator: false, mode: "login" });
    expect(h.view().user?.userId).toBe(user.userId);
  });
  for (const payload of [{ user: { userId: null } }, { userId: null }, { user: { userId: "" } }, { user: { userId: 42 } }, { user: { userId: user.userId }, userId: "other" }]) test(`auth id evidence cannot be malformed or contradictory: ${JSON.stringify(payload)}`, async () => {
    const h = await harness(); h.transport(async path => Response.json(path.endsWith("/login") ? payload : account));
    await h.login({ mode: "login", username: "alice", password: "password" });
    expect(h.view().status).toBe("signed_out"); expect(h.calls).toHaveLength(1); expect(h.s.writes).toEqual([]);
  });
  for (const mode of ["account", "operator"] as const) test(`completed ${mode} logout never repeats shared cleanup or unguarded server logout`, async () => {
    const h = await harness(); await signIn(h, mode);
    h.transport(async () => { if (mode === "operator") throw new Error(secret); return new Response(null, { status: 204 }); });
    await h.logout(); const before = [...h.s.data]; h.s.writes.length = 0;
    await h.logout(); await h.retryLogout();
    expect(h.calls).toHaveLength(1); expect([...h.s.data]).toEqual(before); expect(h.s.writes).toEqual([]);
  });
  for (const key of [keys.mode, keys.record, keys.token]) test(`interleaved newer login during ${key} write never gets adopted`, async () => {
    const h = await harness(); let switched = false;
    h.s.onWrite(written => { if (written === key && !switched) { switched = true; seed(h.s, "operator", "other-token", "other-epoch", "other-record"); } });
    h.transport(async () => Response.json(operator)); await h.restore(secret);
    expect(h.view().status).toBe("signed_out"); expect(h.s.data.get(keys.token)).toBe("other-token");
    expect(h.s.data.get(keys.epoch)).toBe("other-epoch"); expect(JSON.parse(h.s.data.get(keys.record)!).id).toBe("other-record");
  });
  test("listener reentrancy unsubscribes later callbacks and cannot deliver an obsolete snapshot", async () => {
    const { createSessionController } = await module(); const h = createSessionController({ storage: storage().port, fetch: async () => Response.json(account), onReset() {} });
    let off = () => {}, seen = 0;
    h.subscribe(v => { if (v.status === "ready") { off(); h.setMode("register"); } });
    off = h.subscribe(v => { if (v.status === "ready") seen++; });
    await h.restore(); expect(seen).toBe(0); expect(h.view()).toMatchObject({ mode: "register", status: "signed_out" });
  });
  test("network abort during current authentication clears busy and secrets without reflection", async () => {
    const h = await harness(); h.transport(async () => { throw new DOMException(secret, "AbortError"); });
    await h.restore(secret); expect(h.view()).toMatchObject({ status: "signed_out", busy: false, operator: false, user: null });
    expect(JSON.stringify(h.views)).not.toContain(secret); expect(h.s.writes).toEqual([]);
  });
  test("a streamed session response is fenced again after JSON parsing", async () => {
    const h = await harness(); const started = deferred<void>(); let stream!: ReadableStreamDefaultController<Uint8Array>;
    const response = new Response(new ReadableStream<Uint8Array>({ start(value) { stream = value; } }));
    const json = response.json.bind(response);
    Object.defineProperty(response, "json", { value: () => { started.resolve(); return json(); } });
    h.transport(async () => response); const task = h.restore(secret); await started.promise;
    seed(h.s, "operator", "new-token", "", "other-record");
    stream.enqueue(new TextEncoder().encode(JSON.stringify(operator))); stream.close(); await task;
    expect(h.view().status).toBe("signed_out"); expect(h.s.writes).toEqual([]); expect(h.s.data.get(keys.token)).toBe("new-token");
  });
  test("retry late failure cannot change a newer login's busy state", async () => {
    const h = await harness(); await signIn(h); h.transport(async () => { throw new Error(secret); }); await h.logout();
    const old = deferred<Response>(), next = deferred<Response>(); h.transport(() => old.promise); const retry = h.retryLogout();
    h.transport(() => next.promise); const login = h.login({ mode: "operator", token: "next" });
    old.resolve(Response.json({ code: "account_changed" }, { status: 409 })); await retry;
    expect(h.view()).toMatchObject({ status: "authenticating", busy: true, canRetryLogout: false, message: "" });
    next.resolve(Response.json(operator)); await login; expect(h.view().status).toBe("ready");
  });
  test("successful personal retry preserves the original storage failure warning without repairing", async () => {
    const h = await harness(); await signIn(h); h.s.failWrite(keys.epoch);
    h.transport(async () => { throw new Error(secret); }); await h.logout(); expect(h.view().canRetryLogout).toBe(true);
    const before = [...h.s.data]; h.s.writes.length = 0; h.s.failWrite(""); h.transport(async () => new Response(null, { status: 204 }));
    await h.retryLogout(); expect(h.view().message).toContain("手动清理"); expect(h.s.writes).toEqual([]); expect([...h.s.data]).toEqual(before);
  });
});

// Equivalents for the retired tests/account-ui.test.ts assertions that were
// expressed as CONSOLE_JS string/function slices (282/424/475, 672, 1223, 1470).
// Everything here drives the real controller and observes real requests, real
// storage mutations and real published copy.
describe("first-visit rejection copy and cookie-only restore", () => {
  test("a first visit rejected by the cookie never claims an expired login or a wrong password", async () => {
    const s = storage();                                     // genuinely fresh browser storage
    const h = await harness(s);
    h.transport(async () => new Response(null, { status: 401 }));
    await h.restore();
    expect(h.calls.map(call => call.path)).toEqual(["/api/admin/v1/session"]);
    expect(new Headers(h.calls[0]!.init.headers).has("authorization")).toBe(false);
    expect(h.view()).toMatchObject({ status: "signed_out", mode: "login", user: null, operator: false, busy: false, canRetryLogout: false, canUseSavedOperator: false });
    expect(s.writes).toEqual([]); expect(s.ops).toEqual([]); expect([...s.data]).toEqual([]);
    // Retired UX assertion (account-ui.test.ts:288): a visitor who has never
    // logged in must not be told a login expired or that a password was wrong.
    expect(h.view().message).not.toMatch(/失效|不正确/);
    expect(h.view().warning).not.toMatch(/失效|不正确/);
    expect(h.views.map(view => view.message).join("|")).not.toMatch(/失效|不正确/);
  });
  test("an expired saved account mode probes the cookie once and never borrows the stale operator token", async () => {
    const s = storage(); seed(s, "account"); s.data.set(keys.token, "stale-operator-fixture");
    const h = await harness(s);
    h.transport(async () => new Response(null, { status: 401 }));
    const before = [...s.data];
    await h.restore();
    expect(h.calls.map(call => call.path)).toEqual(["/api/admin/v1/session"]);
    const headers = new Headers(h.calls[0]!.init.headers);
    expect(headers.has("authorization")).toBe(false);
    expect(headers.get("x-voxloom-account-id")).toBeNull();
    expect(h.calls[0]!.init).toMatchObject({ method: "GET", credentials: "same-origin", cache: "no-store", redirect: "error" });
    expect(h.view()).toMatchObject({ status: "signed_out", mode: "login", user: null, operator: false, busy: false });
    // The stale token is neither used, adopted nor deleted behind the user's back.
    expect([...s.data]).toEqual(before); expect(s.writes).toEqual([]);
    expect(s.data.get(keys.token)).toBe("stale-operator-fixture");
    expect(JSON.stringify(h.views)).not.toContain("stale-operator-fixture");
    // Recovery stays an explicit choice: the saved token is offered, not applied.
    expect(h.view().canUseSavedOperator).toBe(true);
    expect(h.view().message).not.toMatch(/不正确/);
    expect(h.view().message).not.toContain("stale-operator-fixture");
  });
  test("a saved signed_out mode shows no rejection copy and probes neither cookie nor token", async () => {
    const s = storage(); s.data.set(keys.mode, "signed_out"); s.data.set(keys.token, "signed-out-fixture");
    const h = await harness(s);
    h.transport(async () => Response.json(account));          // a valid personal cookie exists
    const before = [...s.data];
    await h.restore();
    expect(h.calls).toEqual([]);
    expect(h.view()).toMatchObject({ status: "signed_out", mode: "login", user: null, operator: false, busy: false, message: "", warning: "" });
    expect([...s.data]).toEqual(before); expect(s.writes).toEqual([]); expect(s.ops).toEqual([]);
    expect(h.views.map(view => view.message).join("|")).not.toMatch(/失效|不正确/);
  });
});

describe("remembered operator without a local token", () => {
  for (const seeded of ["record", "no-record"] as const) test(`auto-restore stops and demands an explicit choice: ${seeded}`, async () => {
    const s = storage();
    s.data.set(keys.mode, "operator");
    if (seeded === "record") { s.data.set(keys.epoch, "epoch-1"); s.data.set(keys.record, record("epoch-1", "operator", "removed-token-fixture", "record-1")); }
    const h = await harness(s);
    h.transport(async () => Response.json(account));          // a valid personal cookie exists
    const before = [...s.data];
    await h.restore();
    // No cookie fallback, no bearer probe, no fabricated session, no writes.
    expect(h.calls).toEqual([]);
    expect(h.view()).toMatchObject({ status: "signed_out", mode: "operator", user: null, operator: false, busy: false, canRetryLogout: false, canUseSavedOperator: false });
    expect([...s.data]).toEqual(before); expect(s.writes).toEqual([]); expect(s.ops).toEqual([]);
    expect(s.data.has(keys.token)).toBe(false);
    expect(h.view().message).toContain("操作者令牌");
    expect(h.view().message).toContain("重新提供");
    expect(h.view().message).not.toContain("removed-token-fixture");
    expect(JSON.stringify(h.views)).not.toContain(secret);
    // The explicit choice is the only way back in, and it really authenticates.
    h.transport(async () => Response.json(operator));
    await h.login({ mode: "operator", token: "manual-fixture" });
    expect(h.view()).toMatchObject({ status: "ready", operator: true, user: null, busy: false });
    expect(h.calls.map(call => call.path)).toEqual(["/api/admin/v1/session"]);
    expect(new Headers(h.calls[0]!.init.headers).get("authorization")).toBe("Bearer manual-fixture");
  });
});

describe("persistence write order and saved-login ownership", () => {
  test("operator login verifies first, then disarms, records, stores the token and arms", async () => {
    const s = storage(); seed(s, "account"); s.data.set(keys.token, "former-fixture");
    const h = await harness(s);
    const pending = deferred<Response>(); const opsAtRequest: number[] = [];
    h.transport(() => { opsAtRequest.push(h.s.ops.length); return pending.promise; });
    const task = h.login({ mode: "operator", token: "manual-fixture" });
    pending.resolve(Response.json(operator)); await task;
    expect(h.view()).toMatchObject({ status: "ready", operator: true, warning: "" });
    // Nothing is disarmed or armed before the identity is verified.
    expect(opsAtRequest).toEqual([0]);
    expect(plan(h.s)).toEqual([
      ["set", keys.mode, "signed_out"],
      ["set", keys.record, record("epoch-1", "operator", "manual-fixture", "id-1")],
      ["set", keys.token, "manual-fixture"],
      ["set", keys.mode, "operator"],
    ]);
    expect(armedWithoutRecord(s)).toBe(false);
    expect(savedLoginMatches(readSnapshot(s.port), s.data.get(keys.token) ?? "")).toBe(true);
    expect(JSON.stringify(h.views)).not.toContain("manual-fixture");
  });
  test("account login verifies first, then disarms, records, drops the token and arms", async () => {
    const s = storage(); seed(s, "operator");
    const h = await harness(s);
    const opsAtRequest: number[] = [];
    h.transport(async path => { opsAtRequest.push(h.s.ops.length); return Response.json(path.endsWith("/login") ? { user } : account); });
    await h.login({ mode: "login", username: "alice", password: "password-secret" });
    expect(h.view()).toMatchObject({ status: "ready", operator: false, warning: "" });
    expect(opsAtRequest).toEqual([0, 0]);
    expect(plan(h.s)).toEqual([
      ["set", keys.mode, "signed_out"],
      ["set", keys.record, record("epoch-1", "account", "", "id-1")],
      ["remove", keys.token, null],
      ["set", keys.mode, "account"],
    ]);
    expect(s.data.has(keys.token)).toBe(false);
    expect(armedWithoutRecord(s)).toBe(false);
    expect(savedLoginMatches(readSnapshot(s.port), "")).toBe(true);
    expect(JSON.stringify(h.views) + JSON.stringify([...s.data])).not.toContain(secret);
  });
  test("logout stamps its epoch, disarms, then clears token and record before asking the server", async () => {
    const h = await harness(); await signIn(h, "operator");
    h.s.ops.length = 0;
    const epoch = `id-${h.ids + 1}`;
    let opsAtRequest = -1;
    h.transport(() => { opsAtRequest = h.s.ops.length; return Promise.resolve(new Response(null, { status: 204 })); });
    await h.logout();
    expect(h.view()).toMatchObject({ status: "signed_out", busy: false, message: "已退出登录。" });
    expect(plan(h.s)).toEqual([
      ["set", keys.epoch, epoch],
      ["set", keys.mode, "signed_out"],
      ["remove", keys.token, null],
      ["remove", keys.record, null],
    ]);
    // Local cleanup is complete before the shared logout request leaves.
    expect(opsAtRequest).toBe(4);
    expect(armedWithoutRecord(h.s)).toBe(false);
    expect(h.s.data.has(keys.token)).toBe(false);
    expect(JSON.stringify(h.views)).not.toContain(secret);
  });
  for (const step of ["disarm", "record", "token", "arm"] as const) for (const mode of ["operator", "account"] as const)
  test(`a failed ${step} write leaves ${mode} persistence disarmed, never armed without its record`, async () => {
    const s = storage(); seed(s, mode === "operator" ? "account" : "operator");
    const h = await harness(s);
    if (step === "disarm") h.s.failWrite(keys.mode);
    else if (step === "record") h.s.failWrite(keys.record);
    else if (step === "token") h.s.failWrite(keys.token);
    else { let modes = 0; h.s.onWrite(key => { if (key === keys.mode && ++modes === 1) h.s.failWrite(keys.mode); }); }
    h.transport(async path => Response.json(path.endsWith("/login") ? { user } : mode === "operator" ? operator : account));
    await (mode === "operator" ? h.login({ mode: "operator", token: "manual-fixture" }) : h.login({ mode: "login", username: "alice", password: "password-secret" }));
    // The verified identity survives; only the persistence is uncertain.
    expect(h.view()).toMatchObject({ status: "ready", busy: false, operator: mode === "operator" });
    expect(h.view().warning).toContain("保存");
    // Disarm is always the first attempted write, so a torn sequence cannot arm.
    expect(h.s.ops[0]).toMatchObject({ op: "set", key: keys.mode, value: "signed_out" });
    expect(armedWithoutRecord(s)).toBe(false);
    if (step !== "disarm") expect(s.data.get(keys.mode)).toBe("signed_out");
    if (step === "arm") expect(s.data.has(keys.token)).toBe(false);
    expect(JSON.stringify(h.views)).not.toContain("manual-fixture");
    // A torn persistence never auto-restores on the next visit.
    if (s.data.get(keys.mode) === "signed_out") {
      const before = [...s.data]; h.calls.length = 0; h.s.ops.length = 0;
      await h.restore();
      expect(h.calls).toEqual([]); expect(h.s.ops).toEqual([]); expect([...s.data]).toEqual(before);
    }
  });
  for (const step of [keys.mode, keys.record, keys.token] as const)
  test(`a newer saved login is never cleared or adopted when the older ${step} setter throws`, async () => {
    const s = storage();
    const newer = { record: record("", "operator", "other-record-fixture", "other-owner-fixture"), mode: "operator", token: "other-record-fixture" };
    let fired = false, newerEntries: Array<[string, string]> = [];
    s.beforeWrite((_op, key) => {
      if (fired || key !== step) return;
      fired = true;
      // Another window completes a whole newer login while our write is in flight.
      s.data.set(keys.record, newer.record);
      s.data.set(keys.mode, newer.mode);
      s.data.set(keys.token, newer.token);
      newerEntries = [...s.data];
      throw new Error(secret);
    });
    const h = await harness(s);
    h.transport(async () => Response.json(operator));
    await h.restore(secret);
    expect(fired).toBe(true);
    expect(h.view()).toMatchObject({ status: "signed_out", user: null, operator: false, busy: false, canRetryLogout: false });
    expect(h.view().message).toContain("其他窗口");
    // The rollback that follows a failed arm must not delete the newer token.
    expect(s.ops.filter(entry => entry.op === "remove")).toEqual([]);
    expect([...s.data]).toEqual(newerEntries);
    expect(s.data.get(keys.token)).toBe(newer.token);
    expect(s.data.get(keys.record)).toBe(newer.record);
    expect(s.data.get(keys.mode)).toBe(newer.mode);
    expect(JSON.stringify(h.views)).not.toContain(secret);
    expect(h.view().canUseSavedOperator).toBe(true);
    // The failed owner cannot rewrite the newer record later either.
    const attempts = s.ops.length;
    await h.restore();
    expect(s.ops.length).toBe(attempts);
    expect([...s.data]).toEqual(newerEntries);
  });
  for (const change of ["login", "logout"] as const)
  test(`a retry precheck whose getItem reentrantly returns another tab's ${change} never logs out the old account`, async () => {
    const s = storage();
    const h = await harness(s);
    await signIn(h);
    h.transport(async () => { throw new Error(secret); });
    await h.logout();
    expect(h.view().canRetryLogout).toBe(true);
    const epoch = s.data.get(keys.epoch)!;
    let switched = false, newerEntries: Array<[string, string]> = [];
    s.onRead(key => {
      if (switched || key !== keys.epoch) return;
      switched = true;
      if (change === "logout") s.data.set(keys.epoch, "new-logout-epoch-fixture");
      s.data.set(keys.mode, "operator");
      s.data.set(keys.token, "new-precheck-token-fixture");
      s.data.set(keys.record, record(s.data.get(keys.epoch)!, "operator", "new-precheck-token-fixture", "new-login-record-fixture"));
      newerEntries = [...s.data];
    });
    h.calls.length = 0; h.s.ops.length = 0; h.views.length = 0; h.events.length = 0;
    await h.retryLogout();
    expect(switched).toBe(true);
    // The switched identity is seen by the precheck, so no logout is issued for
    // the old account and no shared storage is touched.
    expect(h.calls).toEqual([]);
    expect(h.s.ops).toEqual([]);
    expect([...s.data]).toEqual(newerEntries);
    // Refusal happens before the retry publishes any logging_out transition.
    expect(h.views.map(view => view.status)).not.toContain("logging_out");
    expect(h.view()).toMatchObject({ status: "signed_out", busy: false, canRetryLogout: false, user: null, operator: false });
    expect(h.view().message).toContain("其他窗口");
    expect(JSON.stringify(h.views)).not.toContain(secret);
    if (change === "logout") expect(s.data.get(keys.epoch)).not.toBe(epoch);
    // A second retry stays inert.
    await h.retryLogout();
    expect(h.calls).toEqual([]); expect(h.s.ops).toEqual([]); expect([...s.data]).toEqual(newerEntries);
  });
});

// Equivalents for the remaining retired tests/account-ui.test.ts `console`
// cases that the older describes above did not already cover. Each one drives
// the real controller and observes real request paths/headers/init policy, the
// real storage plan and the real published copy. No bundle source is read.
describe("cookie-first restore, saved-token recovery copy and identity change", () => {
  test("a saved account mode ignores a stale operator token when the cookie verifies", async () => {
    const s = storage(); seed(s, "account"); s.data.set(keys.token, "stale-operator-fixture");
    const h = await harness(s);
    h.transport(async () => Response.json(account));
    const before = [...s.data];
    await h.restore();
    expect(h.calls.map(call => call.path)).toEqual(["/api/admin/v1/session"]);
    const headers = new Headers(h.calls[0]!.init.headers);
    expect(headers.has("authorization")).toBe(false);
    expect(headers.get("x-voxloom-account-id")).toBeNull();
    expect(h.calls[0]!.init).toMatchObject({ method: "GET", credentials: "same-origin", cache: "no-store", redirect: "error" });
    expect(h.view()).toMatchObject({ status: "ready", operator: false, busy: false, message: "", warning: "" });
    expect(h.view().user).toEqual({ userId: user.userId, username: user.username, displayName: user.displayName, enabled: true });
    // The stale operator token is neither sent, adopted nor silently deleted.
    expect([...s.data]).toEqual(before); expect(s.writes).toEqual([]); expect(s.ops).toEqual([]); expect(h.ids).toBe(0);
    expect(s.data.get(keys.token)).toBe("stale-operator-fixture");
    expect(JSON.stringify(h.views)).not.toContain("stale-operator-fixture");
    // Private reads stay bound to the displayed personal account, never a bearer.
    h.calls.length = 0; h.transport(async () => Response.json([]));
    await h.request("/agents");
    const next = new Headers(h.calls[0]!.init.headers);
    expect(next.get("x-voxloom-account-id")).toBe(user.userId);
    expect(next.has("authorization")).toBe(false);
  });

  for (const saved of ["token", "no-token"] as const) test(`a legacy cookie-first rejection offers explicit operator recovery only when a token is saved: ${saved}`, async () => {
    const s = storage();
    if (saved === "token") s.data.set(keys.token, "saved-operator-fixture");
    const h = await harness(s);
    h.transport(async () => new Response(null, { status: 401 }));
    const before = [...s.data];
    await h.restore();
    expect(h.calls.map(call => call.path)).toEqual(["/api/admin/v1/session"]);
    expect(new Headers(h.calls[0]!.init.headers).has("authorization")).toBe(false);
    expect(h.view()).toMatchObject({ status: "signed_out", mode: "login", user: null, operator: false, busy: false, canRetryLogout: false });
    expect(h.view().canUseSavedOperator).toBe(saved === "token");
    expect([...s.data]).toEqual(before); expect(s.ops).toEqual([]);
    if (saved === "token") {
      // Recovery is offered as an explicit choice and never repastes the token.
      expect(h.view().message).toContain("本机有保存的操作者令牌");
      expect(h.view().message).toContain("无需重新粘贴");
      expect(h.view().message).not.toContain("saved-operator-fixture");
    } else {
      // Nothing was ever saved here, so no recovery may be claimed. A cookie-only
      // visitor also has no login that could have expired and typed no password.
      expect(h.view().message).toBe("");
    }
    expect(h.view().message).not.toMatch(/失效|不正确/);
    expect(JSON.stringify(h.views)).not.toContain("saved-operator-fixture");
    expect(JSON.stringify(h.views)).not.toContain(secret);
  });

  for (const attempt of ["operator-restore", "account-login"] as const) test(`an opposite-role session answer publishes the identity-change copy before any private read: ${attempt}`, async () => {
    const s = storage();
    const h = await harness(s);
    h.transport(async path => {
      if (path.endsWith("/login")) return Response.json({ user });
      return Response.json(attempt === "operator-restore" ? account : operator);
    });
    if (attempt === "operator-restore") await h.restore(secret);
    else await h.login({ mode: "login", username: "alice", password: "password-secret" });
    expect(h.calls.map(call => call.path)).toEqual(attempt === "operator-restore"
      ? ["/api/admin/v1/session"] : ["/api/auth/v1/login", "/api/admin/v1/session"]);
    expect(h.view()).toMatchObject({
      status: "signed_out", user: null, operator: false, busy: false, canRetryLogout: false, warning: "",
      mode: attempt === "operator-restore" ? "operator" : "login",
    });
    expect(h.view().message).toContain("登录身份发生变化");
    // Nothing is persisted for a role the visitor did not ask for.
    expect(s.ops).toEqual([]); expect([...s.data]).toEqual([]);
    expect(JSON.stringify(h.views)).not.toContain(secret);
    expect(JSON.stringify(h.views)).not.toContain("password-secret");
    // Private reads stay closed rather than falling through to the wrong role.
    expect((await rejection(h.request("/agents"))).code).toBe("session_not_ready");
    expect(h.calls.some(call => call.path.endsWith("/agents"))).toBe(false);
  });

  for (const key of [keys.epoch, keys.record, keys.mode] as const) for (const mode of ["login", "operator"] as const)
  test(`an unreadable ${key} stops an explicit ${mode} before any request`, async () => {
    const s = storage(); seed(s, "operator"); s.failRead(key);
    const h = await harness(s);
    h.transport(async () => Response.json(mode === "operator" ? operator : account));
    await (mode === "operator"
      ? h.login({ mode: "operator", token: "manual-fixture" })
      : h.login({ mode: "login", username: "alice", password: "password-secret" }));
    expect(h.calls).toEqual([]);
    expect(h.view()).toMatchObject({
      status: "signed_out", busy: false, user: null, operator: false, canRetryLogout: false,
      mode: mode === "operator" ? "operator" : "login",
    });
    expect(h.view().message).toContain("无法读取本机登录偏好");
    expect(s.writes).toEqual([]); expect(s.ops).toEqual([]);
    expect(JSON.stringify(h.views)).not.toContain(secret);
    expect(JSON.stringify(h.views)).not.toContain("manual-fixture");
  });
});

describe("logout copy, retry entry guards and cross-tab login fences", () => {
  for (const role of ["account", "operator"] as const) test(`an unconfirmed ${role} logout offers a retry only for a known original account`, async () => {
    const h = await harness(); await signIn(h, role);
    h.views.length = 0;
    h.transport(async () => { throw new Error(secret); });
    await h.logout();
    expect(h.calls.map(call => call.path)).toEqual(["/api/auth/v1/logout"]);
    expect(h.calls[0]!.init).toMatchObject({ method: "POST", body: "{}", credentials: "same-origin", cache: "no-store", redirect: "error" });
    const headers = new Headers(h.calls[0]!.init.headers);
    expect(headers.get("x-voxloom-account-id")).toBe(role === "account" ? user.userId : null);
    expect(headers.has("authorization")).toBe(false);
    expect(h.view()).toMatchObject({
      status: "signed_out", user: null, operator: false, busy: false,
      canRetryLogout: role === "account",
    });
    if (role === "account") {
      expect(h.view().message).toContain("退出请求未确认");
      expect(h.view().message).not.toContain("无法确认本机");
    } else {
      // An operator cookie carries no account id, so a retry could log out
      // whoever now holds that cookie. Only manual cleanup is safe.
      expect(h.view().message).toContain("服务器退出未确认");
      expect(h.view().message).toContain("手动清理本站浏览数据");
      expect(h.view().message).not.toContain("退出请求未确认，请检查网络");
    }
    expect(JSON.stringify(h.views)).not.toContain(secret);
  });

  test("an unconfirmed logout with failed local cleanup warns about the network and this machine", async () => {
    const h = await harness(); await signIn(h);
    h.s.failWrite("*");
    const before = [...h.s.data];
    h.views.length = 0; h.events.length = 0; h.s.ops.length = 0;
    h.transport(async () => { throw new Error(secret); });
    await h.logout();
    // Both the network and every local write are unavailable: the server logout
    // is still attempted, and the copy must say that neither side is confirmed.
    expect(h.calls.map(call => call.path)).toEqual(["/api/auth/v1/logout"]);
    expect(h.view()).toMatchObject({ status: "signed_out", busy: false, canRetryLogout: true, user: null, operator: false });
    expect(h.view().message).toContain("退出请求未确认");
    expect(h.view().message).toContain("无法确认本机");
    expect(h.view().message).toContain("手动清理浏览器站点数据");
    expect(h.view().message).not.toContain("已退出登录。");
    // The domain reset still ran and the cleanup was still attempted in order,
    // even though nothing could be persisted.
    expect(h.events[0]).toBe("reset");
    expect(h.s.ops.map(entry => [entry.op, entry.key])).toEqual([["set", keys.epoch], ["set", keys.mode], ["remove", keys.token], ["remove", keys.record]]);
    expect([...h.s.data]).toEqual(before);
    expect(JSON.stringify(h.views)).not.toContain(secret);
  });

  test("a confirmed server logout with failed local cleanup says the request completed", async () => {
    const h = await harness(); await signIn(h, "operator");
    h.s.failWrite(keys.token);
    h.views.length = 0;
    h.transport(async () => new Response(null, { status: 204 }));
    await h.logout();
    expect(h.view()).toMatchObject({ status: "signed_out", busy: false, canRetryLogout: false, user: null, operator: false });
    expect(h.view().message).toContain("退出请求已完成");
    expect(h.view().message).toContain("无法确认本机");
    expect(h.view().message).not.toContain("退出请求未确认");
    expect(h.view().message).not.toBe("已退出登录。");
    expect(JSON.stringify(h.views)).not.toContain(secret);
  });

  test("an unreadable local logout state fails closed before any request or shared write", async () => {
    const h = await harness(); await signIn(h);
    h.s.failRead(keys.epoch);
    const before = [...h.s.data];
    h.calls.length = 0; h.events.length = 0; h.views.length = 0; h.s.ops.length = 0;
    h.transport(async () => new Response(null, { status: 204 }));
    await h.logout();
    // The logout fence cannot be read, so this tab must not invalidate a cookie
    // it cannot identify, and must not write into storage it cannot verify.
    expect(h.calls).toEqual([]);
    expect(h.s.ops).toEqual([]);
    expect([...h.s.data]).toEqual(before);
    // Private domain state is still purged locally.
    expect(h.events[0]).toBe("reset");
    expect(h.view()).toMatchObject({ status: "signed_out", busy: false, canRetryLogout: false, user: null, operator: false });
    expect(h.view().message).toContain("无法读取本机登录偏好");
    expect(h.view().message).not.toBe("已退出登录。");
    expect(JSON.stringify(h.views)).not.toContain(secret);
  });

  test("a retry keeps the original account target and stops when the server reports a changed account", async () => {
    const h = await harness(); await signIn(h);
    h.transport(async () => { throw new Error(secret); });
    await h.logout();
    expect(h.view().canRetryLogout).toBe(true);
    const before = [...h.s.data];
    h.calls.length = 0; h.s.writes.length = 0; h.s.ops.length = 0; h.views.length = 0;
    // The browser cookie now belongs to somebody else. The retry must still name
    // the account it was created for, so the new account is never logged out.
    h.transport(async () => Response.json({ code: "account_changed" }, { status: 409 }));
    await h.retryLogout();
    expect(h.calls.map(call => call.path)).toEqual(["/api/auth/v1/logout"]);
    const headers = new Headers(h.calls[0]!.init.headers);
    expect(headers.get("x-voxloom-account-id")).toBe(user.userId);
    expect(headers.has("authorization")).toBe(false);
    expect([...h.s.data]).toEqual(before); expect(h.s.writes).toEqual([]); expect(h.s.ops).toEqual([]);
    expect(h.view()).toMatchObject({ status: "signed_out", busy: false, canRetryLogout: false, user: null, operator: false });
    expect(h.view().message).toContain("帐号已变化");
    expect(h.view().message).toContain("不会退出其他帐号");
    // The retired entry stays retired on a second click.
    await h.retryLogout();
    expect(h.calls.map(call => call.path)).toEqual(["/api/auth/v1/logout"]);
    expect(h.s.ops).toEqual([]);
  });

  test("a second retry while one is in flight neither duplicates the request nor reopens the entry", async () => {
    const h = await harness(); await signIn(h);
    h.transport(async () => { throw new Error(secret); });
    await h.logout();
    expect(h.view().canRetryLogout).toBe(true);
    const gate = deferred<Response>();
    h.calls.length = 0; h.views.length = 0;
    h.transport(() => gate.promise);
    const first = h.retryLogout();
    expect(h.view()).toMatchObject({ status: "logging_out", busy: true, canRetryLogout: false });
    await h.retryLogout();
    await h.logout();
    expect(h.calls.map(call => call.path)).toEqual(["/api/auth/v1/logout"]);
    gate.resolve(new Response(null, { status: 204 }));
    await first;
    expect(h.view()).toMatchObject({ status: "signed_out", busy: false, canRetryLogout: false });
    expect(h.view().message).toBe("已退出登录。");
    expect(h.calls.map(call => call.path)).toEqual(["/api/auth/v1/logout"]);
  });

  test("another tab's logout fences a pending explicit login without adopting or deleting its credentials", async () => {
    const s = storage(); seed(s, "operator");
    const h = await harness(s);
    const issued = deferred<void>();
    const session = deferred<Response>();
    h.transport(async path => {
      if (path.endsWith("/login")) return Response.json({ user });
      issued.resolve();
      return session.promise;
    });
    const task = h.login({ mode: "login", username: "alice", password: "password-secret" });
    await issued.promise;
    expect(h.calls.map(call => call.path)).toEqual(["/api/auth/v1/login", "/api/admin/v1/session"]);
    // Another tab logs out while our session verification is still in flight.
    s.data.set(keys.epoch, "other-tab-epoch");
    s.data.set(keys.mode, "signed_out");
    s.data.delete(keys.token);
    s.data.delete(keys.record);
    const before = [...s.data];
    s.writes.length = 0; s.ops.length = 0; h.views.length = 0; h.events.length = 0;
    session.resolve(Response.json(account));
    await task;
    expect(h.events[0]).toBe("reset");
    expect(h.view()).toMatchObject({ status: "signed_out", user: null, operator: false, busy: false, canRetryLogout: false });
    expect(h.view().message).toContain("其他窗口已退出登录");
    expect([...s.data]).toEqual(before); expect(s.writes).toEqual([]); expect(s.ops).toEqual([]);
    expect(s.data.has(keys.token)).toBe(false);
    expect(JSON.stringify(h.views)).not.toContain(secret);
    expect(JSON.stringify(h.views)).not.toContain("password-secret");
  });

  test("a 409 account_changed on a private read clears this tab and never issues a server logout", async () => {
    const s = storage(); seed(s, "account");
    const h = await harness(s);
    h.transport(async path => path.endsWith("/session") ? Response.json(account) : Response.json([]));
    await h.restore();
    expect(h.view().status).toBe("ready");
    const before = [...s.data];
    h.calls.length = 0; h.events.length = 0; h.views.length = 0; s.writes.length = 0; s.ops.length = 0;
    h.transport(async () => Response.json({ code: "account_changed" }, { status: 409 }));
    expect((await rejection(h.request("/agents"))).code).toBe("account_changed");
    expect(h.events[0]).toBe("reset");
    expect(h.view()).toMatchObject({ status: "signed_out", user: null, operator: false, busy: false, canRetryLogout: false });
    expect(h.view().message).toContain("帐号已在其他窗口切换");
    // Only the local operator-token key is dropped. The account that replaced us
    // is never logged out from this stale tab.
    expect(h.calls.map(call => call.path)).toEqual(["/api/admin/v1/agents"]);
    expect(h.calls.some(call => call.path.endsWith("/logout"))).toBe(false);
    expect(s.ops).toEqual([{ op: "remove", key: keys.token, value: null }]);
    expect([...s.data]).toEqual(before);
    expect(s.data.get(keys.mode)).toBe("account");
    expect(JSON.stringify(h.views)).not.toContain(secret);
    // The cleared tab cannot read private data again without a new login.
    expect((await rejection(h.request("/agents"))).code).toBe("session_not_ready");
    expect(h.calls.map(call => call.path)).toEqual(["/api/admin/v1/agents"]);
  });
});

test("independent browser graph bundles and runs the real session controller without DOM or crypto.subtle", async () => {
  const mod = await module();
  const { buildConsoleBundle } = await import("../../scripts/lib/console-bundle.ts");
  const temp = await realpath(await mkdtemp(join(tmpdir(), "voxloom-session-"))); temporary.push(temp);
  await mkdir(join(temp, "src/admin/console"), { recursive: true }); await cp(client, join(temp, "src/admin/console/client"), { recursive: true });
  await writeFile(join(temp, "src/admin/console/client/entry.ts"), 'import { createSessionController } from "./core/session.ts"; import { tokenFingerprint } from "./core/session-storage.ts"; Object.assign(globalThis, { createSessionController, tokenFingerprint });');
  const { js } = await buildConsoleBundle(temp);
  expect(js).not.toMatch(/\bBun\b|\bprocess\b|\bBuffer\b|\brequire\b|node:|bun:|sourceMappingURL/);
  const sandbox: { createSessionController?: typeof mod.createSessionController; tokenFingerprint?: (value: string) => string } = {};
  new Function("globalThis", "document", "window", "crypto", "Bun", "process", js)(sandbox, undefined, undefined, undefined, undefined, undefined);
  const s = storage(); const h = sandbox.createSessionController!({ storage: s.port, fetch: async () => Response.json(operator), onReset() {} });
  await h.restore(secret); expect(h.view().status).toBe("ready");
  expect(JSON.parse(s.data.get(keys.record)!).tokenHash).toBe(new Bun.CryptoHasher("sha256").update(secret).digest("hex"));
  for (const token of ["abc", "中文\u{1f642}portable-token", "x".repeat(55), "x".repeat(64), "x".repeat(1000)]) {
    expect(sandbox.tokenFingerprint!(token)).toBe(new Bun.CryptoHasher("sha256").update(token).digest("hex"));
  }
  expect(sandbox.tokenFingerprint!("")).toBe("");
  expect(JSON.stringify(h.view())).not.toContain(secret);
});
