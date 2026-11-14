import {migrateOccupiedControlFixture} from './helpers/offline-control-migration.ts';
import { installAccountTestPlugin, removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlError, PersonalControlStore, SCHEMA_V16, migratePersonalControlToCurrent } from "../src/accounts/personal-tools/control-store.ts";
import {runOfflineGateForTest} from "../src/accounts/personal-tools/digital-twin/offline-upgrade-gate.ts";
import type { PersonalAdmissionInput, PersonalProvider } from "../src/accounts/personal-tools/model.ts";

function offlineMigrate(path:string):void {
 const db=new Database(join(path,'control/personal-tools.sqlite'));
 try{runOfflineGateForTest(db,path,()=>({supported:true,servicesDisabledAndStopped:true,otherDatabaseHolders:[],oldWorkers:[]}),()=>migratePersonalControlToCurrent(db));}finally{db.close();}
}
const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const NOW = 1_700_000_000_000;
const roots: string[] = [];
const stores: PersonalControlStore[] = [];
const identity = { subjectId: "external-person-a", displayName: "Alice", organizationId: "org-1" };
const capabilities = [{ id: "dws" as const, ready: true, reason: null }];
const logical = { runtimeRunId: "runtime-1", executionRunId: "execution-1" };
const assignment = { ...logical, processGeneration: 1 };

function runtimeFixture(store: PersonalControlStore, userId: string, requestId: string, ids = logical) {
  const claim = store.reserveRuntimeStart(userId, requestId, store.readRequest(userId, requestId).revision, NOW);
  const connection = {};
  // Synthetic opaque handle, not a process or cleanup attestation.
  store.startReservedRuntime(claim, randomUUID, NOW);
  const request = store.bindReservedRuntime(claim, connection, ids, NOW);
  return { request, claim, connection, assignment: store.assertRuntimeConnection(claim, connection).assignment };
}
function root() {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "personal-control-test-")));
  roots.push(path);
  return path;
}
function fixture() {
  const path = root();
  const disabled = new Set<string>();
  const store = PersonalControlStore.open(path, { isUserEnabled: (id) => !disabled.has(id) });
  stores.push(store);
  return { store, path, disabled };
}
function input(overrides: Partial<PersonalAdmissionInput> = {}): PersonalAdmissionInput {
  return {
    source: { provider: "dingtalk", connectionScope: "configured-app:organization-1", conversationId: "conversation-1", messageId: randomUUID() },
    agent: { ownerAccountId: A, agentId: "assistant", revision: 3 },
    input: "Read the work item, then create my todo.\nPreserve this text exactly.\t\r",
    policy: { revision: 0, catalogRevision: 1, actionIds: ["dws.todo.self.create", "a1.workitem.get"] },
    idempotencyKey: randomUUID(), ...overrides,
  };
}
function connect(store: PersonalControlStore, userId = A, provider: PersonalProvider = "dws", who = identity) {
  const attemptId = randomUUID();
  installAccountTestPlugin(store,userId,provider);
  const claim = store.claimProvider(userId, provider, "auth", NOW);
  const { generation } = store.beginCandidate(claim, attemptId, NOW);
  const account = store.activateCandidate(claim, attemptId, generation, who,
    provider === "dws" ? capabilities : [{ id: "a1", ready: true, reason: null }, { id: "acode", ready: false, reason: "unsupported" }], NOW);
  store.releaseClaim(claim);
  return account;
}
/** `storage`: a refusal of the data directory itself, which names the path and the rule so the operator can fix it. */
function safeError(fn: () => unknown, status: number, storage = false) {
  let caught: unknown;
  try { fn(); } catch (error) { caught = error; }
  expect(caught).toBeInstanceOf(PersonalControlError);
  const error = caught as PersonalControlError;
  expect(error.status).toBe(status);
  expect(error.message).not.toMatch(storage ? /SELECT|INSERT|external-person|configured-app/ : /SELECT|INSERT|sqlite|external-person|configured-app|personal-control-test/);
  return { code: error.code, status: error.status, message: error.message };
}
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const path of roots.splice(0)) removeAccountTestRoot(path);
});

