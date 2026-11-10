import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { AccountHttp } from "../src/accounts/http.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { Registry } from "../src/storage/registry.ts";
import { proxyManagedKnowledgeRequest } from "../src/knowledge/managed-control.ts";
import { Database } from "bun:sqlite";

const PREFIX = "/api/admin/v1/knowledge/manage";
const UUID = "01234567-89ab-4def-8123-456789abcdef";
const KB = "kb_" + "a".repeat(32);
const JOB = "job_" + "c".repeat(32);
const TOKEN = "managed-private-" + "a".repeat(32);
const SUPERVISOR_TOKEN = "supervisor-private-" + "b".repeat(32);
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

type Seen = { path: string; search: string; method: string; headers: Headers; body: string };
async function fixture() {
  const saved = [process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL, process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN];
  delete process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL;
  delete process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN;
  cleanups.push(() => {
    for (const [index, key] of ["VOXLOOM_KNOWLOOM_SUPERVISE_URL", "VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN"].entries()) {
      if (saved[index] === undefined) delete process.env[key]; else process.env[key] = saved[index];
    }
  });
  const root = mkdtempSync(join(realpathSync(tmpdir()), "voxloom-managed-gateway-"));
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(join(root, "parent"));
  const registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  let workerCalls = 0;
  const parent = await startAdminConsole({
    paths, port: 0, token: "root-operator-token",
    accountWorkers: {
      async ensure() { workerCalls++; throw new Error("Must not enter account worker"); },
      async reconcile() {}, async close() {},
    },
  });
  cleanups.push(() => parent.stop());
  const accounts = registry.accounts();
  const alice = await accounts.register({ username: "alice", displayName: "Same name", password: "Disposable-password-123" });
  const bob = await accounts.register({ username: "bobby", displayName: "Same name", password: "Disposable-password-123" });
  const managedCalls: Seen[] = [];
  const supervisorCalls: Seen[] = [];
  let managedReply: (seen: Seen) => Response | Promise<Response> = () => Response.json({ kbs: [] });
  const managed = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const seen = { path: new URL(request.url).pathname, search: new URL(request.url).search, method: request.method, headers: request.headers, body: await request.text() };
    managedCalls.push(seen);
    return managedReply(seen);
  } });
  cleanups.push(async () => { await managed.stop(true); });
  const managementUrl = `http://127.0.0.1:${managed.port}/api/managed/v1`;
  let descriptor: (id: string) => Response | Promise<Response> = id => Response.json({
    schema_version: "knowloom.managed-connection.v1", account_id: id, generation: UUID, management_url: managementUrl, token: TOKEN,
  });
  const supervisor = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const seen = { path: new URL(request.url).pathname, search: new URL(request.url).search, method: request.method, headers: request.headers, body: await request.text() };
    supervisorCalls.push(seen);
    return descriptor(seen.path.split("/")[3]!);
  } });
  cleanups.push(async () => { await supervisor.stop(true); });
  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL = `http://127.0.0.1:${supervisor.port}`;
  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN = SUPERVISOR_TOKEN;
  const request = (session = alice, suffix = "/kbs", method = "GET", body?: string, extra: Record<string, string | null> = {}) => {
    const headers = new Headers({ cookie: `voxloom_session=${session.sessionToken}`, "x-voxloom-account-id": session.user.userId, origin: parent.origin, "content-type": "application/json" });
    for (const [key, value] of Object.entries(extra)) { if (value === null) headers.delete(key); else headers.set(key, value); }
    return new Request(parent.origin + PREFIX + suffix, { method, headers, ...(body === undefined ? {} : { body }) });
  };
  return {
    root, parent, accounts, alice, bob, request, auth: new AccountHttp(accounts, parent.origin), managementUrl,
    managedCalls, supervisorCalls, workerCalls: () => workerCalls,
    call: (...args: Parameters<typeof request>) => fetch(request(...args)),
    reply: (fn: typeof managedReply) => { managedReply = fn; },
    descriptor: (fn: typeof descriptor) => { descriptor = fn; },
  };
}

test("root cookie gateway uses authenticated UUID, never workers or browser credentials", async () => {
  const f = await fixture();
  for (const session of [f.alice, f.bob]) {
    const response = await f.call(session, "/kbs", "GET", undefined, { "x-knowloom-managed-token": "browser-secret", "x-knowloom-supervise-token": "browser-secret" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ kbs: [] });
  }
  expect(f.supervisorCalls.map(c => c.path)).toEqual([f.alice, f.bob].map(s => `/v1/tenants/${s.user.userId}/management`));
  for (const call of f.supervisorCalls) {
    expect(call.method).toBe("POST"); expect(call.body).toBe("");
    expect(call.headers.get("x-knowloom-supervise-token")).toBe(SUPERVISOR_TOKEN);
  }
  for (const call of [...f.supervisorCalls, ...f.managedCalls]) {
    for (const key of ["cookie", "authorization", "origin", "x-voxloom-account-id"]) expect(call.headers.has(key)).toBe(false);
  }
  for (const call of f.managedCalls) {
    expect(call.path).toBe("/api/managed/v1/kbs");
    expect(call.headers.get("x-knowloom-managed-token")).toBe(TOKEN);
    expect(call.headers.has("x-knowloom-supervise-token")).toBe(false);
  }
  expect(f.workerCalls()).toBe(0);
});

