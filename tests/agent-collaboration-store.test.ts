import {offlineMigrateControlForTest} from './helpers/offline-control-migration.ts';
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_CALL_LIMITS } from "../src/accounts/personal-tools/agent-call-protocol.ts";
import { PersonalCollaborationError } from "../src/accounts/personal-tools/collaboration-store.ts";
import { PersonalControlStore, SCHEMA_V10, SCHEMA_V11, SCHEMA_V12, SCHEMA_V13, SCHEMA_V14, SCHEMA_V15, SCHEMA_V9 } from "../src/accounts/personal-tools/control-store.ts";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const NOW = Date.parse("2026-10-08T00:00:00Z");
const roots: string[] = [];
const stores: PersonalControlStore[] = [];
afterEach(() => { for (const s of stores.splice(0)) { try { s.close(); } catch { /* closed */ } } for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

function root() { const path = realpathSync(mkdtempSync(join(tmpdir(), "agent-collab-store-"))); roots.push(path); return path; }
function fixture() {
  const path = root();
  const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  stores.push(control);
  const store = control.collaboration();
  const call = (extra: Record<string, unknown> = {}) => store.createCall({
    userId: A, parentRequestId: "req-1", parentToolCallId: "tc-1", callerOwnerAccountId: A, callerAgentId: "caller",
    target: { ownerAccountId: A, agentId: "child" }, chainId: "chain-1", depth: 1, path: [`${A}/caller`, `${A}/child`], deadlineAt: NOW + 60_000, now: NOW, ...extra,
  });
  return { control, store, path, call };
}
const code = (fn: () => unknown): string | null => { try { fn(); return null; } catch (e) { return e instanceof PersonalCollaborationError ? e.code : "other"; } };

describe("agent collaboration store", () => {
  test("unbounded call deadlines round trip through an existing database and stay absent in reads", () => {
    const { control, path, store, call } = fixture();
    const { record } = call({ deadlineAt: null });
    expect(record.deadlineAt).toBeNull();
    expect(store.listByParent(A, "req-1")[0]!.deadlineAt).toBeNull();
    control.close();
    const reopened = PersonalControlStore.open(path, { isUserEnabled: () => true });
    stores.push(reopened);
    expect(reopened.collaboration().get(A, record.callId)!.deadlineAt).toBeNull();
  });

  test("fresh database is v37", () => {
    const { control, path } = fixture();
    control.close();
    const raw = new Database(join(path, "control", "personal-tools.sqlite"));
    expect(raw.query("PRAGMA user_version").get()).toEqual({ user_version: 38 });
    raw.close();
  });

  test("createCall is idempotent on the parent tool call and rejects a different target", () => {
    const { store, call } = fixture();
    const first = call();
    expect(first.created).toBe(true);
    expect(first.record).toMatchObject({ state: "submitted", childKind: "personal", depth: 1, path: [`${A}/caller`, `${A}/child`], childRequestId: null });
    const again = call();
    expect(again.created).toBe(false);
    expect(again.record.callId).toBe(first.record.callId);
    expect(code(() => call({ target: { ownerAccountId: A, agentId: "other" } }))).toBe("conflict");
    expect(code(() => call({ depth: 17 }))).toBe("invalid_input");
    expect(store.get(B, first.record.callId)).toBeNull();
    expect(store.get(A, first.record.callId)?.callId).toBe(first.record.callId);
  });

  test("bindChild binds once and findByChild resolves it; bindRemote marks a2a", () => {
    const { store, call } = fixture();
    const { record } = call();
    expect(store.bindChild(record.callId, "child-req", NOW + 1).childRequestId).toBe("child-req");
    expect(code(() => store.bindChild(record.callId, "child-req-2", NOW + 2))).toBe("conflict");
    expect(store.findByChild("child-req")?.callId).toBe(record.callId);
    expect(code(() => store.bindChild(randomLike(), "x", NOW))).toBe("not_found");
    const remote = call({ parentToolCallId: "tc-2" }).record;
    expect(store.bindRemote(remote.callId, { taskId: "t", contextId: "c" }, NOW)).toMatchObject({ childKind: "a2a", remoteTaskId: "t", remoteContextId: "c" });
  });

  test("transition handles questions, bounds text and refuses to leave a terminal state", () => {
    const { store, call } = fixture();
    const { record } = call();
    expect(store.transition(record.callId, "running", { now: NOW + 1 }).state).toBe("running");
    const asked = store.transition(record.callId, "input_required", { question: "q".repeat(7_000), now: NOW + 2 });
    expect(asked.question?.length).toBe(6_000);
    const resumed = store.transition(record.callId, "running", { question: "ignored", now: NOW + 3 });
    expect(resumed.question).toBeNull();
    expect(store.transition(record.callId, "running", { question: "ignored", now: NOW + 3 }).question).toBeNull();
    const done = store.transition(record.callId, "completed", { resultText: "r".repeat(AGENT_CALL_LIMITS.resultMaxChars + 10), now: NOW + 4 });
    expect(done.resultText?.length).toBe(AGENT_CALL_LIMITS.resultMaxChars);
    expect(code(() => store.transition(record.callId, "running", { now: NOW + 5 }))).toBe("terminal");
    expect(code(() => store.transition(record.callId, "failed", { now: NOW + 5 }))).toBe("terminal");
    expect(code(() => store.transition(record.callId, "bogus" as never, { now: NOW }))).toBe("invalid_input");
    expect(store.get(A, record.callId)?.state).toBe("completed");
  });

  test("counts and active children", () => {
    const { store, call } = fixture();
    expect(store.chainSize("chain-1")).toBe(1);
    const one = call().record;
    call({ parentToolCallId: "tc-2" });
    call({ parentRequestId: "req-2", parentToolCallId: "tc-1" });
    expect(store.chainSize("chain-1")).toBe(4);
    expect(store.childCount("req-1")).toBe(2);
    store.transition(one.callId, "completed", { now: NOW + 1 });
    expect(store.activeChildren("req-1")).toHaveLength(1);
    expect(store.listByParent(A, "req-1")).toHaveLength(2);
    expect(store.listByParent(B, "req-1")).toHaveLength(0);
  });

  test("messages get consecutive sequence numbers and are user scoped", () => {
    const { store, call } = fixture();
    const { record } = call();
    const m = (text: string, extra: Record<string, unknown> = {}) => store.appendMessage({ callId: record.callId, userId: A, direction: "to_child", purpose: "request", text, now: NOW, ...extra });
    expect(m("one").seq).toBe(1);
    expect(m("two", { direction: "from_child", purpose: "question", protocolMessageId: "p1", replyToMessageId: "x" }).seq).toBe(2);
    expect(store.listMessages(A, record.callId, 10).map(x => x.text)).toEqual(["one", "two"]);
    expect(store.listMessages(B, record.callId, 10)).toEqual([]);
    expect(code(() => m("x", { userId: B }))).toBe("not_found");
    expect(code(() => m("x", { purpose: "nope" }))).toBe("invalid_input");
  });

  test("waiter lifecycle", () => {
    const { store, call } = fixture();
    const { record } = call();
    const w = (round: number, deadlineAt: number, parentRequestId = "req-1") => store.createWaiter({ callId: record.callId, parentRequestId, parentRunRound: round, toolCallId: "tc-1", deadlineAt, now: NOW });
    const w1 = w(0, NOW + 100), w2 = w(1, NOW + 5_000), w3 = w(2, NOW + 5_000, "req-9");
    expect(store.pendingWaiters(record.callId)).toHaveLength(3);
    expect(store.consumeWaiter(w1.waiterId, NOW + 1)).toBe(true);
    expect(store.consumeWaiter(w1.waiterId, NOW + 2)).toBe(false);
    expect(store.expireWaiters(NOW + 6_000)).toBe(2);
    expect(store.pendingWaiters(record.callId)).toHaveLength(0);
    const w4 = w(3, NOW + 9_000);
    expect(store.invalidateWaiters("req-1", NOW + 7)).toBe(1);
    expect(store.consumeWaiter(w4.waiterId, NOW + 8)).toBe(false);
    expect([w2, w3].length).toBe(2);
  });

  test("prune removes old finished chains only", () => {
    const { store, call } = fixture();
    const old = call().record;
    store.appendMessage({ callId: old.callId, userId: A, direction: "to_child", purpose: "request", text: "hi", now: NOW });
    store.createWaiter({ callId: old.callId, parentRequestId: "req-1", parentRunRound: 0, toolCallId: "tc-1", deadlineAt: NOW, now: NOW });
    store.transition(old.callId, "completed", { now: NOW });
    const live = call({ parentRequestId: "req-2", chainId: "chain-2" }).record;
    const finishedInLive = call({ parentRequestId: "req-3", chainId: "chain-2" }).record;
    store.transition(finishedInLive.callId, "failed", { now: NOW });
    const recent = call({ parentRequestId: "req-4", chainId: "chain-4" }).record;
    store.transition(recent.callId, "completed", { now: NOW + 900_000 });
    expect(store.prune(NOW + 1_000_000, 500_000)).toBe(1);
    expect(store.get(A, old.callId)).toBeNull();
    expect(store.listMessages(A, old.callId, 10)).toEqual([]);
    for (const kept of [live, finishedInLive, recent]) expect(store.get(A, kept.callId)).not.toBeNull();
  });

  test("a v9 database migrates to v15 keeping its data", () => {
    const path = root();
    mkdirSync(join(path, "control"), { mode: 0o700 });
    const raw = new Database(join(path, "control", "personal-tools.sqlite"));
    raw.exec(SCHEMA_V9); chmodSync(join(path, "control", "personal-tools.sqlite"), 0o600);
    raw.query(`INSERT INTO personal_requests(request_id,user_id,source_key,idempotency_key,admission_json,source_json,agent_json,input,input_digest,policy_json,catalog_revision,created_at)
      VALUES('req-old',?,'sk','ik','{}','{}','{}','hello','d','{}',1,?)`).run(A, NOW);
    expect(raw.query("PRAGMA user_version").get()).toEqual({ user_version: 9 });
    raw.close();
    offlineMigrateControlForTest(path);
    const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
    stores.push(control);
    control.close();
    const after = new Database(join(path, "control", "personal-tools.sqlite"));
    expect(after.query("PRAGMA user_version").get()).toEqual({ user_version: 38 });
    expect(after.query("SELECT name FROM sqlite_master WHERE name='a2a_inbound_tasks'").get()).toEqual({ name: "a2a_inbound_tasks" });
    const tables = after.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'agent_%' ORDER BY name").all().map(r => r.name);
    expect(tables).toEqual(["agent_artifact_grants", "agent_artifacts", "agent_calls", "agent_messages", "agent_waiters"]);
    expect(after.query("SELECT request_id FROM personal_requests").all()).toEqual([{ request_id: "req-old" }]);
    after.close();
  });

  test("a v10 database migrates to v15 keeping its collaboration data", () => {
    const path = root();
    mkdirSync(join(path, "control"), { mode: 0o700 });
    const raw = new Database(join(path, "control", "personal-tools.sqlite"));
    raw.exec(SCHEMA_V10); chmodSync(join(path, "control", "personal-tools.sqlite"), 0o600);
    expect(raw.query("PRAGMA user_version").get()).toEqual({ user_version: 10 });
    raw.close();
    offlineMigrateControlForTest(path);
    const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
    stores.push(control);
    expect(control.a2aInbound().get("none")).toBeNull();
    control.close();
    const after = new Database(join(path, "control", "personal-tools.sqlite"));
    expect(after.query("PRAGMA user_version").get()).toEqual({ user_version: 38 });
    after.close();
  });

  test("a v12 database migrates to v13 adding links, projected revisions and external refs", () => {
    const path = root();
    mkdirSync(join(path, "control"), { mode: 0o700 });
    const raw = new Database(join(path, "control", "personal-tools.sqlite"));
    raw.exec(SCHEMA_V12); chmodSync(join(path, "control", "personal-tools.sqlite"), 0o600);
    expect(raw.query("PRAGMA user_version").get()).toEqual({ user_version: 12 });
    raw.close();
    offlineMigrateControlForTest(path);
    const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
    stores.push(control);
    control.close();
    const after = new Database(join(path, "control", "personal-tools.sqlite"));
    expect(after.query("PRAGMA user_version").get()).toEqual({ user_version: 38 });
    expect(after.query("SELECT name FROM sqlite_master WHERE name='a2a_artifact_links'").get()).toEqual({ name: "a2a_artifact_links" });
    expect(after.query("SELECT name FROM pragma_table_info('a2a_inbound_tasks') WHERE name='projected_revisions_json'").get()).toEqual({ name: "projected_revisions_json" });
    expect(after.query("SELECT name FROM pragma_table_info('agent_calls') WHERE name='external_refs_json'").get()).toEqual({ name: "external_refs_json" });
    after.close();
  });

  test("a v13 database migrates to v15 adding the remote target and reconcile columns, keeping its calls", () => {
    const path = root();
    mkdirSync(join(path, "control"), { mode: 0o700 });
    const raw = new Database(join(path, "control", "personal-tools.sqlite"));
    raw.exec(SCHEMA_V13); chmodSync(join(path, "control", "personal-tools.sqlite"), 0o600);
    raw.query(`INSERT INTO agent_calls(call_id,chain_id,user_id,parent_request_id,parent_tool_call_id,child_kind,remote_task_id,remote_context_id,caller_owner_account_id,caller_agent_id,
      target_owner_account_id,target_agent_id,depth,path_json,state,deadline_at,created_at,updated_at) VALUES('c1','ch',?,'req','tc','a2a','task','ctx',?,'x',?,'y',1,'[]','running',?,?,?)`).run(A, A, A, NOW + 1, NOW, NOW);
    expect(raw.query("PRAGMA user_version").get()).toEqual({ user_version: 13 });
    raw.close();
    offlineMigrateControlForTest(path);
    const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
    stores.push(control);
    expect(control.collaboration().get(A, "c1")).toMatchObject({ remoteTaskId: "task", remoteCardUrl: null, remoteAuth: null, remoteReconciledAt: null, remoteReconcileReason: null });
    expect(control.collaboration().listOpenRemote().map(r => r.callId)).toEqual(["c1"]);
    control.close();
    const after = new Database(join(path, "control", "personal-tools.sqlite"));
    expect(after.query("PRAGMA user_version").get()).toEqual({ user_version: 38 });
    expect(after.query("SELECT name FROM pragma_table_info('agent_calls') WHERE name IN ('remote_card_url','remote_auth','remote_reconciled_at','remote_reconcile_reason') ORDER BY name").all().length).toBe(4);
    after.close();
  });

  test("a v14 database migrates to v15 adding message parts; old rows read back as their text", () => {
    const path = root();
    mkdirSync(join(path, "control"), { mode: 0o700 });
    const raw = new Database(join(path, "control", "personal-tools.sqlite"));
    raw.exec(SCHEMA_V14); chmodSync(join(path, "control", "personal-tools.sqlite"), 0o600);
    raw.query(`INSERT INTO agent_calls(call_id,chain_id,user_id,parent_request_id,parent_tool_call_id,child_kind,caller_owner_account_id,caller_agent_id,
      target_owner_account_id,target_agent_id,depth,path_json,state,deadline_at,created_at,updated_at) VALUES('c1','ch',?,'req','tc','personal',?,'x',?,'y',1,'[]','running',?,?,?)`).run(A, A, A, NOW + 1, NOW, NOW);
    raw.query(`INSERT INTO agent_messages(message_id,call_id,user_id,direction,purpose,text,seq,created_at) VALUES('m1','c1',?,'to_child','request','legacy text',1,?)`).run(A, NOW);
    expect(raw.query("PRAGMA user_version").get()).toEqual({ user_version: 14 });
    raw.close();
    offlineMigrateControlForTest(path);
    const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
    stores.push(control);
    expect(control.collaboration().listMessages(A, "c1", 10)).toMatchObject([{ text: "legacy text", parts: [{ kind: "text", text: "legacy text" }] }]);
    control.close();
    const after = new Database(join(path, "control", "personal-tools.sqlite"));
    expect(after.query("PRAGMA user_version").get()).toEqual({ user_version: 38 });
    expect(after.query("SELECT parts_json FROM agent_messages").get()).toEqual({ parts_json: "[]" });
    expect(() => after.query("UPDATE agent_messages SET parts_json='{'").run()).toThrow();
    after.close();
  });

  test("message parts round trip, default to the text, and are validated", () => {
    const { store, call } = fixture();
    const { record } = call();
    const plain = store.appendMessage({ callId: record.callId, userId: A, direction: "to_child", purpose: "request", text: "hello", now: NOW });
    expect(plain.parts).toEqual([{ kind: "text", text: "hello" }]);
    const rev = "33333333-3333-4333-8333-333333333333";
    const parts = [{ kind: "text" as const, text: "go" }, { kind: "data" as const, data: { n: 1, nested: { a: [1, 2] } } },
      { kind: "artifact_ref" as const, revision_id: rev, artifact_id: rev, name: "report.md", artifact_kind: "text" as const }];
    const rich = store.appendMessage({ callId: record.callId, userId: A, direction: "from_child", purpose: "result", text: "rendered", parts, now: NOW + 1 });
    expect(rich.parts).toEqual(parts);
    expect(store.listMessages(A, record.callId, 10).map(m => m.parts)).toEqual([plain.parts, parts]);
    for (const bad of [[], [{ kind: "nope" }], [{ kind: "data", data: [1] }], [{ kind: "artifact_ref" }], [{ kind: "artifact_ref", revision_id: rev, artifact_kind: "dir" }]]) {
      expect(code(() => store.appendMessage({ callId: record.callId, userId: A, direction: "to_child", purpose: "reply", text: "x", parts: bad as never, now: NOW }))).toBe("invalid_input");
    }
  });

  test("recordRemoteTarget persists the card url and auth once; markRemoteReconciled leaves the state alone", () => {
    const { store, call } = fixture();
    const local = call().record;
    expect(code(() => store.recordRemoteTarget(local.callId, { cardUrl: "https://x.example/card", auth: "none" }, NOW))).toBe("conflict");
    const remote = call({ parentToolCallId: "tc-2", childKind: "a2a" }).record;
    expect(code(() => store.recordRemoteTarget(remote.callId, { cardUrl: "", auth: "none" }, NOW))).toBe("invalid_input");
    expect(code(() => store.recordRemoteTarget(remote.callId, { cardUrl: "https://x.example/card", auth: "basic" as never }, NOW))).toBe("invalid_input");
    expect(store.recordRemoteTarget(remote.callId, { cardUrl: "https://x.example/card", auth: "bearer" }, NOW)).toMatchObject({ remoteCardUrl: "https://x.example/card", remoteAuth: "bearer" });
    expect(code(() => store.recordRemoteTarget(remote.callId, { cardUrl: "https://y.example/card", auth: "none" }, NOW))).toBe("conflict");
    expect(store.listOpenRemote()).toEqual([]); // no remote task id yet
    store.bindRemote(remote.callId, { taskId: "t", contextId: "c" }, NOW);
    store.transition(remote.callId, "running", { now: NOW });
    store.markRemoteReconciled(remote.callId, "reconcile_failed", NOW + 5);
    expect(store.getById(remote.callId)).toMatchObject({ state: "running", remoteReconciledAt: NOW + 5, remoteReconcileReason: "reconcile_failed", remoteCardUrl: "https://x.example/card" });
    store.markRemoteReconciled(remote.callId, null, NOW + 9);
    expect(store.getById(remote.callId)).toMatchObject({ remoteReconciledAt: NOW + 9, remoteReconcileReason: null });
    expect(store.listOpenRemote().map(r => r.callId)).toEqual([remote.callId]);
    store.transition(remote.callId, "unknown", { now: NOW, reason: "submission_unknown" });
    expect(store.listOpenRemote()).toEqual([]);
    expect(store.getById("nope")).toBeNull();
  });

  test("a v11 database migrates to v15 adding artifact description and grants", () => {
    const path = root();
    mkdirSync(join(path, "control"), { mode: 0o700 });
    const raw = new Database(join(path, "control", "personal-tools.sqlite"));
    raw.exec(SCHEMA_V11); chmodSync(join(path, "control", "personal-tools.sqlite"), 0o600);
    raw.query(`INSERT INTO agent_artifacts(artifact_id,revision_id,user_id,producer_request_id,kind,name,media_type,size_bytes,sha256,storage_ref,state,created_at)
      VALUES('a','r',?,'req','text','n','text/plain',1,'h','r','available',?)`).run(A, NOW);
    expect(raw.query("PRAGMA user_version").get()).toEqual({ user_version: 11 });
    raw.close();
    offlineMigrateControlForTest(path);
    const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
    stores.push(control);
    control.close();
    const after = new Database(join(path, "control", "personal-tools.sqlite"));
    expect(after.query("PRAGMA user_version").get()).toEqual({ user_version: 38 });
    expect(after.query("SELECT description FROM agent_artifacts").get()).toEqual({ description: "" });
    expect(after.query("SELECT name FROM sqlite_master WHERE name='agent_artifact_grants'").get()).toEqual({ name: "agent_artifact_grants" });
    after.close();
  });
  test("a v15 database migrates to v16: grants keep their rows and accept source handoff", () => {
    const path = root();
    mkdirSync(join(path, "control"), { mode: 0o700 });
    const raw = new Database(join(path, "control", "personal-tools.sqlite"));
    raw.exec(SCHEMA_V15); chmodSync(join(path, "control", "personal-tools.sqlite"), 0o600);
    raw.query(`INSERT INTO agent_artifacts(artifact_id,revision_id,user_id,producer_request_id,kind,name,media_type,size_bytes,sha256,storage_ref,state,created_at)
      VALUES('a1','r1',?,'p1','text','n','text/plain',1,?,'r1','available',?)`).run(A, "0".repeat(64), NOW);
    raw.query("INSERT INTO agent_artifact_grants(revision_id,grantee_request_id,permission,source,call_id,granted_at) VALUES('r1','p1','read','producer',NULL,?)").run(NOW);
    expect(() => raw.query("INSERT INTO agent_artifact_grants(revision_id,grantee_request_id,permission,source,granted_at) VALUES('r1','p2','read','handoff',?)").run(NOW)).toThrow();
    expect(raw.query("PRAGMA user_version").get()).toEqual({ user_version: 15 });
    raw.close();
    offlineMigrateControlForTest(path);
    const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
    stores.push(control);
    control.close();
    const after = new Database(join(path, "control", "personal-tools.sqlite"));
    expect(after.query("PRAGMA user_version").get()).toEqual({ user_version: 38 });
    expect(after.query("SELECT revision_id,grantee_request_id,source FROM agent_artifact_grants").all()).toEqual([{ revision_id: "r1", grantee_request_id: "p1", source: "producer" }]);
    after.query("INSERT INTO agent_artifact_grants(revision_id,grantee_request_id,permission,source,call_id,granted_at) VALUES('r1','p2','read','handoff','c',?)").run(NOW);
    expect(() => after.query("INSERT INTO agent_artifact_grants(revision_id,grantee_request_id,permission,source,granted_at) VALUES('r1','p3','read','bogus',?)").run(NOW)).toThrow();
    expect(after.query("SELECT name FROM sqlite_master WHERE name='agent_artifact_grants_grantee'").get()).toEqual({ name: "agent_artifact_grants_grantee" });
    after.close();
  });
});

function randomLike(): string { return "00000000-0000-4000-8000-000000000000"; }

test("unlimited call deadline survives persistence without becoming an expired deadline", () => {
  const f = fixture();
  const {record} = f.call({deadlineAt: null});
  expect(record.deadlineAt).toBeNull();
  f.control.close();
  const reopened = PersonalControlStore.open(f.path, {isUserEnabled: () => true});
  stores.push(reopened);
  expect(reopened.collaboration().get(A, record.callId)!.deadlineAt).toBeNull();
});
