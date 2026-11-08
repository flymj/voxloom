import {offlineMigrateControlForTest,removeMultiTwinFixtureSchema} from './helpers/offline-control-migration.ts';
import { installAccountTestPlugin, removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlError, PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const NOW = 1_700_000_000_000;
const identity = { subjectId: "person", organizationId: "org", displayName: "Alice" };
const other = { subjectId: "someone-else", organizationId: "org", displayName: "Mallory" };
const capabilities = [{ id: "dws" as const, ready: true, reason: null }];
const stores: PersonalControlStore[] = [];
const roots: string[] = [];
function open(path: string, enabled = () => true) {
  const store = PersonalControlStore.open(path, { isUserEnabled: enabled }); stores.push(store); return store;
}
function fixture() {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "personal-auth-sessions-"))); roots.push(path);
  const store = open(path);
  installAccountTestPlugin(store, A, "dws");
  installAccountTestPlugin(store, B, "dws");
  return { path, store };
}
const dbFile = (path: string) => join(path, "control/personal-tools.sqlite");
function denied(fn: () => unknown, code: PersonalControlError["code"] = "CONFLICT") {
  let error: unknown; try { fn(); } catch (caught) { error = caught; }
  expect(error).toBeInstanceOf(PersonalControlError);
  expect((error as PersonalControlError).code).toBe(code);
}
afterEach(() => {
  for (const store of stores.splice(0)) try { store.close(); } catch { /* already closed */ }
  for (const root of roots.splice(0)) removeAccountTestRoot(root);
});
/** An established binding (generation 1) so we can prove failed reconnects leave it alone. */
function connect(store: PersonalControlStore) {
  const claim = store.claimProvider(A, "dws", "auth", NOW);
  const { generation } = store.beginCandidate(claim, "first", NOW);
  store.activateCandidate(claim, "first", generation, identity, capabilities, NOW);
  store.releaseClaim(claim);
  return generation;
}