test("real observed health and capabilities DTOs pass without exposing a connection descriptor", async () => {
  const f = await fixture();
  const health = { schema_version: "knowloom.managed-health.v1", status: "ok", owner_id: f.alice.user.userId, generation: UUID };
  const capabilities = { schema_version: "knowloom.managed-capabilities.v1", features: ["kb.create", "kb.list", "kb.get", "documents.list", "documents.get", "documents.history", "originals.download", "uploads.create", "uploads.begin", "uploads.chunk", "uploads.seal", "uploads.inspect", "uploads.import", "uploads.abort"] };
  f.reply(seen => Response.json(seen.path.endsWith("/health") ? health : capabilities));
  expect(await (await f.call(f.alice, "/health")).json()).toEqual(health);
  expect(await (await f.call(f.alice, "/capabilities")).json()).toEqual(capabilities);
});

test("supervisor configuration remains compatible with existing trimmed URL-safe credentials", async () => {
  const f = await fixture();
  const token = "s".repeat(256);
  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL = ` ${process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL}/ `;
  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN = ` ${token}\n`;
  const response = await f.call();
  expect(response.status).toBe(200);
  expect(f.supervisorCalls[0]!.headers.get("x-knowloom-supervise-token")).toBe(token);
});

test("root requires personal session and exact account binding even for GET", async () => {
  const f = await fixture();
  for (const [headers, status] of [
    [{ cookie: null }, 401], [{ "x-voxloom-account-id": null }, 409],
    [{ "x-voxloom-account-id": f.bob.user.userId }, 409],
    [{ authorization: "Bearer invalid" }, 401],
    [{ authorization: `Bearer ${f.parent.token}` }, 403],
  ] as const) expect((await f.call(f.alice, "/kbs", "GET", undefined, headers)).status).toBe(status);
  for (const origin of [null, "https://foreign.invalid", "null"]) {
    expect((await f.call(f.alice, "/kbs", "POST", "{}", { origin })).status).toBe(403);
  }
  f.accounts.logout(f.alice.sessionToken);
  expect((await f.call(f.alice)).status).toBe(401);
  expect(f.supervisorCalls).toHaveLength(0); expect(f.workerCalls()).toBe(0);
});

test("valid account-worker transport bearer cannot access host managed routes", async () => {
  const f = await fixture();
  const worker = await startAdminConsole({ paths: resolvePaths(join(f.root, "worker")), accountWorker: true, port: 0, token: "private-worker-token" });
  cleanups.push(() => worker.stop());
  const response = await fetch(worker.origin + PREFIX + "/kbs", { headers: { authorization: `Bearer ${worker.token}`, cookie: `voxloom_session=${f.alice.sessionToken}`, "x-voxloom-account-id": f.alice.user.userId } });
  expect(response.status).toBe(403);
  expect(f.supervisorCalls).toHaveLength(0);
});

test("exact K source-management allowlist forwards actual create, begin and chunk JSON bytes", async () => {
  const f = await fixture();
  const operations: Array<[string, string, string?]> = [
    ["GET", "/health"], ["GET", "/capabilities"], ["GET", "/kbs"],
    ["POST", "/kbs", JSON.stringify({ command_id: UUID, name: "Same KB name" })],
    ["GET", `/kbs/${KB}`], ["GET", `/kbs/${KB}/documents`], ["GET", `/kbs/${KB}/documents/${UUID}`],
    ["GET", `/kbs/${KB}/documents/${UUID}/history`], ["GET", `/kbs/${KB}/documents/${UUID}/originals/${UUID}`],
    ["POST", "/uploads", JSON.stringify({ kb_id: KB, command_id: UUID })], ["GET", `/uploads/${UUID}`],
    ["POST", `/uploads/${UUID}/begin`, JSON.stringify({ command_id: UUID, filename: "note.md", size_bytes: 3, sha256: "a".repeat(64) })],
    ["PUT", `/uploads/${UUID}/chunks/${UUID}`, ' { "offset":0, "content_base64":"YWJj", "sha256":"' + "a".repeat(64) + '" } '],
    ["POST", `/uploads/${UUID}/seal`, "{}"], ["POST", `/uploads/${UUID}/import`, JSON.stringify({ command_id: UUID, expected_revision: 1 })],
    ["POST", `/uploads/${UUID}/abort`, "{}"],
  ];
  f.reply(seen => seen.path.includes("/originals/") ? new Response("abc", { headers: { "content-type": "application/octet-stream" } }) : Response.json({ ok: true }));
  for (const [method, path, body] of operations) expect((await f.call(f.alice, path, method, body)).status).toBe(200);
  expect(f.managedCalls.map(c => [c.method, c.path, c.body])).toEqual(operations.map(([method, path, body]) => [method, "/api/managed/v1" + path, body ?? ""]));
  expect(f.workerCalls()).toBe(0);
});

test("invalid routes, methods, queries and encoded path injection never obtain a descriptor", async () => {
  const f = await fixture();
  for (const [method, suffix] of [
    ["POST", "/builds"], ["POST", `/kbs/${KB}/activate/`], ["GET", "/kbs?owner_id=foreign"], ["GET", "/kbs?"],
    ["GET", "/kbs/"], ["GET", "/kbs//"], ["POST", `/kbs/${KB}`], ["HEAD", "/health"], ["OPTIONS", "/kbs"],
    ["POST", `/uploads/${UUID}/inspect`], ["POST", `/uploads/${UUID}/chunks/${UUID}`],
    ["GET", "/https://external.invalid/kbs"], ["GET", "/kbs/kb_%2fetc"], ["GET", "/kbs/%252e%252e"],
  ]) {
    const response = await f.call(f.alice, suffix!, method!, method === "POST" ? "{}" : undefined);
    expect(response.status).toBeGreaterThanOrEqual(400);
  }
  expect(f.supervisorCalls).toHaveLength(0); expect(f.workerCalls()).toBe(0);
});

