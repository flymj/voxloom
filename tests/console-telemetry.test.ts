import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAdminConsole, type AdminConsoleHost } from "../src/admin/console-server.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { Registry } from "../src/storage/registry.ts";
import { TelemetryQuery, TelemetryQueryError, type TelemetryDetail, type TelemetryOverview, type TelemetryRunsPage } from "../src/telemetry/query.ts";
import { TelemetryStore } from "../src/telemetry/store.ts";
import { TelemetryDeliveryReader } from "../src/telemetry/delivery.ts";
import { telemetryFailure, versionTelemetryErrorResponse } from "../src/telemetry/http.ts";

const schemaVersion = "voxloom.telemetry.v1";
const prefix = "/api/admin/v1/telemetry";
const day = 86_400_000;
const window = { from: 1000, to: 2000 };
const range = "from=1000&to=2000";
const secret = "PRIVATE-prompt-output-authorization-secret";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function tempRoot() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "voxloom-console-telemetry-"));
  cleanups.push(() => removeAccountTestRoot(root));
  return root;
}
function openStore(root: string) {
  const store = new TelemetryStore(join(root, "telemetry.sqlite"));
  cleanups.push(() => store.close());
  return store;
}
function seed(store: TelemetryStore, input = 11, publicRunId = "same-public-run", runtimeIdentity = "same-runtime", startedAt = 1000, agentId: string | null = "same-agent") {
  const traceId = store.registerRun({ publicRunId, runtimeIdentity, startedAt, source: "coding", agentId, modelId: "fixture:model" });
  const event = (sequence: number, type: string, data: Record<string, unknown>) => ({
    run_id: "same-raw-run", sequence, type, contract_version: 2, occurred_at: (startedAt + sequence) / 1000,
    data: { ...data, prompt: secret, output: secret, authorization: secret, path: "/private/tenant/secret" },
  });
  store.ingestPage(traceId, { afterSequence: 0, nextSequence: 5, latestSequence: 5, status: "completed", events: [
    event(1, "model.request.receipt", { request_id: "same-request", provider_attempt: 1 }),
    event(2, "model.usage", { request_id: "same-request", status: "observed", input_tokens: input, output_tokens: 3,
      total_tokens: 999, cache_semantics: "subset_of_input", cache_status: "observed", cache_read_tokens: 2, cache_write_tokens: 0, cost_microunits: 7 }),
    event(3, "tool.requested", { request_id: "same-tool-request", tool_id: "read_file" }),
    event(4, "tool.failed", { request_id: "same-tool-request", tool_id: "read_file", error_code: "workspace_binding_required", summary: secret }),
    event(5, "run.output.delta", { text: secret }),
  ] });
  // Even legacy rows containing extra content must be projected, never passed through as raw events.
  store.db.query("UPDATE telemetry_events SET event_json=json_set(event_json,'$.data.prompt',?)").run(secret);
  return traceId;
}
async function worker(root: string) {
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "settings.json"), JSON.stringify({ schemaVersion: 1, knowloomMcpUrl: "" }));
  const host = await startAdminConsole({ paths: resolvePaths(root, {}), accountWorker: true, port: 0,
    token: "private-fixture-console-token", runtimeConfig: async () => ({ config: { providers: {}, catalog: {} } }) });
  cleanups.push(() => host.stop());
  return host;
}
function operator(host: AdminConsoleHost, path: string, headers: Record<string, string> = {}) {
  return fetch(host.origin + prefix + path, { headers: { authorization: `Bearer ${host.token}`, ...headers } });
}
async function available<T extends TelemetryOverview | TelemetryRunsPage | TelemetryDetail>(response: Response): Promise<T> {
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  const body = await response.json() as { schemaVersion: string; availability: string; data: T };
  expect(Object.keys(body).sort()).toEqual(["availability", "data", "schemaVersion"]);
  expect(body.schemaVersion).toBe(schemaVersion);
  expect(body.availability).toBe("available");
  expect(JSON.stringify(body)).not.toContain(secret);
  expect(JSON.stringify(body)).not.toContain("/private/tenant/secret");
  return body.data as T;
}
async function failure(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  const body = await response.json();
  expect(body).toMatchObject({ schemaVersion, code });
  expect(JSON.stringify(body)).not.toContain(secret);
  expect(JSON.stringify(body)).not.toContain("telemetry.sqlite");
  return body;
}
async function fixture() {
  const root = tempRoot(), store = openStore(root), trace = seed(store), host = await worker(root);
  return { root, store, trace, host, query: new TelemetryQuery(store, new TelemetryDeliveryReader(root)) };
}