describe("private SQLite control store", () => {
  test("persists independent account states with private modes and idempotent close", () => {
    const { store, path } = fixture();
    expect(store.accounts(A)).toEqual([
      { provider: "a1", generation: 0, state: "not_connected", identity: null, checkedAt: null,
        capabilities: [{ id: "a1", ready: false, reason: "not_connected" }, { id: "acode", ready: false, reason: "not_connected" }] },
      { provider: "dws", generation: 0, state: "not_connected", identity: null, checkedAt: null,
        capabilities: [{ id: "dws", ready: false, reason: "not_connected" }] },
      { provider: "github", generation: 0, state: "not_connected", identity: null, checkedAt: null, capabilities: [{ id: "github", ready: false, reason: "not_connected" }] },
    ]);
    connect(store);
    expect(lstatSync(join(path, "control")).mode & 0o777).toBe(0o700);
    expect(lstatSync(join(path, "control/personal-tools.sqlite")).mode & 0o777).toBe(0o600);
    store.close(); store.close();
    const reopened = PersonalControlStore.open(path, { isUserEnabled: () => true });
    stores.push(reopened);
    expect(reopened.accounts(A)[1]?.identity).toEqual(identity);
    safeError(() => store.accounts(A), 503);
  });

  test("rejects relative, noncanonical, symlinked and tenant/sandbox roots", () => {
    const path = root();
    const child = join(path, "platform");
    mkdirSync(child);
    symlinkSync(child, join(path, "alias"));
    mkdirSync(join(path, "users", A, "nested"), { recursive: true });
    mkdirSync(join(path, "chat-sandboxes", "chat", "nested"), { recursive: true });
    for (const invalid of ["relative", child + "/", child + "/../platform", join(path, "alias"), join(path, "alias", "sub"), join(path, "users", A), join(path, "users", A, "nested"), join(path, "chat-sandboxes"), join(path, "chat-sandboxes", "chat", "nested")]) {
      safeError(() => PersonalControlStore.open(invalid, { isUserEnabled: () => true }), 400, true);
    }
  });

  test("rejects linked/nonregular database and every SQLite sidecar before opening", () => {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      for (const kind of ["symlink", "hardlink", "directory"]) {
        const path = root();
        mkdirSync(join(path, "control"), { mode: 0o700 });
        const target = join(path, "target");
        writeFileSync(target, "do not modify", { mode: 0o600 });
        const dbPath = join(path, "control", "personal-tools.sqlite" + suffix);
        if (kind === "symlink") symlinkSync(target, dbPath);
        else if (kind === "hardlink") linkSync(target, dbPath);
        else mkdirSync(dbPath);
        safeError(() => PersonalControlStore.open(path, { isUserEnabled: () => true }), 400, true);
      }
    }
    const path = root();
    mkdirSync(join(path, "outside"));
    symlinkSync(join(path, "outside"), join(path, "control"));
    safeError(() => PersonalControlStore.open(path, { isUserEnabled: () => true }), 400, true);
  });

  test.each([0o777, 0o775])("accepts shared mount ancestors with mode %s without changing permissions", mode => {
    const path = root();
    const parent = join(path, "replaceable");
    mkdirSync(parent); chmodSync(parent, mode);
    const platform = join(parent, "platform");
    mkdirSync(platform, { mode: 0o700 });
    const store = PersonalControlStore.open(platform, { isUserEnabled: () => true }); store.close();
    expect(lstatSync(parent).mode & 0o777).toBe(mode);
    expect(lstatSync(join(platform, 'control')).mode & 0o777).toBe(0o700);
    chmodSync(platform, 0o777);
    safeError(() => PersonalControlStore.open(platform, { isUserEnabled: () => true }), 400, true);
  });

  test("rejects insecure private storage without repairing modes", () => {
    const path = root();
    mkdirSync(join(path, "control"), { mode: 0o755 }); chmodSync(join(path, "control"), 0o755);
    const unsafe = safeError(() => PersonalControlStore.open(path, { isUserEnabled: () => true }), 400, true);
    // The refusal says which directory, what is required, what was found and how to fix it, and still repairs nothing.
    expect(unsafe.message).toContain(join(path, "control"));
    expect(unsafe.message).toContain("mode 0700");
    expect(unsafe.message).toContain("found 0755");
    expect(unsafe.message).toContain(`chmod 700 '${join(path, "control")}'`);
    expect(lstatSync(join(path, "control")).mode & 0o777).toBe(0o755);
    const second = fixture(); second.store.close();
    chmodSync(join(second.path, "control/personal-tools.sqlite"), 0o644);
    const file = safeError(() => PersonalControlStore.open(second.path, { isUserEnabled: () => true }), 400, true);
    expect(file.message).toContain(join(second.path, "control/personal-tools.sqlite"));
    expect(file.message).toContain("mode 0600 (found 0644)");
    expect(file.message).toContain("chmod 600");
  });

  test.each([1, 2, 3, 36, 37, 39])("refuses schema version %s without clobbering the database", async (version) => {
    const { store, path } = fixture(); store.close();
    const dbPath = join(path, "control/personal-tools.sqlite");
    const db = new Database(dbPath);
    db.exec(`CREATE TABLE sentinel(value TEXT); INSERT INTO sentinel VALUES('keep'); PRAGMA user_version=${version}`);
    db.close();
    const before = await Bun.file(dbPath).bytes();
    safeError(() => PersonalControlStore.open(path, { isUserEnabled: () => true }), 503);
    expect(await Bun.file(dbPath).bytes()).toEqual(before);
  });

  test("opens a v4 database, migrates it to v9 keeping rows, and then supports rejected approvals", () => {
    const { store, path } = fixture();
    connect(store);
    const request = store.admitRequest(A, input(), NOW);
    const runtime = runtimeFixture(store, A, request.requestId);
    const bound = store.readRequest(A, request.requestId);
    const operation = store.registerOperation(A, bound.requestId, runtime.assignment,
      { callId: "write-1", actionId: "dws.todo.self.create", arguments: { title: "Review" } }, NOW);
    const approval = store.createApproval(A, bound.requestId, operation.operationId, runtime.assignment, NOW);
    store.close(); stores.pop();
    const dbPath = join(path, "control/personal-tools.sqlite");
    const db = new Database(dbPath);
    // Rebuild the approvals table exactly as v4 shipped it, then stamp user_version=4.
    db.exec(`PRAGMA foreign_keys=OFF; BEGIN;
      DROP TABLE twin_instance_instructions; DROP TABLE twin_monitor_evaluations; DROP TABLE twin_group_instructions; DROP TABLE twin_resource_notices; DROP TABLE twin_drafts; DROP TABLE twin_owner_replies; DROP TABLE twin_result_facts; DROP TABLE twin_trigger_history; DROP TABLE twin_active_tasks; DROP TABLE twin_mcp_audit; DROP TABLE twin_triggers; DROP TABLE twin_context; DROP TABLE twin_events; DROP TABLE twin_candidates; DROP TABLE twin_groups; DROP TABLE IF EXISTS twin_self_catchup; DROP VIEW twin_configs; DROP TABLE twin_instance_catchup; DROP TABLE twin_instance_history_seen; DROP TABLE twin_alias_reservations; DROP TABLE twin_route_receipts; DROP TABLE twin_instance_triggers; DROP TABLE twin_instance_notices; DROP TABLE twin_instance_active; DROP TABLE twin_instance_context; DROP TABLE twin_instance_trigger_history; DROP TABLE twin_legacy_authority_groups; DROP TABLE twin_legacy_task_owners; DROP TABLE twin_legacy_defaults; DROP TABLE twin_instances;
      DROP TABLE personal_twin_stream_subscriptions; DROP INDEX personal_twin_stream_occupation; DROP TRIGGER personal_claim_kind_immutable; DROP TABLE personal_twin_stream_owners; DROP TABLE personal_twin_stream_fences;
      DROP INDEX personal_provider_occupation; ALTER TABLE personal_provider_claims DROP COLUMN stream_slot; ALTER TABLE personal_provider_claims DROP COLUMN claim_kind;
      CREATE UNIQUE INDEX personal_provider_occupation ON personal_provider_claims(user_id,provider) WHERE released_at IS NULL;
      CREATE TABLE old_approvals AS SELECT * FROM personal_approvals; DROP TABLE personal_approvals;
      CREATE TABLE personal_approvals (
        approval_id TEXT PRIMARY KEY NOT NULL, request_id TEXT NOT NULL, operation_id TEXT NOT NULL UNIQUE,
        operation_revision INTEGER NOT NULL, operation_json TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1 CHECK(revision BETWEEN 1 AND 9007199254740991),
        state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','approved','consumed')),
        created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL CHECK(expires_at > created_at),
        FOREIGN KEY(request_id,operation_id) REFERENCES personal_operations(request_id,operation_id));
      INSERT INTO personal_approvals SELECT * FROM old_approvals; DROP TABLE old_approvals;
      CREATE INDEX personal_approvals_request ON personal_approvals(request_id);
      DROP TRIGGER personal_capture_eligibility_immutable;
      DROP TRIGGER personal_consumer_claim_insert; DROP TRIGGER personal_consumer_claim_bind;
      DROP TRIGGER personal_consumer_intent_immutable; DROP TRIGGER personal_consumer_intent_insert;
      DROP INDEX personal_claim_consumer; DROP INDEX personal_intent_consumer;
      ALTER TABLE personal_requests DROP COLUMN plugin_capture_eligible;
      ALTER TABLE personal_provider_claims DROP COLUMN consumer_request_id;
      ALTER TABLE personal_provider_claims DROP COLUMN consumer_runtime_ticket;
      ALTER TABLE personal_process_intents DROP COLUMN consumer_request_id;
      DROP TABLE personal_plugin_preparations; DROP TABLE personal_plugin_snapshots; DROP TABLE personal_plugin_claim_resources; DROP TABLE personal_plugin_binding_resources; DROP TABLE personal_plugin_commands; DROP TABLE personal_plugin_installations; DROP TABLE plugin_dependency_references; DROP TABLE plugin_dependency_selections; DROP TABLE plugin_dependency_bindings; DROP TABLE plugin_bootstrap; DROP TABLE plugin_lifecycle_history; DROP TABLE plugin_references; DROP TABLE plugin_active; DROP TABLE plugin_versions; DROP TABLE a2a_artifact_links; DROP TABLE a2a_inbound_tasks; DROP TABLE agent_artifact_grants; DROP TABLE agent_artifacts; DROP TABLE agent_waiters; DROP TABLE agent_messages; DROP TABLE agent_calls; DROP TABLE personal_schedule_runs; DROP TABLE personal_schedules; DROP TABLE personal_auth_sessions; ALTER TABLE personal_process_intents DROP COLUMN os_pgid; ALTER TABLE personal_process_intents DROP COLUMN os_start_fingerprint; ALTER TABLE personal_process_intents DROP COLUMN os_boot_id; ALTER TABLE personal_process_intents DROP COLUMN os_boot_time_ms; ALTER TABLE personal_requests DROP COLUMN team_context_json; PRAGMA user_version=4; COMMIT;`);
    expect(() => db.exec("UPDATE personal_approvals SET state='rejected'")).toThrow();
    const runtimeRows={claims:db.query('SELECT * FROM personal_runtime_claims').all(),slots:db.query('SELECT * FROM personal_runtime_slots').all()};
    migrateOccupiedControlFixture(db,path);
    expect(db.query('SELECT * FROM personal_runtime_claims').all()).toEqual(runtimeRows.claims);
    expect(db.query('SELECT * FROM personal_runtime_slots').all()).toEqual(runtimeRows.slots);
    db.close();
    const reopened = PersonalControlStore.open(path, { isUserEnabled: () => true }); stores.push(reopened);
    const check = new Database(dbPath);
    try {
      expect(check.query("PRAGMA user_version").get()).toEqual({ user_version: 38 });
      expect(check.query("SELECT approval_id,state,revision FROM personal_approvals").all()).toEqual([{ approval_id: approval.approvalId, state: "pending", revision: 1 }]);
      expect(check.query("SELECT name FROM sqlite_master WHERE name='personal_approvals_request'").all().length).toBe(1);
      expect(check.query("PRAGMA foreign_key_list(personal_approvals)").all()).toContainEqual(expect.objectContaining({ table: "personal_operations" }));
      expect(check.query("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally { check.close(); }
    expect(reopened.listApprovals(A, bound.requestId, 10).map((a) => a.approvalId)).toEqual([approval.approvalId]);
    reopened.rejectApproval(A, bound.requestId, approval.approvalId, approval.revision, NOW);
    expect(reopened.approvalForOperation(A, bound.requestId, operation.operationId)?.state).toBe("rejected");
    // Reopening a v5 database is idempotent.
    reopened.close(); stores.pop();
    const again = PersonalControlStore.open(path, { isUserEnabled: () => true }); stores.push(again);
    expect(again.approvalForOperation(A, bound.requestId, operation.operationId)?.state).toBe("rejected");
  });

  test("a v16 database migrates to v17: old rows keep a NULL team context, new rows always carry an envelope", () => {
    const path = root();
    mkdirSync(join(path, "control"), { mode: 0o700 });
    const dbPath = join(path, "control", "personal-tools.sqlite");
    const raw = new Database(dbPath);
    raw.exec(SCHEMA_V16); chmodSync(dbPath, 0o600);
    expect(raw.query("PRAGMA user_version").get()).toEqual({ user_version: 16 });
    expect(raw.query("SELECT name FROM pragma_table_info('personal_requests') WHERE name='team_context_json'").all()).toEqual([]);
    const oldId = "33333333-3333-4333-8333-333333333333";
    raw.query(`INSERT INTO personal_requests(request_id,user_id,source_key,idempotency_key,admission_json,source_json,agent_json,input,input_digest,policy_json,catalog_revision,created_at)
      VALUES('${oldId}',?,'sk','old-key','{}','{"provider":"web","connectionScope":"s","conversationId":"c","messageId":"m"}','{"ownerAccountId":"${A}","agentId":"assistant","revision":3}','hello','d','{"revision":0,"catalogRevision":1,"actionIds":["a1.workitem.get"]}',1,?)`).run(A, NOW);
    raw.close();
    offlineMigrate(path);
    const store = PersonalControlStore.open(path, { isUserEnabled: () => true }); stores.push(store);
    expect(store.authoritativeRequest(A, oldId).teamContext).toBeNull();
    const fresh = store.admitRequest(A, input({ idempotencyKey: "new-key" }), NOW);
    expect(fresh.teamContext).toBe('{"schemaVersion":1,"team":null}');
    store.close(); stores.pop();
    const after = new Database(dbPath);
    try {
      expect(after.query("PRAGMA user_version").get()).toEqual({ user_version: 38 });
      expect(after.query("SELECT request_id,team_context_json FROM personal_requests ORDER BY request_id").all())
        .toEqual([{ request_id: fresh.requestId, team_context_json: '{"schemaVersion":1,"team":null}' }, { request_id: oldId, team_context_json: null }].sort((a, b) => a.request_id.localeCompare(b.request_id)));
    } finally { after.close(); }
    // The fresh v17 schema has the same column.
    const { path: freshPath } = fixture();
    const check = new Database(join(freshPath, "control/personal-tools.sqlite"));
    try { expect(check.query("SELECT name FROM pragma_table_info('personal_requests') WHERE name='team_context_json'").all()).toEqual([{ name: "team_context_json" }]); } finally { check.close(); }
  });

  test("team context: stored with the admission, kept on replay, findAdmitted matches without inserting, teamId lists roots only", () => {
    const { store } = fixture();
    const envelope = (id: string) => JSON.stringify({ schemaVersion: 1, team: { teamId: id } });
    const first = input({ idempotencyKey: "k1", team: { teamId: "team-1", revision: 2 } });
    expect(store.findAdmitted(A, first)).toBeNull();
    const a = store.admitRequest(A, first, NOW, { teamContext: envelope("team-1") });
    expect(a.teamContext).toBe(envelope("team-1"));
    // Replay with a different envelope keeps the original; the lazy form is not evaluated on a match.
    let evaluated = false;
    expect(store.admitRequest(A, first, NOW, { teamContext: () => { evaluated = true; return envelope("other"); } }).teamContext).toBe(envelope("team-1"));
    expect(evaluated).toBe(false);
    expect(store.findAdmitted(A, first)?.requestId).toBe(a.requestId);
    // Same key, other team / revision / explicit-vs-omitted: CONFLICT.
    for (const changed of [{ team: { teamId: "team-2", revision: 2 } }, { team: { teamId: "team-1", revision: 3 } }]) {
      safeError(() => store.findAdmitted(A, { ...first, ...changed }), 409);
      safeError(() => store.admitRequest(A, { ...first, ...changed }, NOW), 409);
    }
    const { team: _omitted, ...withoutTeam } = first;
    safeError(() => store.findAdmitted(A, withoutTeam), 409);
    const plain = store.admitRequest(A, input({ idempotencyKey: "k2" }), NOW);
    const child = store.admitRequest(A, input({ idempotencyKey: "k3", source: { provider: "agent", connectionScope: `agent:${a.requestId}`, conversationId: a.requestId, messageId: "m" } }), NOW, { teamContext: envelope("team-1") });
    const other = store.admitRequest(A, input({ idempotencyKey: "k4" }), NOW, { teamContext: envelope("team-2") });
    expect(store.listRequests(A, 10, { teamId: "team-1" }).map(r => r.requestId)).toEqual([a.requestId]);
    expect(store.listRequests(A, 10, { teamId: "team-2" }).map(r => r.requestId)).toEqual([other.requestId]);
    expect(store.listRequests(A, 10, { teamId: "none" })).toEqual([]);
    expect(store.listRequests(A, 10).map(r => r.requestId).sort()).toEqual([a.requestId, plain.requestId, child.requestId, other.requestId].sort());
    expect(store.listRequests(B, 10, { teamId: "team-1" })).toEqual([]);
  });

  test("listApiConversationRequests returns only the caller's own api: conversation runs, newest first, bounded", () => {
    const { store } = fixture();
    const source = (conversationId: string, over: { provider?: PersonalAdmissionInput["source"]["provider"]; connectionScope?: string } = {}): PersonalAdmissionInput["source"] =>
      ({ provider: over.provider ?? "mcp", connectionScope: over.connectionScope ?? `mcp:${A}`, conversationId, messageId: randomUUID() });
    const c1a = store.admitRequest(A, input({ idempotencyKey: "a1", source: source("api:c1") }), NOW);
    const c2 = store.admitRequest(A, input({ idempotencyKey: "b1", source: source("api:c2") }), NOW + 1);
    const c1b = store.admitRequest(A, input({ idempotencyKey: "a2", source: source("api:c1") }), NOW + 2);
    store.admitRequest(A, input({ idempotencyKey: "plain", source: source(`mcp:${A}`) }), NOW + 3);
    store.admitRequest(A, input({ idempotencyKey: "web", source: source("api:c1", { provider: "web", connectionScope: `web:${A}` }) }), NOW + 4);
    store.admitRequest(A, input({ idempotencyKey: "foreign-scope", source: source("api:c1", { connectionScope: "mcp:someone-else" }) }), NOW + 5);
    store.admitRequest(B, input({ idempotencyKey: "other-user", agent: { ownerAccountId: B, agentId: "assistant", revision: 1 }, source: source("api:c1", { connectionScope: `mcp:${B}` }) }), NOW + 6);
    expect(store.listApiConversationRequests(A, 100).map(r => r.requestId)).toEqual([c1b.requestId, c2.requestId, c1a.requestId]);
    expect(store.listApiConversationRequests(A, 100, "c1").map(r => r.requestId)).toEqual([c1b.requestId, c1a.requestId]);
    expect(store.listApiConversationRequests(A, 2).map(r => r.requestId)).toEqual([c1b.requestId, c2.requestId]);
    expect(store.listApiConversationRequests(A, 100, "c")).toEqual([]);
    expect(store.listApiConversationRequests(B, 100, "c2")).toEqual([]);
    expect(() => store.listApiConversationRequests(A, 1001)).toThrow();
  });

  test.each(["sentinel", "sqlitex"])("does not initialize an unversioned nonempty database containing %s", async (table) => {
    const path = root(); mkdirSync(join(path, "control"), { mode: 0o700 });
    const dbPath = join(path, "control/personal-tools.sqlite"); writeFileSync(dbPath, "", { mode: 0o600 });
    const db = new Database(dbPath); db.exec(`CREATE TABLE ${table}(value TEXT); INSERT INTO ${table} VALUES('keep')`); db.close();
    const before = await Bun.file(dbPath).bytes();
    safeError(() => PersonalControlStore.open(path, { isUserEnabled: () => true }), 503);
    expect(await Bun.file(dbPath).bytes()).toEqual(before);
  });

  test("schema v9 has relational provider, task, operation and approval foreign keys", () => {
    const { store, path } = fixture();
    store.admitRequest(A, input(), NOW);
    const db = new Database(join(path, "control/personal-tools.sqlite"));
    try {
      expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 38 });
      expect(db.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "delete" });
      expect(db.query("PRAGMA synchronous").get()).toEqual({ synchronous: 2 });
      for (const [table, parent] of [["personal_request_accounts", "personal_accounts"], ["personal_request_accounts", "personal_requests"], ["personal_operations", "personal_request_accounts"], ["personal_operations", "personal_request_actions"], ["personal_approvals", "personal_operations"]]) {
        expect(db.query(`PRAGMA foreign_key_list(${table})`).all()).toContainEqual(expect.objectContaining({ table: parent }));
      }
      db.exec("PRAGMA foreign_keys=ON");
      expect(() => db.query("DELETE FROM personal_accounts WHERE user_id=?").run(A)).toThrow();
    } finally { db.close(); }
  });
});