test("managed job and publication routes forward real K bodies exactly once and preserve accepted status", async () => {
  const f = await fixture();
  const build = ` {"command_id":"${UUID}","input_revision":3,"eligibility_generation":2} `;
  const activate = JSON.stringify({ candidate_id: UUID, expected_publication_revision: 0, expected_input_revision: 3, expected_eligibility_generation: 2, acknowledged_omissions_digest: "a".repeat(64) });
  const revoke = JSON.stringify({ command_id: UUID, expected_revision: 3 });
  const operations: Array<[string, string, string?, number?]> = [
    ["POST", `/kbs/${KB}/builds`, build, 202],
    ["GET", `/kbs/${KB}/jobs`], ["GET", `/jobs/${JOB}`], ["GET", `/jobs/${JOB}/events`],
    ["POST", `/jobs/${JOB}/cancel`, "{}"], ["POST", `/jobs/${JOB}/retry`, JSON.stringify({ command_id: UUID }), 202],
    ["GET", `/kbs/${KB}/candidates`], ["GET", `/kbs/${KB}/candidates/${UUID}`],
    ["GET", `/kbs/${KB}/publication`], ["POST", `/kbs/${KB}/activate`, activate],
    ["POST", `/kbs/${KB}/sources/${UUID}/disable`, revoke], ["POST", `/kbs/${KB}/documents/${UUID}/revoke`, revoke],
  ];
  f.reply(seen => Response.json({ job: { job_id: JOB, state: "queued" } }, {
    status: seen.path.endsWith("/builds") || seen.path.endsWith("/retry") ? 202 : 200,
    headers: { "set-cookie": TOKEN, location: f.managementUrl, "x-private": SUPERVISOR_TOKEN },
  }));
  for (const [method, path, body, status = 200] of operations) {
    const response = await f.call(f.alice, path, method, body, { "x-knowloom-managed-token": "browser-token" });
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ job: { job_id: JOB, state: "queued" } });
    for (const key of ["set-cookie", "location", "x-private"]) expect(response.headers.has(key)).toBe(false);
  }
  expect(f.managedCalls.map(c => [c.method, c.path, c.body])).toEqual(operations.map(([method, path, body]) => [method, "/api/managed/v1" + path, body ?? ""]));
  expect(f.supervisorCalls).toHaveLength(operations.length);
  for (const call of f.managedCalls) {
    expect(call.headers.get("x-knowloom-managed-token")).toBe(TOKEN);
    for (const key of ["authorization", "cookie", "origin", "x-voxloom-account-id", "x-knowloom-supervise-token"]) expect(call.headers.has(key)).toBe(false);
  }
  expect(f.workerCalls()).toBe(0);
});

test("managed job events accept canonical bounded pagination, without forwarding it to supervisor", async () => {
  const f = await fixture();
  const page = { events: [{ event_id: 8, kind: "progress", stage: "managed.build", message: "Processing managed inputs" }], next_cursor: 8, has_more: false };
  f.reply(() => Response.json(page));
  const queries = [
    ["", ""], ["?after=0", "?after=0"], ["?limit=200", "?limit=200"],
    ["?limit=00002&after=0007", "?after=7&limit=2"],
    ["?%61fter=%37&%6cimit=%32", "?after=7&limit=2"],
    ["?after=9223372036854775807&limit=1", "?after=9223372036854775807&limit=1"],
  ];
  for (const [query] of queries) {
    const response = await f.call(f.alice, `/jobs/${JOB}/events${query}`);
    expect(response.status).toBe(200); expect(await response.json()).toEqual(page);
  }
  expect(f.managedCalls.map(c => c.search)).toEqual(queries.map(([, canonical]) => canonical!));
  expect(f.supervisorCalls.map(c => c.search)).toEqual(queries.map(() => ""));
  for (const call of f.managedCalls) {
    expect(call.path).toBe(`/api/managed/v1/jobs/${JOB}/events`);
    expect(call.headers.get("x-knowloom-managed-token")).toBe(TOKEN);
    expect(call.body).toBe("");
    for (const key of ["authorization", "cookie", "origin", "x-voxloom-account-id"]) expect(call.headers.has(key)).toBe(false);
  }
  expect(f.workerCalls()).toBe(0);
});

test("managed job event queries reject duplicates, unknowns, malformed encodings and unsafe counters", async () => {
  const f = await fixture();
  for (const query of [
    "?", "?after=1&", "?&after=1", "?after=1&&limit=2", "?after", "?after=", "?limit=", "?after=1=2",
    "?after=1&after=2", "?limit=1&%6cimit=2", "?after=1&%61fter=2", "?owner_id=foreign", "?url=http://external.invalid",
    "?after=-1", "?after=+1", "?after=%2B1", "?after=1.0", "?after=1e2", "?after=%201", "?after=1%00",
    "?after=%", "?after=%3", "?after=%ZZ", "?after=%C0%AF", "?%FF=1", "?after=%2531", "?after=１",
    "?after=9223372036854775808", "?after=00000000000000000001", "?limit=0", "?limit=201", "?limit=-1", "?limit=1.5",
  ]) {
    const response = await f.call(f.alice, `/jobs/${JOB}/events${query}`);
    expect(response.status).toBe(400);
  }
  // Fragments never cross HTTP; test the root hook's request validation directly.
  for (const fragment of ["#", "#private", "?after=1#", "?after=1#private"]) {
    expect((await proxy(f, f.request(f.alice, `/jobs/${JOB}/events${fragment}`))).status).toBe(400);
  }
  expect(f.supervisorCalls).toHaveLength(0); expect(f.managedCalls).toHaveLength(0); expect(f.workerCalls()).toBe(0);
});