async function accountsFixture() {
  const root = tempRoot(), paths = resolvePaths(join(root, "platform"), {});
  const registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  const invitation = registry.accounts().createInvitation({ maxUses: 2 });
  const leaves = new Map<string, AdminConsoleHost>();
  const ensured: string[] = [];
  const tenants = [];
  for (const [username, amount] of [["alice", 11], ["bobby", 29]] as const) {
    const session = await registry.accounts().register({ invitationCode: invitation.code, username, password: "Account-password-123" });
    const tenantRoot = join(root, username), store = openStore(tenantRoot), trace = seed(store, amount);
    const privateTrace = seed(store, amount, `${username}-only`, `${username}-runtime`);
    const host = await worker(tenantRoot);
    leaves.set(session.user.userId, host);
    tenants.push({ ...session, root: tenantRoot, store, trace, privateTrace });
  }
  const platformStore = openStore(paths.root), platformTrace = seed(platformStore, 101, "platform-run", "platform-runtime");
  const parent = await startAdminConsole({ paths, port: 0, token: "platform-fixture-console-token",
    runtimeConfig: async () => ({ config: { providers: {}, catalog: {} } }),
    accountWorkers: { ensure: async (id) => { ensured.push(id); return leaves.get(id)!; }, reconcile: async () => {}, close: async () => {} } });
  cleanups.push(() => parent.stop());
  const [alice, bob] = tenants;
  const call = (tenant: NonNullable<typeof alice>, path: string, headers: Record<string, string> = {}) => fetch(parent.origin + prefix + path, {
    headers: { cookie: `voxloom_session=${tenant.sessionToken}`, "x-voxloom-account-id": tenant.user.userId, ...headers },
  });
  return { root, parent, alice: alice!, bob: bob!, platformStore, platformTrace, ensured, call };
}

test("telemetry returns exact typed query DTOs, reported costs and unknown quantities without raw content", async () => {
  const { host, trace, query } = await fixture();
  const overview = await available<TelemetryOverview>(await operator(host, `/overview?${range}&agentId=same-agent`));
  expect(overview).toEqual(query.overview({ ...window, agentId: "same-agent" }));
  expect(overview.usage.reportedCostMicrounits).toMatchObject({ value: 7, provenance: "reported", currency: null });
  expect(overview.usage.reasoningTokens).toEqual({ value: null, knownMinimum: null, coverage: "unavailable", overflow: false });
  expect(overview.usage.reportedTotalTokens.value).toBe(999);
  expect(overview.usage.normalizedTotalTokens.value).toBe(14);
  expect(await available(await operator(host, `/runs?${range}`))).toEqual(query.runs(window));
  const detail = await available<TelemetryDetail>(await operator(host, `/runs/${trace}`));
  expect(detail).toEqual(query.detail(trace));
  expect(detail.stages[3]).toMatchObject({ category: "tool", errorCode: "workspace_binding_required", duration: { valueMs: 1, evidence: "requested_to_terminal" } });
  expect(detail.stages.every(stage => !("data" in stage) && !("event_json" in stage))).toBe(true);
  expect(detail.summary.delivery).toBe("unavailable");
});

test("personal telemetry proxies only to the signed-in worker despite colliding run and request IDs", async () => {
  const f = await accountsFixture();
  expect(f.alice.trace).toBe(f.bob.trace);
  for (const tenant of [f.alice, f.bob]) {
    const query = new TelemetryQuery(tenant.store, new TelemetryDeliveryReader(tenant.root));
    expect(await available(await f.call(tenant, `/overview?${range}`))).toEqual(query.overview(window));
    expect(await available(await f.call(tenant, `/runs?${range}`))).toEqual(query.runs(window));
    expect(await available(await f.call(tenant, `/runs/${tenant.trace}`))).toEqual(query.detail(tenant.trace));
  }
  expect(f.ensured).toEqual([f.alice.user.userId, f.alice.user.userId, f.alice.user.userId, f.bob.user.userId, f.bob.user.userId, f.bob.user.userId]);
  await failure(await f.call(f.alice, `/runs/${f.bob.privateTrace}`), 404, "not_found");
  await failure(await f.call(f.bob, `/runs/${f.alice.privateTrace}`), 404, "not_found");
});

