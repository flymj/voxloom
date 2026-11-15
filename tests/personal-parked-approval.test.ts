// Step 3 (S3.3 / S3.4): the parent port answers `wait` instead of holding when a run parks, and the review of a PARKED call survives the
// round close and the next generation's bind (re-stamped to the same tuple) without weakening single use, expiry or revocation.
import { installBuiltinFixture, removeBuiltinFixture } from "./helpers/plugin-builtins.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { listPersonalActions } from "../src/accounts/personal-tools/actions.ts";
import { createPersonalParentPort } from "../src/accounts/personal-tools/parent-port.ts";
import type { PersonalActionDriver } from "../src/accounts/personal-tools/action-driver.ts";
import type { PersonalProvider } from "../src/accounts/personal-tools/model.ts";
import { PARK_TTL_MS } from "../src/accounts/personal-tools/park-store.ts";

const A = "11111111-1111-4111-8111-111111111111";
const NOW = 1_700_000_000_000;
const identity = { subjectId: "person", organizationId: "org", displayName: "Alice" };
const READ = { actionId: "a1.workitem.get", arguments: { id: "WI-1" } };
const WRITE = { actionId: "dws.todo.self.create", arguments: { title: "Review WI-1" } };
const IDS = { runtimeRunId: "rt-a", executionRunId: "ex-a" };
const roots: string[] = [];
const stores: PersonalControlStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); for (const path of roots.splice(0)) removeBuiltinFixture(path); });

function connect(store: PersonalControlStore, p: PersonalProvider) {
  installBuiltinFixture(store, A, p); const claim = store.claimProvider(A, p, "auth", NOW);
  const attempt = randomUUID(); const candidate = store.beginCandidate(claim, attempt, NOW);
  store.activateCandidate(claim, attempt, candidate.generation, identity, (p === "a1" ? ["a1", "acode"] as const : ["dws"] as const).map(id => ({ id, ready: true, reason: null })), NOW);
  store.releaseClaim(claim);
}
function setup() {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "parked-approval-"))); roots.push(path);
  const store = PersonalControlStore.open(path, { isUserEnabled: () => true }); stores.push(store);
  connect(store, "a1"); connect(store, "dws");
  const request = store.admitRequest(A, { source: { provider: "web", connectionScope: "web", conversationId: "c", messageId: randomUUID() },
    agent: { ownerAccountId: A, agentId: "agent", revision: 1 }, input: "do work",
    policy: { revision: 1, catalogRevision: 1, actionIds: listPersonalActions().map(a => a.actionId) }, idempotencyKey: randomUUID() }, NOW);
  const requestId = request.requestId;
  /** One slot generation: reserve, start, bind. `keep` is the parked call whose review survives this bind. */
  const generation = (keep?: string) => {
    const claim = store.reserveRuntimeStart(A, requestId, store.readRequest(A, requestId).revision, NOW);
    const connection = {};
    store.startReservedRuntime(claim, randomUUID, NOW);
    store.bindReservedRuntime(claim, connection, IDS, NOW, keep === undefined ? undefined : { keepApprovalForCall: keep });
    return { claim, assignment: store.assertRuntimeConnection(claim, connection).assignment };
  };
  const close = (claim: Parameters<PersonalControlStore["fenceRuntimeConsumers"]>[0]) => { store.fenceRuntimeConsumers(claim); store.acknowledgeRuntimeClosed(claim); };
  const first = generation();
  const op = (assignment: typeof first.assignment, callId: string, action = WRITE) =>
    store.registerOperation(A, requestId, assignment, { callId, actionId: action.actionId as never, arguments: action.arguments }, NOW);
  return { store, requestId, first, generation, close, op };
}