test("KB upload listing forwards canonical query and summary DTOs without browser headers", async () => {
  const f = await fixture();
  const cursor = Buffer.from(JSON.stringify({ schema_version: 1, owner_id: f.alice.user.userId, kb_id: KB, state_filter: "active", stage_id: UUID })).toString("base64url");
  const page = { stages: [{ stage_id: UUID, kb_id: KB, state: "open", upload_count: 2, entry_count: 0, omissions_digest: null }], next_cursor: cursor };
  f.reply(() => Response.json(page, { headers: { "set-cookie": TOKEN, location: f.managementUrl } }));
  const queries = [
    ["", ""], ["?limit=100", "?limit=100"], [`?state=active&limit=2&after=${cursor}`, `?after=${cursor}&limit=2&state=active`],
    [`?%61fter=${cursor}&%6cimit=%32&state=%6fpen`, `?after=${cursor}&limit=2&state=open`],
    ...["active", "open", "sealed", "importing", "imported", "failed", "aborted"].map(state => [`?state=${state}`, `?state=${state}`]),
  ];
  for (const [query] of queries) {
    const response = await f.call(f.alice, `/kbs/${KB}/uploads${query}`, "GET", undefined, { "x-knowloom-managed-token": "browser-token", "x-knowloom-supervise-token": "browser-token" });
    expect(response.status).toBe(200); expect(await response.json()).toEqual(page);
    expect(response.headers.has("set-cookie")).toBe(false); expect(response.headers.has("location")).toBe(false);
  }
  expect(f.managedCalls.map(c => c.search)).toEqual(queries.map(([, canonical]) => canonical!));
  for (const call of f.managedCalls) {
    expect(call.path).toBe(`/api/managed/v1/kbs/${KB}/uploads`); expect(call.body).toBe("");
    expect(call.headers.get("x-knowloom-managed-token")).toBe(TOKEN);
    for (const key of ["cookie", "authorization", "origin", "x-voxloom-account-id", "x-knowloom-supervise-token"]) expect(call.headers.has(key)).toBe(false);
  }
  for (const call of f.supervisorCalls) {
    expect(call.path).toBe(`/v1/tenants/${f.alice.user.userId}/management`); expect(call.search).toBe(""); expect(call.body).toBe("");
    expect(call.headers.get("x-knowloom-supervise-token")).toBe(SUPERVISOR_TOKEN);
  }
  expect(f.workerCalls()).toBe(0);
});

test("KB upload-list queries reject duplicates, foreign params, malformed cursor syntax and invalid filters", async () => {
  const f = await fixture();
  for (const query of [
    "?", "?limit=1&", "?&state=open", "?state=open&&limit=1", "?after", "?after=", "?state=", "?limit=",
    "?limit=1&limit=2", "?after=abc&%61fter=def", "?state=open&%73tate=failed", "?kb_id=foreign", "?owner_id=foreign",
    "?path=/tmp/private", "?url=http://external.invalid", "?offset=0", "?include_paths=true", "?limit=0", "?limit=101", "?limit=200",
    "?limit=01", "?limit=+1", "?limit=1.0", "?limit=1e2", "?limit=-1", "?state=all", "?state=OPEN", "?state=active,open",
    "?after=abc=", "?after=abc%3D", "?after=abc/def", "?after=abc+def", "?after=%00", "?after=%", "?after=%ZZ", "?after=%C0%AF",
    "?after=%252F", "?after=" + "a".repeat(1025),
  ]) expect((await f.call(f.alice, `/kbs/${KB}/uploads${query}`)).status).toBe(400);
  for (const fragment of ["#", "#private", "?limit=1#"]) {
    expect((await proxy(f, f.request(f.alice, `/kbs/${KB}/uploads${fragment}`))).status).toBe(400);
  }
  expect(f.supervisorCalls).toHaveLength(0); expect(f.managedCalls).toHaveLength(0);
});

test("upload-list cursor remains opaque with its exact 1024-character wire ceiling", async () => {
  const f = await fixture();
  f.reply(() => Response.json({ stages: [], next_cursor: null }));
  const cursor = "a".repeat(1022) + "_-";
  const response = await f.call(f.alice, `/kbs/${KB}/uploads?after=${cursor.replaceAll("a", "%61")}`);
  expect(response.status).toBe(200);
  expect(f.managedCalls[0]!.search).toBe(`?after=${cursor}`);
  expect(await response.json()).toEqual({ stages: [], next_cursor: null });
});

test("upload listing preserves K cursor-scope rejection without decoding or trusting it as root identity", async () => {
  const f = await fixture();
  const bobToken = "bob-private-" + "d".repeat(32);
  f.descriptor(id => Response.json({ schema_version: "knowloom.managed-connection.v1", account_id: id, generation: UUID, management_url: f.managementUrl, token: id === f.bob.user.userId ? bobToken : TOKEN }));
  const cursor = Buffer.from(JSON.stringify({ schema_version: 1, owner_id: f.alice.user.userId, kb_id: KB, state_filter: "active", stage_id: UUID })).toString("base64url");
  f.reply(() => Response.json({ code: "invalid_request", detail: TOKEN }, { status: 400 }));
  const response = await f.call(f.bob, `/kbs/${KB}/uploads?after=${cursor}&state=active`);
  expect(response.status).toBe(400); expect(await response.json()).toEqual({ code: "invalid_request" });
  expect(f.supervisorCalls[0]!.path).toBe(`/v1/tenants/${f.bob.user.userId}/management`);
  expect(f.managedCalls[0]!.headers.get("x-knowloom-managed-token")).toBe(bobToken);
  expect(f.managedCalls[0]!.search).toBe(`?after=${cursor}&state=active`);
  expect(f.supervisorCalls).toHaveLength(1); expect(f.managedCalls).toHaveLength(1); expect(f.workerCalls()).toBe(0);
});

