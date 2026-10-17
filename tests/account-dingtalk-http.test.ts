import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { ACCOUNT_SCHEMA, AccountStore, type AccountSession } from "../src/accounts/store.ts";
import { AccountHttp } from "../src/accounts/http.ts";

const origin = "https://console.example";
const prefix = "/api/auth/v1/dingtalk";
const databases: Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });
const identity = { clientId: "ding-app", corpId: "ding-corp", subjectKind: "staff" as const, subjectId: "staff-alice", displayName: "Alice DingTalk" };
async function fixture(options: ConstructorParameters<typeof AccountHttp>[2] = {}) {
  const db = new Database(":memory:"); databases.push(db);
  db.exec("PRAGMA foreign_keys=ON"); db.exec(ACCOUNT_SCHEMA);
  const store = new AccountStore(db);
  const alice = await store.register({ username: "alice", password: "Alice-password-123" });
  const bob = await store.register({ username: "bobby", password: "Bobby-password-123" });
  return { db, store, alice, bob, http: new AccountHttp(store, origin, options) };
}
function request(session: AccountSession | null, suffix = "", method = "GET", body?: unknown) {
  return new Request(origin + prefix + suffix, {
    method, headers: {
      origin, "content-type": "application/json",
      ...(session ? { cookie: `voxloom_session=${session.sessionToken}`, "x-voxloom-account-id": session.user.userId } : {}),
    }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
function legacyBinding(db: Database, userId: string, kind = "legacy", ident = identity) {
  const bindingId = crypto.randomUUID();
  db.query(`INSERT INTO account_dingtalk_bindings(binding_id,user_id,client_id,corp_id,subject_kind,subject_id,display_name,created_at,kind)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(bindingId, userId, ident.clientId, ident.corpId, ident.subjectKind, ident.subjectId, ident.displayName, Date.now(), kind);
  return bindingId;
}

test("status keeps bindings, accountOrigin and hasPassword, adds the robot names and has no challenge", async () => {
  const { http, db, alice } = await fixture({ robotNames: () => ["VoxLoom 机器人", "备用机器人"] });
  const empty = await (await http.handle(request(alice)))!.json() as any;
  expect(empty).toEqual({ bindings: [], robots: ["VoxLoom 机器人", "备用机器人"], accountOrigin: "console", hasPassword: true });
  expect("challenge" in empty).toBe(false);
  const id = legacyBinding(db, alice.user.userId);
  const body = await (await http.handle(request(alice)))!.json() as any;
  expect(body.bindings).toMatchObject([{ bindingId: id, identity, kind: "legacy" }]);
  const response = (await http.handle(request(alice)))!;
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
});

test("a failing robot-name source does not break the status", async () => {
  const { http, alice } = await fixture({ robotNames: () => { throw new Error("boom"); } });
  expect(((await (await http.handle(request(alice)))!.json()) as any).robots).toEqual([]);
});

test("the challenge routes are gone", async () => {
  const { http, alice } = await fixture();
  for (const [suffix, method] of [["/challenges", "POST"], ["/challenges/6b2d3f10-0000-4000-8000-000000000000/confirm", "POST"],
    ["/challenges/6b2d3f10-0000-4000-8000-000000000000/cancel", "POST"], ["/observe", "POST"]] as const) {
    expect((await http.handle(request(alice, suffix, method, {})))!.status).toBe(404);
  }
});

test("only the signed-in account can unbind its own binding", async () => {
  const { http, db, store, alice, bob } = await fixture();
  const id = legacyBinding(db, alice.user.userId, "linked");
  expect((await http.handle(request(bob, `/bindings/${id}`, "DELETE")))!.status).toBe(404);
  expect((await http.handle(request(alice, `/bindings/${id}`, "DELETE")))!.status).toBe(204);
  expect(store.dingtalkBindings().resolve(identity)).toBeNull();
  expect((await http.handle(request(alice, `/bindings/${id}`, "DELETE")))!.status).toBe(404);
  expect((await http.handle(request(alice, "/bindings/not-a-uuid", "DELETE")))!.status).toBe(400);
});

test("the last identity of a dingtalk-created account cannot be unbound: 409 last_identity", async () => {
  const { http, db, store } = await fixture();
  const created = store.registerFromDingTalk({ clientId: "ding-app", corpId: "ding-corp", subjectId: "staff-auto", subjectKind: "staff", displayName: "Auto" }, Date.now());
  if (created.outcome !== "created") throw new Error("fixture");
  const link = store.issueLoginLink({ userId: created.user.userId, purpose: "login", identity: { clientId: "ding-app", corpId: "ding-corp", subjectId: "staff-auto" }, now: Date.now() });
  const session = store.consumeLoginLink(link.token, { now: Date.now() }).session;
  const status = await (await http.handle(request(session)))!.json() as any;
  expect(status).toMatchObject({ accountOrigin: "dingtalk", hasPassword: false, bindings: [{ kind: "auto" }] });
  const refused = (await http.handle(request(session, `/bindings/${status.bindings[0].bindingId}`, "DELETE")))!;
  expect(refused.status).toBe(409);
  expect(await refused.json()).toEqual({ code: "last_identity", message: "钉钉自动创建的帐号不能解除最后一个钉钉身份；如需停用请联系管理员。" });
  expect(db.query("SELECT count(*) AS n FROM account_dingtalk_bindings WHERE user_id=?").get(created.user.userId)).toEqual({ n: 1 });
});

test("cookie session is required; chat and operator bearer credentials cannot manage bindings", async () => {
  const { http, store, db, alice } = await fixture();
  const id = legacyBinding(db, alice.user.userId);
  expect((await http.handle(request(null)))!.status).toBe(401);
  const access = store.issueAccessToken(alice.user.userId, origin);
  for (const token of [access.token, "operator-token-not-an-account"]) {
    const req = request(alice, `/bindings/${id}`, "DELETE");
    req.headers.set("authorization", `Bearer ${token}`);
    expect((await http.handle(req))!.status).toBe(401);
  }
  expect((await http.handle(request(alice)))!.status).toBe(200);
});

test("unbinding requires exact browser origin and current account marker", async () => {
  const { http, db, alice, bob } = await fixture();
  const id = legacyBinding(db, alice.user.userId);
  for (const foreign of ["https://evil.example", "null", ""]) {
    const req = request(alice, `/bindings/${id}`, "DELETE");
    if (foreign) req.headers.set("origin", foreign); else req.headers.delete("origin");
    expect((await http.handle(req))!.status).toBe(403);
  }
  const stale = request(bob, `/bindings/${id}`, "DELETE");
  stale.headers.set("x-voxloom-account-id", alice.user.userId);
  expect((await http.handle(stale))!.status).toBe(409);
  const omitted = request(alice, `/bindings/${id}`, "DELETE");
  omitted.headers.delete("x-voxloom-account-id");
  expect((await http.handle(omitted))!.status).toBe(409);
  expect(((await (await http.handle(request(alice)))!.json()) as any).bindings).toHaveLength(1);
});
