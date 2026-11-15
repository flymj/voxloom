import { installAccountTestPlugin, removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlError, PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import type { PersonalOperationInput, PersonalRuntimeClaim } from "../src/accounts/personal-tools/model.ts";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const NOW = 1_700_000_000_000;
const logical = { runtimeRunId: "logical-runtime", executionRunId: "logical-execution" };
const identity = { subjectId: "person", organizationId: "org", displayName: "Alice" };
const write: PersonalOperationInput = { callId: "write", actionId: "dws.todo.self.create", arguments: { title: "private title" } };
const stores: PersonalControlStore[] = [];
const roots: string[] = [];
function open(path: string, enabled = () => true) {
  const store = PersonalControlStore.open(path, { isUserEnabled: enabled }); stores.push(store); return store;
}
function admit(store: PersonalControlStore, user = A) {
  return store.admitRequest(user, {
    source: { provider: "web", connectionScope: "web", conversationId: "conversation", messageId: randomUUID() },
    agent: { ownerAccountId: user, agentId: "agent", revision: 1 }, input: "private task input",
    policy: { revision: 1, catalogRevision: 1, actionIds: ["dws.todo.self.create", "a1.workitem.get"] }, idempotencyKey: randomUUID(),
  }, NOW);
}
function fixture(connected = false) {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "personal-runtime-claims-"))); roots.push(path);
  let enabled = true;
  const store = open(path, () => enabled);installAccountTestPlugin(store,A,"a1"); installAccountTestPlugin(store,A,"dws");
  if (connected) connect(store);
  const request = admit(store);
  return { store, path, request, disable: () => { enabled = false; } };
}
function inspect<T>(path: string, fn: (db: Database) => T): T {
  const db = new Database(join(path, "control/personal-tools.sqlite"));
  try { return fn(db); } finally { db.close(); }
}
function denied(fn: () => unknown, code: PersonalControlError["code"] = "CONFLICT") {
  let error: unknown; try { fn(); } catch (caught) { error = caught; }
  expect(error).toBeInstanceOf(PersonalControlError);
  expect((error as PersonalControlError).code).toBe(code);
}
function reserve(store: PersonalControlStore, requestId: string) {
  expect(typeof store.reserveRuntimeStart).toBe("function");
  return store.reserveRuntimeStart(A, requestId, store.readRequest(A, requestId).revision, NOW);
}
function bind(store: PersonalControlStore, requestId: string, ids = logical) {
  const claim = reserve(store, requestId); const connection = {};
  // STORE-only synthetic opaque reference. This is NOT a real process or closure proof.
  store.startReservedRuntime(claim, randomUUID, NOW);
  const request = store.bindReservedRuntime(claim, connection, ids, NOW);
  const scope = store.assertRuntimeConnection(claim, connection);
  return { claim, connection, request, assignment: scope.assignment };
}
function connectedTask() {
  const f = fixture(true);
  return { ...f, ...bind(f.store, f.request.requestId) };
}
function connect(store: PersonalControlStore, who = identity, ready = true) {
  const claim = store.claimProvider(A, "dws", "auth", NOW); const attempt = randomUUID();
  const { generation } = store.beginCandidate(claim, attempt, NOW);
  store.activateCandidate(claim, attempt, generation, who, [{ id: "dws", ready, reason: ready ? null : "unavailable" }], NOW);
  store.releaseClaim(claim); return generation;
}
function recover(f: ReturnType<typeof bind> & { store: PersonalControlStore }) {
  return f.store.beginRuntimeRecovery(A, f.request.requestId, f.assignment.processGeneration,
    f.store.readRequest(A, f.request.requestId).revision, NOW);
}
function releasedWrite(f: ReturnType<typeof connectedTask>) {
  const operation = f.store.registerOperation(A, f.request.requestId, f.assignment, write, NOW);
  const approval = f.store.createApproval(A, f.request.requestId, operation.operationId, f.assignment, NOW);
  f.store.approve(A, f.request.requestId, approval.approvalId, approval.revision, NOW);
  f.store.releaseOperation(A, f.request.requestId, operation.operationId, f.assignment, operation.revision, approval.approvalId, NOW);
  return { operation, approval };
}
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const path of roots.splice(0)) removeAccountTestRoot(path);
});