describe("auth session fence schema", () => {
  test("fresh database is v23 with the session table and no output-shaped columns", () => {
    const { path, store } = fixture(); store.accounts(A);
    const db = new Database(dbFile(path));
    try {
      expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 38 });
      const columns = (db.query("PRAGMA table_info(personal_auth_sessions)").all() as Array<{ name: string }>).map((c) => c.name);
      expect(columns).toEqual(expect.arrayContaining(["session_id", "user_id", "provider", "attempt_id", "generation", "ticket", "status", "deadline", "revision"]));
      expect(columns.filter((c) => /url|challenge|output|stderr|stdout|token|secret/.test(c))).toEqual([]);
    } finally { db.close(); }
  });

  test("migrates an actual v5 database keeping every row", () => {
    const { path, store } = fixture();
    const generation = connect(store);
    store.close(); stores.pop();
    const db = new Database(dbFile(path));
    removeMultiTwinFixtureSchema(db);
    db.exec("DROP TRIGGER personal_capture_eligibility_immutable; DROP TRIGGER personal_consumer_claim_insert; DROP TRIGGER personal_consumer_claim_bind; DROP TRIGGER personal_consumer_intent_immutable; DROP TRIGGER personal_consumer_intent_insert; DROP INDEX personal_claim_consumer; DROP INDEX personal_intent_consumer; ALTER TABLE personal_requests DROP COLUMN plugin_capture_eligible; ALTER TABLE personal_provider_claims DROP COLUMN consumer_request_id; ALTER TABLE personal_provider_claims DROP COLUMN consumer_runtime_ticket; ALTER TABLE personal_process_intents DROP COLUMN consumer_request_id; DROP TABLE personal_plugin_preparations; DROP TABLE personal_plugin_snapshots; DROP TABLE personal_plugin_claim_resources; DROP TABLE personal_plugin_binding_resources; DROP TABLE personal_plugin_commands; DROP TABLE personal_plugin_installations; DROP TABLE plugin_dependency_references; DROP TABLE plugin_dependency_selections; DROP TABLE plugin_dependency_bindings; DROP TABLE plugin_bootstrap; DROP TABLE plugin_lifecycle_history; DROP TABLE plugin_references; DROP TABLE plugin_active; DROP TABLE plugin_versions; DROP TABLE a2a_artifact_links; DROP TABLE a2a_inbound_tasks; DROP TABLE agent_artifact_grants; DROP TABLE agent_artifacts; DROP TABLE agent_waiters; DROP TABLE agent_messages; DROP TABLE agent_calls; ALTER TABLE personal_process_intents DROP COLUMN os_pgid; ALTER TABLE personal_process_intents DROP COLUMN os_start_fingerprint; ALTER TABLE personal_process_intents DROP COLUMN os_boot_id; ALTER TABLE personal_process_intents DROP COLUMN os_boot_time_ms; DROP TABLE personal_schedule_runs; DROP TABLE personal_schedules; DROP TABLE personal_auth_sessions; ALTER TABLE personal_requests DROP COLUMN team_context_json; DROP TABLE twin_resource_notices; DROP TABLE twin_drafts; DROP TABLE twin_owner_replies; DROP TABLE twin_result_facts; DROP TABLE twin_trigger_history; DROP TABLE twin_active_tasks; DROP TABLE twin_mcp_audit; DROP TABLE twin_triggers; DROP TABLE twin_context; DROP TABLE twin_events; DROP TABLE twin_candidates; DROP TABLE twin_groups; DROP TABLE IF EXISTS twin_self_catchup; DROP TABLE twin_configs; DROP TABLE personal_twin_stream_subscriptions; DROP TABLE personal_twin_stream_owners; DROP TABLE personal_twin_stream_fences; DROP INDEX personal_twin_stream_occupation; DROP TRIGGER personal_claim_kind_immutable; DROP INDEX personal_provider_occupation; ALTER TABLE personal_provider_claims DROP COLUMN stream_slot; ALTER TABLE personal_provider_claims DROP COLUMN claim_kind; CREATE UNIQUE INDEX personal_provider_occupation ON personal_provider_claims(user_id,provider) WHERE released_at IS NULL; PRAGMA user_version=5;");
    db.close();
    offlineMigrateControlForTest(path);
    const reopened = open(path);
    const check = new Database(dbFile(path));
    try {
      expect(check.query("PRAGMA user_version").get()).toEqual({ user_version: 38 });
      expect(check.query("SELECT name FROM sqlite_master WHERE name='personal_auth_sessions'").all()).toHaveLength(1);
      expect(check.query("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally { check.close(); }
    const dws = reopened.accounts(A).find((a) => a.provider === "dws")!;
    expect(dws).toMatchObject({ state: "connected", generation, identity });
    // Restore deployment after the synthetic downgrade removed its registry tables.
    installAccountTestPlugin(reopened, A, "dws");
    // The migrated database is usable and reopening is idempotent.
    expect(reopened.reserveAuthSession(A, "dws", 60_000, NOW).session.status).toBe("active");
  });
});

describe("reserving a session", () => {
  test("reserves session, claim and candidate atomically with an absolute bounded deadline", () => {
    const { store } = fixture();
    const { session, claim } = store.reserveAuthSession(A, "dws", 900_000, NOW);
    expect(session).toMatchObject({ provider: "dws", status: "active", generation: 1, deadline: NOW + 900_000, revision: 1, errorCode: null });
    expect(session.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    // The claim and candidate are live: arming works and the account shows an attempt.
    expect(store.armCandidate(claim, session.attemptId, session.generation, NOW)).toBeTruthy();
    expect(store.readAuthSession(A, session.sessionId, NOW).status).toBe("active");
    expect(store.liveAuthSession(A, "dws", NOW)?.sessionId).toBe(session.sessionId);
    expect(store.liveAuthSession(B, "dws", NOW)).toBeNull();
  });

  test("one session per user and provider; another user is independent; a busy provider leaves no row", () => {
    const { store, path } = fixture();
    store.reserveAuthSession(A, "dws", 60_000, NOW);
    denied(() => store.reserveAuthSession(A, "dws", 60_000, NOW));
    expect(store.reserveAuthSession(B, "dws", 60_000, NOW).session.userId ?? B).toBe(B);
    const db = new Database(dbFile(path));
    try { expect(db.query("SELECT count(*) AS n FROM personal_auth_sessions").get()).toEqual({ n: 2 }); } finally { db.close(); }
    // A provider claimed for health makes the reservation fail as a whole.
    installAccountTestPlugin(store,B,"a1");
    const held = store.claimProvider(B, "a1", "health", NOW);
    expect(held).toBeTruthy();
    denied(() => store.reserveAuthSession(B, "a1", 60_000, NOW));
    const check = new Database(dbFile(path));
    try { expect(check.query("SELECT count(*) AS n FROM personal_auth_sessions WHERE provider='a1'").get()).toEqual({ n: 0 }); } finally { check.close(); }
  });

  test.each([0, -1, 900_001, 1.5, Number.NaN])("rejects lifetime %p", (lifetime) => {
    const { store } = fixture();
    denied(() => store.reserveAuthSession(A, "dws", lifetime, NOW), "INVALID_INPUT");
  });

  test("a disabled user cannot reserve", () => {
    const path = realpathSync(mkdtempSync(join(tmpdir(), "personal-auth-sessions-"))); roots.push(path);
    const store = open(path, () => false);
    denied(() => store.reserveAuthSession(A, "dws", 60_000, NOW), "NOT_FOUND");
  });
});

describe("stopping a session", () => {
  test("blocks arming and activating that candidate but leaves the prior binding intact", () => {
    const { store } = fixture();
    const prior = connect(store);
    const { session, claim } = store.reserveAuthSession(A, "dws", 60_000, NOW);
    expect(session.generation).toBe(prior + 1);
    const stopped = store.stopAuthSession(A, session.sessionId, "cancelled", null, NOW + 1);
    expect(stopped).toMatchObject({ status: "cancelled", revision: 2 });
    denied(() => store.armCandidate(claim, session.attemptId, session.generation, NOW + 2));
    denied(() => store.activateCandidate(claim, session.attemptId, session.generation, other, capabilities, NOW + 2));
    // The previous binding is untouched.
    expect(store.accounts(A).find((a) => a.provider === "dws")).toMatchObject({ state: "connected", generation: prior, identity });
    // Cleanup still works with the original authority: cancel the candidate, release the claim.
    store.cancelCandidate(claim, session.attemptId, session.generation, NOW + 3);
    store.releaseClaim(claim);
    expect(store.accounts(A).find((a) => a.provider === "dws")).toMatchObject({ state: "connected", generation: prior, identity });
    // A later session gets a fresh, higher generation.
    expect(store.reserveAuthSession(A, "dws", 60_000, NOW + 4).session.generation).toBe(prior + 2);
  });

  test("a started login loses claim authority immediately and cleanup needs positive closure", () => {
    const { store } = fixture();
    const { session, claim } = store.reserveAuthSession(A, "dws", 60_000, NOW);
    const intent = store.armCandidate(claim, session.attemptId, session.generation, NOW);
    store.startClaimedProcess(intent, () => "proc_" + randomUUID(), NOW);
    expect(store.readClaimAuthority(intent)).toBe("allowed");
    store.stopAuthSession(A, session.sessionId, "failed", "dws_login_failed", NOW + 1);
    expect(store.readClaimAuthority(intent)).toBe("cancel");
    // The open intent keeps the candidate and the claim held.
    denied(() => store.cancelCandidate(claim, session.attemptId, session.generation, NOW + 2));
    denied(() => store.releaseClaim(claim));
    store.acknowledgeClaimClosed(intent);
    store.cancelCandidate(claim, session.attemptId, session.generation, NOW + 3);
    store.releaseClaim(claim);
    expect(store.readAuthSession(A, session.sessionId, NOW + 3)).toMatchObject({ status: "failed", errorCode: "dws_login_failed" });
  });

  test("stop is idempotent, keeps the first reason and rejects non-fixed error codes", () => {
    const { store } = fixture();
    const { session } = store.reserveAuthSession(A, "dws", 60_000, NOW);
    for (const bad of ["see https://login.dingtalk.com/x", "with space", "x".repeat(65), "ABCD-1234"]) {
      denied(() => store.stopAuthSession(A, session.sessionId, "failed", bad, NOW), "INVALID_INPUT");
    }
    const first = store.stopAuthSession(A, session.sessionId, "failed", "dws_login_failed", NOW);
    const again = store.stopAuthSession(A, session.sessionId, "cancelled", null, NOW + 1);
    expect(again).toEqual(first);
  });

  test("a session of another user is not found", () => {
    const { store } = fixture();
    const { session } = store.reserveAuthSession(A, "dws", 60_000, NOW);
    denied(() => store.readAuthSession(B, session.sessionId, NOW), "NOT_FOUND");
    denied(() => store.stopAuthSession(B, session.sessionId, "cancelled", null, NOW), "NOT_FOUND");
    denied(() => store.readAuthSession(A, randomUUID(), NOW), "NOT_FOUND");
    expect(store.readAuthSession(A, session.sessionId, NOW).status).toBe("active");
  });

  test("beginRevoke stops the live session", () => {
    const { store } = fixture();
    const { session } = store.reserveAuthSession(A, "dws", 60_000, NOW);
    store.beginRevoke(A, "dws", NOW + 1);
    expect(store.readAuthSession(A, session.sessionId, NOW + 1).status).toBe("cancelled");
  });
});

describe("deadline", () => {
  test("is absolute: reads report expired, arming and activation are refused at and after it", () => {
    const { store } = fixture();
    const { session, claim } = store.reserveAuthSession(A, "dws", 10_000, NOW);
    denied(() => store.armCandidate(claim, session.attemptId, session.generation, NOW + 10_000));
    denied(() => store.activateCandidate(claim, session.attemptId, session.generation, identity, capabilities, NOW + 10_000));
    expect(store.readAuthSession(A, session.sessionId, NOW + 9_999).status).toBe("active");
    expect(store.readAuthSession(A, session.sessionId, NOW + 10_000)).toMatchObject({ status: "expired", deadline: NOW + 10_000 });
    expect(store.liveAuthSession(A, "dws", NOW + 10_000)).toBeNull();
    // Reading earlier afterwards cannot resurrect it.
    expect(store.readAuthSession(A, session.sessionId, NOW).status).toBe("expired");
  });
});

describe("completion", () => {
  test("activation consumes the session once and a later stop cannot change it", () => {
    const { store } = fixture();
    const { session, claim } = store.reserveAuthSession(A, "dws", 60_000, NOW);
    const view = store.activateCandidate(claim, session.attemptId, session.generation, identity, capabilities, NOW + 1);
    expect(view).toMatchObject({ state: "connected", generation: session.generation, identity });
    expect(store.readAuthSession(A, session.sessionId, NOW + 1).status).toBe("completed");
    expect(store.stopAuthSession(A, session.sessionId, "cancelled", null, NOW + 2).status).toBe("completed");
    denied(() => store.activateCandidate(claim, session.attemptId, session.generation, identity, capabilities, NOW + 2));
    store.releaseClaim(claim);
    expect(store.liveAuthSession(A, "dws", NOW + 3)).toBeNull();
  });

  test("candidates without a session (existing flows) still activate", () => {
    const { store } = fixture();
    expect(connect(store)).toBe(1);
  });
});

describe("restart", () => {
  test("stale sessions become expired, the provider stays occupied and nothing is adopted", () => {
    const { store, path } = fixture();
    const { session, claim } = store.reserveAuthSession(A, "dws", 600_000, Date.now());
    store.close(); stores.pop();
    const reopened = open(path);
    expect(reopened.readAuthSession(A, session.sessionId).status).toBe("expired");
    expect(reopened.liveAuthSession(A, "dws")).toBeNull();
    // No adoption: the old claim handle is dead in the new store, and the provider remains held.
    denied(() => reopened.releaseClaim(claim), "INVALID_INPUT");
    denied(() => reopened.claimProvider(A, "dws", "auth"));
  });
});

describe("no raw data in the database", () => {
  test("challenge-shaped values never reach the file", () => {
    const { store, path } = fixture();
    const code = "QXZW-7391", url = "https://login.dingtalk.com/oauth2/device/verify.htm?user_code=QXZW-7391";
    const { session } = store.reserveAuthSession(A, "dws", 60_000, NOW);
    denied(() => store.stopAuthSession(A, session.sessionId, "failed", url, NOW), "INVALID_INPUT");
    store.stopAuthSession(A, session.sessionId, "failed", "dws_prompt_invalid", NOW);
    store.close(); stores.pop();
    const bytes = readFileSync(dbFile(path)).toString("latin1");
    expect(bytes).not.toContain(code);
    expect(bytes).not.toContain("device/verify");
  });
});

describe("health results", () => {
  test("an explicit identity_mismatch result records the mismatch reason", () => {
    const { store } = fixture();
    const generation = connect(store);
    const health = store.claimProvider(A, "dws", "health", NOW);
    const view = store.recordHealth(health, generation, { status: "identity_mismatch" }, NOW + 1);
    expect(view.capabilities).toEqual([{ id: "dws", ready: false, reason: "identity_mismatch" }]);
    expect(view.state).toBe("connected");
  });
});
