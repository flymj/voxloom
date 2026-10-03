import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { ACCOUNT_SCHEMA, AccountStore, type AccountSession } from "../src/accounts/store.ts";
import { AccountHttp } from "../src/accounts/http.ts";

const origin = "https://console.example";
const prefix = "/api/auth/v1/dingtalk";
const databases: Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });
async function fixture() {
  const db = new Database(":memory:"); databases.push(db);
  db.exec("PRAGMA foreign_keys=ON"); db.exec(ACCOUNT_SCHEMA);
  const store = new AccountStore(db);
  const invitation = store.createInvitation({ maxUses: 2 });
  const alice = await store.register({ username: "alice", password: "Alice-password-123", invitationCode: invitation.code });
  const bob = await store.register({ username: "bobby", password: "Bobby-password-123", invitationCode: invitation.code });
  return { db, store, alice, bob, http: new AccountHttp(store, origin) };
}
function request(session: AccountSession | null, suffix = "", method = "GET", body?: unknown) {
  return new Request(origin + prefix + suffix, {
    method, headers: {
      origin, "content-type": "application/json",
      ...(session ? { cookie: `voxloom_session=${session.sessionToken}`, "x-voxloom-account-id": session.user.userId } : {}),
    }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

test("personal binding API issues a one-time command and never returns it from status", async () => {
  const { http, alice } = await fixture();
  const response = (await http.handle(request(alice, "/challenges", "POST", {})))!;
  expect(response.status).toBe(201);
  const issued = await response.json() as any;
  expect(issued.code).toMatch(/^vlb_[A-Za-z0-9_-]{22}$/u);
  expect(issued.command).toBe(`绑定 ${issued.code}`);
  expect(issued.challenge.status).toBe("waiting");
  expect(response.headers.get("cache-control")).toBe("no-store");
  const status = (await http.handle(request(alice)))!;
  expect(status.status).toBe(200);
  const body = await status.json() as any;
  expect(body.challenge.challengeId).toBe(issued.challenge.challengeId);
  expect(body.bindings).toEqual([]);
  expect(JSON.stringify(body)).not.toContain(issued.code);
});

const identity = { clientId: "ding-app", corpId: "ding-corp", subjectKind: "staff" as const, subjectId: "staff-alice", displayName: "Alice DingTalk" };
async function issue(http: AccountHttp, session: AccountSession) {
  const response = (await http.handle(request(session, "/challenges", "POST", {})))!;
  expect(response.status).toBe(201);
  return await response.json() as any;
}

test("only the signed-in account can confirm an observed identity and unbind it", async () => {
  const { http, store, alice, bob } = await fixture();
  const issued = await issue(http, alice);
  const path = `/challenges/${issued.challenge.challengeId}`;
  const premature = (await http.handle(request(alice, path + "/confirm", "POST", {})))!;
  expect(premature.status).toBe(409);
  expect(store.dingtalkBindings().observe(issued.code, identity, "message-1")).toBe("observed");
  expect((await http.handle(request(bob, path + "/confirm", "POST", {})))!.status).toBe(404);
  const confirmed = (await http.handle(request(alice, path + "/confirm", "POST", {})))!;
  expect(confirmed.status).toBe(200);
  const { binding } = await confirmed.json() as any;
  expect(binding.identity).toEqual(identity);
  expect(store.dingtalkBindings().resolve(identity)?.userId).toBe(alice.user.userId);
  expect((await http.handle(request(bob, `/bindings/${binding.bindingId}`, "DELETE")))!.status).toBe(404);
  expect((await http.handle(request(alice, `/bindings/${binding.bindingId}`, "DELETE")))!.status).toBe(204);
  expect(store.dingtalkBindings().resolve(identity)).toBeNull();
  expect((await http.handle(request(alice, path + "/confirm", "POST", {})))!.status).not.toBe(200);
});

test("cancel consumes the pending challenge without creating a binding", async () => {
  const { http, store, alice } = await fixture();
  const issued = await issue(http, alice);
  expect((await http.handle(request(alice, `/challenges/${issued.challenge.challengeId}/cancel`, "POST", {})))!.status).toBe(204);
  expect(store.dingtalkBindings().observe(issued.code, identity, "message-2")).toBe("unavailable");
  const status = await (await http.handle(request(alice)))!.json() as any;
  expect(status.challenge.status).toBe("cancelled");
  expect(status.bindings).toEqual([]);
});

test("cookie session is required; chat and operator bearer credentials cannot manage bindings", async () => {
  const { http, store, alice } = await fixture();
  expect((await http.handle(request(null)))!.status).toBe(401);
  const access = store.issueAccessToken(alice.user.userId, origin);
  for (const token of [access.token, "operator-token-not-an-account"]) {
    const req = request(alice, "/challenges", "POST", {});
    req.headers.set("authorization", `Bearer ${token}`);
    expect((await http.handle(req))!.status).toBe(401);
  }
  expect((await http.handle(request(alice)))!.status).toBe(200);
});

test("all binding writes require exact browser origin and current account marker", async () => {
  const { http, alice, bob } = await fixture();
  for (const foreign of ["https://evil.example", "null", ""]) {
    const req = request(alice, "/challenges", "POST", {});
    if (foreign) req.headers.set("origin", foreign); else req.headers.delete("origin");
    expect((await http.handle(req))!.status).toBe(403);
  }
  const stale = request(bob, "/challenges", "POST", {});
  stale.headers.set("x-voxloom-account-id", alice.user.userId);
  expect((await http.handle(stale))!.status).toBe(409);
  const omitted = request(alice, "/challenges", "POST", {});
  omitted.headers.delete("x-voxloom-account-id");
  expect((await http.handle(omitted))!.status).toBe(409);
  const status = await (await http.handle(request(alice)))!.json() as any;
  expect(status.challenge).toBeNull();
});

test("identity cannot be supplied through a browser body or a public observe endpoint", async () => {
  const { http, alice } = await fixture();
  const forged = (await http.handle(request(alice, "/challenges", "POST", { identity, userId: "someone-else" })))!;
  expect(forged.status).toBe(400);
  expect((await http.handle(request(alice, "/observe", "POST", { code: "vlb_forged", identity })))!.status).toBe(404);
  const status = await (await http.handle(request(alice)))!.json() as any;
  expect(status.challenge).toBeNull();
});

test("mutations recheck the session after the request body has finished streaming", async () => {
  const { http, store, alice } = await fixture();
  let complete!: () => void;
  const ready = new Promise<void>(resolve => { complete = resolve; });
  const body = new ReadableStream({ async start(controller) { await ready; controller.enqueue(new TextEncoder().encode("{}")); controller.close(); } });
  const seed = request(alice, "/challenges", "POST");
  const req = new Request(seed.url, { method: "POST", headers: seed.headers, body });
  const pending = http.handle(req);
  store.logout(alice.sessionToken);
  complete();
  expect((await pending)!.status).toBe(401);
  expect(store.dingtalkBindings().status(alice.user.userId).challenge).toBeNull();
});

test("binding requests reject malformed bodies and preserve private response headers", async () => {
  const { http, alice } = await fixture();
  const badType = request(alice, "/challenges", "POST", {}); badType.headers.set("content-type", "text/plain");
  expect((await http.handle(badType))!.status).toBe(415);
  const large = request(alice, "/challenges", "POST", { padding: "x".repeat(8192) });
  expect((await http.handle(large))!.status).toBe(413);
  const status = (await http.handle(request(alice)))!;
  expect(status.headers.get("cache-control")).toBe("no-store");
  expect(status.headers.get("referrer-policy")).toBe("no-referrer");
  expect(status.headers.get("x-content-type-options")).toBe("nosniff");
  expect((await http.handle(request(alice, "/challenges/not-a-uuid/confirm", "POST", {})))!.status).toBe(400);
});