describe("binding generations and retained revoke guards", () => {
  test("candidate generations never repeat; stale and failed candidates preserve active state", () => {
    const { store, path } = fixture();
    const active = connect(store);
    installAccountTestPlugin(store, A, "dws");
    const claim = store.claimProvider(A, "dws", "auth", NOW);
    const second = store.beginCandidate(claim, "second", NOW);
    expect(second.generation).toBeGreaterThan(active.generation);
    expect(store.accounts(A)[1]).toEqual(active);
    safeError(() => store.activateCandidate(claim, "wrong", second.generation, identity, capabilities, NOW), 409);
    store.cancelCandidate(claim, "second", second.generation, NOW);
    store.releaseClaim(claim);
    expect(store.accounts(A)[1]).toEqual(active);
    const nextClaim = store.claimProvider(A, "dws", "auth", NOW);
    const third = store.beginCandidate(nextClaim, "third", NOW);
    safeError(() => store.beginCandidate(nextClaim, "fourth", NOW), 409);
    store.cancelCandidate(nextClaim, "third", third.generation, NOW);
    store.releaseClaim(nextClaim);
    const fourthClaim = store.claimProvider(A, "dws", "auth", NOW);
    const fourth = store.beginCandidate(fourthClaim, "fourth", NOW);
    safeError(() => store.cancelCandidate(nextClaim, "third", third.generation, NOW), 409);
    safeError(() => store.activateCandidate(nextClaim, "third", third.generation, identity, capabilities, NOW), 409);
    store.activateCandidate(fourthClaim, "fourth", fourth.generation, identity, capabilities, NOW);
    store.releaseClaim(fourthClaim);
    store.close();
    const reopened = PersonalControlStore.open(path, { isUserEnabled: () => true }); stores.push(reopened);
    expect(reopened.beginCandidate(reopened.claimProvider(A, "dws", "auth"), "fifth", NOW).generation).toBeGreaterThan(fourth.generation);
  });

  test("revoking blocks candidates without changing the cleanup fence and stale finish never reopens it", () => {
    const { store } = fixture();
    const active = connect(store);
    installAccountTestPlugin(store, A, "dws");
    const claim = store.claimProvider(A, "dws", "auth", NOW);
    const pending = store.beginCandidate(claim, "pending", NOW);
    const revoke = store.beginRevoke(A, "dws", NOW);
    const revoking = store.accounts(A)[1];
    expect(revoking).toMatchObject({ state: "revoking", generation: revoke.generation, identity,
      capabilities: [{ id: "dws", ready: false, reason: "revoking" }] });
    expect(revoke.generation).toBeGreaterThan(pending.generation);
    safeError(() => store.currentBinding(A, "dws", active.generation), 409);
    safeError(() => store.activateCandidate(claim, "pending", pending.generation, identity, capabilities, NOW), 409);
    safeError(() => store.beginCandidate(claim, "reconnect", NOW), 409);
    expect(store.accounts(A)[1]).toEqual(revoking);
    safeError(() => store.finishRevoke(A, "dws", revoke.generation, NOW), 409);
    store.releaseClaim(claim);
    expect(store.finishRevoke(A, "dws", revoke.generation, NOW)).toMatchObject({ state: "not_connected", identity: null });
    const connected = connect(store);
    expect(connected.generation).toBe(revoke.generation + 1);
    safeError(() => store.finishRevoke(A, "dws", revoke.generation, NOW), 409);
    expect(store.currentBinding(A, "dws", connected.generation)).toEqual(connected);
    const stale = store.beginRevoke(A, "dws", NOW);
    const current = store.beginRevoke(A, "dws", NOW);
    safeError(() => store.finishRevoke(A, "dws", stale.generation, NOW), 409);
    expect(store.accounts(A)[1]?.generation).toBe(current.generation);
    store.finishRevoke(A, "dws", current.generation, NOW);
    expect(store.beginCandidate(store.claimProvider(A, "dws", "auth"), "after-revoke", NOW).generation).toBeGreaterThan(current.generation);
  });

  test("activation, cancellation and finish reject a matching leftover candidate during revocation", () => {
    const { store, path } = fixture(); connect(store);
    installAccountTestPlugin(store, A, "dws");
    const claim = store.claimProvider(A, "dws", "auth", NOW);
    const pending = store.beginCandidate(claim, "pending", NOW);
    const revoke = store.beginRevoke(A, "dws", NOW);
    const revoking = store.accounts(A);
    const db = new Database(join(path, "control/personal-tools.sqlite"));
    try {
      // Defensive consistency for synthetic corruption: honest beginRevoke already clears candidates.
      db.query("UPDATE personal_accounts SET attempt_id=?,candidate_generation=? WHERE user_id=? AND provider=?").run("pending", pending.generation, A, "dws");
      const row = db.query("SELECT * FROM personal_accounts WHERE user_id=? AND provider=?").get(A, "dws");
      safeError(() => store.activateCandidate(claim, "pending", pending.generation, identity, capabilities, NOW), 409);
      safeError(() => store.cancelCandidate(claim, "pending", pending.generation, NOW), 409);
      safeError(() => store.finishRevoke(A, "dws", revoke.generation, NOW), 409);
      expect(db.query("SELECT * FROM personal_accounts WHERE user_id=? AND provider=?").get(A, "dws")).toEqual(row);
      expect(store.accounts(A)).toEqual(revoking);
    } finally { db.close(); }
  });
});