describe("per-task Runtime reservation and private binding", () => {
  test("reserve is durable before start, task-CAS guarded and independent of provider counters", () => {
    const { store, path, request } = fixture(); const other = open(path);
    const claim = reserve(store, request.requestId);
    expect(store.readRequest(A, request.requestId).revision).toBe(request.revision + 1);
    expect(store.authoritativeRequest(A, request.requestId).runtimeAssignment).toBeNull();
    denied(() => other.reserveRuntimeStart(A, request.requestId, request.revision, NOW));
    denied(() => other.reserveRuntimeStart(A, request.requestId, request.revision + 1, Number.MAX_SAFE_INTEGER));
    const nextTask = admit(store);
    denied(() => store.reserveRuntimeStart(A, nextTask.requestId, 0, NOW));
    denied(() => store.reserveRuntimeStart(B, nextTask.requestId, nextTask.revision, NOW), "NOT_FOUND");
    const auth = other.claimProvider(A, "dws", "auth", NOW); other.releaseClaim(auth);
    inspect(path, (db) => {
      expect(db.query("SELECT generation,revision,phase FROM personal_runtime_slots").all()).toEqual([{ generation: 1, revision: 1, phase: "reserved" }]);
      expect(db.query("SELECT phase,process_ref,connection_ref FROM personal_runtime_claims").get()).toEqual({ phase: "reserved", process_ref: null, connection_ref: null });
      expect(db.query("SELECT counter FROM personal_accounts").all()).toEqual([{ counter: 0 }, { counter: 0 }]);
    });
    expect(Object.isFrozen(claim)).toBe(true);
    expect((store as unknown as Record<string, unknown>).bindRuntime).toBeUndefined();
  });

  test("only same-store opaque claims can start; closing never transfers or releases occupation", () => {
    const { store, path, request } = fixture(); const claim = reserve(store, request.requestId);
    const other = open(path);
    for (const fake of [{}, { ...claim }, JSON.parse(JSON.stringify(claim)), new Proxy(claim, {})]) {
      denied(() => store.startReservedRuntime(fake as PersonalRuntimeClaim, randomUUID, NOW), "INVALID_INPUT");
    }
    denied(() => other.startReservedRuntime(claim, randomUUID, NOW), "INVALID_INPUT");
    store.close();
    denied(() => other.reserveRuntimeStart(A, request.requestId, request.revision + 1, Number.MAX_SAFE_INTEGER));
    denied(() => other.acknowledgeRuntimeClosed(claim), "INVALID_INPUT");
  });

  test("bind requires a start, captures exact object identity and returns a frozen private scope", () => {
    const { store, request } = fixture(); const claim = reserve(store, request.requestId); const connection = {};
    denied(() => store.bindReservedRuntime(claim, connection, logical, NOW));
    store.startReservedRuntime(claim, randomUUID, NOW);
    const bound = store.bindReservedRuntime(claim, connection, logical, NOW);
    expect(bound.revision).toBe(request.revision + 2);
    expect(store.bindReservedRuntime(claim, connection, logical, NOW + 1)).toEqual(bound);
    const scope = store.assertRuntimeConnection(claim, connection);
    expect(scope).toEqual({ userId: A, requestId: request.requestId, assignment: { ...logical, processGeneration: 1 } });
    expect(Object.isFrozen(scope)).toBe(true); expect(Object.isFrozen(scope.assignment)).toBe(true);
    denied(() => store.bindReservedRuntime(claim, {}, logical, NOW));
    denied(() => store.assertRuntimeConnection(claim, {}));
    denied(() => store.bindReservedRuntime(claim, connection, { ...logical, executionRunId: "changed" }, NOW));
    denied(() => store.bindReservedRuntime(claim, connection, { ...logical, runtimeRunId: "changed" }, NOW));
    const second = reserve(store, admit(store).requestId); store.startReservedRuntime(second, randomUUID, NOW);
    denied(() => store.bindReservedRuntime(second, connection, { ...logical, runtimeRunId: "another" }, NOW));
  });

  test("rejects serialized connections, proxies and logical authority hooks without evaluation", () => {
    const { store, request } = fixture(); const claim = reserve(store, request.requestId);
    store.startReservedRuntime(claim, randomUUID, NOW);
    let evaluated = false; const trap = () => { evaluated = true; throw new Error("must not run"); };
    for (const connection of [null, "connection", 123, new Proxy({}, { get: trap, getPrototypeOf: trap })]) {
      denied(() => store.bindReservedRuntime(claim, connection as object, logical, NOW), "INVALID_INPUT");
    }
    for (const ids of [{ ...logical, processGeneration: 2 }, { ...logical, userId: B }, { ...logical, runtimeRunId: "bad\n" },
      new Proxy(logical, { ownKeys: trap }), Object.defineProperty({ ...logical }, "runtimeRunId", { get: trap })]) {
      denied(() => store.bindReservedRuntime(claim, {}, ids, NOW), "INVALID_INPUT");
    }
    expect(evaluated).toBe(false);
    const connection = Object.defineProperty({}, "secret", { get: trap });
    store.bindReservedRuntime(claim, connection, logical, NOW);
    expect(store.assertRuntimeConnection(claim, connection).assignment.processGeneration).toBe(1);
    expect(evaluated).toBe(false);
  });

  test("runtimeRunId remains globally unique across task and user claims", () => {
    const { store, request } = fixture(); bind(store, request.requestId);
    for (const user of [A, B]) {
      const task = admit(store, user); const claim = store.reserveRuntimeStart(user, task.requestId, task.revision, NOW);
      store.startReservedRuntime(claim, randomUUID, NOW);
      denied(() => store.bindReservedRuntime(claim, {}, logical, NOW));
    }
  });

  test("sync start executes once under IMMEDIATE and rejects reentrant decisions", () => {
    const { store, request, path } = fixture(); const claim = reserve(store, request.requestId);
    const db = new Database(join(path, "control/personal-tools.sqlite")); db.exec("PRAGMA busy_timeout=0");
    let starts = 0;
    try {
      const handle = randomUUID();
      expect(store.startReservedRuntime(claim, () => {
        starts++; expect(() => db.exec("BEGIN IMMEDIATE")).toThrow();
        denied(() => store.close(), "UNAVAILABLE");
        denied(() => store.startReservedRuntime(claim, randomUUID, NOW), "UNAVAILABLE");
        return handle;
      }, NOW)).toBe(handle);
      denied(() => store.startReservedRuntime(claim, randomUUID, NOW));
      expect(starts).toBe(1);
      expect(db.query("SELECT phase,process_ref FROM personal_runtime_claims").get()).toEqual({ phase: "starting", process_ref: handle });
    } finally { db.close(); }
  });

  test.each(["async", "bound-async", "proxy"])("%s callback is rejected before it can start", (kind) => {
    const { store, request } = fixture(); const claim = reserve(store, request.requestId); let starts = 0;
    const start = async () => { starts++; return randomUUID(); };
    const callback = kind === "async" ? start : kind === "bound-async" ? start.bind(null) : new Proxy(() => randomUUID(), { apply() { starts++; return randomUUID(); } });
    denied(() => store.startReservedRuntime(claim, callback as () => string, NOW), "INVALID_INPUT");
    expect(starts).toBe(0);
    store.startReservedRuntime(claim, randomUUID, NOW);
  });

  test.each(["throw", "pid", "numeric-handle", "promise", "thenable", "commit"])("%s uncertainty permanently latches start and preserves the reservation", (kind) => {
    const { store, request, path } = fixture(); const claim = reserve(store, request.requestId);
    // A deferred parent-key violation fails at COMMIT, without trigger side effects changing Bun's
    // .changes count (which would fail the earlier one-row CAS instead of actually testing COMMIT).
    if (kind === "commit") inspect(path, (db) => db.exec(`
      CREATE UNIQUE INDEX proof_resource_revision ON personal_runtime_slots(revision);
      CREATE TABLE proof_child(revision INTEGER REFERENCES personal_runtime_slots(revision) DEFERRABLE INITIALLY DEFERRED);
      INSERT INTO proof_child VALUES(1);
    `));
    let starts = 0; let evaluated = false;
    const start = () => {
      starts++;
      if (kind === "throw") throw new Error("private callback failure");
      if (kind === "pid") return 123 as unknown as string;
      if (kind === "numeric-handle") return "12345678901234567890";
      if (kind === "promise") return Promise.resolve(randomUUID()) as unknown as string;
      if (kind === "thenable") return Object.defineProperty({}, "then", { get() { evaluated = true; throw new Error("must not await"); } }) as string;
      return randomUUID();
    };
    expect(() => store.startReservedRuntime(claim, start, NOW)).toThrow(PersonalControlError);
    denied(() => store.startReservedRuntime(claim, start, NOW));
    denied(() => store.cancelReservedRuntime(claim));
    denied(() => store.bindReservedRuntime(claim, {}, logical, NOW));
    denied(() => open(path).reserveRuntimeStart(A, request.requestId, request.revision + 1, Number.MAX_SAFE_INTEGER));
    expect(starts).toBe(1); expect(evaluated).toBe(false);
    inspect(path, (db) => expect(db.query("SELECT phase,process_ref,connection_ref,closed_at FROM personal_runtime_claims").get())
      .toEqual({ phase: "reserved", process_ref: null, connection_ref: null, closed_at: null }));
  });

  test("two independent Bun parents reserve and mark exactly one start before any binding ACK", async () => {
    const { store, request, path } = fixture();
    const modulePath = new URL("../src/accounts/personal-tools/control-store.ts", import.meta.url).pathname;
    const children = [0, 1].map(() => Bun.spawn([process.execPath, "-e", `
      import { PersonalControlStore } from ${JSON.stringify(modulePath)};
      import { randomUUID } from "node:crypto";
      import { appendFileSync } from "node:fs";
      const store = PersonalControlStore.open(${JSON.stringify(path)}, { isUserEnabled: () => true });
      console.log("ready");
      for await (const chunk of Bun.stdin.stream()) {
        try {
          const claim = store.reserveRuntimeStart(${JSON.stringify(A)}, ${JSON.stringify(request.requestId)}, ${request.revision}, ${NOW});
          store.startReservedRuntime(claim, () => { appendFileSync(${JSON.stringify(join(path, "start-marker"))}, "started\\n"); return randomUUID(); }, ${NOW});
          console.log("started");
        } catch (error) { console.log(error.code); }
        store.close(); break;
      }
    `], { stdin: "pipe", stdout: "pipe", stderr: "pipe" }));
    const readers = children.map((child) => child.stdout.getReader());
    try {
      for (const chunk of await Promise.all(readers.map((reader) => reader.read()))) expect(new TextDecoder().decode(chunk.value)).toContain("ready");
      for (const child of children) { child.stdin.write("go\n"); child.stdin.end(); }
      const results = await Promise.all(readers.map(async (reader) => {
        let result = ""; for (;;) { const chunk = await reader.read(); if (chunk.done) break; result += new TextDecoder().decode(chunk.value); } return result.trim();
      }));
      expect(results.sort()).toEqual(["CONFLICT", "started"]);
      expect(await Promise.all(children.map((child) => child.exited))).toEqual([0, 0]);
      expect(await Bun.file(join(path, "start-marker")).text()).toBe("started\n");
      expect(store.authoritativeRequest(A, request.requestId).runtimeAssignment).toBeNull();
      denied(() => store.reserveRuntimeStart(A, request.requestId, request.revision + 1, Number.MAX_SAFE_INTEGER));
      inspect(path, (db) => expect(db.query("SELECT generation,phase FROM personal_runtime_claims").all()).toEqual([{ generation: 1, phase: "starting" }]));
    } finally { readers.forEach((r) => r.releaseLock()); children.forEach((c) => c.kill()); }
  });
});