test("upload pagination does not open queries on other upload or job paths", async () => {
  const f = await fixture();
  for (const [method, suffix] of [
    ["GET", `/uploads/${UUID}?state=open`], ["POST", "/uploads?limit=1"], ["POST", `/uploads/${UUID}/begin?after=abc`],
    ["GET", `/kbs/${KB}/documents?limit=1`], ["GET", `/jobs/${JOB}/events?state=open`], ["GET", `/kbs/${KB}/uploads/?limit=1`],
    ["POST", `/kbs/${KB}/uploads?limit=1`], ["GET", `/kbs/${KB}/uploads/${UUID}?state=open`],
  ]) expect((await f.call(f.alice, suffix!, method!, method === "POST" ? "{}" : undefined)).status).toBeGreaterThanOrEqual(400);
  expect(f.supervisorCalls).toHaveLength(0); expect(f.workerCalls()).toBe(0);
});

test("new managed routes keep queries and alternate job/path shapes closed", async () => {
  const f = await fixture();
  for (const [method, path] of [
    ["GET", `/kbs/${KB}/jobs?limit=1`], ["GET", `/jobs/${JOB}?after=0`], ["POST", `/jobs/${JOB}/retry?after=0`],
    ["GET", `/kbs/${KB}/candidates?limit=1`], ["GET", `/kbs/${KB}/publication?after=1`], ["POST", `/kbs/${KB}/builds?limit=1`],
    ["POST", `/kbs/${KB}/activate?after=1`], ["GET", `/jobs/${UUID}/events`], ["GET", `/jobs/${JOB.toUpperCase()}/events`],
    ["GET", `/jobs/${JOB}/events/`], ["GET", `/jobs/${JOB}/events%3fafter=0`], ["POST", `/jobs/${JOB}/events`], ["HEAD", `/jobs/${JOB}/events`],
    ["GET", `/jobs/${JOB}/cancel`], ["POST", `/kbs/${KB}/candidates/${UUID}`], ["GET", `/kbs/${KB}/builds`],
    ["POST", `/kbs/${KB}/sources/${UUID}/revoke`], ["POST", `/kbs/${KB}/documents/${UUID}/disable`],
  ]) expect((await f.call(f.alice, path!, method!, method === "POST" ? "{}" : undefined)).status).toBeGreaterThanOrEqual(400);
  expect(f.supervisorCalls).toHaveLength(0); expect(f.workerCalls()).toBe(0);
});

test("new managed writes retain duplicate JSON rejection, safe failures and no automatic retry", async () => {
  const f = await fixture();
  const duplicates = `{"command_id":"${UUID}","input_revision":1,"input_revision":2,"eligibility_generation":0}`;
  f.reply(() => Response.json({ code: "invalid_request", debug: TOKEN }, { status: 400 }));
  const invalid = await f.call(f.alice, `/kbs/${KB}/builds`, "POST", duplicates);
  expect(invalid.status).toBe(400); expect(await invalid.json()).toEqual({ code: "invalid_request" });
  expect(f.managedCalls[0]!.body).toBe(duplicates);
  for (const [suffix, status, expected, code] of [
    [`/kbs/${KB}/activate`, 409, 409, "conflict"], [`/jobs/${JOB}/retry`, 401, 503, "managed_connection_stale"],
    [`/jobs/${JOB}/cancel`, 503, 503, "managed_unavailable"],
  ] as const) {
    f.reply(() => Response.json({ code: TOKEN, message: SUPERVISOR_TOKEN }, { status }));
    const response = await f.call(f.alice, suffix, "POST", "{}");
    expect(response.status).toBe(expected); expect(await response.json()).toEqual({ code });
  }
  expect(f.supervisorCalls).toHaveLength(4); expect(f.managedCalls).toHaveLength(4);
});

test("job events and build requests retain root personal-account binding and mutation origin checks", async () => {
  const f = await fixture();
  for (const [method, suffix] of [["GET", `/jobs/${JOB}/events?after=0`], ["POST", `/kbs/${KB}/builds`]]) {
    for (const [headers, status] of [
      [{ "x-voxloom-account-id": null }, 409], [{ "x-voxloom-account-id": f.bob.user.userId }, 409],
      [{ authorization: "Bearer invalid" }, 401], [{ authorization: `Bearer ${f.parent.token}` }, 403],
    ] as const) expect((await f.call(f.alice, suffix!, method!, method === "POST" ? "{}" : undefined, headers)).status).toBe(status);
  }
  expect((await f.call(f.alice, `/kbs/${KB}/builds`, "POST", "{}", { origin: null })).status).toBe(403);
  expect((await f.call(f.alice, `/kbs/${KB}/activate`, "POST", "{}", { origin: "https://foreign.invalid" })).status).toBe(403);
  expect(f.supervisorCalls).toHaveLength(0); expect(f.workerCalls()).toBe(0);
});

test("job event responses retain the JSON budget and session recheck before returning events", async () => {
  const f = await fixture();
  f.reply(() => Response.json({ events: ["x".repeat(1024 * 1024)], next_cursor: 1, has_more: false }));
  const oversized = await f.call(f.alice, `/jobs/${JOB}/events?limit=200`);
  expect(oversized.status).toBe(502); expect(await oversized.json()).toEqual({ code: "managed_response_too_large" });
  f.reply(() => { f.accounts.logout(f.alice.sessionToken); return Response.json({ events: ["private event"], next_cursor: 1, has_more: false }); });
  const revoked = await f.call(f.alice, `/jobs/${JOB}/events?after=0`);
  expect(revoked.status).toBe(401); expect(await revoked.text()).not.toContain("private event");
  expect(f.supervisorCalls).toHaveLength(2); expect(f.managedCalls).toHaveLength(2);
});