test("telemetry auth runs before parsing or storage; invalid explicit Bearer cannot fall back", async () => {
  const f = await accountsFixture();
  for (const path of ["/overview?from=bad", "/runs?root=secret", `/runs/${f.alice.trace}?after=bad`]) {
    await failure(await fetch(f.parent.origin + prefix + path), 401, "unauthorized");
    await failure(await f.call(f.alice, path, { authorization: "Bearer invalid-operator-token" }), 401, "unauthorized");
  }
  await failure(await f.call(f.alice, "/overview", { "x-voxloom-account-id": f.bob.user.userId }), 409, "account_changed");
  expect(f.ensured).toEqual([]);
});

test("telemetry HEAD responses stay bodyless through personal worker proxying", async () => {
  const f = await accountsFixture();
  const response = await fetch(f.parent.origin + prefix + "/overview", { method: "HEAD", headers: {
    cookie: `voxloom_session=${f.alice.sessionToken}`, "x-voxloom-account-id": f.alice.user.userId,
  } });
  expect(response.status).toBe(404);
  expect(await response.text()).toBe("");
});

test("operator telemetry uses its service root, never personal cookies, account headers or query switches", async () => {
  const f = await accountsFixture();
  const headers = { cookie: `voxloom_session=${f.alice.sessionToken}`, "x-voxloom-account-id": f.alice.user.userId };
  expect(await available(await operator(f.parent, `/overview?${range}`, headers))).toEqual(new TelemetryQuery(f.platformStore).overview(window));
  expect(await available(await operator(f.parent, `/runs/${f.platformTrace}`, headers))).toEqual(new TelemetryQuery(f.platformStore, new TelemetryDeliveryReader(join(f.root, "platform"))).detail(f.platformTrace));
  await failure(await operator(f.parent, `/runs/${f.alice.trace}`, headers), 404, "not_found");
  for (const parameter of [`accountId=${f.alice.user.userId}`, `root=${encodeURIComponent(f.alice.root)}`]) {
    await failure(await operator(f.parent, `/overview?${range}&${parameter}`), 400, "invalid_request");
  }
  expect(f.ensured).toEqual([]);
});

test("missing telemetry DB is not_collected on all endpoints and never created", async () => {
  const root = tempRoot(), host = await worker(root);
  for (const path of ["/overview", "/runs", `/runs/${"a".repeat(64)}`]) {
    const response = await operator(host, path);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ schemaVersion, availability: "unavailable", reason: "not_collected", data: null });
    for (const suffix of ["", "-wal", "-shm"]) expect(existsSync(join(root, `telemetry.sqlite${suffix}`))).toBe(false);
  }
  await failure(await operator(host, "/overview?from=bad"), 400, "invalid_request");
});

test("corrupt, unsupported and uninitialized DBs return a safe 503 without schema repair", async () => {
  for (const kind of ["corrupt", "unsupported", "uninitialized", "incomplete"] as const) {
    const root = tempRoot(), path = join(root, "telemetry.sqlite");
    if (kind === "corrupt") writeFileSync(path, `${secret} not a database`);
    else {
      const db = new Database(path, { create: true });
      db.exec(`PRAGMA user_version=${kind === "unsupported" ? 99 : kind === "incomplete" ? 1 : 0}`);
      db.close();
    }
    const before = readFileSync(path), host = await worker(root);
    for (const endpoint of ["/overview", "/runs", `/runs/${"a".repeat(64)}`]) {
      expect(await failure(await operator(host, endpoint), 503, "telemetry_unavailable")).toEqual({ schemaVersion, code: "telemetry_unavailable", message: "Telemetry is unavailable." });
    }
    expect(readFileSync(path)).toEqual(before);
  }
});

test("read-only HTTP queries do not change DB, WAL, schema, cursor or stored facts", async () => {
  const { root, store, host, trace } = await fixture();
  const snapshot = () => ({
    db: readFileSync(join(root, "telemetry.sqlite")), wal: readFileSync(join(root, "telemetry.sqlite-wal")),
    version: store.db.query("PRAGMA user_version").get(), journal: store.db.query("PRAGMA journal_mode").get(),
    schema: store.db.query("SELECT * FROM sqlite_master ORDER BY name").all(), run: store.run(trace), facts: store.factCount(),
  });
  const before = snapshot();
  await available(await operator(host, `/overview?${range}`));
  await available(await operator(host, `/runs?${range}`));
  await available(await operator(host, `/runs/${trace}`));
  await failure(await operator(host, `/runs/${trace}?after=invalid`), 400, "invalid_request");
  expect(snapshot()).toEqual(before);
});