describe("store: a parked call's review", () => {
  test("pending window is the requested one (capped); a granted approval is valid for 10 minutes from the decision at most", () => {
    const f = setup();
    const op = f.op(f.first.assignment, "c1");
    expect(() => f.store.createApproval(A, f.requestId, op.operationId, f.first.assignment, NOW, PARK_TTL_MS + 1)).toThrow();
    const approval = f.store.createApproval(A, f.requestId, op.operationId, f.first.assignment, NOW, PARK_TTL_MS);
    expect(approval.expiresAt - approval.createdAt).toBe(PARK_TTL_MS);
    const approved = f.store.approve(A, f.requestId, approval.approvalId, approval.revision, NOW + 3_600_000);
    expect(approved.expiresAt).toBe(NOW + 3_600_000 + 600_000);
  });
  test("the default window and the live approve are unchanged (10 minutes from creation)", () => {
    const f = setup();
    const op = f.op(f.first.assignment, "c1");
    const approval = f.store.createApproval(A, f.requestId, op.operationId, f.first.assignment, NOW);
    expect(approval.expiresAt).toBe(NOW + 600_000);
    expect(f.store.approve(A, f.requestId, approval.approvalId, approval.revision, NOW + 1_000).expiresAt).toBe(NOW + 600_000);
  });
  test("with the round closed only the parked approve works; a live approve is still refused", () => {
    const f = setup();
    const op = f.op(f.first.assignment, "c1");
    const approval = f.store.createApproval(A, f.requestId, op.operationId, f.first.assignment, NOW, PARK_TTL_MS);
    f.close(f.first.claim);
    expect(() => f.store.approve(A, f.requestId, approval.approvalId, approval.revision, NOW + 1_000)).toThrow();
    expect(f.store.approve(A, f.requestId, approval.approvalId, approval.revision, NOW + 1_000, true).state).toBe("approved");
  });
  for (const decided of [false, true]) test(`the review of the parked call (${decided ? "approved" : "pending"}) survives the close and the next bind, is single use, and its operation executes under the new assignment`, () => {
    const f = setup();
    const op = f.op(f.first.assignment, "c1");
    let approval = f.store.createApproval(A, f.requestId, op.operationId, f.first.assignment, NOW, PARK_TTL_MS);
    f.close(f.first.claim);
    if (decided) approval = f.store.approve(A, f.requestId, approval.approvalId, approval.revision, NOW + 1_000, true);
    const second = f.generation("c1");
    expect(second.assignment.processGeneration).toBe(2);
    const kept = f.store.approvalForOperation(A, f.requestId, op.operationId);
    expect(kept).toMatchObject({ approvalId: approval.approvalId, state: decided ? "approved" : "pending", revision: approval.revision, expiresAt: approval.expiresAt });
    // Same call tuple under the new assignment: the registered operation is the same one, and it is active only for the new assignment.
    const again = f.store.registerOperation(A, f.requestId, second.assignment, { callId: "c1", actionId: WRITE.actionId as never, arguments: WRITE.arguments }, NOW);
    expect(again.operationId).toBe(op.operationId);
    expect(() => f.store.assertOperationActive(A, f.requestId, op.operationId, second.assignment)).not.toThrow();
    if (!decided) f.store.approve(A, f.requestId, approval.approvalId, approval.revision, NOW + 2_000);
    const view = f.store.readOperation(A, f.requestId, op.operationId);
    f.store.releaseOperation(A, f.requestId, op.operationId, second.assignment, view.revision, approval.approvalId, NOW + 3_000);
    expect(f.store.approvalForOperation(A, f.requestId, op.operationId)!.state).toBe("consumed");
    // Single use: a second release conflicts.
    expect(() => f.store.releaseOperation(A, f.requestId, op.operationId, second.assignment, f.store.readOperation(A, f.requestId, op.operationId).revision, approval.approvalId, NOW + 4_000)).toThrow();
  });
  test("an approval that was not parked is still invalidated by the next bind; so is a different call's when another call is kept", () => {
    const f = setup();
    const parked = f.op(f.first.assignment, "parked"), other = f.op(f.first.assignment, "other", { actionId: "dws.todo.self.create", arguments: { title: "Other" } });
    f.store.createApproval(A, f.requestId, parked.operationId, f.first.assignment, NOW, PARK_TTL_MS);
    f.store.createApproval(A, f.requestId, other.operationId, f.first.assignment, NOW, PARK_TTL_MS);
    f.close(f.first.claim);
    f.generation("parked");
    expect(f.store.approvalForOperation(A, f.requestId, parked.operationId)).not.toBeNull();
    expect(f.store.approvalForOperation(A, f.requestId, other.operationId)).toBeNull();
    // Without a kept call nothing survives (today's rule).
    const g = setup();
    const op = g.op(g.first.assignment, "c1");
    g.store.createApproval(A, g.requestId, op.operationId, g.first.assignment, NOW, PARK_TTL_MS);
    g.close(g.first.claim); g.generation();
    expect(g.store.approvalForOperation(A, g.requestId, op.operationId)).toBeNull();
  });
  test("a survived approval still expires, and a revoked request clears it", () => {
    const f = setup();
    const op = f.op(f.first.assignment, "c1");
    const approval = f.store.createApproval(A, f.requestId, op.operationId, f.first.assignment, NOW, 5_000);
    f.close(f.first.claim);
    const second = f.generation("c1");
    expect(() => f.store.approve(A, f.requestId, approval.approvalId, approval.revision, NOW + 6_000)).toThrow(); // expired
    const g = setup();
    const op2 = g.op(g.first.assignment, "c1");
    g.store.createApproval(A, g.requestId, op2.operationId, g.first.assignment, NOW, PARK_TTL_MS);
    g.close(g.first.claim); g.generation("c1");
    g.store.revokeRequest(A, g.requestId, NOW + 10);
    expect(g.store.approvalForOperation(A, g.requestId, op2.operationId)).toBeNull();
    expect(second.assignment.processGeneration).toBe(2);
  });
  test("a rejected review stays rejected across the bind", () => {
    const f = setup();
    const op = f.op(f.first.assignment, "c1");
    const approval = f.store.createApproval(A, f.requestId, op.operationId, f.first.assignment, NOW, PARK_TTL_MS);
    f.close(f.first.claim);
    f.store.rejectApproval(A, f.requestId, approval.approvalId, approval.revision, NOW + 1_000);
    f.generation("c1");
    expect(f.store.approvalForOperation(A, f.requestId, op.operationId)!.state).toBe("rejected");
  });
});