test("build submission rechecks session after descriptor lookup and retains its request budget", async () => {
  const f = await fixture();
  const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array(128 * 1024 + 1)); controller.close(); } });
  const oversized = await proxy(f, new Request(f.request(f.alice, `/kbs/${KB}/builds`, "POST", "{}"), { body }));
  expect(oversized.status).toBe(413); expect(f.supervisorCalls).toHaveLength(0);
  f.descriptor(id => {
    f.accounts.logout(f.alice.sessionToken);
    return Response.json({ schema_version: "knowloom.managed-connection.v1", account_id: id, generation: UUID, management_url: f.managementUrl, token: TOKEN });
  });
  expect((await f.call(f.alice, `/kbs/${KB}/builds`, "POST", "{}")).status).toBe(401);
  expect(f.supervisorCalls).toHaveLength(1); expect(f.managedCalls).toHaveLength(0);
});

test("duplicate JSON keys reach K unchanged for rejection and JSON request budget is enforced", async () => {
  const f = await fixture();
  f.reply(() => Response.json({ code: "invalid_request", unsafe: TOKEN }, { status: 400 }));
  const duplicate = `{"command_id":"${UUID}","name":"one","name":"two"}`;
  expect((await f.call(f.alice, "/kbs", "POST", duplicate)).status).toBe(400);
  expect(f.managedCalls[0]!.body).toBe(duplicate);
  expect((await f.call(f.alice, "/kbs", "POST", "{}", { "content-type": "text/plain" })).status).toBe(415);
  const oversized = await f.call(f.alice, "/kbs", "POST", JSON.stringify({ name: "x".repeat(128 * 1024) }));
  expect(oversized.status).toBe(413);
  expect(f.managedCalls).toHaveLength(1);
});

test("descriptor owner, schema, UUID, token and canonical loopback management URL are mandatory", async () => {
  const f = await fixture();
  const valid = { schema_version: "knowloom.managed-connection.v1", account_id: f.alice.user.userId, generation: UUID, management_url: f.managementUrl, token: TOKEN };
  for (const patch of [
    { account_id: f.bob.user.userId }, { schema_version: "unknown" }, { generation: "not-uuid" }, { token: "short" }, { token: TOKEN + "\n" },
    ...["https://127.0.0.1:123/api/managed/v1", "http://localhost:123/api/managed/v1", "http://127.1:123/api/managed/v1", "http://2130706433:123/api/managed/v1", "http://external.invalid:123/api/managed/v1", "http://127.0.0.1:0/api/managed/v1", "http://127.0.0.1:65536/api/managed/v1", "http://127.0.0.1:123/mcp", f.managementUrl + "/", f.managementUrl + "?", f.managementUrl + "#", f.managementUrl.replace("http://", "http://user:pass@")].map(management_url => ({ management_url })),
  ]) {
    f.descriptor(() => Response.json({ ...valid, ...patch }));
    const response = await f.call(f.alice);
    expect(response.status).toBe(502);
    const text = await response.text(); expect(text).not.toContain(TOKEN); expect(text).not.toContain(f.managementUrl);
  }
  expect(f.managedCalls).toHaveLength(0);
});

test("supervisor is external only: absent configuration fails closed without worker fallback", async () => {
  const f = await fixture();
  delete process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL;
  expect((await f.call(f.alice)).status).toBe(503);
  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL = "https://external.invalid";
  expect((await f.call(f.alice)).status).toBe(503);
  expect(f.supervisorCalls).toHaveLength(0); expect(f.workerCalls()).toBe(0);
});

test("upstream failures are safe codes, never raw secrets, and writes are never retried", async () => {
  const f = await fixture();
  for (const status of [400, 401, 403, 404, 409, 413, 415, 500, 503]) {
    f.reply(() => Response.json({ code: TOKEN, message: SUPERVISOR_TOKEN, management_url: f.managementUrl }, { status }));
    const response = await f.call(f.alice, "/kbs", "POST", "{}");
    expect(response.status).toBe(status === 401 || status >= 500 ? 503 : status);
    const text = await response.text();
    expect(text).not.toContain(TOKEN); expect(text).not.toContain(SUPERVISOR_TOKEN); expect(text).not.toContain(f.managementUrl);
  }
  expect(f.managedCalls).toHaveLength(9); expect(f.supervisorCalls).toHaveLength(9);
});

test("bounded JSON and descriptors reject malformed data, redirects and secret-bearing successes", async () => {
  const f = await fixture();
  for (const reply of [
    () => new Response("{"),
    () => new Response("<html>secret</html>", { headers: { "content-type": "text/html" } }),
    () => Response.json({ oversized: "x".repeat(1024 * 1024) }),
    () => Response.json({ token: TOKEN }),
    () => new Response(null, { status: 302, headers: { location: f.managementUrl + "/unexpected" } }),
  ]) {
    f.reply(reply);
    expect((await f.call(f.alice)).status).toBe(502);
  }
  expect(f.managedCalls).toHaveLength(5);
  f.descriptor(() => Response.json({ secret: TOKEN, padding: "x".repeat(16 * 1024) }));
  expect((await f.call(f.alice)).status).toBe(502);
  expect(f.managedCalls).toHaveLength(5);
});