describe("verified Runtime closure and same-logical-run recovery", () => {
  test("only an unattempted reservation may cancel without process closure proof", () => {
    const { store, request, path } = fixture(); const claim = reserve(store, request.requestId);
    denied(() => store.acknowledgeRuntimeClosed(claim));
    store.cancelReservedRuntime(claim);
    denied(() => store.startReservedRuntime(claim, randomUUID, NOW));
    const other = open(path); const next = bind(other, request.requestId);
    expect(next.assignment.processGeneration).toBe(2);
    denied(() => other.cancelReservedRuntime(next.claim));
    denied(() => other.acknowledgeRuntimeClosed(next.claim));
    denied(() => store.cancelReservedRuntime(claim));
    inspect(path, (db) => expect(db.query("SELECT generation,phase FROM personal_runtime_claims ORDER BY generation").all())
      .toEqual([{ generation: 1, phase: "closed" }, { generation: 2, phase: "bound" }]));
  });

  test("recovery uses exact owner/task CAS, fences approvals and execution without revoking the task", () => {
    const f = connectedTask(); const { store, request, assignment, claim, connection, path } = f;
    const op = store.registerOperation(A, request.requestId, assignment, write, NOW);
    const approval = store.createApproval(A, request.requestId, op.operationId, assignment, NOW);
    for (const [generation, revision] of [[0, request.revision], [2, request.revision], [1, request.revision - 1]]) {
      denied(() => store.beginRuntimeRecovery(A, request.requestId, generation!, revision!, NOW), generation === 0 ? "INVALID_INPUT" : "CONFLICT");
    }
    denied(() => store.beginRuntimeRecovery(B, request.requestId, 1, request.revision, NOW), "NOT_FOUND");
    const before = inspect(path, (db) => db.query("SELECT * FROM personal_approvals").all());
    const fence = recover(f);
    expect(fence).toMatchObject({ generation: 1 });
    expect(store.readRequest(A, request.requestId)).toMatchObject({ revokedAt: null, revision: request.revision + 1 });
    for (const fn of [
      () => store.assertRuntimeConnection(claim, connection),
      () => store.bindReservedRuntime(claim, connection, logical, NOW),
      () => store.startReservedRuntime(claim, randomUUID, NOW),
      () => store.registerOperation(A, request.requestId, assignment, write, NOW),
      () => store.assertOperationActive(A, request.requestId, op.operationId, assignment),
      () => store.createApproval(A, request.requestId, op.operationId, assignment, NOW),
      () => store.approve(A, request.requestId, approval.approvalId, approval.revision, NOW),
      () => store.releaseOperation(A, request.requestId, op.operationId, assignment, op.revision, approval.approvalId, NOW),
      () => reserve(open(path), request.requestId),
    ]) denied(fn);
    expect(inspect(path, (db) => db.query("SELECT * FROM personal_approvals").all())).toEqual(before);
  });

  test("durable closure permits another parent, same IDs, fresh unreleased approvals and byte-identical released history", () => {
    const f = connectedTask(); const { store, request, assignment, path } = f;
    const { operation: released, approval: consumed } = releasedWrite(f);
    const pending = store.registerOperation(A, request.requestId, assignment, { ...write, callId: "waiting" }, NOW);
    const oldApproval = store.createApproval(A, request.requestId, pending.operationId, assignment, NOW);
    store.approve(A, request.requestId, oldApproval.approvalId, oldApproval.revision, NOW);
    const rows = () => inspect(path, (db) => ({
      operation: JSON.stringify(db.query("SELECT * FROM personal_operations WHERE operation_id=?").get(released.operationId)),
      approval: JSON.stringify(db.query("SELECT * FROM personal_approvals WHERE approval_id=?").get(consumed.approvalId)),
    }));
    const before = rows();
    const pendingBefore = inspect(path, (db) => db.query("SELECT * FROM personal_operations WHERE operation_id=?").get(pending.operationId)) as Record<string, unknown>;
    recover(f); store.acknowledgeRuntimeClosed(f.claim);
    const other = open(path); const next = bind(other, request.requestId);
    expect(next.assignment).toEqual({ ...logical, processGeneration: 2 });
    expect(rows()).toEqual(before);
    inspect(path, (db) => {
      const after = db.query("SELECT * FROM personal_operations WHERE operation_id=?").get(pending.operationId);
      expect(after).toEqual({ ...pendingBefore, runtime_json: JSON.stringify(next.assignment), revision: pending.revision + 1 });
      expect(db.query("SELECT * FROM personal_approvals WHERE approval_id=?").get(oldApproval.approvalId)).toBeNull();
      expect(db.query("SELECT generation,phase FROM personal_runtime_claims ORDER BY generation").all()).toEqual([{ generation: 1, phase: "closed" }, { generation: 2, phase: "bound" }]);
    });
    expect(next.request).toMatchObject({ requestId: request.requestId, userId: A, source: request.source, agent: request.agent, accountPins: request.accountPins, revokedAt: null });
    denied(() => store.assertRuntimeConnection(f.claim, f.connection));
    denied(() => other.assertRuntimeConnection(f.claim, f.connection), "INVALID_INPUT");
    denied(() => other.assertRuntimeConnection(next.claim, f.connection));
    denied(() => other.assertOperationActive(A, request.requestId, pending.operationId, assignment));
    denied(() => other.assertOperationActive(A, request.requestId, released.operationId, next.assignment));
    denied(() => other.releaseOperation(A, request.requestId, released.operationId, next.assignment, 2, consumed.approvalId, NOW));
    const updated = other.registerOperation(A, request.requestId, next.assignment, { ...write, callId: "waiting" }, NOW);
    expect(updated).toMatchObject({ operationId: pending.operationId, revision: pending.revision + 1 });
    const fresh = other.createApproval(A, request.requestId, pending.operationId, next.assignment, NOW);
    expect(fresh.approvalId).not.toBe(oldApproval.approvalId);
    denied(() => other.releaseOperation(A, request.requestId, updated.operationId, next.assignment, updated.revision, fresh.approvalId, NOW));
    other.approve(A, request.requestId, fresh.approvalId, fresh.revision, NOW);
    other.releaseOperation(A, request.requestId, updated.operationId, next.assignment, updated.revision, fresh.approvalId, NOW);
    expect(rows()).toEqual(before);
  });

  test("replacement refuses new logical IDs and reuse of a connection even across store instances", () => {
    const f = connectedTask(); recover(f); f.store.acknowledgeRuntimeClosed(f.claim);
    const other = open(f.path); const next = reserve(other, f.request.requestId); other.startReservedRuntime(next, randomUUID, NOW);
    denied(() => other.bindReservedRuntime(next, {}, { ...logical, runtimeRunId: "new-logical-run" }, NOW));
    denied(() => other.bindReservedRuntime(next, {}, { ...logical, executionRunId: "new-execution" }, NOW));
    denied(() => other.bindReservedRuntime(next, f.connection, logical, NOW));
    other.bindReservedRuntime(next, {}, logical, NOW);
    denied(() => f.store.acknowledgeRuntimeClosed(f.claim));
    denied(() => f.store.beginRuntimeRecovery(A, f.request.requestId, 1, other.readRequest(A, f.request.requestId).revision, NOW));
  });

  test("binding COMMIT rollback retains exact connection and logical capture, not execution authority", () => {
    const { store, path, request } = fixture(); const claim = reserve(store, request.requestId); const connection = {};
    store.startReservedRuntime(claim, randomUUID, NOW);
    inspect(path, (db) => db.exec(`
      CREATE UNIQUE INDEX proof_resource_revision ON personal_runtime_slots(revision);
      CREATE TABLE proof_child(revision INTEGER REFERENCES personal_runtime_slots(revision) DEFERRABLE INITIALLY DEFERRED);
      INSERT INTO proof_child VALUES(2);
    `));
    denied(() => store.bindReservedRuntime(claim, connection, logical, NOW), "UNAVAILABLE");
    denied(() => store.assertRuntimeConnection(claim, connection));
    inspect(path, (db) => db.exec("DROP TABLE proof_child; DROP INDEX proof_resource_revision"));
    denied(() => store.bindReservedRuntime(claim, {}, logical, NOW));
    denied(() => store.bindReservedRuntime(claim, connection, { ...logical, executionRunId: "changed" }, NOW));
    store.bindReservedRuntime(claim, connection, logical, NOW);
    expect(store.assertRuntimeConnection(claim, connection).assignment).toEqual({ ...logical, processGeneration: 1 });
  });

  test.each(["armed", "spawned"])("%s task CLI must positively close before Runtime ACK; provider claim remains reusable", (phase) => {
    const f = connectedTask(); const { store, path, request, assignment } = f;
    const op = store.registerOperation(A, request.requestId, assignment, write, NOW);
    const approval = store.createApproval(A, request.requestId, op.operationId, assignment, NOW);
    store.approve(A, request.requestId, approval.approvalId, approval.revision, NOW);
    const provider = store.claimProvider(A, "dws", "operation", NOW);
    const intent = store.armOperation(provider, request.requestId, op.operationId, assignment, op.revision, approval.approvalId, NOW);
    if (phase === "spawned") store.startClaimedProcess(intent, randomUUID, NOW);
    // An unrelated provider-auth intent is not this task's effect.
    const auth = store.claimProvider(A, "a1", "auth", NOW); const candidate = store.beginCandidate(auth, "other-auth", NOW);
    const authIntent = store.armCandidate(auth, "other-auth", candidate.generation, NOW);
    recover(f);
    expect(store.readClaimAuthority(intent)).toBe("cancel"); expect(store.readClaimAuthority(authIntent)).toBe("allowed");
    denied(() => store.startClaimedProcess(intent, randomUUID, NOW));
    denied(() => store.acknowledgeRuntimeClosed(f.claim));
    denied(() => reserve(open(path), request.requestId));
    store.markClaimCleanupPending(intent); denied(() => store.acknowledgeRuntimeClosed(f.claim));
    store.acknowledgeClaimClosed(intent); store.acknowledgeRuntimeClosed(f.claim);
    expect(bind(open(path), request.requestId).assignment.processGeneration).toBe(2);
    inspect(path, (db) => expect(db.query("SELECT cancel FROM personal_provider_claims WHERE released_at IS NULL").all()).toEqual([{ cancel: 0 }, { cancel: 0 }]));
    store.releaseClaim(provider);
    store.acknowledgeClaimClosed(authIntent); store.cancelCandidate(auth, "other-auth", candidate.generation, NOW); store.releaseClaim(auth);
  });

  test("recovery preserves closed intent history and a fresh provider claim for another task", () => {
    const f = connectedTask(); const { store, path } = f;
    let provider = store.claimProvider(A, "dws", "operation", NOW);
    const arm = (task: ReturnType<typeof bind>, callId: string) => {
      const op = store.registerOperation(A, task.request.requestId, task.assignment, { ...write, callId }, NOW);
      const review = store.createApproval(A, task.request.requestId, op.operationId, task.assignment, NOW);
      store.approve(A, task.request.requestId, review.approvalId, review.revision, NOW);
      return store.armOperation(provider, task.request.requestId, op.operationId, task.assignment, op.revision, review.approvalId, NOW);
    };
    const first = arm(f, "first"); store.startClaimedProcess(first, randomUUID, NOW); store.acknowledgeClaimClosed(first);
    const nextTask = bind(store, admit(store).requestId, { runtimeRunId: "other-runtime", executionRunId: "other-execution" });
    store.releaseClaim(provider);
    provider = store.claimProvider(A, "dws", "operation", NOW);
    const second = arm(nextTask, "second");
    const before = inspect(path, (db) => JSON.stringify(db.query("SELECT * FROM personal_process_intents").all()));
    recover(f); store.acknowledgeRuntimeClosed(f.claim);
    expect(store.readClaimAuthority(second)).toBe("allowed"); store.startClaimedProcess(second, randomUUID, NOW);
    inspect(path, (db) => {
      const rows = db.query("SELECT * FROM personal_process_intents WHERE request_id=?").all(f.request.requestId);
      expect(rows).toEqual(JSON.parse(before).filter((row: { request_id: string }) => row.request_id === f.request.requestId));
      expect(db.query("SELECT cancel FROM personal_provider_claims WHERE released_at IS NULL").get()).toEqual({ cancel: 0 });
    });
  });

  test("runtimeRoundClosable is read-only and mirrors the closure precondition", () => {
    const f = connectedTask();
    expect(f.store.runtimeRoundClosable(f.claim)).toBe(true);
    expect(f.store.runtimeRoundClosable(f.claim)).toBe(true); // no side effect
    expect(f.store.runtimeClaimPhase(f.claim)).toBe("bound");
    // An open process intent of the request (armed, not closed) makes the round unclosable, without touching it.
    const provider = f.store.claimProvider(A, "dws", "operation", NOW);
    const op = f.store.registerOperation(A, f.request.requestId, f.assignment, { ...write, callId: "open-intent" }, NOW);
    const review = f.store.createApproval(A, f.request.requestId, op.operationId, f.assignment, NOW);
    f.store.approve(A, f.request.requestId, review.approvalId, review.revision, NOW);
    const intent = f.store.armOperation(provider, f.request.requestId, op.operationId, f.assignment, op.revision, review.approvalId, NOW);
    expect(f.store.runtimeRoundClosable(f.claim)).toBe(false);
    expect(f.store.runtimeClaimPhase(f.claim)).toBe("bound");
    inspect(f.path, (db) => expect(db.query("SELECT cancel FROM personal_process_intents WHERE request_id=?").all(f.request.requestId)).toEqual([{ cancel: 0 }]));
    f.store.startClaimedProcess(intent, randomUUID, NOW); f.store.acknowledgeClaimClosed(intent); f.store.releaseClaim(provider);
    expect(f.store.runtimeRoundClosable(f.claim)).toBe(true);
    f.store.fenceRuntimeConsumers(f.claim);
    expect(f.store.runtimeRoundClosable(f.claim)).toBe(false); // cleanup_pending
    f.store.acknowledgeRuntimeClosed(f.claim);
    expect(f.store.runtimeRoundClosable(f.claim)).toBe(false); // closed
  });

  test("disabled cleanup can fence and close, but cannot start, bind, reserve or assert", () => {
    const f = connectedTask(); f.disable();
    for (const fn of [() => f.store.startReservedRuntime(f.claim, randomUUID, NOW),
      () => f.store.bindReservedRuntime(f.claim, f.connection, logical, NOW), () => f.store.assertRuntimeConnection(f.claim, f.connection),
      () => f.store.reserveRuntimeStart(A, f.request.requestId, f.request.revision, NOW)]) denied(fn, "NOT_FOUND");
    f.store.beginRuntimeRecovery(A, f.request.requestId, 1, f.request.revision, NOW);
    f.store.acknowledgeRuntimeClosed(f.claim);
    denied(() => f.store.reserveRuntimeStart(A, f.request.requestId, f.request.revision + 1, NOW), "NOT_FOUND");
    const another = fixture(); const unstarted = reserve(another.store, another.request.requestId); another.disable();
    another.store.cancelReservedRuntime(unstarted);
  });

  test("task cancellation fences the Runtime and permanently denies replacement", () => {
    const f = connectedTask(); const revoked = f.store.revokeRequest(A, f.request.requestId, NOW);
    denied(() => f.store.assertRuntimeConnection(f.claim, f.connection));
    inspect(f.path, (db) => expect(db.query("SELECT phase FROM personal_runtime_claims").get()).toEqual({ phase: "cleanup_pending" }));
    f.store.acknowledgeRuntimeClosed(f.claim);
    denied(() => open(f.path).reserveRuntimeStart(A, f.request.requestId, revoked.revision, NOW));
    expect(f.store.readRequest(A, f.request.requestId).revokedAt).toBe(NOW);
  });

  test("provider revocation does not kill the model Runtime, even before initial bind", () => {
    const { store, request } = fixture(); store.beginRevoke(A, "dws", NOW);
    const f = bind(store, request.requestId);
    expect(store.assertRuntimeConnection(f.claim, f.connection).assignment).toEqual(f.assignment);
    denied(() => store.registerOperation(A, request.requestId, f.assignment, write, NOW));
    denied(() => store.registerOperation(A, request.requestId, f.assignment, { callId: "a1", actionId: "a1.workitem.get", arguments: { id: "WI-1" } }, NOW));
  });

  test("pre-ACK start uncertainty requires original owner's explicit positive cleanup, never boot adoption", () => {
    const f = fixture(); const claim = reserve(f.store, f.request.requestId);
    denied(() => f.store.startReservedRuntime(claim, () => { throw new Error("uncertain start"); }, NOW), "UNAVAILABLE");
    const other = open(f.path);
    const current = other.readRequest(A, f.request.requestId);
    other.beginRuntimeRecovery(A, f.request.requestId, 1, current.revision, NOW);
    denied(() => other.acknowledgeRuntimeClosed(claim), "INVALID_INPUT");
    denied(() => reserve(other, f.request.requestId));
    // Trusted test assertion only: a real manager MUST retain the supervisor and await actual closure.
    f.store.acknowledgeRuntimeClosed(claim);
    expect(bind(other, f.request.requestId).assignment).toEqual({ ...logical, processGeneration: 2 });
  });
});

