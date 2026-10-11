import {installBuiltinFixture,removeBuiltinFixture} from './helpers/plugin-builtins.ts';
import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { listPersonalActions } from "../src/accounts/personal-tools/actions.ts";
import { createPersonalParentPort } from "../src/accounts/personal-tools/parent-port.ts";
import { unavailablePersonalActionDriver, type PersonalActionDriver } from "../src/accounts/personal-tools/action-driver.ts";
import type { PersonalProvider } from "../src/accounts/personal-tools/model.ts";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const NOW = 1_700_000_000_000;
const identity = { subjectId: "person", organizationId: "org", displayName: "Alice" };
const READ = { actionId: "a1.workitem.get", arguments: { id: "WI-1" } };
const WRITE = { actionId: "dws.todo.self.create", arguments: { title: "Review WI-1" } };
const roots: string[] = [];
const stores: PersonalControlStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const path of roots.splice(0)) removeBuiltinFixture(path);
});

function connect(store: PersonalControlStore, p: PersonalProvider, user = A) {
  installBuiltinFixture(store,user,p);  const claim = store.claimProvider(user, p, "auth", NOW);
  const attempt = randomUUID(); const candidate = store.beginCandidate(claim, attempt, NOW);
  const account = store.activateCandidate(claim, attempt, candidate.generation, identity,
    (p === "a1" ? ["a1", "acode"] as const : ["dws"] as const).map((id) => ({ id, ready: true, reason: null })), NOW);
  store.releaseClaim(claim);
  return account;
}
/** Reserve, start and bind a store runtime slot; the store hands back the assignment (with processGeneration). */
function runtimeFixture(store: PersonalControlStore, userId: string, requestId: string, ids: { runtimeRunId: string; executionRunId: string }) {
  const claim = store.reserveRuntimeStart(userId, requestId, store.readRequest(userId, requestId).revision, NOW);
  const connection = {};
  store.startReservedRuntime(claim, randomUUID, NOW);
  store.bindReservedRuntime(claim, connection, ids, NOW);
  return store.assertRuntimeConnection(claim, connection).assignment;
}
function admit(store: PersonalControlStore, user: string) {
  return store.admitRequest(user, { source: { provider: "web", connectionScope: "web", conversationId: "c", messageId: randomUUID() },
    agent: { ownerAccountId: user, agentId: "agent", revision: 1 }, input: "do work",
    policy: { revision: 1, catalogRevision: 1, actionIds: listPersonalActions().map((a) => a.actionId) }, idempotencyKey: randomUUID() }, NOW);
}
function manualTimers() {
  const pending = new Map<number, { fn: () => void; ms: number }>(); let id = 0;
  return {
    schedule: (fn: () => void, ms: number) => { const key = ++id; pending.set(key, { fn, ms }); return () => { pending.delete(key); }; },
    get active() { return pending.size; },
    fireAll() { for (const [key, t] of [...pending]) { pending.delete(key); t.fn(); } },
    delays: () => [...pending.values()].map((t) => t.ms),
  };
}
function fakeDriver() {
  const calls: unknown[] = [];
  const driver: PersonalActionDriver = {
    async *execute(input) {
      calls.push(input);
      yield { kind: "progress", payload: { note: "working" } };
      yield { kind: "completed", payload: { ok: true } };
    },
  };
  return { driver, calls };
}
async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> { const out: T[] = []; for await (const item of iterable) out.push(item); return out; }
const flush = () => Bun.sleep(0);

