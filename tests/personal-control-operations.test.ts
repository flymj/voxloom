import { installAccountTestPlugin, removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlError, PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { listPersonalActions, preparePersonalAction } from "../src/accounts/personal-tools/actions.ts";
import type { PersonalAdmissionInput, PersonalOperationInput, PersonalProvider } from "../src/accounts/personal-tools/model.ts";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const NOW = 1_700_000_000_000;
const identity = { subjectId: "person", organizationId: "org", displayName: "Alice" };
const assignment = { runtimeRunId: "parent-runtime", executionRunId: "parent-execution", processGeneration: 1 };
const read: PersonalOperationInput = { callId: "read-1", actionId: "a1.workitem.get", arguments: { id: "WI-1" } };
const write: PersonalOperationInput = { callId: "write-1", actionId: "dws.todo.self.create", arguments: { title: "Review WI-1" } };
const roots: string[] = [];
const stores: PersonalControlStore[] = [];
function input(): PersonalAdmissionInput {
  return { source: { provider: "web", connectionScope: "web", conversationId: "conversation", messageId: randomUUID() },
    agent: { ownerAccountId: A, agentId: "agent", revision: 1 }, input: "Read WI-1, create a todo for me",
    policy: { revision: 1, catalogRevision: 1, actionIds: listPersonalActions().map((action) => action.actionId) }, idempotencyKey: randomUUID() };
}
function connect(store: PersonalControlStore, p: PersonalProvider, user = A, ready = true) {
  installAccountTestPlugin(store,user,p);
  const claim = store.claimProvider(user, p, "auth", NOW);
  const attempt = randomUUID(); const candidate = store.beginCandidate(claim, attempt, NOW);
  const account = store.activateCandidate(claim, attempt, candidate.generation, identity,
    (p === "a1" ? ["a1", "acode"] as const : ["dws"] as const).map((id) => ({ id, ready, reason: ready ? null : "unavailable" })), NOW);
  store.releaseClaim(claim);
  return account;
}
function runtimeFixture(store: PersonalControlStore, userId: string, requestId: string, ids = { runtimeRunId: assignment.runtimeRunId, executionRunId: assignment.executionRunId }) {
  const claim = store.reserveRuntimeStart(userId, requestId, store.readRequest(userId, requestId).revision, NOW);
  const connection = {};
  store.startReservedRuntime(claim, randomUUID, NOW); // STORE-only synthetic handle, not OS proof.
  const request = store.bindReservedRuntime(claim, connection, ids, NOW);
  return { request, assignment: store.assertRuntimeConnection(claim, connection).assignment };
}
function fixture(connected = true) {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "personal-operations-test-"))); roots.push(path);
  const disabled = new Set<string>();
  const store = PersonalControlStore.open(path, { isUserEnabled: (id) => !disabled.has(id) }); stores.push(store);
  if (connected) { connect(store, "a1"); connect(store, "dws"); }
  const value = input(); const admitted = store.admitRequest(A, value, NOW);
  const runtime = runtimeFixture(store, A, admitted.requestId);
  expect(runtime.assignment).toEqual(assignment);
  return { store, path, disabled, ...runtime, value };
}
function safeError(fn: () => unknown, status = 409) {
  let caught: unknown; try { fn(); } catch (error) { caught = error; }
  expect(caught).toBeInstanceOf(PersonalControlError);
  expect((caught as PersonalControlError).status).toBe(status);
  return (caught as PersonalControlError).message;
}
function inspector(path: string, fn: (db: Database) => void) {
  const db = new Database(join(path, "control/personal-tools.sqlite"));
  try { fn(db); } finally { db.close(); }
}
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const path of roots.splice(0)) removeAccountTestRoot(path);
});