test("originals are bounded attachments with only safe headers; cookies and redirects never escape", async () => {
  const f = await fixture();
  const suffix = `/kbs/${KB}/documents/${UUID}/originals/${UUID}`;
  f.reply(() => new Response("abc", { headers: { "content-type": "application/octet-stream", "content-disposition": "attachment; filename*=UTF-8''notes%20one.md", "set-cookie": `secret=${TOKEN}`, location: f.managementUrl, "x-secret": TOKEN } }));
  const response = await f.call(f.alice, suffix);
  expect(response.status).toBe(200); expect(await response.text()).toBe("abc");
  expect(response.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''notes%20one.md");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff"); expect(response.headers.get("cache-control")).toBe("no-store");
  for (const header of ["set-cookie", "location", "x-secret"]) expect(response.headers.has(header)).toBe(false);
  f.reply(() => new Response("abc", { headers: { "content-type": "text/html", "content-disposition": "inline; filename=unsafe.html" } }));
  const unsafe = await f.call(f.alice, suffix);
  expect(unsafe.headers.get("content-type")).toBe("application/octet-stream"); expect(unsafe.headers.get("content-disposition")).toBe("attachment");
  f.reply(() => new Response(new Uint8Array(16 * 1024 * 1024 + 1)));
  expect((await f.call(f.alice, suffix)).status).toBe(502);
});

test("revoked session during descriptor await prevents the operation", async () => {
  const f = await fixture();
  f.descriptor(() => {
    f.accounts.logout(f.alice.sessionToken);
    return Response.json({ schema_version: "knowloom.managed-connection.v1", account_id: f.alice.user.userId, generation: UUID, management_url: f.managementUrl, token: TOKEN });
  });
  expect((await f.call(f.alice, "/kbs", "POST", "{}")).status).toBe(401);
  expect(f.managedCalls).toHaveLength(0);
});

test("revoked session during child response await suppresses returned data", async () => {
  const f = await fixture();
  f.reply(() => { f.accounts.logout(f.alice.sessionToken); return Response.json({ private: "must not escape" }); });
  const response = await f.call(f.alice);
  expect(response.status).toBe(401); expect(await response.text()).not.toContain("must not escape");
});

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

// These exercise the same exported root hook with real AccountHttp and loopback
// HTTP, shortening only its deadline. Browser input cannot configure the budget.
const proxy = (f: Awaited<ReturnType<typeof fixture>>, request: Request, timeoutMs = 1000) =>
  proxyManagedKnowledgeRequest(request, { auth: f.auth, origin: f.parent.origin, timeoutMs });

test("streamed request budget is enforced before obtaining a descriptor", async () => {
  const f = await fixture();
  const body = new ReadableStream<Uint8Array>({ start(controller) {
    controller.enqueue(new Uint8Array(128 * 1024)); controller.enqueue(new Uint8Array(1)); controller.close();
  } });
  const response = await proxy(f, new Request(f.request(f.alice, "/kbs", "POST", "{}"), { body }));
  expect(response.status).toBe(413); expect(await response.json()).toEqual({ code: "body_too_large" });
  expect(f.supervisorCalls).toHaveLength(0);
});

test("supervisor redirect is not followed and cannot send a credential to the child", async () => {
  const f = await fixture();
  f.descriptor(() => new Response(null, { status: 307, headers: { location: f.managementUrl } }));
  const response = await f.call();
  expect(response.status).toBe(503); expect(await response.json()).toEqual({ code: "managed_supervisor_unavailable" });
  expect(f.supervisorCalls).toHaveLength(1); expect(f.managedCalls).toHaveLength(0);
});

test("deadline bounds a supervisor that never returns headers", async () => {
  const f = await fixture();
  const release = gate();
  cleanups.push(() => release.resolve());
  f.descriptor(async () => { await release.promise; return Response.json({}); });
  const response = await proxy(f, f.request(), 25);
  expect(response.status).toBe(504); expect(await response.json()).toEqual({ code: "managed_timeout" });
  expect(f.supervisorCalls).toHaveLength(1); expect(f.managedCalls).toHaveLength(0);
}, 2000);

test("whole-request deadline bounds stalled bodies before any supervisor request", async () => {
  const f = await fixture();
  let canceled = false;
  const original = f.request(f.alice, "/kbs", "POST", "{}");
  const body = new ReadableStream<Uint8Array>({ cancel() { canceled = true; } });
  const response = await proxy(f, new Request(original, { body }), 25);
  expect(response.status).toBe(504); expect(await response.json()).toEqual({ code: "managed_timeout" });
  expect(canceled).toBe(true); expect(f.supervisorCalls).toHaveLength(0);
}, 2000);

test("write deadline reports unknown outcome exactly once, including stalled response bytes", async () => {
  const f = await fixture();
  const ready = gate();
  const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode('{"pending":')); } });
  f.reply(() => { ready.resolve(); return new Response(body, { headers: { "content-type": "application/json" } }); });
  const pending = proxy(f, f.request(f.alice, "/kbs", "POST", "{}"), 50);
  await ready.promise;
  const response = await pending;
  expect(response.status).toBe(504); expect(await response.json()).toEqual({ code: "managed_outcome_unknown" });
  expect(f.supervisorCalls).toHaveLength(1); expect(f.managedCalls).toHaveLength(1);
}, 2000);

test("client abort cancels a stalled supervisor and no child operation follows", async () => {
  const f = await fixture();
  const ready = gate(); const release = gate();
  cleanups.push(() => release.resolve());
  f.descriptor(async () => { ready.resolve(); await release.promise; return Response.json({}); });
  const abort = new AbortController();
  const pending = proxy(f, new Request(f.request(), { signal: abort.signal }));
  await ready.promise; abort.abort();
  const response = await pending;
  expect(response.status).toBe(499); expect(await response.json()).toEqual({ code: "managed_request_aborted" });
  expect(f.managedCalls).toHaveLength(0);
});

test("session revocation after a streamed request body read prevents forwarding", async () => {
  const f = await fixture();
  const streamed = new ReadableStream<Uint8Array>({ pull(controller) {
    f.accounts.logout(f.alice.sessionToken); controller.enqueue(new TextEncoder().encode("{}")); controller.close();
  } }, { highWaterMark: 0 });
  const response = await proxy(f, new Request(f.request(f.alice, "/kbs", "POST", "{}"), { body: streamed }));
  expect(response.status).toBe(401); expect(f.supervisorCalls).toHaveLength(0);
});