test("default telemetry window is the server's last seven days and uses half-open bounds", async () => {
  const { host, store } = await fixture();
  const now = Date.now();
  const recent = seed(store, 2, "recent", "recent-runtime", now - day);
  seed(store, 2, "old", "old-runtime", now - 8 * day);
  const before = Date.now();
  const result = await available<TelemetryRunsPage>(await operator(host, "/runs"));
  const after = Date.now();
  expect(result.window.to).toBeGreaterThanOrEqual(before);
  expect(result.window.to).toBeLessThanOrEqual(after);
  expect(result.window.to - result.window.from).toBe(7 * day);
  expect(result.items.map(item => item.traceId)).toEqual([recent]);
  seed(store, 2, "upper-bound", "upper-bound-runtime", 2000);
  seed(store, 2, "lower-outside", "lower-outside-runtime", 999);
  expect((await available<TelemetryRunsPage>(await operator(host, `/runs?${range}`))).items).toHaveLength(1);
  expect((await available<TelemetryOverview>(await operator(host, `/overview?from=0&to=${366 * day}`))).window).toEqual({ from: 0, to: 366 * day });
});

test("strict parameter parser rejects unknowns, duplicates, unsafe times and unbounded pagination", async () => {
  const { host, trace } = await fixture();
  const invalidWindow = ["from=", "to=", "from=-1&to=2", "from=1.5&to=2", "from=1e3&to=2000", "from=0x10&to=2000", "from=NaN", "to=Infinity",
    "from=9007199254740992&to=9007199254740993", "from=0&to=9007199254740992", "from=2&to=2", "from=3&to=2", `from=0&to=${366 * day + 1}`,
    "from=1&from=1&to=2", "from=1&to=2&to=2", "agentId=", "agentId=%20agent", "agentId=a%00b", `agentId=${"a".repeat(513)}`, "agentId=a&agentId=b",
    "accountId=anything", "root=%2Fprivate%2Ftenant", "unknown=1"];
  for (const endpoint of ["/overview", "/runs"]) {
    for (const parameters of invalidWindow) await failure(await operator(host, `${endpoint}?${parameters}`), 400, "invalid_request");
  }
  for (const parameters of ["limit=0", "limit=101", "limit=1.5", "limit=1&limit=2", "offset=-1", "offset=0.5", "offset=9007199254740992", "offset=0&offset=1", "after=cursor"]) {
    await failure(await operator(host, `/runs?${range}&${parameters}`), 400, "invalid_request");
  }
  for (const parameters of ["limit=1", "offset=0", "after=cursor"]) await failure(await operator(host, `/overview?${range}&${parameters}`), 400, "invalid_request");
  for (const parameters of ["limit=0", "limit=201", "limit=1e2", "limit=1&limit=1", "after=", "after=x&after=x", "from=1", "to=2", "agentId=same-agent", "offset=0", "accountId=anything", "root=anything"]) {
    await failure(await operator(host, `/runs/${trace}?${parameters}`), 400, "invalid_request");
  }
});

test("runs offset paging and detail keysets preserve exact DTOs and enforced limits", async () => {
  const { host, store, query, trace } = await fixture();
  seed(store, 8, "second", "second-runtime");
  const first = await available<TelemetryRunsPage>(await operator(host, `/runs?${range}&limit=1&offset=0`));
  expect(first).toEqual(query.runs({ ...window, limit: 1, offset: 0 }));
  expect(first.nextOffset).toBe(1);
  const second = await available<TelemetryRunsPage>(await operator(host, `/runs?${range}&limit=1&offset=${first.nextOffset}`));
  expect(second.items[0]!.traceId).not.toBe(first.items[0]!.traceId);
  expect(second.nextOffset).toBeNull();
  expect(await available(await operator(host, `/runs?${range}&limit=100&offset=9007199254740991`))).toEqual(query.runs({ ...window, limit: 100, offset: Number.MAX_SAFE_INTEGER }));
  let after: string | null = null;
  const sequences: number[] = [];
  do {
    const options = { limit: 2, ...(after === null ? {} : { after }) };
    const page: TelemetryDetail = await available<TelemetryDetail>(await operator(host, `/runs/${trace}?limit=2${after === null ? "" : `&after=${after}`}`));
    expect(page).toEqual(query.detail(trace, options));
    sequences.push(...page.stages.map(stage => stage.sequence));
    after = page.nextCursor;
  } while (after !== null);
  expect(sequences).toEqual([1, 2, 3, 4, 5]);
  expect(await available(await operator(host, `/runs/${trace}?limit=200`))).toEqual(query.detail(trace, { limit: 200 }));
});