describe("per-call operation admission", () => {
  test("two connected callers with equal generations cannot borrow each other's operation authority", () => {
    const { store, request } = fixture();
    connect(store, "dws", B);
    const second = store.admitRequest(B, input(), NOW);
    const { assignment: runtimeB } = runtimeFixture(store, B, second.requestId, { runtimeRunId: "runtime-b", executionRunId: "execution-b" });
    const a = store.registerOperation(A, request.requestId, assignment, write, NOW);
    const b = store.registerOperation(B, second.requestId, runtimeB, write, NOW);
    expect(a.bindingGeneration).toBe(b.bindingGeneration);
    const approvalA = store.createApproval(A, request.requestId, a.operationId, assignment, NOW);
    const approvalB = store.createApproval(B, second.requestId, b.operationId, runtimeB, NOW);
    store.approve(A, request.requestId, approvalA.approvalId, 1, NOW);
    store.approve(B, second.requestId, approvalB.approvalId, 1, NOW);
    safeError(() => store.releaseOperation(B, second.requestId, b.operationId, runtimeB, 1, approvalA.approvalId, NOW), 404);
    safeError(() => store.releaseOperation(B, request.requestId, a.operationId, assignment, 1, approvalA.approvalId, NOW), 404);
    store.beginRevoke(A, "dws", NOW);
    expect(store.releaseOperation(B, second.requestId, b.operationId, runtimeB, 1, approvalB.approvalId, NOW).releasedAt).toBe(NOW);
  });

  test("revoking a previously null provider blocks first pin and new calls, but Runtime can wait", () => {
    const { store, request, value } = fixture(false);
    const op = store.registerOperation(A, request.requestId, assignment, write, NOW);
    const unassigned = store.admitRequest(A, input(), NOW);
    const account = connect(store, "dws"); store.beginRevoke(A, "dws", NOW);
    safeError(() => store.bindRequestAccount(A, request.requestId, request.revision, "dws", account.generation));
    expect(runtimeFixture(store, A, unassigned.requestId, { runtimeRunId: "new-runtime", executionRunId: "new-execution" }).assignment.processGeneration).toBe(1);
    safeError(() => store.registerOperation(A, request.requestId, assignment, { ...write, callId: "new" }, NOW));
    expect(store.registerOperation(A, request.requestId, assignment, write, NOW)).toEqual(op);
    expect(store.admitRequest(A, value, NOW)).toEqual(request);
  });

  test.each(["epoch", "policy", "descriptor"])("task %s drift rejects operation authority", (field) => {
    const { store, request, path } = fixture();
    const op = store.registerOperation(A, request.requestId, assignment, read, NOW);
    inspector(path, (db) => {
      if (field === "epoch") db.query("UPDATE personal_requests SET catalog_revision=2 WHERE request_id=?").run(request.requestId);
      else if (field === "policy") db.query("UPDATE personal_requests SET policy_json=? WHERE request_id=?")
        .run(JSON.stringify({ ...request.policy, actionIds: ["dws.todo.self.create"] }), request.requestId);
      else db.query("UPDATE personal_request_actions SET descriptor_json=? WHERE request_id=? AND action_id=?")
        .run(JSON.stringify({ ...listPersonalActions()[0], approvalClass: "caller_exact", catalogRevision: 1 }), request.requestId, read.actionId);
    });
    safeError(() => store.registerOperation(A, request.requestId, assignment, { ...read, callId: "new" }, NOW));
    safeError(() => store.assertOperationActive(A, request.requestId, op.operationId, assignment));
    safeError(() => store.releaseOperation(A, request.requestId, op.operationId, assignment, 1, null, NOW));
    expect(store.readOperation(A, request.requestId, op.operationId)).toEqual(op);
  });

  test("one task and runtime admit a1 read then DWS write with independent one-shot releases", () => {
    const { store, request } = fixture();
    const r = store.registerOperation(A, request.requestId, assignment, read, NOW);
    const w = store.registerOperation(A, request.requestId, assignment, write, NOW);
    expect(r).toMatchObject({ requestId: request.requestId, actionId: read.actionId, provider: "a1", approvalClass: "admission", bindingGeneration: 1, revision: 1, releasedAt: null });
    expect(w).toMatchObject({ requestId: request.requestId, actionId: write.actionId, provider: "dws", approvalClass: "caller_exact", bindingGeneration: 1, revision: 1 });
    expect(w.operationId).not.toBe(r.operationId);
    expect(store.releaseOperation(A, request.requestId, r.operationId, assignment, r.revision, null, NOW)).toMatchObject({ releasedAt: NOW, revision: 2 });
    safeError(() => store.releaseOperation(A, request.requestId, w.operationId, assignment, w.revision, null, NOW));
    const approval = store.createApproval(A, request.requestId, w.operationId, assignment, NOW);
    expect(approval).toMatchObject({ operationId: w.operationId, operationRevision: w.revision, digest: w.digest, targetSummary: w.targetSummary, effectSummary: w.effectSummary });
    store.approve(A, request.requestId, approval.approvalId, approval.revision, NOW);
    const released = store.releaseOperation(A, request.requestId, w.operationId, assignment, w.revision, approval.approvalId, NOW);
    expect(released).toMatchObject({ releasedAt: NOW, revision: 2 });
    expect(store.assertOperationActive(A, request.requestId, w.operationId, assignment).releasedAt).toBe(NOW);
    safeError(() => store.releaseOperation(A, request.requestId, w.operationId, assignment, released.revision, approval.approvalId, NOW));
    safeError(() => store.releaseOperation(A, request.requestId, r.operationId, assignment, 2, null, NOW));
    safeError(() => store.createApproval(A, request.requestId, w.operationId, assignment, NOW + 600_001));
    expect(store.registerOperation(A, request.requestId, assignment, write, NOW)).toEqual(released);
  });

  test("countReleasedOperations counts only released operations of this owner's request", () => {
    const { store, request } = fixture();
    expect(store.countReleasedOperations(A, request.requestId)).toBe(0);
    const r = store.registerOperation(A, request.requestId, assignment, read, NOW);
    store.registerOperation(A, request.requestId, assignment, write, NOW);
    expect(store.countReleasedOperations(A, request.requestId)).toBe(0);
    store.releaseOperation(A, request.requestId, r.operationId, assignment, r.revision, null, NOW);
    expect(store.countReleasedOperations(A, request.requestId)).toBe(1);
    safeError(() => store.countReleasedOperations(B, request.requestId), 404);
  });

  test("canonical normalized replay, distinct call IDs, and call drift conflicts", () => {
    const { store, request } = fixture();
    const value: PersonalOperationInput = { callId: "search", actionId: "dws.doc.search", arguments: { query: "work" } };
    const first = store.registerOperation(A, request.requestId, assignment, value, NOW);
    expect(store.registerOperation(A, request.requestId, assignment, { ...value, arguments: { limit: 10, query: "work" } }, NOW + 1)).toEqual(first);
    expect(first.digest).toBe(preparePersonalAction(value.actionId, value.arguments).argumentsDigest);
    for (const drift of [{ ...value, arguments: { query: "changed" } }, { ...read, callId: value.callId }]) safeError(() => store.registerOperation(A, request.requestId, assignment, drift, NOW));
    expect(store.registerOperation(A, request.requestId, assignment, { ...value, callId: "second" }, NOW).operationId).not.toBe(first.operationId);
    expect(store.authoritativeOperation(A, request.requestId, first.operationId)).toMatchObject({ callId: "search", normalizedArguments: { limit: 10, query: "work" } });
  });

  test("all five reads use admission class and cannot mint caller approvals", () => {
    const { store, request } = fixture();
    const args = [{ id: "WI-1" }, { runId: "r1", repository: "group/project" }, { repository: "group/project" }, { query: "q" }, { node: "node1" }];
    listPersonalActions().filter((a) => a.effect === "read").forEach((action, index) => {
      const operation = store.registerOperation(A, request.requestId, assignment, { callId: `read-${index}`, actionId: action.actionId, arguments: args[index]! }, NOW);
      expect(operation.approvalClass).toBe("admission");
      safeError(() => store.createApproval(A, request.requestId, operation.operationId, assignment, NOW));
      safeError(() => store.releaseOperation(A, request.requestId, operation.operationId, assignment, 1, randomUUID(), NOW));
      expect(store.releaseOperation(A, request.requestId, operation.operationId, assignment, 1, null, NOW).releasedAt).toBe(NOW);
    });
  });

  test("rejectApproval is a durable pending-to-rejected CAS that can never be re-approved or replaced", () => {
    const { store, request, path } = fixture();
    const op = store.registerOperation(A, request.requestId, assignment, write, NOW);
    const approval = store.createApproval(A, request.requestId, op.operationId, assignment, NOW);
    safeError(() => store.rejectApproval(B, request.requestId, approval.approvalId, approval.revision, NOW), 404);
    safeError(() => store.rejectApproval(A, request.requestId, approval.approvalId, approval.revision + 1, NOW));
    safeError(() => store.rejectApproval(A, request.requestId, randomUUID(), approval.revision, NOW), 404);
    safeError(() => store.rejectApproval(A, request.requestId, approval.approvalId, approval.revision, NOW + 600_000));
    expect(store.approvalForOperation(A, request.requestId, op.operationId)).toMatchObject({ state: "pending", revision: 1 });
    store.rejectApproval(A, request.requestId, approval.approvalId, approval.revision, NOW);
    expect(store.approvalForOperation(A, request.requestId, op.operationId)).toMatchObject({ state: "rejected", revision: 2, approvalId: approval.approvalId });
    safeError(() => store.rejectApproval(A, request.requestId, approval.approvalId, 2, NOW));
    safeError(() => store.approve(A, request.requestId, approval.approvalId, 1, NOW));
    safeError(() => store.approve(A, request.requestId, approval.approvalId, 2, NOW));
    safeError(() => store.createApproval(A, request.requestId, op.operationId, assignment, NOW));
    safeError(() => store.createApproval(A, request.requestId, op.operationId, assignment, NOW + 700_000));
    safeError(() => store.releaseOperation(A, request.requestId, op.operationId, assignment, op.revision, approval.approvalId, NOW));
    safeError(() => store.releaseOperation(A, request.requestId, op.operationId, assignment, op.revision, null, NOW));
    // The rejected row is retained and visible to the owner as rejected.
    expect(store.listApprovals(A, request.requestId, 10)).toMatchObject([{ state: "rejected", approvalId: approval.approvalId }]);
    inspector(path, (db) => { expect(db.query("SELECT state FROM personal_approvals").all()).toEqual([{ state: "rejected" }]); });
    // Re-pinning/reconnecting the account never deletes the rejection or reopens the operation.
    const account = connect(store, "dws");
    store.revalidateRequestAccount(A, request.requestId, store.readRequest(A, request.requestId).revision, "dws", account.generation);
    expect(store.approvalForOperation(A, request.requestId, op.operationId)?.state).toBe("rejected");
    inspector(path, (db) => { expect(db.query("SELECT state FROM personal_approvals").all()).toEqual([{ state: "rejected" }]); });
  });

  test("approvalForOperation reports the approval state for the owner only", () => {
    const { store, request } = fixture();
    const op = store.registerOperation(A, request.requestId, assignment, write, NOW);
    expect(store.approvalForOperation(A, request.requestId, op.operationId)).toBeNull();
    const approval = store.createApproval(A, request.requestId, op.operationId, assignment, NOW);
    expect(store.approvalForOperation(A, request.requestId, op.operationId)).toEqual({
      approvalId: approval.approvalId, operationRevision: op.revision, revision: 1, state: "pending", expiresAt: approval.expiresAt });
    safeError(() => store.approvalForOperation(B, request.requestId, op.operationId), 404);
  });

  test("requires owner, captured exact assignment and frozen policy membership", () => {
    const { store, request } = fixture();
    safeError(() => store.registerOperation(B, request.requestId, assignment, read, NOW), 404);
    const op = store.registerOperation(A, request.requestId, assignment, read, NOW);
    for (const changed of [{ ...assignment, runtimeRunId: "other" }, { ...assignment, executionRunId: "other" }, { ...assignment, processGeneration: 2 }]) {
      safeError(() => store.registerOperation(A, request.requestId, changed, read, NOW));
      safeError(() => store.assertOperationActive(A, request.requestId, op.operationId, changed));
      safeError(() => store.createApproval(A, request.requestId, op.operationId, changed, NOW));
      safeError(() => store.releaseOperation(A, request.requestId, op.operationId, changed, 1, null, NOW));
    }
    const restricted = store.admitRequest(A, { ...input(), policy: { revision: 1, catalogRevision: 1, actionIds: ["a1.workitem.get"] } }, NOW);
    safeError(() => store.registerOperation(A, restricted.requestId, assignment, read, NOW));
    const { assignment: otherAssignment } = runtimeFixture(store, A, restricted.requestId, { runtimeRunId: "other", executionRunId: assignment.executionRunId });
    safeError(() => store.registerOperation(A, restricted.requestId, otherAssignment, write, NOW));
  });

  test("null provider operations wait until explicit pin CAS, updating only unreleased operations", () => {
    const { store, request } = fixture(false);
    const op = store.registerOperation(A, request.requestId, assignment, write, NOW);
    expect(op.bindingGeneration).toBeNull();
    safeError(() => store.assertOperationActive(A, request.requestId, op.operationId, assignment));
    safeError(() => store.createApproval(A, request.requestId, op.operationId, assignment, NOW));
    safeError(() => store.releaseOperation(A, request.requestId, op.operationId, assignment, op.revision, null, NOW));
    const account = connect(store, "dws");
    safeError(() => store.assertOperationActive(A, request.requestId, op.operationId, assignment));
    store.bindRequestAccount(A, request.requestId, request.revision, "dws", account.generation);
    const ready = store.assertOperationActive(A, request.requestId, op.operationId, assignment);
    expect(ready).toMatchObject({ bindingGeneration: account.generation, revision: op.revision + 1 });
    expect(store.registerOperation(A, request.requestId, assignment, write, NOW).revision).toBe(ready.revision);
  });

  test("same identity reconnect updates only unreleased provider ops, not consumed approvals or other providers", () => {
    const { store, request, path } = fixture();
    const r = store.registerOperation(A, request.requestId, assignment, read, NOW);
    const w = store.registerOperation(A, request.requestId, assignment, write, NOW);
    const pending = store.registerOperation(A, request.requestId, assignment, { ...write, callId: "pending" }, NOW);
    const old = store.createApproval(A, request.requestId, pending.operationId, assignment, NOW);
    const approved = store.createApproval(A, request.requestId, w.operationId, assignment, NOW);
    store.approve(A, request.requestId, approved.approvalId, approved.revision, NOW);
    store.releaseOperation(A, request.requestId, w.operationId, assignment, w.revision, approved.approvalId, NOW);
    let consumed: unknown;
    inspector(path, (db) => { consumed = db.query("SELECT * FROM personal_approvals WHERE approval_id=?").get(approved.approvalId); });
    const account = connect(store, "dws");
    safeError(() => store.registerOperation(A, request.requestId, assignment, { ...write, callId: "stale" }, NOW));
    safeError(() => store.revalidateRequestAccount(A, request.requestId, 0, "dws", account.generation));
    const updated = store.revalidateRequestAccount(A, request.requestId, request.revision, "dws", account.generation);
    expect(updated.accountPins.find((p) => p.provider === "a1")).toEqual(request.accountPins.find((p) => p.provider === "a1"));
    expect(store.authoritativeRequest(A, request.requestId).runtimeAssignment).toEqual(assignment);
    expect(store.readOperation(A, request.requestId, w.operationId)).toMatchObject({ bindingGeneration: 1, revision: 2, releasedAt: NOW });
    expect(store.readOperation(A, request.requestId, pending.operationId)).toMatchObject({ bindingGeneration: account.generation, revision: 2 });
    expect(store.readOperation(A, request.requestId, r.operationId)).toEqual(r);
    safeError(() => store.assertOperationActive(A, request.requestId, w.operationId, assignment));
    safeError(() => store.approve(A, request.requestId, old.approvalId, old.revision, NOW), 404);
    inspector(path, (db) => expect(db.query("SELECT * FROM personal_approvals WHERE approval_id=?").get(approved.approvalId)).toEqual(consumed));
  });

  test("a1 first pin or revalidation does not invalidate an approved DWS operation", () => {
    const { store, request } = fixture(false); const dws = connect(store, "dws");
    let current = store.bindRequestAccount(A, request.requestId, request.revision, "dws", dws.generation);
    const w = store.registerOperation(A, request.requestId, assignment, write, NOW);
    const approval = store.createApproval(A, request.requestId, w.operationId, assignment, NOW);
    store.approve(A, request.requestId, approval.approvalId, approval.revision, NOW);
    let a1 = connect(store, "a1"); current = store.bindRequestAccount(A, request.requestId, current.revision, "a1", a1.generation);
    a1 = connect(store, "a1"); store.revalidateRequestAccount(A, request.requestId, current.revision, "a1", a1.generation);
    expect(store.readOperation(A, request.requestId, w.operationId)).toEqual(w);
    expect(store.releaseOperation(A, request.requestId, w.operationId, assignment, w.revision, approval.approvalId, NOW).releasedAt).toBe(NOW);
  });

  test("read capability readiness and released metadata both require current principal", () => {
    const { store, request } = fixture();
    const op = store.registerOperation(A, request.requestId, assignment, read, NOW);
    store.releaseOperation(A, request.requestId, op.operationId, assignment, 1, null, NOW);
    expect(store.assertOperationActive(A, request.requestId, op.operationId, assignment).releasedAt).toBe(NOW);
    const account = connect(store, "a1", A, false);
    store.revalidateRequestAccount(A, request.requestId, request.revision, "a1", account.generation);
    safeError(() => store.registerOperation(A, request.requestId, assignment, { ...read, callId: "unready" }, NOW));
    safeError(() => store.assertOperationActive(A, request.requestId, op.operationId, assignment));
  });

  test.each(["task", "provider"])("%s revoke denies granting transitions but preserves metadata", (kind) => {
    const { store, request, value } = fixture();
    const op = store.registerOperation(A, request.requestId, assignment, write, NOW);
    const approval = store.createApproval(A, request.requestId, op.operationId, assignment, NOW);
    store.approve(A, request.requestId, approval.approvalId, approval.revision, NOW);
    if (kind === "task") store.revokeRequest(A, request.requestId, NOW); else store.beginRevoke(A, "dws", NOW);
    const current = store.readRequest(A, request.requestId);
    safeError(() => store.registerOperation(A, request.requestId, assignment, { ...write, callId: "new" }, NOW));
    safeError(() => store.assertOperationActive(A, request.requestId, op.operationId, assignment));
    safeError(() => store.createApproval(A, request.requestId, op.operationId, assignment, NOW));
    safeError(() => store.releaseOperation(A, request.requestId, op.operationId, assignment, op.revision, approval.approvalId, NOW));
    safeError(() => store.bindRequestAccount(A, request.requestId, current.revision, "dws", 1));
    safeError(() => store.revalidateRequestAccount(A, request.requestId, current.revision, "dws", 1));
    safeError(() => store.approve(A, request.requestId, approval.approvalId, 2, NOW), kind === "task" ? 409 : 404);
    expect(store.readOperation(A, request.requestId, op.operationId)).toEqual(op);
    expect(store.admitRequest(A, value, NOW)).toEqual(current);
    if (kind === "provider") {
      const r = store.registerOperation(A, request.requestId, assignment, read, NOW);
      expect(store.releaseOperation(A, request.requestId, r.operationId, assignment, 1, null, NOW).releasedAt).toBe(NOW);
    }
  });
});