describe("read-only historical operation replay", () => {
  test("same-generation recovery permits disclosure; reauthentication cannot replace the captured account", () => {
    const f = connectedTask(); const { operation } = releasedWrite(f);
    recover(f); f.store.acknowledgeRuntimeClosed(f.claim);
    const other = open(f.path); const next = bind(other, f.request.requestId);
    const replay = () => other.authorizeOperationReplay(A, f.request.requestId, operation.operationId, next.claim, next.connection);
    const before = inspect(f.path, (db) => JSON.stringify(db.query("SELECT * FROM personal_operations").all()));
    expect(replay()).toMatchObject({ operationId: operation.operationId, callId: write.callId, releasedAt: NOW });
    const generation = connect(other, { ...identity, displayName: "Renamed" });
    denied(replay);
    other.revalidateRequestAccount(A, f.request.requestId, other.readRequest(A, f.request.requestId).revision, "dws", generation);
    denied(replay);
    denied(() => other.assertOperationActive(A, f.request.requestId, operation.operationId, next.assignment));
    const provider = other.claimProvider(A, "dws", "operation", NOW);
    denied(() => other.armOperation(provider, f.request.requestId, operation.operationId, next.assignment, 2, null, NOW));
    expect(inspect(f.path, (db) => JSON.stringify(db.query("SELECT * FROM personal_operations").all()))).toBe(before);
    denied(() => other.authorizeOperationReplay(A, f.request.requestId, operation.operationId, next.claim, {}));
    denied(() => other.authorizeOperationReplay(B, f.request.requestId, operation.operationId, next.claim, next.connection), "NOT_FOUND");
    denied(() => other.authorizeOperationReplay(A, f.request.requestId, operation.operationId, f.claim, f.connection), "INVALID_INPUT");
  });

  test.each(["subjectId", "organizationId", "unready", "revoked", "disabled", "task", "recovering", "unreleased"])("%s denies historical read authority", (kind) => {
    const f = connectedTask();
    const op = kind === "unreleased" ? f.store.registerOperation(A, f.request.requestId, f.assignment, write, NOW) : releasedWrite(f).operation;
    recover(f); f.store.acknowledgeRuntimeClosed(f.claim); const next = bind(f.store, f.request.requestId);
    if (kind === "subjectId" || kind === "organizationId") {
      const generation = connect(f.store, { ...identity, [kind]: "another" });
      denied(() => f.store.revalidateRequestAccount(A, f.request.requestId, next.request.revision, "dws", generation));
    } else if (kind === "unready") {
      const generation = connect(f.store, identity, false);
      f.store.revalidateRequestAccount(A, f.request.requestId, next.request.revision, "dws", generation);
    } else if (kind === "revoked") f.store.beginRevoke(A, "dws", NOW);
    else if (kind === "disabled") f.disable();
    else if (kind === "task") f.store.revokeRequest(A, f.request.requestId, NOW);
    else if (kind === "recovering") recover({ ...next, store: f.store });
    denied(() => f.store.authorizeOperationReplay(A, f.request.requestId, op.operationId, next.claim, next.connection), kind === "disabled" ? "NOT_FOUND" : "CONFLICT");
  });
});