describe("immutable caller/source/Agent task admission", () => {
  test("snapshots policy and both provider pins, not one action or caller-chosen generation", () => {
    const { store } = fixture(); const account = connect(store);
    const value = input();
    const request = store.admitRequest(A, value, NOW);
    expect(request).toMatchObject({ userId: A, audience: "private", revision: 1, revokedAt: null,
      inputDigest: createHash("sha256").update(value.input).digest("hex"),
      policy: { revision: 0, catalogRevision: 1, actionIds: ["a1.workitem.get", "dws.todo.self.create"] },
      accountPins: [{ provider: "a1", generation: null, identity: null }, { provider: "dws", generation: account.generation, identity }] });
    expect(store.admitRequest(A, { ...value, policy: { ...value.policy, actionIds: [...value.policy.actionIds].reverse() } }, NOW + 1)).toEqual(request);
    value.policy.actionIds.length = 0;
    expect(store.readRequest(A, request.requestId)).toEqual(request);
    expect(store.authoritativeRequest(A, request.requestId)).toMatchObject({ input: value.input, runtimeAssignment: null });
  });

  test("exact replay survives first pin, reconnect revalidation, runtime assignment and revoke", () => {
    const { store } = fixture(); const value = input();
    const initial = store.admitRequest(A, value, NOW);
    const account = connect(store);
    let request = store.bindRequestAccount(A, initial.requestId, initial.revision, "dws", account.generation);
    expect(store.admitRequest(A, value, NOW)).toEqual(request);
    const newer = connect(store);
    request = store.revalidateRequestAccount(A, request.requestId, request.revision, "dws", newer.generation);
    expect(store.admitRequest(A, value, NOW)).toEqual(request);
    request = runtimeFixture(store, A, request.requestId).request;
    expect(store.admitRequest(A, value, NOW)).toEqual(request);
    store.beginRevoke(A, "dws", NOW);
    expect(store.admitRequest(A, value, NOW)).toEqual(request);
    request = store.revokeRequest(A, request.requestId, NOW);
    expect(store.revokeRequest(A, request.requestId, NOW + 1)).toEqual(request);
    expect(store.admitRequest(A, value, NOW + 1)).toEqual(request);
  });

  test("global source+Agent identity excludes revision but supports distinct Agents and caller keys", () => {
    const { store } = fixture(); const value = input();
    store.admitRequest(A, value, NOW);
    safeError(() => store.admitRequest(B, value, NOW), 409);
    for (const changed of [
      { ...value, input: "changed" }, { ...value, idempotencyKey: "changed" },
      { ...value, policy: { ...value.policy, revision: 1 } },
      { ...value, policy: { ...value.policy, actionIds: ["dws.todo.self.create" as const] } },
      { ...value, agent: { ...value.agent, revision: 4 } },
      { ...value, source: { ...value.source, messageId: "different" } },
    ]) safeError(() => store.admitRequest(A, changed, NOW), 409);
    expect(store.admitRequest(A, { ...value, agent: { ...value.agent, agentId: "second" }, idempotencyKey: "second" }, NOW).agent.agentId).toBe("second");
    expect(store.admitRequest(B, { ...value, source: { ...value.source, messageId: "different" } }, NOW).userId).toBe(B);
    expect(store.admitRequest(A, { ...value, source: { ...value.source, connectionScope: "other-app" }, idempotencyKey: "other" }, NOW).source.connectionScope).toBe("other-app");
  });

  test.each(["a1", "dws"] as const)("new tasks requiring revoking %s fail; other provider remains usable", (p) => {
    const { store } = fixture(); connect(store, A, p);
    const revoke = store.beginRevoke(A, p, NOW);
    safeError(() => store.admitRequest(A, input(), NOW), 409);
    expect(store.listRequests(A, 10)).toEqual([]);
    const other = p === "a1" ? "dws" : "a1";
    const account = connect(store, A, other);
    const actionId = other === "a1" ? "a1.workitem.get" : "dws.todo.self.create";
    expect(store.admitRequest(A, input({ policy: { revision: 1, catalogRevision: 1, actionIds: [actionId] } }), NOW).accountPins[0]?.generation).toBe(account.generation);
    store.finishRevoke(A, p, revoke.generation, NOW);
    expect(store.admitRequest(A, input(), NOW).accountPins.find((pin) => pin.provider === p)?.generation).toBeNull();
  });

  test("owner isolation uses generic not-found and bounded deterministic lists", () => {
    const { store } = fixture(); const request = store.admitRequest(A, input(), NOW);
    expect(safeError(() => store.readRequest(B, request.requestId), 404)).toEqual(safeError(() => store.readRequest(A, randomUUID()), 404));
    safeError(() => store.authoritativeRequest(B, request.requestId), 404);
    safeError(() => store.revokeRequest(B, request.requestId, NOW), 404);
    safeError(() => store.reserveRuntimeStart(B, request.requestId, request.revision, NOW), 404);
    safeError(() => store.bindRequestAccount(B, request.requestId, 1, "dws", 1), 404);
    expect(store.listRequests(B, 10)).toEqual([]);
    const newer = store.admitRequest(A, input(), NOW + 1);
    expect(store.listRequests(A, 1)).toEqual([newer]);
    for (const limit of [0, -1, 101, 1.2, Infinity]) safeError(() => store.listRequests(A, limit), 400);
  });

  test("first pin requires null pin, current provider generation and explicit request CAS", () => {
    const { store } = fixture(); const request = store.admitRequest(A, input(), NOW); const account = connect(store);
    safeError(() => store.bindRequestAccount(A, request.requestId, 0, "dws", account.generation), 409);
    safeError(() => store.bindRequestAccount(A, request.requestId, request.revision, "a1", account.generation), 409);
    safeError(() => store.bindRequestAccount(A, request.requestId, request.revision, "dws", account.generation + 1), 409);
    safeError(() => store.revalidateRequestAccount(A, request.requestId, request.revision, "dws", account.generation), 409);
    const bound = store.bindRequestAccount(A, request.requestId, request.revision, "dws", account.generation);
    expect(bound.revision).toBe(request.revision + 1);
    safeError(() => store.bindRequestAccount(A, request.requestId, bound.revision, "dws", account.generation), 409);
  });

  test.each(["subjectId", "organizationId"] as const)("revalidation rejects a changed %s, even with current generation", (field) => {
    const { store } = fixture(); connect(store);
    const request = store.admitRequest(A, input(), NOW);
    const newer = connect(store, A, "dws", { ...identity, [field]: "different" });
    safeError(() => store.revalidateRequestAccount(A, request.requestId, request.revision, "dws", newer.generation), 409);
    expect(store.readRequest(A, request.requestId)).toEqual(request);
  });

  test("claimed immutable logical assignment and globally unique runtimeRunId, including other callers", () => {
    const { store } = fixture(); const request = store.admitRequest(A, input(), NOW);
    const bound = runtimeFixture(store, A, request.requestId);
    expect(store.bindReservedRuntime(bound.claim, bound.connection, logical, NOW)).toEqual(bound.request);
    for (const changed of [{ ...logical, runtimeRunId: "other" }, { ...logical, executionRunId: "other" }]) safeError(() => store.bindReservedRuntime(bound.claim, bound.connection, changed, NOW), 409);
    safeError(() => store.registerOperation(A, request.requestId, { ...assignment, processGeneration: 2 },
      { callId: "changed-generation", actionId: "a1.workitem.get", arguments: { id: "WI-1" } }, NOW), 409);
    for (const user of [A, B]) {
      const other = store.admitRequest(user, input(), NOW);
      safeError(() => runtimeFixture(store, user, other.requestId), 409);
    }
    store.revokeRequest(A, request.requestId, NOW);
    safeError(() => store.bindReservedRuntime(bound.claim, bound.connection, logical, NOW), 409);
    expect(store.authoritativeRequest(A, request.requestId).runtimeAssignment).toEqual(bound.assignment);
  });
});