test("unknown traces are 404; malformed, mismatched and forged detail cursors are 400", async () => {
  const { host, store, trace, query } = await fixture();
  await failure(await operator(host, `/runs/${"a".repeat(64)}`), 404, "not_found");
  for (const invalid of ["not-a-trace", "A".repeat(64), "%FF", "%2Fprivate%2Fsecret"]) await failure(await operator(host, `/runs/${invalid}`), 400, "invalid_request");
  const other = seed(store, 5, "other", "other-runtime");
  const cursor = query.detail(trace, { limit: 1 }).nextCursor!;
  const forged = JSON.parse(Buffer.from(cursor, "base64url").toString());
  forged.sequence = 999;
  for (const after of ["invalid", "%", "a".repeat(4097), query.detail(other, { limit: 1 }).nextCursor!, Buffer.from(JSON.stringify(forged)).toString("base64url")]) {
    await failure(await operator(host, `/runs/${trace}?after=${encodeURIComponent(after)}`), 400, "invalid_request");
  }
  await failure(await operator(host, `/overview?${range}&agentId=not-collected-agent`), 404, "not_found");
});

/** HTTP status keys on the query layer's stable error codes, never on message text:
 * rewording a message in query.ts cannot silently turn a 400/404 into a 503. */
test("failure mapping follows error codes; reworded messages cannot change status", () => {
  expect(telemetryFailure(new TelemetryQueryError("invalid_cursor", "completely reworded cursor complaint")))
    .toEqual({ status: 400, body: { schemaVersion, code: "invalid_request", message: "Invalid telemetry request." } });
  expect(telemetryFailure(new TelemetryQueryError("invalid_trace_target", "reworded"))).toMatchObject({ status: 400, body: { code: "invalid_request" } });
  expect(telemetryFailure(new TelemetryQueryError("unknown_trace", "reworded")))
    .toEqual({ status: 404, body: { schemaVersion, code: "not_found", message: "Telemetry target not found." } });
  expect(telemetryFailure(new TelemetryQueryError("unknown_agent", "reworded"))).toMatchObject({ status: 404, body: { code: "not_found" } });
  // Message equality no longer drives status: an untyped error carrying the historical
  // wire text is the generic 503 like any other unexpected failure.
  expect(telemetryFailure(new Error("Invalid telemetry cursor"))).toMatchObject({ status: 503, body: { code: "telemetry_unavailable" } });
});

/** A non-JSON error body proxied verbatim from an account worker leaf (gateway passes
 * worker bytes/content-type through) must not make the platform fetch throw and replace
 * the meaningful upstream error with an opaque 500. */
test("non-JSON error bodies pass through the version boundary unchanged", async () => {
  const request = new Request("https://platform.invalid/api/admin/v1/telemetry/overview");
  const plain = new Response("502 Bad Gateway from leaf", { status: 502, headers: { "content-type": "text/plain; charset=utf-8" } });
  const passthrough = await versionTelemetryErrorResponse(request, plain);
  expect(passthrough.status).toBe(502);
  expect(passthrough.headers.get("content-type")).toBe("text/plain; charset=utf-8");
  expect(await passthrough.text()).toBe("502 Bad Gateway from leaf");
  // A JSON object error body still gains the schema version.
  const json = new Response(JSON.stringify({ code: "telemetry_unavailable", message: "Telemetry is unavailable." }), { status: 503, headers: { "content-type": "application/json" } });
  expect(await (await versionTelemetryErrorResponse(request, json)).json())
    .toEqual({ code: "telemetry_unavailable", message: "Telemetry is unavailable.", schemaVersion });
  // JSON scalars and arrays are not error objects: original bytes pass through.
  const scalar = new Response("\"quoted-string\"", { status: 500, headers: { "content-type": "application/json" } });
  expect(await (await versionTelemetryErrorResponse(request, scalar)).text()).toBe("\"quoted-string\"");
  // Non-telemetry paths and OK responses are returned as-is.
  const outside = new Response("nope", { status: 502 });
  expect(await versionTelemetryErrorResponse(new Request("https://platform.invalid/api/admin/v1/agents"), outside)).toBe(outside);
});