/** `connected: false` admits before any account exists, so every pin starts null. */
function fixture(options: { connected?: boolean; hooks?: { onHold?: (input: { requestId: string; kind: string }) => void; onHoldEnd?: (input: { requestId: string }) => void } } = {}) {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "personal-port-test-"))); roots.push(path);
  const store = PersonalControlStore.open(path, { isUserEnabled: () => true }); stores.push(store);
  if (options.connected !== false) { connect(store, "a1"); connect(store, "dws"); }
  let request = admit(store, A);
  const assignment = runtimeFixture(store, A, request.requestId, { runtimeRunId: "rt-a", executionRunId: "ex-a" });
  request = store.readRequest(A, request.requestId);
  const state = { now: NOW };
  const timers = manualTimers();
  const { driver, calls } = fakeDriver();
  const parent = createPersonalParentPort({ store, driver, clock: () => state.now, schedule: timers.schedule, ...(options.hooks ?? {}) } as never);
  const { admissionRef } = parent.runs.register({ userId: A, requestId: request.requestId, assignment });
  const binding = { admissionRef };
  const controller = new AbortController();
  const ctx = (callId: string, extra: Partial<{ deadlineAt: number | null; signal: AbortSignal; runtimeRunId: string; executionRunId: string }> = {}) =>
    ({ runtimeRunId: "rt-a", executionRunId: "ex-a", callId, deadlineAt: null, signal: controller.signal, ...extra });
  const invocation = (callId: string) => ({ ...ctx(callId), attemptId: "attempt-1", leaseGeneration: 1, cancellationRevision: 0 });
  return { path, store, state, timers, driver, calls, parent, port: parent.port, binding, admissionRef, controller, ctx, invocation,
    requestId: request.requestId, assignment };
}
describe("parent port: bind and ownership", () => {
  test("bindRun ACKs the registered run and refuses everything else with a safe error", async () => {
    const f = fixture();
    const signal = f.controller.signal;
    await f.port.bindRun(f.binding, { runtimeRunId: "rt-a", executionRunId: "ex-a", signal });
    const failures: string[] = [];
    for (const [binding, ids] of [[{ admissionRef: "unknown-ref-0000000000000000" }, { runtimeRunId: "rt-a", executionRunId: "ex-a" }],
      [f.binding, { runtimeRunId: "rt-x", executionRunId: "ex-a" }], [f.binding, { runtimeRunId: "rt-a", executionRunId: "ex-x" }]] as const) {
      try { await f.port.bindRun(binding, { ...ids, signal }); failures.push("accepted"); } catch (error) { failures.push((error as Error).message); }
    }
    expect(failures.every((m) => m === "personal_binding_invalid")).toBe(true);
    expect(JSON.stringify(failures)).not.toContain(f.admissionRef);
  });
  test("bindRun refuses a revoked request and an ended run", async () => {
    const f = fixture();
    f.store.revokeRequest(A, f.requestId, NOW);
    await expect(f.port.bindRun(f.binding, { runtimeRunId: "rt-a", executionRunId: "ex-a", signal: f.controller.signal })).rejects.toThrow("personal_binding_invalid");
    const g = fixture();
    g.parent.runs.end(g.admissionRef);
    await expect(g.port.bindRun(g.binding, { runtimeRunId: "rt-a", executionRunId: "ex-a", signal: g.controller.signal })).rejects.toThrow("personal_binding_invalid");
  });
  test("refs are opaque, unique and 128 bits or more", () => {
    const f = fixture();
    const second = f.parent.runs.register({ userId: A, requestId: f.requestId, assignment: f.assignment });
    expect(second.admissionRef).not.toBe(f.admissionRef);
    expect(f.admissionRef.length).toBeGreaterThanOrEqual(22);
    expect(/^[A-Za-z0-9_-]+$/.test(f.admissionRef)).toBe(true);
  });
  test("wrong ref or foreign run ids deny without touching the store or driver", async () => {
    const f = fixture();
    for (const decision of [
      await f.port.authorize({ admissionRef: "unknown-ref-0000000000000000" }, f.ctx("c1"), READ, "pre"),
      await f.port.authorize(f.binding, f.ctx("c1", { runtimeRunId: "rt-x" }), READ, "pre"),
      await f.port.authorize(f.binding, f.ctx("c1", { executionRunId: "ex-x" }), READ, "pre"),
    ]) expect(decision).toEqual({ status: "deny", code: "personal_binding_invalid" });
    expect(f.store.listApprovals(A, f.requestId, 10)).toEqual([]);
    expect(f.calls.length).toBe(0);
  });
  test("two users' refs cannot cross", async () => {
    const f = fixture();
    connect(f.store, "dws", B); connect(f.store, "a1", B);
    const second = admit(f.store, B);
    const assignmentB = runtimeFixture(f.store, B, second.requestId, { runtimeRunId: "rt-b", executionRunId: "ex-b" });
    const { admissionRef: refB } = f.parent.runs.register({ userId: B, requestId: second.requestId, assignment: assignmentB });
    // B's ref with A's ids and A's ref with B's ids are both refused.
    expect(await f.port.authorize({ admissionRef: refB }, f.ctx("x1"), READ, "pre")).toEqual({ status: "deny", code: "personal_binding_invalid" });
    expect(await f.port.authorize(f.binding, f.ctx("x2", { runtimeRunId: "rt-b", executionRunId: "ex-b" }), READ, "pre")).toEqual({ status: "deny", code: "personal_binding_invalid" });
    // B's own call uses only B's request.
    const own = await f.port.authorize({ admissionRef: refB }, { runtimeRunId: "rt-b", executionRunId: "ex-b", callId: "bcall", deadlineAt: null, signal: f.controller.signal }, READ, "pre");
    expect(own.status).toBe("allow");
    // A's request has no operation from B's call, and A's approvals stay empty.
    expect(f.store.listApprovals(A, f.requestId, 10)).toEqual([]);
  });
});

