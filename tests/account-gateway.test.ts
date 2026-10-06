import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { ACCOUNT_SCHEMA, AccountStore } from "../src/accounts/store.ts";
import { AccountHttp } from "../src/accounts/http.ts";
import { proxyAccountRequest } from "../src/accounts/gateway.ts";

const cleanup: Array<() => void | Promise<void>> = [];
const origin = "http://127.0.0.1:47821";
afterEach(async () => { for (const stop of cleanup.splice(0).reverse()) await stop(); });

async function fixture() {
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys=ON");
  db.exec(ACCOUNT_SCHEMA);
  cleanup.push(() => db.close());
  const accounts = new AccountStore(db);
  const invitation = accounts.createInvitation({ maxUses: 2 });
  const alice = await accounts.register({ invitationCode: invitation.code, username: "alice", password: "Alice-password-123" });
  const bob = await accounts.register({ invitationCode: invitation.code, username: "bobby", password: "Bobby-password-123" });
  const requests: Array<{ userId: string; path: string; authorization: string | null; cookie: string | null; origin: string | null }> = [];
  const servers = new Map<string, { origin: string; token: string }>();
  for (const session of [alice, bob]) {
    const token = `private-worker-${session.user.userId}`;
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
      requests.push({ userId: session.user.userId, path: new URL(request.url).pathname, authorization: request.headers.get("authorization"), cookie: request.headers.get("cookie"), origin: request.headers.get("origin") });
      if (request.headers.get("authorization") !== `Bearer ${token}`) return new Response(null, { status: 401 });
      if (new URL(request.url).pathname.endsWith("/session")) return Response.json({ operator: true, user: null, agents: [{ displayName: session.user.username }], connectionId: "private-connection" });
      return Response.json({ owner: session.user.userId, models: [{ modelId: "same:model", label: session.user.username }] }, { headers: { "set-cookie": "worker-secret=must-not-escape" } });
    } });
    cleanup.push(() => server.stop(true));
    servers.set(session.user.userId, { origin: `http://127.0.0.1:${server.port}`, token });
  }
  const workers = { ensure: async (userId: string) => servers.get(userId)!, reconcile: async () => {}, close: async () => {} };
  const auth = new AccountHttp(accounts, origin);
  const request = (session = alice, path = "/api/admin/v1/models", method = "GET", body?: unknown) => new Request(origin + path, {
    method, headers: { cookie: `voxloom_session=${session.sessionToken}`, "x-voxloom-account-id": session.user.userId, origin, "content-type": "application/json", authorization: "Bearer injected-client-token" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { accounts, alice, bob, requests, servers, workers, auth, request };
}

test("full console requests select the authenticated account worker and never expose its token", async () => {
  const f = await fixture();
  for (const session of [f.alice, f.bob]) {
    const response = await proxyAccountRequest(f.request(session), { auth: f.auth, workers: f.workers, kind: "console" });
    expect(response.status).toBe(200);
    expect((await response.json() as { owner: string }).owner).toBe(session.user.userId);
    expect(response.headers.get("set-cookie")).toBeNull();
  }
  expect(f.requests[0]!.authorization).toBe(`Bearer ${f.servers.get(f.alice.user.userId)!.token}`);
  expect(f.requests[0]!.cookie).toBeNull();
  expect(f.requests[0]!.origin).toBe(f.servers.get(f.alice.user.userId)!.origin);
});

test("normal accounts retain the existing full console route surface but cannot administer platform accounts", async () => {
  const f = await fixture();
  for (const path of ["/models/providers/provider", "/agents", "/channels", "/installations/bind", "/coding-workspaces", "/announcements/draft", "/settings"]) {
    const response = await proxyAccountRequest(f.request(f.alice, "/api/admin/v1" + path, "POST", {}), { auth: f.auth, workers: f.workers, kind: "console" });
    expect(response.status).toBe(200);
  }
  const before = f.requests.length;
  for (const path of ["/users", "/invitations", "/users/other/disable", "/groups", "/groups/g1/members", "/provisions", "/provisions/knowledge/x", "/knowledge/catalog"]) {
    const response = await proxyAccountRequest(f.request(f.alice, "/api/admin/v1" + path), { auth: f.auth, workers: f.workers, kind: "console" });
    expect(response.status).toBe(403);
  }
  expect(f.requests).toHaveLength(before);
});

test("workbench and console share account identity without treating the user as the platform operator", async () => {
  const f = await fixture();
  const consoleSession = await proxyAccountRequest(f.request(f.alice, "/api/admin/v1/session"), { auth: f.auth, workers: f.workers, kind: "console" });
  expect(await consoleSession.json()).toMatchObject({ user: f.alice.user, operator: false });
  const chatSession = await proxyAccountRequest(f.request(f.alice, "/api/workbench/v1/session"), { auth: f.auth, workers: f.workers, kind: "serve" });
  expect(await chatSession.json()).toMatchObject({ user: f.alice.user, operator: false, agents: [{ displayName: "alice" }] });
});

for (const kind of ["console", "serve"] as const) {
  test(`${kind} rejects stale-tab identity before reading or dispatching account data`, async () => {
    const f = await fixture();
    const path = kind === "console" ? "/api/admin/v1/models/providers/self" : "/api/workbench/v1/conversations/old/messages";
    for (const method of ["GET", "POST"]) {
      const stale = f.request(f.bob, path, method, method === "POST" ? { apiKey: "alice-unsaved-key" } : undefined);
      stale.headers.set("x-voxloom-account-id", f.alice.user.userId);
      const response = await proxyAccountRequest(stale, { auth: f.auth, workers: f.workers, kind });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: "account_changed" });
    }
    expect(f.requests).toHaveLength(0);
  });
}