test("real session expiry while descriptor bytes are streaming blocks child dispatch", async () => {
  const f = await fixture();
  const ready = gate(); const release = gate();
  cleanups.push(() => release.resolve());
  f.descriptor(id => new Response(new ReadableStream<Uint8Array>({ async start(controller) {
    controller.enqueue(new TextEncoder().encode('{"schema_version":"knowloom.managed-connection.v1",'));
    ready.resolve(); await release.promise;
    controller.enqueue(new TextEncoder().encode(JSON.stringify({ account_id: id, generation: UUID, management_url: f.managementUrl, token: TOKEN }).slice(1)));
    controller.close();
  } }), { headers: { "content-type": "application/json" } }));
  const pending = f.call();
  await ready.promise;
  const db = new Database(resolvePaths(join(f.root, "parent")).registryDb);
  try { db.query("UPDATE account_sessions SET expires_at=0 WHERE user_id=?").run(f.alice.user.userId); } finally { db.close(); }
  release.resolve();
  expect((await pending).status).toBe(401); expect(f.managedCalls).toHaveLength(0);
});

test("streamed response limits apply without Content-Length and metadata never escapes", async () => {
  const f = await fixture();
  f.reply(() => new Response(new ReadableStream<Uint8Array>({ start(controller) {
    for (let i = 0; i < 17; i++) controller.enqueue(new Uint8Array(64 * 1024));
    controller.close();
  } }), { headers: { "content-type": "application/json", "set-cookie": TOKEN } }));
  const response = await f.call();
  expect(response.status).toBe(502); expect(await response.json()).toEqual({ code: "managed_response_too_large" });
  expect(response.headers.has("set-cookie")).toBe(false);
});

test("same KB names stay tenant-local and foreign IDs are sent only to the authenticated tenant", async () => {
  const f = await fixture();
  const bobToken = "bob-private-" + "c".repeat(32);
  const bobKB = "kb_" + "b".repeat(32);
  const owned = new Map([[TOKEN, KB], [bobToken, bobKB]]);
  f.descriptor(id => Response.json({ schema_version: "knowloom.managed-connection.v1", account_id: id, generation: UUID, management_url: f.managementUrl, token: id === f.alice.user.userId ? TOKEN : bobToken }));
  f.reply(seen => {
    const kb = owned.get(seen.headers.get("x-knowloom-managed-token")!);
    if (seen.path === "/api/managed/v1/kbs" && seen.method === "POST") return Response.json({ kb_id: kb, name: JSON.parse(seen.body).name });
    if (seen.path === "/api/managed/v1/kbs") return Response.json({ kbs: [{ kb_id: kb, name: "same" }] });
    return seen.path.startsWith(`/api/managed/v1/kbs/${kb}`) ? Response.json({ kb_id: kb }) : Response.json({ code: "not_found" }, { status: 404 });
  });
  for (const [session, kb] of [[f.alice, KB], [f.bob, bobKB]] as const) {
    expect(await (await f.call(session, "/kbs", "POST", JSON.stringify({ command_id: UUID, name: "same" }))).json()).toEqual({ kb_id: kb, name: "same" });
    expect(await (await f.call(session)).json()).toEqual({ kbs: [{ kb_id: kb, name: "same" }] });
  }
  for (const suffix of [`/kbs/${KB}`, `/kbs/${KB}/documents/${UUID}`, `/kbs/${KB}/documents/${UUID}/originals/${UUID}`]) expect((await f.call(f.bob, suffix)).status).toBe(404);
  expect(f.workerCalls()).toBe(0);
});

test("managed deletion previews impact and requires current confirmation without forwarding host query", async () => {
  const f = await fixture();
  const token = "d".repeat(64);
  const calls: string[] = [];
  const deletion = {
    preview: () => ({ agents: [{ agentId: "a", displayName: "助手", revision: 1 }], shareCount: 1, groupCount: 1, discoverable: true, token }),
    confirm: (_owner: string, _kb: string, value: string) => { if (value !== token) throw new Error("invalid token"); calls.push("confirm"); },
    resume: async () => undefined,
    complete: async () => { calls.push("cleanup"); },
  };
  f.reply(() => Response.json({ kb_id: KB }));
  const proxy = (suffix: string, method = "GET", body?: string) => proxyManagedKnowledgeRequest(f.request(f.alice, suffix, method, body), { auth: f.auth, origin: f.parent.origin, deletion });
  const preview = await proxy(`/kbs/${KB}/deletion-impact`);
  expect(preview.status).toBe(200);
  expect(((await preview.json()) as { agents: { displayName: string }[] }).agents[0]!.displayName).toBe("助手");
  expect(f.managedCalls).toHaveLength(0);
  const missing = await proxy(`/kbs/${KB}`, "DELETE", JSON.stringify({ command_id: UUID }));
  expect(missing.status).toBe(409);
  expect(f.managedCalls).toHaveLength(0);
  const duplicate = await proxy(`/kbs/${KB}?impact=${token}`, "DELETE", `{"command_id":"${UUID}","command_id":"${UUID}"}`);
  expect(duplicate.status).toBe(400);
  expect(f.managedCalls).toHaveLength(0);
  const response = await proxy(`/kbs/${KB}?impact=${token}`, "DELETE", JSON.stringify({ command_id: UUID }));
  expect(response.status).toBe(200);
  expect(calls).toEqual(["confirm", "cleanup"]);
  expect(f.managedCalls[0]?.search).toBe("");
  expect(f.managedCalls[0]?.body).toBe(JSON.stringify({ command_id: UUID }));
});