describe("exact approval and atomic release fence", () => {
  test("a late operation CAS failure rolls back an already attempted approval consumption", () => {
    const { store, request, path } = fixture();
    const op = store.registerOperation(A, request.requestId, assignment, write, NOW);
    const approval = store.createApproval(A, request.requestId, op.operationId, assignment, NOW);
    store.approve(A, request.requestId, approval.approvalId, 1, NOW);
    // Private fixture only: force the second UPDATE to affect zero rows after the first UPDATE.
    inspector(path, (db) => db.exec(`CREATE TRIGGER reject_release BEFORE UPDATE OF released_at ON personal_operations
      BEGIN SELECT RAISE(IGNORE); END`));
    safeError(() => store.releaseOperation(A, request.requestId, op.operationId, assignment, 1, approval.approvalId, NOW));
    inspector(path, (db) => {
      expect(db.query("SELECT state,revision FROM personal_approvals WHERE approval_id=?").get(approval.approvalId)).toEqual({ state: "approved", revision: 2 });
      db.exec("DROP TRIGGER reject_release");
    });
    expect(store.readOperation(A, request.requestId, op.operationId)).toEqual(op);
    expect(store.releaseOperation(A, request.requestId, op.operationId, assignment, 1, approval.approvalId, NOW).releasedAt).toBe(NOW);
  });

  test("changed frozen approval fields fail without releasing or consuming", () => {
    const { store, request, path } = fixture();
    const op = store.registerOperation(A, request.requestId, assignment, write, NOW);
    const approval = store.createApproval(A, request.requestId, op.operationId, assignment, NOW);
    store.approve(A, request.requestId, approval.approvalId, 1, NOW);
    let frozen = "";
    inspector(path, (db) => { frozen = (db.query("SELECT operation_json FROM personal_approvals WHERE approval_id=?").get(approval.approvalId) as { operation_json: string }).operation_json; });
    for (const [key, value] of Object.entries({ operationId: randomUUID(), revision: 2, actionId: "dws.doc.search", digest: "0".repeat(64),
      bindingGeneration: 2, targetSummary: "other target", effectSummary: "other effect", runtimeAssignment: "other runtime" })) {
      inspector(path, (db) => db.query("UPDATE personal_approvals SET operation_json=? WHERE approval_id=?").run(JSON.stringify({ ...JSON.parse(frozen), [key]: value }), approval.approvalId));
      safeError(() => store.releaseOperation(A, request.requestId, op.operationId, assignment, 1, approval.approvalId, NOW));
      expect(store.readOperation(A, request.requestId, op.operationId)).toEqual(op);
      inspector(path, (db) => expect(db.query("SELECT state FROM personal_approvals WHERE approval_id=?").get(approval.approvalId)).toEqual({ state: "approved" }));
    }
    inspector(path, (db) => db.query("UPDATE personal_approvals SET operation_json=? WHERE approval_id=?").run(frozen, approval.approvalId));
    expect(store.releaseOperation(A, request.requestId, op.operationId, assignment, 1, approval.approvalId, NOW).releasedAt).toBe(NOW);
  });

  test("pending/approved creation is idempotent; CAS failures roll back both sides of release", () => {
    const { store, request, path } = fixture();
    const op = store.registerOperation(A, request.requestId, assignment, write, NOW);
    const approval = store.createApproval(A, request.requestId, op.operationId, assignment, NOW);
    expect(store.createApproval(A, request.requestId, op.operationId, assignment, NOW + 1)).toEqual(approval);
    safeError(() => store.releaseOperation(A, request.requestId, op.operationId, assignment, 1, approval.approvalId, NOW));
    safeError(() => store.approve(A, request.requestId, approval.approvalId, 0, NOW));
    const approved = store.approve(A, request.requestId, approval.approvalId, 1, NOW);
    expect(approved).toMatchObject({ state: "approved", revision: 2, expiresAt: NOW + 600_000 });
    expect(store.createApproval(A, request.requestId, op.operationId, assignment, NOW + 1)).toEqual(approved);
    safeError(() => store.approve(A, request.requestId, approval.approvalId, 1, NOW));
    safeError(() => store.releaseOperation(A, request.requestId, op.operationId, assignment, 2, approval.approvalId, NOW));
    inspector(path, (db) => expect(db.query("SELECT state,revision FROM personal_approvals WHERE approval_id=?").get(approval.approvalId)).toEqual({ state: "approved", revision: 2 }));
    expect(store.readOperation(A, request.requestId, op.operationId)).toEqual(op);
    store.releaseOperation(A, request.requestId, op.operationId, assignment, 1, approval.approvalId, NOW);
    inspector(path, (db) => expect(db.query("SELECT state,revision FROM personal_approvals WHERE approval_id=?").get(approval.approvalId)).toEqual({ state: "consumed", revision: 3 }));
  });

  test("expired unconsumed approvals may be replaced only before release", () => {
    const { store, request } = fixture(); const op = store.registerOperation(A, request.requestId, assignment, write, NOW);
    const first = store.createApproval(A, request.requestId, op.operationId, assignment, NOW);
    safeError(() => store.approve(A, request.requestId, first.approvalId, 1, NOW - 1));
    safeError(() => store.approve(A, request.requestId, first.approvalId, 1, NOW + 600_000));
    const second = store.createApproval(A, request.requestId, op.operationId, assignment, NOW + 600_000);
    expect(second.approvalId).not.toBe(first.approvalId);
    safeError(() => store.approve(A, request.requestId, first.approvalId, 1, NOW + 600_000), 404);
    store.approve(A, request.requestId, second.approvalId, 1, NOW + 600_001);
    safeError(() => store.releaseOperation(A, request.requestId, op.operationId, assignment, 1, second.approvalId, NOW + 1_200_000));
    const third = store.createApproval(A, request.requestId, op.operationId, assignment, NOW + 1_200_000);
    store.approve(A, request.requestId, third.approvalId, 1, NOW + 1_200_001);
    store.releaseOperation(A, request.requestId, op.operationId, assignment, 1, third.approvalId, NOW + 1_200_001);
    safeError(() => store.createApproval(A, request.requestId, op.operationId, assignment, NOW + 1_800_001));
  });

  test("another operation's approved tuple cannot authorize this operation", () => {
    const { store, request } = fixture();
    const one = store.registerOperation(A, request.requestId, assignment, write, NOW);
    const two = store.registerOperation(A, request.requestId, assignment, { ...write, callId: "two" }, NOW);
    const approval = store.createApproval(A, request.requestId, one.operationId, assignment, NOW);
    store.approve(A, request.requestId, approval.approvalId, 1, NOW);
    safeError(() => store.releaseOperation(A, request.requestId, two.operationId, assignment, 1, approval.approvalId, NOW));
    expect(store.readOperation(A, request.requestId, two.operationId).releasedAt).toBeNull();
    store.releaseOperation(A, request.requestId, one.operationId, assignment, 1, approval.approvalId, NOW);
  });

  test.each(["digest", "target_summary", "effect_summary", "binding_generation", "runtime_json", "descriptor_json", "revision"])("changed stored operation %s invalidates frozen approval without consuming it", (column) => {
    const { store, request, path } = fixture(); const op = store.registerOperation(A, request.requestId, assignment, write, NOW);
    const approval = store.createApproval(A, request.requestId, op.operationId, assignment, NOW);
    store.approve(A, request.requestId, approval.approvalId, 1, NOW);
    inspector(path, (db) => db.query(`UPDATE personal_operations SET ${column}=? WHERE operation_id=?`).run(column === "revision" || column === "binding_generation" ? 2 : "changed", op.operationId));
    safeError(() => store.releaseOperation(A, request.requestId, op.operationId, assignment, column === "revision" ? 2 : 1, approval.approvalId, NOW));
    inspector(path, (db) => expect(db.query("SELECT state FROM personal_approvals WHERE approval_id=?").get(approval.approvalId)).toEqual({ state: "approved" }));
    expect(store.readOperation(A, request.requestId, op.operationId).releasedAt).toBeNull();
  });

  test("unknown and foreign operation/approval IDs share safe owner+request filtering", () => {
    const { store, request } = fixture(); const op = store.registerOperation(A, request.requestId, assignment, write, NOW);
    const approval = store.createApproval(A, request.requestId, op.operationId, assignment, NOW);
    const other = store.admitRequest(A, input(), NOW); const foreign = store.admitRequest(B, input(), NOW);
    for (const [user, req] of [[B, request.requestId], [B, foreign.requestId], [A, other.requestId]]) {
      expect(safeError(() => store.readOperation(user!, req!, op.operationId), 404)).toBe(safeError(() => store.readOperation(user!, req!, randomUUID()), 404));
      safeError(() => store.authoritativeOperation(user!, req!, op.operationId), 404);
      safeError(() => store.approve(user!, req!, approval.approvalId, 1, NOW), 404);
    }
  });

  test.each(["task", "provider"])("%s revocation secure-deletes pending approvals and preserves the entire consumed row", async (kind) => {
    const { store, request, path } = fixture();
    const pendingOp = store.registerOperation(A, request.requestId, assignment, write, NOW);
    const pending = store.createApproval(A, request.requestId, pendingOp.operationId, assignment, NOW);
    const consumedOp = store.registerOperation(A, request.requestId, assignment, { ...write, callId: "consumed-write" }, NOW);
    const consumed = store.createApproval(A, request.requestId, consumedOp.operationId, assignment, NOW);
    store.approve(A, request.requestId, consumed.approvalId, consumed.revision, NOW);
    const released = store.releaseOperation(A, request.requestId, consumedOp.operationId, assignment, consumedOp.revision, consumed.approvalId, NOW);
    let consumedBefore: unknown;
    inspector(path, (db) => {
      expect(db.query("SELECT state FROM personal_approvals WHERE approval_id=?").get(pending.approvalId)).toEqual({ state: "pending" });
      consumedBefore = db.query("SELECT * FROM personal_approvals WHERE approval_id=?").get(consumed.approvalId);
      expect(consumedBefore).toMatchObject({ approval_id: consumed.approvalId, operation_id: consumedOp.operationId,
        operation_revision: consumedOp.revision, state: "consumed", revision: 3 });
    });
    const dbPath = join(path, "control/personal-tools.sqlite");
    const before = await Bun.file(dbPath).text();
    expect(before).toContain(pending.approvalId);
    expect(before).toContain(consumed.approvalId);
    if (kind === "task") store.revokeRequest(A, request.requestId, NOW + 1);
    else store.beginRevoke(A, "dws", NOW + 1);
    inspector(path, (db) => {
      expect(db.query("SELECT * FROM personal_approvals WHERE approval_id=?").get(pending.approvalId)).toBeNull();
      expect(db.query("SELECT * FROM personal_approvals WHERE request_id=?").all(request.requestId)).toEqual([consumedBefore]);
    });
    const after = await Bun.file(dbPath).text();
    expect(after).not.toContain(pending.approvalId);
    expect(after).toContain(consumed.approvalId);
    expect(store.readOperation(A, request.requestId, pendingOp.operationId)).toEqual(pendingOp);
    expect(store.readOperation(A, request.requestId, consumedOp.operationId)).toEqual(released);
  });

  test.each(["approve", "release"])("%s samples expiry after SQLite lock wait, not before it", async (kind) => {
    const { store, request, path } = fixture(); const op = store.registerOperation(A, request.requestId, assignment, write, NOW);
    const child = Bun.spawn([process.execPath, "-e", `
      import { Database } from "bun:sqlite";
      const db = new Database(${JSON.stringify(join(path, "control/personal-tools.sqlite"))});
      console.log("ready");
      for await (const chunk of Bun.stdin.stream()) {
        db.exec("BEGIN IMMEDIATE"); console.log("locked");
        setTimeout(() => { db.exec("COMMIT"); db.close(); }, 350);
        break;
      }
    `], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    const reader = child.stdout.getReader();
    try {
      expect(new TextDecoder().decode((await reader.read()).value)).toContain("ready");
      // Start the expiry interval AFTER child startup, so pre-lock sampling would incorrectly pass.
      const start = Date.now();
      const approval = store.createApproval(A, request.requestId, op.operationId, assignment, start - 600_000 + 200);
      if (kind === "release") store.approve(A, request.requestId, approval.approvalId, 1, start);
      child.stdin.write("lock\n"); child.stdin.end();
      expect(new TextDecoder().decode((await reader.read()).value)).toContain("locked");
      expect(Date.now()).toBeLessThan(approval.expiresAt);
      if (kind === "approve") safeError(() => store.approve(A, request.requestId, approval.approvalId, 1));
      else safeError(() => store.releaseOperation(A, request.requestId, op.operationId, assignment, 1, approval.approvalId));
      expect(Date.now()).toBeGreaterThanOrEqual(approval.expiresAt);
      expect(await child.exited).toBe(0);
      expect(store.readOperation(A, request.requestId, op.operationId).releasedAt).toBeNull();
      inspector(path, (db) => expect(db.query("SELECT state FROM personal_approvals WHERE approval_id=?").get(approval.approvalId)).toEqual({ state: kind === "release" ? "approved" : "pending" }));
    } finally { reader.releaseLock(); child.kill(); }
  });

  test.each(["read", "write"])("actual concurrent independent processes release %s exactly once", async (kind) => {
    const { store, request, path } = fixture();
    const op = store.registerOperation(A, request.requestId, assignment, kind === "read" ? read : write, NOW);
    let approvalId: string | null = null;
    if (kind === "write") {
      const approval = store.createApproval(A, request.requestId, op.operationId, assignment, NOW);
      store.approve(A, request.requestId, approval.approvalId, 1, NOW); approvalId = approval.approvalId;
    }
    const modulePath = new URL("../src/accounts/personal-tools/control-store.ts", import.meta.url).pathname;
    const children = [0, 1].map(() => Bun.spawn([process.execPath, "-e", `
      import { PersonalControlStore } from ${JSON.stringify(modulePath)};
      const store = PersonalControlStore.open(${JSON.stringify(path)}, {isUserEnabled: () => true});
      console.log("ready");
      for await (const chunk of Bun.stdin.stream()) {
        try { store.releaseOperation(${JSON.stringify(A)}, ${JSON.stringify(request.requestId)}, ${JSON.stringify(op.operationId)}, ${JSON.stringify(assignment)}, 1, ${JSON.stringify(approvalId)}, ${NOW}); console.log("released"); }
        catch (error) { console.log(error.code); }
        store.close(); break;
      }
    `], { stdin: "pipe", stdout: "pipe", stderr: "pipe" }));
    const readers = children.map((child) => child.stdout.getReader());
    try {
      const ready = await Promise.all(readers.map((reader) => reader.read()));
      for (const chunk of ready) expect(new TextDecoder().decode(chunk.value)).toContain("ready");
      for (const child of children) { child.stdin.write("go\n"); child.stdin.end(); }
      const results = await Promise.all(readers.map(async (reader) => {
        let result = ""; for (;;) { const chunk = await reader.read(); if (chunk.done) break; result += new TextDecoder().decode(chunk.value); } return result.trim();
      }));
      expect(results.sort()).toEqual(["CONFLICT", "released"]);
      expect(await Promise.all(children.map((child) => child.exited))).toEqual([0, 0]);
      expect(store.readOperation(A, request.requestId, op.operationId)).toMatchObject({ releasedAt: NOW, revision: 2 });
    } finally { readers.forEach((reader) => reader.releaseLock()); children.forEach((child) => child.kill()); }
  });
});

describe("operation input and public DTO boundaries", () => {
  test("strict business args reject hidden authority, malformed values and hooks without evaluation", () => {
    const { store, request } = fixture(); let evaluated = false;
    const trap = () => { evaluated = true; throw new Error("must not run"); };
    const cyclic: Record<string, unknown> = {}; cyclic.self = cyclic;
    for (const args of [{ title: undefined }, { title: NaN }, { title: Infinity }, { title: BigInt(1) }, { title: "bad\n" }, { title: "\ud800" }, { title: "x".repeat(65_536) }, { title: new Date() }, { title: new Array(2) }, cyclic,
      { title: "safe", credential: "secret" }, { title: "safe", path: "/tmp" }, { title: "safe", env: {} }, { title: "safe", confirmed: true },
      Object.create({ title: "inherited" }), new Proxy(write.arguments, { ownKeys: trap }), Object.defineProperty({}, "title", { enumerable: true, get: trap }),
    ]) safeError(() => store.registerOperation(A, request.requestId, assignment, { ...write, arguments: args }, NOW), 400);
    for (const changed of [{ ...write, userId: B }, { ...write, bindingGeneration: 2 }, { ...write, approvalClass: "admission" }, { ...write, actionId: "unknown" },
      new Proxy(write, { getPrototypeOf: trap }), Object.defineProperty({ ...write }, "callId", { enumerable: true, get: trap }),
    ]) safeError(() => store.registerOperation(A, request.requestId, assignment, changed as PersonalOperationInput, NOW), 400);
    expect(evaluated).toBe(false);
  });

  test("safe operation DTO has no call ID, raw args, runtime tuple or executable paths", () => {
    const { store, request, path } = fixture();
    const op = store.registerOperation(A, request.requestId, assignment, { ...write, callId: "SECRET_CALL" }, NOW);
    const approval = store.createApproval(A, request.requestId, op.operationId, assignment, NOW);
    const serialized = JSON.stringify([op, approval, store.readOperation(A, request.requestId, op.operationId)]);
    for (const hidden of ["SECRET_CALL", assignment.runtimeRunId, assignment.executionRunId, "normalizedArguments", '"arguments":', "argv", path, "credentials"]) expect(serialized).not.toContain(hidden);
    expect(store.authoritativeOperation(A, request.requestId, op.operationId)).toMatchObject({ callId: "SECRET_CALL", normalizedArguments: write.arguments });
  });

  test("disabled callers cannot register, inspect, approve or release", () => {
    const { store, request, disabled } = fixture(); const op = store.registerOperation(A, request.requestId, assignment, write, NOW);
    const approval = store.createApproval(A, request.requestId, op.operationId, assignment, NOW); disabled.add(A);
    for (const fn of [() => store.registerOperation(A, request.requestId, assignment, write, NOW),
      () => store.readOperation(A, request.requestId, op.operationId), () => store.authoritativeOperation(A, request.requestId, op.operationId),
      () => store.assertOperationActive(A, request.requestId, op.operationId, assignment), () => store.createApproval(A, request.requestId, op.operationId, assignment, NOW),
      () => store.approve(A, request.requestId, approval.approvalId, 1, NOW),
      () => store.releaseOperation(A, request.requestId, op.operationId, assignment, 1, approval.approvalId, NOW),
    ]) safeError(fn, 404);
  });
});