test("resource calls require a bootstrapped identity while initial session discovery remains possible", async () => {
  const f = await fixture();
  const resource = f.request(); resource.headers.delete("x-voxloom-account-id");
  expect((await proxyAccountRequest(resource, { auth: f.auth, workers: f.workers, kind: "console" })).status).toBe(409);
  const bootstrap = f.request(f.alice, "/api/admin/v1/session"); bootstrap.headers.delete("x-voxloom-account-id");
  expect((await proxyAccountRequest(bootstrap, { auth: f.auth, workers: f.workers, kind: "console" })).status).toBe(200);
  expect(f.requests).toHaveLength(0);
});

test("missing login never reaches a worker while mutations are no longer origin-gated", async () => {
  const f = await fixture();
  const unauthorized = await proxyAccountRequest(new Request(origin + "/api/admin/v1/models"), { auth: f.auth, workers: f.workers, kind: "console" });
  expect(unauthorized.status).toBe(401);
  const foreign = new Request(origin + "/api/admin/v1/agents", { method: "POST", headers: { cookie: `voxloom_session=${f.alice.sessionToken}`, "x-voxloom-account-id": f.alice.user.userId, origin: "https://foreign.invalid", "content-type": "application/json" }, body: "{}" });
  expect((await proxyAccountRequest(foreign, { auth: f.auth, workers: f.workers, kind: "console" })).status).toBe(200);
  expect(f.requests).toHaveLength(1);
});

test("revoked session after worker startup cannot dispatch a mutation", async () => {
  const f = await fixture();
  const workers = { ...f.workers, ensure: async (userId: string) => { f.accounts.logout(f.alice.sessionToken); return f.servers.get(userId)!; } };
  const response = await proxyAccountRequest(f.request(f.alice, "/api/admin/v1/agents", "POST", {}), { auth: f.auth, workers, kind: "console" });
  expect(response.status).toBe(401);
  expect(f.requests).toHaveLength(0);
});

test("session revocation before response consumption cancels the private upstream", async () => {
  const f = await fixture();
  const cancelled = Promise.withResolvers<boolean>();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    request.signal.addEventListener("abort", () => cancelled.resolve(true));
    f.accounts.logout(f.alice.sessionToken);
    return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(": ready\\n\\n")); }, cancel() { cancelled.resolve(true); } }), { headers: { "content-type": "text/event-stream" } });
  } });
  cleanup.push(() => server.stop(true));
  f.servers.set(f.alice.user.userId, { origin: `http://127.0.0.1:${server.port}`, token: "private-worker-test-token" });
  const response = await proxyAccountRequest(f.request(f.alice, "/api/workbench/v1/conversations/a/events"), { auth: f.auth, workers: f.workers, kind: "serve" });
  expect(response.status).toBe(401);
  expect(await Promise.race([cancelled.promise, Bun.sleep(300).then(() => false)])).toBe(true);
});

test("idle proxied SSE closes after logout without forwarding another private event", async () => {
  const f = await fixture();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(": ready\\n\\n")); } }), { headers: { "content-type": "text/event-stream" } });
  } });
  cleanup.push(() => server.stop(true));
  f.servers.set(f.alice.user.userId, { origin: `http://127.0.0.1:${server.port}`, token: "private-worker-test-token" });
  const response = await proxyAccountRequest(f.request(f.alice, "/api/workbench/v1/conversations/a/events"), { auth: f.auth, workers: f.workers, kind: "serve" });
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  expect((await reader.read()).done).toBe(false);
  f.accounts.logout(f.alice.sessionToken);
  const next = await Promise.race([reader.read(), Bun.sleep(1800).then(() => ({ done: false }))]);
  expect(next.done).toBe(true);
});

test("failed workers cannot fall back to global data or leak diagnostic secrets", async () => {
  const f = await fixture();
  const workers = { ...f.workers, ensure: async () => { throw new Error("secret-worker-token and platform-path"); } };
  const response = await proxyAccountRequest(f.request(), { auth: f.auth, workers, kind: "console" });
  expect(response.status).toBe(503);
  expect(await response.text()).not.toContain("secret-worker-token");
  expect(f.requests).toHaveLength(0);
});