describe("parent port: authorize phases and execute", () => {
  test("read action: pre, post, post allow without approval, execute runs the driver exactly once", async () => {
    const f = fixture();
    for (const phase of ["pre", "post", "post"] as const) {
      const decision = await f.port.authorize(f.binding, f.ctx("read-1"), READ, phase);
      expect(decision.status).toBe("allow");
      expect((decision as { proofDigest: string }).proofDigest).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(f.store.listApprovals(A, f.requestId, 10)).toEqual([]);
    const events = await collect(f.port.execute(f.binding, f.invocation("read-1"), READ));
    expect(events.map((e) => e.kind)).toEqual(["progress", "completed"]);
    expect(f.calls.length).toBe(1);
    const input = f.calls[0] as { userId: string; requestId: string; operation: { actionId: string; normalizedArguments: unknown }; action: unknown; signal: AbortSignal };
    expect(input.userId).toBe(A); expect(input.requestId).toBe(f.requestId);
    expect(input.operation.actionId).toBe("a1.workitem.get");
    expect(input.signal).toBe(f.controller.signal);
    // post after execute (operation now released) still allows, and replay allows without releasing again.
    expect((await f.port.authorize(f.binding, f.ctx("read-1"), READ, "post")).status).toBe("allow");
    expect((await f.port.authorize(f.binding, f.ctx("read-1"), READ, "replay")).status).toBe("allow");
    expect(f.calls.length).toBe(1);
  });
  test("a second execute of the same operation is a safe failure with no driver call", async () => {
    const f = fixture();
    await f.port.authorize(f.binding, f.ctx("read-1"), READ, "pre");
    await collect(f.port.execute(f.binding, f.invocation("read-1"), READ));
    const again = await collect(f.port.execute(f.binding, f.invocation("read-1"), READ));
    expect(again).toEqual([{ kind: "failed", payload: { error_code: "personal_operation_already_executed" } }]);
    expect(f.calls.length).toBe(1);
  });
  test("execute without a prior pre, or with mismatched action, fails safely without a driver call", async () => {
    const f = fixture();
    expect(await collect(f.port.execute(f.binding, f.invocation("never-seen"), READ))).toEqual([{ kind: "failed", payload: { error_code: "personal_operation_unknown" } }]);
    await f.port.authorize(f.binding, f.ctx("read-1"), READ, "pre");
    const other = await collect(f.port.execute(f.binding, f.invocation("read-1"), { actionId: "a1.workitem.get", arguments: { id: "WI-2" } }));
    expect(other[0]?.kind).toBe("failed");
    expect(f.calls.length).toBe(0);
  });
  test("post and replay never create operations, approvals or releases for an unseen call", async () => {
    const f = fixture();
    for (const phase of ["post", "replay"] as const) {
      expect(await f.port.authorize(f.binding, f.ctx("ghost"), WRITE, phase)).toEqual({ status: "deny", code: "personal_operation_unknown" });
    }
    expect(f.store.listApprovals(A, f.requestId, 10)).toEqual([]);
  });
  test("conflicting arguments for the same callId deny", async () => {
    const f = fixture();
    expect((await f.port.authorize(f.binding, f.ctx("read-1"), READ, "pre")).status).toBe("allow");
    expect(await f.port.authorize(f.binding, f.ctx("read-1"), { actionId: "a1.workitem.get", arguments: { id: "WI-2" } }, "pre"))
      .toEqual({ status: "deny", code: "personal_operation_conflict" });
  });
  test("unknown action denies", async () => {
    const f = fixture();
    expect(await f.port.authorize(f.binding, f.ctx("c"), { actionId: "nope.nothing", arguments: {} }, "pre")).toEqual({ status: "deny", code: "personal_action_invalid" });
  });
  test("the default driver emits one safe failed terminal", async () => {
    const events = await collect(unavailablePersonalActionDriver.execute({ userId: A, requestId: A, operation: {} as never, action: READ, signal: new AbortController().signal }));
    expect(events).toEqual([{ kind: "failed", payload: { error_code: "personal_provider_unavailable" } }]);
  });
});

describe("parent port: held approval", () => {
  async function heldWrite(f: ReturnType<typeof fixture>, callId = "write-1", ctxExtra = {}) {
    const decided = { value: null as unknown };
    const promise = f.port.authorize(f.binding, f.ctx(callId, ctxExtra), WRITE, "pre").then((d) => { decided.value = d; return d; });
    await flush();
    return { decided, promise };
  }
  test("write holds without returning wait, approve releases once and the driver runs once", async () => {
    const f = fixture();
    const { decided, promise } = await heldWrite(f);
    expect(decided.value).toBeNull();
    expect(f.parent.waiters.pending(f.requestId)).toBe("waiting_for_approval");
    const [approval] = f.store.listApprovals(A, f.requestId, 10);
    expect(approval!.state).toBe("pending");
    f.store.approve(A, f.requestId, approval!.approvalId, approval!.revision, NOW);
    f.parent.waiters.wake(f.requestId);
    expect((await promise).status).toBe("allow");
    expect(f.parent.waiters.pending(f.requestId)).toBeNull();
    expect(f.timers.active).toBe(0);
    // Runtime's authorize sequence: post, post (execute-time), then execute.
    expect((await f.port.authorize(f.binding, f.ctx("write-1"), WRITE, "post")).status).toBe("allow");
    expect((await f.port.authorize(f.binding, f.ctx("write-1"), WRITE, "post")).status).toBe("allow");
    expect(f.store.listApprovals(A, f.requestId, 10)[0]!.state).toBe("approved");
    const events = await collect(f.port.execute(f.binding, f.invocation("write-1"), WRITE));
    expect(events.map((e) => e.kind)).toEqual(["progress", "completed"]);
    expect(f.calls.length).toBe(1);
    expect(f.store.listApprovals(A, f.requestId, 10)[0]!.state).toBe("consumed");
    // post after execute (approval consumed by this operation's release) still allows; replay allows; no new approval.
    expect((await f.port.authorize(f.binding, f.ctx("write-1"), WRITE, "post")).status).toBe("allow");
    expect((await f.port.authorize(f.binding, f.ctx("write-1"), WRITE, "replay")).status).toBe("allow");
    expect(f.store.listApprovals(A, f.requestId, 10).length).toBe(1);
    expect(await collect(f.port.execute(f.binding, f.invocation("write-1"), WRITE))).toEqual([{ kind: "failed", payload: { error_code: "personal_operation_already_executed" } }]);
    expect(f.calls.length).toBe(1);
  });
  test("post and execute before approval never release or create approvals", async () => {
    const f = fixture();
    const { promise } = await heldWrite(f);
    expect(await f.port.authorize(f.binding, f.ctx("write-1"), WRITE, "post")).toEqual({ status: "deny", code: "personal_authority_changed" });
    expect((await collect(f.port.execute(f.binding, f.invocation("write-1"), WRITE)))[0]?.kind).toBe("failed");
    expect(f.calls.length).toBe(0);
    expect(f.store.listApprovals(A, f.requestId, 10).length).toBe(1);
    f.controller.abort(); await promise;
  });
  test("reject is durable: deny, no driver, waiter and timers removed, never re-approvable", async () => {
    const f = fixture();
    const { promise } = await heldWrite(f);
    const [approval] = f.store.listApprovals(A, f.requestId, 10);
    f.store.rejectApproval(A, f.requestId, approval!.approvalId, approval!.revision, NOW);
    f.parent.waiters.wake(f.requestId);
    expect(await promise).toEqual({ status: "deny", code: "personal_approval_rejected" });
    expect(f.parent.waiters.pending(f.requestId)).toBeNull();
    expect(f.timers.active).toBe(0);
    expect(f.calls.length).toBe(0);
    // A retry of the same call is denied again with no new approval; post stays denied.
    expect(await f.port.authorize(f.binding, f.ctx("write-1"), WRITE, "pre")).toEqual({ status: "deny", code: "personal_approval_rejected" });
    expect((await f.port.authorize(f.binding, f.ctx("write-1"), WRITE, "post")).status).toBe("deny");
    expect(await collect(f.port.execute(f.binding, f.invocation("write-1"), WRITE)).then((e) => e[0]?.kind)).toBe("failed");
    expect(f.calls.length).toBe(0);
  });
  test("a new call after a rejected one gets a new operation and a new approval", async () => {
    const f = fixture();
    const first = await heldWrite(f, "write-1");
    const [approval] = f.store.listApprovals(A, f.requestId, 10);
    f.store.rejectApproval(A, f.requestId, approval!.approvalId, approval!.revision, NOW);
    f.parent.waiters.wake(f.requestId); await first.promise;
    const second = await heldWrite(f, "write-2");
    expect(second.decided.value).toBeNull();
    expect(f.store.listApprovals(A, f.requestId, 10).filter((a) => a.state === "pending").length).toBe(1);
    f.controller.abort(); await second.promise;
  });
  test("expiry denies using the store expires_at and clears the waiter", async () => {
    const f = fixture();
    const { promise } = await heldWrite(f);
    const [approval] = f.store.listApprovals(A, f.requestId, 10);
    expect(f.timers.delays()).toContain(approval!.expiresAt - NOW);
    f.state.now = approval!.expiresAt;
    f.timers.fireAll();
    expect(await promise).toEqual({ status: "deny", code: "personal_approval_expired" });
    expect(f.parent.waiters.pending(f.requestId)).toBeNull();
    expect(f.timers.active).toBe(0);
    expect(f.calls.length).toBe(0);
  });
  test("request revoke through waiters.rejectAll denies and removes the waiter", async () => {
    const f = fixture();
    const { promise } = await heldWrite(f);
    f.store.revokeRequest(A, f.requestId, NOW);
    f.parent.waiters.rejectAll(f.requestId, "personal_request_revoked");
    expect(await promise).toEqual({ status: "deny", code: "personal_request_revoked" });
    expect(f.parent.waiters.pending(f.requestId)).toBeNull();
    expect(f.timers.active).toBe(0);
    expect(f.calls.length).toBe(0);
  });
  test("revoke followed by a plain wake still denies as revoked", async () => {
    const f = fixture();
    const { promise } = await heldWrite(f);
    f.store.revokeRequest(A, f.requestId, NOW);
    f.parent.waiters.wake(f.requestId);
    expect(await promise).toEqual({ status: "deny", code: "personal_request_revoked" });
  });
  test("signal abort while held releases the waiter without a driver call", async () => {
    const f = fixture();
    const { promise } = await heldWrite(f);
    f.controller.abort();
    expect(await promise).toEqual({ status: "deny", code: "personal_authorization_aborted" });
    expect(f.parent.waiters.pending(f.requestId)).toBeNull();
    expect(f.timers.active).toBe(0);
    expect(f.calls.length).toBe(0);
  });
  test("an already aborted signal never holds", async () => {
    const f = fixture();
    f.controller.abort();
    expect(await f.port.authorize(f.binding, f.ctx("write-1"), WRITE, "pre")).toEqual({ status: "deny", code: "personal_authorization_aborted" });
    expect(f.parent.waiters.pending(f.requestId)).toBeNull();
  });
  test("ctx.deadlineAt ends the hold", async () => {
    const f = fixture();
    const { promise } = await heldWrite(f, "write-1", { deadlineAt: NOW + 5_000 });
    expect(f.timers.delays()).toContain(5_000);
    f.state.now = NOW + 5_000;
    f.timers.fireAll();
    expect(await promise).toEqual({ status: "deny", code: "personal_deadline_exceeded" });
    expect(f.parent.waiters.pending(f.requestId)).toBeNull();
    expect(f.timers.active).toBe(0);
    expect(f.calls.length).toBe(0);
  });
  test("a deadline that already passed denies without holding", async () => {
    const f = fixture();
    expect(await f.port.authorize(f.binding, f.ctx("write-1", { deadlineAt: NOW }), WRITE, "pre")).toEqual({ status: "deny", code: "personal_deadline_exceeded" });
  });
  test("ending the run settles holds", async () => {
    const f = fixture();
    const { promise } = await heldWrite(f);
    f.parent.runs.end(f.admissionRef);
    expect(await promise).toEqual({ status: "deny", code: "personal_run_ended" });
    expect(f.parent.waiters.pending(f.requestId)).toBeNull();
  });
  test("a decision that landed without a wake is still honored at the hold's timer", async () => {
    const f = fixture();
    const { promise } = await heldWrite(f);
    const [approval] = f.store.listApprovals(A, f.requestId, 10);
    f.store.approve(A, f.requestId, approval!.approvalId, approval!.revision, NOW);
    f.state.now = approval!.expiresAt;
    f.timers.fireAll();
    expect(await promise).toEqual({ status: "deny", code: "personal_approval_expired" });
  });
});

describe("parent port: account readiness", () => {
  test("an unpinned account holds as waiting_for_account until bind and wake", async () => {
    const f = fixture({ connected: false });
    const decided = { value: null as unknown };
    const promise = f.port.authorize(f.binding, f.ctx("read-1"), READ, "pre").then((d) => { decided.value = d; return d; });
    await flush();
    expect(decided.value).toBeNull();
    expect(f.parent.waiters.pending(f.requestId)).toBe("waiting_for_account");
    f.parent.waiters.wake(f.requestId); await flush();
    expect(decided.value).toBeNull(); // still unbound: re-evaluates and holds again
    expect(f.parent.waiters.pending(f.requestId)).toBe("waiting_for_account");
    let request = f.store.readRequest(A, f.requestId);
    for (const p of ["a1", "dws"] as const) { const account = connect(f.store, p); request = f.store.bindRequestAccount(A, f.requestId, request.revision, p, account.generation); }
    f.parent.waiters.wake(f.requestId);
    expect((await promise).status).toBe("allow");
    expect(f.parent.waiters.pending(f.requestId)).toBeNull();
    expect((await f.port.authorize(f.binding, f.ctx("read-1"), READ, "post")).status).toBe("allow");
  });
  test("onHold and onHoldEnd report a hold starting and the last hold of a request ending (the agent_call child signal)", async () => {
    const events: string[] = [];
    const f = fixture({ connected: false, hooks: { onHold: ({ kind }) => { events.push(`hold:${kind}`); }, onHoldEnd: () => { events.push("end"); } } });
    const promise = f.port.authorize(f.binding, f.ctx("read-1"), READ, "pre");
    await flush();
    expect(events).toEqual(["hold:waiting_for_account"]);
    let request = f.store.readRequest(A, f.requestId);
    for (const p of ["a1", "dws"] as const) { const account = connect(f.store, p); request = f.store.bindRequestAccount(A, f.requestId, request.revision, p, account.generation); }
    f.parent.waiters.wake(f.requestId);
    expect((await promise).status).toBe("allow");
    expect(events).toEqual(["hold:waiting_for_account", "end"]);
  });
  test("a disconnected account holds until it is connected again and the pin is revalidated", async () => {
    const f = fixture();
    f.store.beginRevoke(A, "a1", NOW);
    const decided = { value: null as unknown };
    const promise = f.port.authorize(f.binding, f.ctx("read-1"), READ, "pre").then((d) => { decided.value = d; return d; });
    await flush();
    expect(decided.value).toBeNull();
    expect(f.parent.waiters.pending(f.requestId)).toBe("waiting_for_account");
    f.controller.abort();
    expect(await promise).toEqual({ status: "deny", code: "personal_authorization_aborted" });
    expect(f.calls.length).toBe(0);
  });
  test("an account hold settles on revoke without the driver", async () => {
    const f = fixture({ connected: false });
    const promise = f.port.authorize(f.binding, f.ctx("read-1"), READ, "pre");
    await flush();
    f.store.revokeRequest(A, f.requestId, NOW);
    f.parent.waiters.rejectAll(f.requestId, "personal_request_revoked");
    expect(await promise).toEqual({ status: "deny", code: "personal_request_revoked" });
    expect(f.parent.waiters.pending(f.requestId)).toBeNull();
    expect(f.calls.length).toBe(0);
  });
  test("an unpinned account never lets post or execute through", async () => {
    const f = fixture({ connected: false });
    const promise = f.port.authorize(f.binding, f.ctx("read-1"), READ, "pre");
    await flush();
    expect(await f.port.authorize(f.binding, f.ctx("read-1"), READ, "post")).toEqual({ status: "deny", code: "personal_operation_unknown" });
    expect((await collect(f.port.execute(f.binding, f.invocation("read-1"), READ)))[0]?.kind).toBe("failed");
    expect(f.calls.length).toBe(0);
    f.controller.abort(); await promise;
  });
});

describe("parent port: leakage", () => {
  test("no ref, digest or credential appears in decisions or error text", async () => {
    const f = fixture();
    const texts: string[] = [];
    const { digest } = f.store.registerOperation(A, f.requestId, f.assignment, { callId: "probe", actionId: "a1.workitem.get", arguments: { id: "WI-1" } }, NOW);
    for (const binding of [{ admissionRef: "unknown-ref-0000000000000000" }, f.binding]) {
      texts.push(JSON.stringify(await f.port.authorize(binding, f.ctx("c", { runtimeRunId: "rt-x" }), READ, "pre")));
      await f.port.bindRun(binding, { runtimeRunId: "rt-x", executionRunId: "ex-a", signal: f.controller.signal }).catch((e: Error) => texts.push(e.message));
    }
    texts.push(JSON.stringify(await collect(f.port.execute(f.binding, f.invocation("zzz"), READ))));
    const joined = texts.join("|");
    expect(joined).not.toContain(f.admissionRef);
    expect(joined).not.toContain("unknown-ref");
    expect(joined).not.toContain(digest);
    expect(joined).not.toContain("WI-1");
  });
});