describe("strict inputs and enabled decisions", () => {
  test("task text is exact wellformed UTF8 with a 64KiB boundary and only normal whitespace controls", () => {
    const { store } = fixture();
    for (const text of ["", " \t\n\r", "bad\u0000", "bad\u000b", "bad\u007f", "bad\u0085", "\ud800", "x".repeat(65_537), "界".repeat(21_846)]) safeError(() => store.admitRequest(A, input({ input: text }), NOW), 400);
    const text = "x".repeat(65_536);
    expect(store.admitRequest(A, input({ input: text }), NOW).inputDigest).toBe(createHash("sha256").update(text).digest("hex"));
    expect(store.authoritativeRequest(A, store.admitRequest(A, input(), NOW).requestId).input).toContain("\n");
  });

  test("exact task, policy, source, agent and assignment shapes reject extra authority or invalid values", () => {
    const { store } = fixture(); const value = input();
    for (const changed of [
      { ...value, extra: true }, { ...value, input: undefined }, { ...value, arguments: {} }, { ...value, bindingGeneration: 1 },
      { ...value, userId: B }, { ...value, runtimeAssignment: assignment },
      { ...value, source: { ...value.source, unknown: true } }, { ...value, agent: { ...value.agent, revision: NaN } },
      { ...value, idempotencyKey: "x".repeat(257) },
      ...[[], ["dws.todo.self.create", "dws.todo.self.create"], ["arbitrary.tool"]].map((actionIds) => ({ ...value, policy: { ...value.policy, actionIds } })),
      ...[-1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1].map((revision) => ({ ...value, policy: { ...value.policy, revision } })),
      { ...value, policy: { ...value.policy, catalogRevision: 2 } }, { ...value, policy: { ...value.policy, effect: "read" } },
    ]) safeError(() => store.admitRequest(A, changed as PersonalAdmissionInput, NOW), 400);
    const request = store.admitRequest(A, value, NOW);
    const runtimeClaim = store.reserveRuntimeStart(A, request.requestId, request.revision, NOW);
    store.startReservedRuntime(runtimeClaim, randomUUID, NOW);
    for (const changed of [{ ...logical, processGeneration: 0 }, { ...logical, userId: B }, { ...logical, runtimeRunId: "bad\n" }]) safeError(() => store.bindReservedRuntime(runtimeClaim, {}, changed, NOW), 400);
    safeError(() => store.accounts("not-a-uuid"), 400);
    safeError(() => store.claimProvider(A, "../invalid" as PersonalProvider, "auth", NOW), 400);
    installAccountTestPlugin(store, A, "dws");
    const claim = store.claimProvider(A, "dws", "auth", NOW);
    safeError(() => store.beginCandidate(claim, "bad\n", NOW), 400);
    safeError(() => store.beginCandidate(claim, "attempt", NaN), 400);
  });

  test("rejects proxies, accessors, prototypes and array hooks without running user code", () => {
    const { store } = fixture(); let evaluated = false; const value = input();
    const trap = () => { evaluated = true; throw new Error("must not run"); };
    const ids = [...value.policy.actionIds]; Object.defineProperty(ids, "0", { enumerable: true, get: trap });
    for (const changed of [new Proxy(value, { getPrototypeOf: trap, ownKeys: trap }), Object.create(value),
      { ...value, policy: new Proxy(value.policy, { get: trap }) },
      { ...value, policy: { ...value.policy, actionIds: new Proxy(value.policy.actionIds, { get: trap }) } },
      { ...value, policy: { ...value.policy, actionIds: ids } },
      Object.defineProperty({ ...value }, "input", { enumerable: true, get: trap }),
    ]) safeError(() => store.admitRequest(A, changed, NOW), 400);
    installAccountTestPlugin(store, A, "dws");
    const claim = store.claimProvider(A, "dws", "auth", NOW);
    const candidate = store.beginCandidate(claim, "accessor", NOW);
    const caps = [...capabilities]; Object.defineProperty(caps, "0", { enumerable: true, get: trap });
    safeError(() => store.activateCandidate(claim, "accessor", candidate.generation, identity, caps, NOW), 400);
    safeError(() => store.activateCandidate(claim, "accessor", candidate.generation, { ...identity, accessToken: "SECRET" } as typeof identity, capabilities, NOW), 400);
    expect(evaluated).toBe(false);
  });

  test("enabled decisions are inside immediate transactions and callback failures roll back", () => {
    const path = root(); let callback: () => boolean = () => true;
    const store = PersonalControlStore.open(path, { isUserEnabled: () => callback() }); stores.push(store);
    installAccountTestPlugin(store, A, "dws");
    const claim = store.claimProvider(A, "dws", "auth", NOW);
    const db = new Database(join(path, "control/personal-tools.sqlite")); db.exec("PRAGMA busy_timeout=0");
    try {
      callback = () => { expect(() => db.exec("BEGIN IMMEDIATE")).toThrow(); return false; };
      safeError(() => store.beginCandidate(claim, "attempt", NOW), 404);
      callback = () => { throw new Error("private credential value"); };
      safeError(() => store.beginCandidate(claim, "attempt", NOW), 503);
      callback = () => true;
      expect(store.beginCandidate(claim, "attempt", NOW).generation).toBe(1);
    } finally { db.close(); }
  });

  test("disabled callers cannot read or grant account or task authority", () => {
    const { store, disabled } = fixture(); const request = store.admitRequest(A, input(), NOW);
    installAccountTestPlugin(store, A, "dws");
    const claim = store.claimProvider(A, "dws", "auth", NOW);
    const candidate = store.beginCandidate(claim, "candidate", NOW); disabled.add(A);
    for (const fn of [() => store.accounts(A), () => store.readRequest(A, request.requestId), () => store.listRequests(A, 10),
      () => store.authoritativeRequest(A, request.requestId), () => store.currentBinding(A, "dws", 1),
      () => store.beginCandidate(claim, "attempt", NOW),
      () => store.activateCandidate(claim, "candidate", candidate.generation, identity, capabilities, NOW),
      () => store.beginRevoke(A, "dws", NOW),
      () => store.admitRequest(A, input(), NOW), () => store.revokeRequest(A, request.requestId, NOW),
      () => store.reserveRuntimeStart(A, request.requestId, request.revision, NOW),
      () => store.bindRequestAccount(A, request.requestId, 1, "dws", 1),
      () => store.revalidateRequestAccount(A, request.requestId, 1, "dws", 1),
    ]) safeError(fn, 404);
    disabled.delete(A);
    expect(store.activateCandidate(claim, "candidate", candidate.generation, identity, capabilities, NOW).state).toBe("connected");
  });

  test("public task DTOs omit business text, runtime identifiers, arguments and storage paths", () => {
    const { store, path } = fixture();
    const request = store.admitRequest(A, input({ input: "SECRET_ARGUMENT /private/SECRET_HOME" }), NOW);
    const { assignment: runtime } = runtimeFixture(store, A, request.requestId, { runtimeRunId: "SECRET_RUNTIME", executionRunId: "SECRET_EXECUTION" });
    const serialized = JSON.stringify([store.accounts(A), store.readRequest(A, request.requestId), store.listRequests(A, 100)]);
    for (const hidden of ["SECRET_ARGUMENT", "SECRET_HOME", "SECRET_RUNTIME", "SECRET_EXECUTION", path, "accessToken", "refreshToken", "credentials", "runtimeAssignment", '"input":', '"arguments":']) expect(serialized).not.toContain(hidden);
    expect(store.authoritativeRequest(A, request.requestId)).toMatchObject({ input: "SECRET_ARGUMENT /private/SECRET_HOME", runtimeAssignment: runtime });
  });
  test("runtimeSlotPhase reports the slot and clearOpenApprovals drops only open approvals, owner-scoped", () => {
    const { store } = fixture();
    connect(store);
    const request = store.admitRequest(A, input(), NOW);
    expect(store.runtimeSlotPhase(A, request.requestId)).toBeNull();
    const runtime = runtimeFixture(store, A, request.requestId);
    expect(store.runtimeSlotPhase(A, request.requestId)).toBe("bound");
    const operation = store.registerOperation(A, request.requestId, runtime.assignment,
      { callId: "write-1", actionId: "dws.todo.self.create", arguments: { title: "Review" } }, NOW);
    store.createApproval(A, request.requestId, operation.operationId, runtime.assignment, NOW);
    expect(store.listApprovals(A, request.requestId, 10)).toHaveLength(1);
    safeError(() => store.clearOpenApprovals(B, request.requestId), 404);
    safeError(() => store.runtimeSlotPhase(B, request.requestId), 404);
    expect(store.listApprovals(A, request.requestId, 10)).toHaveLength(1);
    store.clearOpenApprovals(A, request.requestId);
    expect(store.listApprovals(A, request.requestId, 10)).toEqual([]);
    store.beginRuntimeRecovery(A, request.requestId, 1, store.readRequest(A, request.requestId).revision, NOW);
    expect(store.runtimeSlotPhase(A, request.requestId)).toBe("cleanup_pending");
    store.acknowledgeRuntimeClosed(runtime.claim);
    expect(store.runtimeSlotPhase(A, request.requestId)).toBe("closed");
  });
  test("a rehearsal row is never pinned to a real account, and a hand-pinned one stays inert in a real store", () => {
    const { store: real, path } = fixture();
    const account = connect(real); // a real connected DWS account in the same database
    const rehearsal = PersonalControlStore.open(path, { isUserEnabled: () => true, rehearsal: true }); stores.push(rehearsal);
    const request = rehearsal.admitRequest(A, input({ source: { provider: "web", connectionScope: "rehearsal:web:" + A, conversationId: A, messageId: randomUUID() },
      policy: { revision: 0, catalogRevision: 1, actionIds: ["dws.todo.self.create"] } }), NOW);
    const runtime = runtimeFixture(rehearsal, A, request.requestId);
    const operation = rehearsal.registerOperation(A, request.requestId, runtime.assignment,
      { callId: "write-1", actionId: "dws.todo.self.create", arguments: { title: "Review" } }, NOW);
    const revision = rehearsal.readRequest(A, request.requestId).revision;
    for (const store of [rehearsal, real]) {
      safeError(() => store.bindRequestAccount(A, request.requestId, revision, "dws", account.generation), 409);
      safeError(() => store.revalidateRequestAccount(A, request.requestId, revision, "dws", account.generation), 409);
    }
    const db = new Database(join(path, "control/personal-tools.sqlite"));
    try {
      expect(db.query("SELECT count(*) AS n FROM personal_request_accounts WHERE request_id=? AND generation IS NOT NULL").get(request.requestId)).toEqual({ n: 0 });
      expect(db.query("SELECT count(*) AS n FROM personal_operations WHERE request_id=? AND binding_generation IS NOT NULL").get(request.requestId)).toEqual({ n: 0 });
      // Hand-pin the row (and its operation) to the real account, bypassing the store.
      const identityJson = JSON.stringify(account.identity);
      db.query("UPDATE personal_request_accounts SET generation=?,identity_json=? WHERE request_id=?").run(account.generation, identityJson, request.requestId);
      db.query("UPDATE personal_operations SET binding_generation=?,identity_json=? WHERE request_id=?").run(account.generation, identityJson, request.requestId);
    } finally { db.close(); }
    // The real store treats the rehearsal-source row as inert even though its pins are now non-null.
    safeError(() => real.assertOperationActive(A, request.requestId, operation.operationId, runtime.assignment), 409);
  });
});

test('owner message claim binds authenticated owner and fences revocation before spawn', () => {
 const {store}=fixture(); const account=connect(store); const request=store.admitRequest(A,input(),NOW); const running=runtimeFixture(store,A,request.requestId);
 const scope={runtimeClaim:running.claim,connection:running.connection};
 const argv=['chat','+messages-send','--user',identity.subjectId,'--text','hello','--idempotency-key','owner-one','--format=json'];
 const claim=store.claimOwnerMessage(A,account.generation,scope,argv,()=>true);
 store.assertOwnerMessageLaunch(claim,A,account.generation,identity,argv);
 expect(()=>store.assertOwnerMessageLaunch(claim,A,account.generation,identity,[...argv,'--user','other'])).toThrow();
 const intent=store.armOwnerMessage(claim,account.generation);
 store.beginRevoke(A,'dws');
 expect(()=>store.startClaimedProcess(intent,()=>{throw Error('must never spawn');})).toThrow();
});