describe("parent port in wait mode", () => {
  function portFixture() {
    const f = setup();
    const state = { now: NOW };
    const executed: unknown[] = [];
    const driver: PersonalActionDriver = { async *execute(input) { executed.push(input.action); yield { kind: "completed", payload: { ok: true } }; } };
    const parent = createPersonalParentPort({ store: f.store, driver, clock: () => state.now } as never);
    const { admissionRef } = parent.runs.register({ userId: A, requestId: f.requestId, assignment: f.first.assignment, wait: true });
    const binding = { admissionRef };
    const ctx = (callId: string) => ({ ...IDS, callId, deadlineAt: null, signal: new AbortController().signal });
    return { ...f, state, executed, parent, binding, ctx, port: parent.port };
  }
  test("a read is allowed at once; a write answers wait (opaque ref, long pending window) and never holds", async () => {
    const f = portFixture();
    expect((await f.port.authorize(f.binding, f.ctx("r1"), READ as never, "pre")).status).toBe("allow");
    const first = await f.port.authorize(f.binding, f.ctx("w1"), WRITE as never, "pre");
    expect(first).toMatchObject({ status: "wait", reason: "approval" });
    expect((first as { waitRef: string }).waitRef).toMatch(/^approval-[0-9a-f]{40}$/);
    expect(f.parent.waiters.pending(f.requestId)).toBeNull();
    const [approval] = f.store.listApprovals(A, f.requestId, 10);
    expect(approval!.expiresAt - approval!.createdAt).toBe(PARK_TTL_MS);
    // Asking again (a resume before the decision) is the same wait, not a second review.
    expect(await f.port.authorize(f.binding, f.ctx("w1"), WRITE as never, "pre")).toEqual(first);
    expect(f.store.listApprovals(A, f.requestId, 10)).toHaveLength(1);
  });
  test("approved -> allow, post allow, execute once; afterwards pre is deny (consumed)", async () => {
    const f = portFixture();
    await f.port.authorize(f.binding, f.ctx("w1"), WRITE as never, "pre");
    const [approval] = f.store.listApprovals(A, f.requestId, 10);
    f.store.approve(A, f.requestId, approval!.approvalId, approval!.revision, NOW + 10);
    expect((await f.port.authorize(f.binding, f.ctx("w1"), WRITE as never, "pre")).status).toBe("allow");
    expect((await f.port.authorize(f.binding, f.ctx("w1"), WRITE as never, "post")).status).toBe("allow");
    const events: unknown[] = [];
    for await (const event of f.port.execute(f.binding, { ...f.ctx("w1"), attemptId: "a", leaseGeneration: 1, cancellationRevision: 0 }, WRITE as never)) events.push(event);
    expect(f.executed).toHaveLength(1);
    expect(await f.port.authorize(f.binding, f.ctx("w1"), WRITE as never, "pre")).toEqual({ status: "deny", code: "personal_operation_released" });
  });
  test("rejected -> deny; expired (pending or granted) -> deny and never a new ask; revoked -> deny", async () => {
    const rejected = portFixture();
    await rejected.port.authorize(rejected.binding, rejected.ctx("w1"), WRITE as never, "pre");
    const [a] = rejected.store.listApprovals(A, rejected.requestId, 10);
    rejected.store.rejectApproval(A, rejected.requestId, a!.approvalId, a!.revision, NOW + 10);
    expect(await rejected.port.authorize(rejected.binding, rejected.ctx("w1"), WRITE as never, "pre")).toEqual({ status: "deny", code: "personal_approval_rejected" });

    const granted = portFixture();
    await granted.port.authorize(granted.binding, granted.ctx("w1"), WRITE as never, "pre");
    const [g] = granted.store.listApprovals(A, granted.requestId, 10);
    granted.store.approve(A, granted.requestId, g!.approvalId, g!.revision, NOW + 10);
    granted.state.now = NOW + 10 + 600_001;
    expect(await granted.port.authorize(granted.binding, granted.ctx("w1"), WRITE as never, "pre")).toEqual({ status: "deny", code: "personal_approval_expired" });
    expect(granted.store.listApprovals(A, granted.requestId, 10)).toHaveLength(1);

    const pending = portFixture();
    await pending.port.authorize(pending.binding, pending.ctx("w1"), WRITE as never, "pre");
    pending.state.now = NOW + PARK_TTL_MS + 1;
    expect(await pending.port.authorize(pending.binding, pending.ctx("w1"), WRITE as never, "pre")).toEqual({ status: "deny", code: "personal_approval_expired" });

    const revoked = portFixture();
    await revoked.port.authorize(revoked.binding, revoked.ctx("w1"), WRITE as never, "pre");
    revoked.store.revokeRequest(A, revoked.requestId, NOW + 20);
    expect(await revoked.port.authorize(revoked.binding, revoked.ctx("w1"), WRITE as never, "pre")).toEqual({ status: "deny", code: "personal_request_revoked" });
  });
  test("the hold path is untouched: a run registered without wait still holds", async () => {
    const f = setup();
    const driver: PersonalActionDriver = { async *execute() { yield { kind: "completed", payload: {} }; } };
    const parent = createPersonalParentPort({ store: f.store, driver, clock: () => NOW, schedule: () => () => {} } as never);
    const { admissionRef } = parent.runs.register({ userId: A, requestId: f.requestId, assignment: f.first.assignment });
    const pending = parent.port.authorize({ admissionRef }, { ...IDS, callId: "w1", deadlineAt: null, signal: new AbortController().signal }, WRITE as never, "pre");
    let settled = false; void pending.then(() => { settled = true; });
    await Bun.sleep(20);
    expect(settled).toBe(false);
    expect(parent.waiters.pending(f.requestId)).toBe("waiting_for_approval");
    parent.runs.end(admissionRef);
    expect(await pending).toEqual({ status: "deny", code: "personal_run_ended" });
  });
});
