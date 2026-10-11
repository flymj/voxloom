import { installAccountTestPlugin, removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlError, PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import type { PersonalProviderClaim, PersonalProcessIntent } from "../src/accounts/personal-tools/model.ts";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const NOW = 1_700_000_000_000;
const identity = { subjectId: "person", organizationId: "org", displayName: "Alice" };
const capabilities = [{ id: "dws" as const, ready: true, reason: null }];
const assignment = { runtimeRunId: "runtime", executionRunId: "execution", processGeneration: 1 };
const stores: PersonalControlStore[] = [];
const roots: string[] = [];
function open(path: string, enabled = () => true) {
  const store = PersonalControlStore.open(path, { isUserEnabled: enabled }); stores.push(store); return store;
}
function fixture() {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "personal-claims-test-"))); roots.push(path);
  let enabled = true;
  const store = open(path, () => enabled);installAccountTestPlugin(store,A,"a1"); installAccountTestPlugin(store,A,"dws"); installAccountTestPlugin(store,B,"dws");
  return { path, store, disable: () => { enabled = false; } };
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
function auth(store: PersonalControlStore) {
  const claim = store.claimProvider(A, "dws", "auth", NOW);
  const candidate = store.beginCandidate(claim, "login", NOW);
  return { claim, generation: candidate.generation };
}
function connect(store: PersonalControlStore) {
  const { claim, generation } = auth(store);
  store.activateCandidate(claim, "login", generation, identity, capabilities, NOW);
  store.releaseClaim(claim);
  return generation;
}
function runtimeFixture(store: PersonalControlStore, requestId: string, logical = { runtimeRunId: assignment.runtimeRunId, executionRunId: assignment.executionRunId }) {
  const claim = store.reserveRuntimeStart(A, requestId, store.readRequest(A, requestId).revision, NOW);
  const connection = {};
  store.startReservedRuntime(claim, randomUUID, NOW); // Synthetic STORE-only opaque handle.
  store.bindReservedRuntime(claim, connection, logical, NOW);
  return store.assertRuntimeConnection(claim, connection).assignment;
}
function operation(store: PersonalControlStore, bothProviders = false) {
  connect(store);
  const request = store.admitRequest(A, {
    source: { provider: "web", connectionScope: "web", conversationId: "conversation", messageId: randomUUID() },
    agent: { ownerAccountId: A, agentId: "agent", revision: 1 }, input: "create todo",
    policy: { revision: 1, catalogRevision: 1, actionIds: bothProviders ? ["dws.todo.self.create", "a1.workitem.get"] : ["dws.todo.self.create"] }, idempotencyKey: randomUUID(),
  }, NOW);
  expect(runtimeFixture(store, request.requestId)).toEqual(assignment);
  const op = store.registerOperation(A, request.requestId, assignment,
    { callId: "call", actionId: "dws.todo.self.create", arguments: { title: "PRIVATE_BODY" } }, NOW);
  const approval = store.createApproval(A, request.requestId, op.operationId, assignment, NOW);
  const claim = store.claimProvider(A, "dws", "operation", NOW);
  // Browser approval remains possible while the provider is reserved.
  store.approve(A, request.requestId, approval.approvalId, 1, NOW);
  const arm = () => store.armOperation(claim, request.requestId, op.operationId, assignment, op.revision, approval.approvalId, NOW);
  return { claim, request, op, approval, arm };
}
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const path of roots.splice(0)) removeAccountTestRoot(path);
});

describe("durable provider claims", () => {
  test("only opaque same-store handles own a slot; fences are independent and never TTL stolen", () => {
    const { store, path } = fixture();
    expect(typeof store.claimProvider).toBe("function");
    const other = open(path);
    const claim = store.claimProvider(A, "dws", "auth", NOW);
    for (const fake of [{}, { ...claim }, JSON.parse(JSON.stringify(claim)), new Proxy(claim, {})]) {
      denied(() => store.releaseClaim(fake as PersonalProviderClaim), "INVALID_INPUT");
    }
    denied(() => other.releaseClaim(claim), "INVALID_INPUT");
    denied(() => other.beginCandidate(claim, "borrowed", NOW), "INVALID_INPUT");
    denied(() => other.claimProvider(A, "dws", "health", Number.MAX_SAFE_INTEGER));
    const differentProvider = other.claimProvider(A, "a1", "operation", NOW);
    const differentUser = other.claimProvider(B, "dws", "auth", NOW);
    other.releaseClaim(differentProvider); other.releaseClaim(differentUser);
    store.releaseClaim(claim);
    denied(() => store.beginCandidate(claim, "released", NOW));
    const next = other.claimProvider(A, "dws", "auth", NOW);
    inspect(path, (db) => {
      expect(db.query("SELECT fence FROM personal_provider_claims WHERE user_id=? AND provider=? ORDER BY fence").all(A, "dws")).toEqual([{ fence: 1 }, { fence: 2 }]);
      expect(db.query("SELECT counter FROM personal_accounts WHERE user_id=? AND provider=?").get(A, "dws")).toEqual({ counter: 0 });
    });
    other.releaseClaim(next);
  });

  test("closing a parent leaves its orphan durable and a new parent cannot adopt it", () => {
    const { store, path } = fixture(); const { claim, generation } = auth(store);
    const intent = store.armCandidate(claim, "login", generation, NOW);
    store.close(); const other = open(path);
    denied(() => other.claimProvider(A, "dws", "auth", NOW + 1_000_000));
    denied(() => other.acknowledgeClaimClosed(intent), "INVALID_INPUT");
    denied(() => other.startClaimedProcess(intent, randomUUID), "INVALID_INPUT");
    const revoke = other.beginRevoke(A, "dws", NOW);
    denied(() => other.finishRevoke(A, "dws", revoke.generation, NOW));
  });

  test("two independent process parents race for one durable slot and increment once", async () => {
    const { path } = fixture();
    const modulePath = new URL("../src/accounts/personal-tools/control-store.ts", import.meta.url).pathname;
    const children = [0, 1].map(() => Bun.spawn([process.execPath, "-e", `
      import { PersonalControlStore } from ${JSON.stringify(modulePath)};
      const store = PersonalControlStore.open(${JSON.stringify(path)}, { isUserEnabled: () => true });
      console.log("ready");
      for await (const chunk of Bun.stdin.stream()) {
        try { store.claimProvider(${JSON.stringify(A)}, "dws", "auth", ${NOW}); console.log("claimed"); }
        catch (error) { console.log(error.code); }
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
      expect(results.sort()).toEqual(["CONFLICT", "claimed"]);
      expect(await Promise.all(children.map((child) => child.exited))).toEqual([0, 0]);
      inspect(path, (db) => {
        expect(db.query("SELECT fence FROM personal_provider_claims").all()).toEqual([{ fence: 1 }]);
        expect(db.query("SELECT counter FROM personal_provider_fences").all()).toEqual([{ counter: 1 }]);
      });
    } finally { readers.forEach((r) => r.releaseLock()); children.forEach((c) => c.kill()); }
  });
});

describe("claim-bound account lifecycle", () => {
  test("candidate cannot be superseded, published, cancelled or released before positive cleanup", () => {
    const { store, path } = fixture(); const oldGeneration = connect(store);
    const { claim, generation } = auth(store); const other = open(path);
    expect(generation).toBeGreaterThan(oldGeneration);
    denied(() => store.beginCandidate(claim, "supersede", NOW));
    denied(() => other.claimProvider(A, "dws", "auth", NOW));
    denied(() => store.releaseClaim(claim));
    const first = store.armCandidate(claim, "login", generation, NOW);
    denied(() => store.armCandidate(claim, "login", generation, NOW));
    denied(() => store.activateCandidate(claim, "login", generation, identity, capabilities, NOW));
    denied(() => store.cancelCandidate(claim, "login", generation, NOW));
    store.startClaimedProcess(first, randomUUID, NOW);
    store.acknowledgeClaimClosed(first);
    const second = store.armCandidate(claim, "login", generation, NOW);
    store.markClaimCleanupPending(second);
    denied(() => store.releaseClaim(claim));
    denied(() => store.startClaimedProcess(second, randomUUID, NOW));
    // Trusted fixture's positive no-process proof; never an HTTP-supplied boolean.
    store.acknowledgeClaimClosed(second);
    store.cancelCandidate(claim, "login", generation, NOW);
    expect(store.accounts(A)[1]?.generation).toBe(oldGeneration);
    denied(() => store.beginCandidate(claim, "sealed", NOW));
    store.releaseClaim(claim);
    const next = auth(store);
    store.activateCandidate(next.claim, "login", next.generation, identity, capabilities, NOW);
    denied(() => store.armCandidate(next.claim, "login", next.generation, NOW));
    store.releaseClaim(next.claim);
  });

  test("disabled candidate cleanup needs no re-enable and preserves the prior active binding", () => {
    const { store, path, disable } = fixture(); connect(store);
    const active = store.accounts(A)[1]!;
    const { claim, generation } = auth(store);
    const intent = store.armCandidate(claim, "login", generation, NOW);
    store.startClaimedProcess(intent, randomUUID, NOW);
    disable();
    expect(store.readClaimAuthority(intent)).toBe("cancel");
    store.acknowledgeClaimClosed(intent);
    expect(() => store.cancelCandidate(claim, "login", generation, NOW)).not.toThrow();
    store.releaseClaim(claim);
    inspect(path, (db) => {
      expect(db.query(`SELECT generation,state,identity_json,capabilities_json,checked_at,attempt_id,candidate_generation
        FROM personal_accounts WHERE user_id=? AND provider='dws'`).get(A)).toEqual({
        generation: active.generation, state: active.state, identity_json: JSON.stringify(active.identity),
        capabilities_json: JSON.stringify(active.capabilities), checked_at: active.checkedAt,
        attempt_id: null, candidate_generation: null,
      });
      expect(db.query("SELECT ticket FROM personal_provider_claims WHERE released_at IS NULL").all()).toEqual([]);
    });
    denied(() => store.beginCandidate(claim, "new", NOW), "NOT_FOUND");
    denied(() => store.armCandidate(claim, "login", generation, NOW), "NOT_FOUND");
    denied(() => store.activateCandidate(claim, "login", generation, identity, capabilities, NOW), "NOT_FOUND");
    denied(() => store.claimProvider(A, "dws", "auth", NOW), "NOT_FOUND");
  });

  test("disabled cancellation still requires the exact owner candidate and positive child closure", () => {
    const { store, path, disable } = fixture(); const { claim, generation } = auth(store);
    const intent = store.armCandidate(claim, "login", generation, NOW);
    store.startClaimedProcess(intent, randomUUID, NOW);
    const other = open(path, () => false);
    disable(); store.markClaimCleanupPending(intent);
    const before = inspect(path, (db) => db.query("SELECT * FROM personal_accounts").all());
    denied(() => store.cancelCandidate(claim, "login", generation, NOW));
    denied(() => store.releaseClaim(claim));
    expect(inspect(path, (db) => db.query("SELECT * FROM personal_accounts").all())).toEqual(before);
    store.acknowledgeClaimClosed(intent);
    denied(() => other.cancelCandidate(claim, "login", generation, NOW), "INVALID_INPUT");
    denied(() => store.cancelCandidate({ ...claim } as PersonalProviderClaim, "login", generation, NOW), "INVALID_INPUT");
    denied(() => store.cancelCandidate(claim, "other", generation, NOW));
    denied(() => store.cancelCandidate(claim, "login", generation + 1, NOW));
    store.cancelCandidate(claim, "login", generation, NOW); store.releaseClaim(claim);
    expect(inspect(path, (db) => db.query("SELECT state,identity_json,attempt_id FROM personal_accounts").get()))
      .toEqual({ state: "not_connected", identity_json: null, attempt_id: null });
  });

  test("wrong purpose cannot mutate auth and revoked late publish cannot grant authority", () => {
    const { store, path } = fixture();
    const health = store.claimProvider(A, "dws", "health", NOW);
    denied(() => store.beginCandidate(health, "login", NOW)); store.releaseClaim(health);
    const { claim, generation } = auth(store); const intent = store.armCandidate(claim, "login", generation, NOW);
    const other = open(path); const revoke = other.beginRevoke(A, "dws", NOW);
    denied(() => store.activateCandidate(claim, "login", generation, identity, capabilities, NOW));
    denied(() => store.cancelCandidate(claim, "login", generation, NOW));
    denied(() => other.finishRevoke(A, "dws", revoke.generation, NOW));
    store.acknowledgeClaimClosed(intent); store.releaseClaim(claim);
    expect(other.finishRevoke(A, "dws", revoke.generation, NOW).state).toBe("not_connected");
  });

  test.each(["unavailable", "subjectId", "organizationId", "verified"])("health %s never rotates generation or silently changes principal", (kind) => {
    const { store } = fixture(); const generation = connect(store);
    const claim = store.claimProvider(A, "dws", "health", NOW);
    const intent = store.armHealth(claim, generation, NOW);
    denied(() => store.recordHealth(claim, generation, { status: "unavailable" }, NOW));
    store.acknowledgeClaimClosed(intent);
    denied(() => store.recordHealth(claim, generation + 1, { status: "unavailable" }, NOW));
    const result = kind === "unavailable" ? { status: "unavailable" as const } : {
      status: "verified" as const, identity: kind === "verified" ? identity : { ...identity, [kind]: "changed" }, capabilities,
    };
    const account = store.recordHealth(claim, generation, result, NOW + 1);
    expect(account.generation).toBe(generation); expect(account.identity).toEqual(identity);
    expect(account.capabilities[0]?.ready).toBe(kind === "verified");
    denied(() => store.recordHealth(claim, generation, result, NOW));
    store.releaseClaim(claim);
  });
});

describe("atomic arm and synchronous spawn gate", () => {
  test("late arm SQL failure rolls back both release and approval consumption", () => {
    const { store, path } = fixture(); const { arm, op, request, approval } = operation(store);
    inspect(path, (db) => db.exec(`CREATE TRIGGER reject_arm BEFORE INSERT ON personal_process_intents
      BEGIN SELECT RAISE(ABORT, 'injected'); END`));
    denied(arm, "UNAVAILABLE");
    expect(store.readOperation(A, request.requestId, op.operationId)).toEqual(op);
    inspect(path, (db) => {
      expect(db.query("SELECT state,revision FROM personal_approvals WHERE approval_id=?").get(approval.approvalId)).toEqual({ state: "approved", revision: 2 });
      expect(db.query("SELECT * FROM personal_process_intents").all()).toEqual([]);
      expect(db.query("SELECT phase FROM personal_provider_claims WHERE released_at IS NULL").get()).toEqual({ phase: "reserved" });
      db.exec("DROP TRIGGER reject_arm");
    });
    const intent = arm();
    expect(store.readClaimAuthority(intent)).toBe("allowed");
    denied(arm);
    inspect(path, (db) => expect(JSON.stringify(db.query("SELECT * FROM personal_process_intents").all())).not.toContain("PRIVATE_BODY"));
  });

  test.each(["at_expiry", "after_expiry", "before_approval"])("first write start %s rejects without restoring burned authority", (kind) => {
    const { store, path } = fixture(); const { arm, claim, request, op, approval } = operation(store);
    const intent = arm();
    const released = store.readOperation(A, request.requestId, op.operationId);
    const consumed = inspect(path, (db) => db.query("SELECT * FROM personal_approvals WHERE approval_id=?").get(approval.approvalId));
    const startAt = kind === "before_approval" ? approval.createdAt - 1 : approval.expiresAt + (kind === "after_expiry" ? 1 : 0);
    let starts = 0;
    denied(() => store.startClaimedProcess(intent, () => { starts++; return randomUUID(); }, startAt));
    expect(starts).toBe(0);
    expect(store.readOperation(A, request.requestId, op.operationId)).toEqual(released);
    inspect(path, (db) => {
      expect(db.query("SELECT * FROM personal_approvals WHERE approval_id=?").get(approval.approvalId)).toEqual(consumed);
      expect(db.query("SELECT phase,supervisor_handle,closed_at FROM personal_process_intents").get())
        .toEqual({ phase: "armed", supervisor_handle: null, closed_at: null });
    });
    denied(arm);
    store.acknowledgeClaimClosed(intent); store.releaseClaim(claim);
    const nextClaim = store.claimProvider(A, "dws", "operation", NOW);
    denied(() => store.armOperation(nextClaim, request.requestId, op.operationId, assignment, released.revision, approval.approvalId, NOW));
  });

  test("a valid first start does not turn the approval expiry into an ongoing process lease", () => {
    const { store } = fixture(); const { arm, approval } = operation(store); const intent = arm();
    const supervisor = randomUUID();
    expect(store.startClaimedProcess(intent, () => supervisor, approval.expiresAt - 1)).toBe(supervisor);
    // The fixture's approval is already expired by the real authority-read clock.
    expect(Date.now()).toBeGreaterThan(approval.expiresAt);
    expect(store.readClaimAuthority(intent)).toBe("allowed");
  });

  test.each(["provider", "task"])("%s revoke wins: callback never runs; consumed approval is retained", (kind) => {
    const { store, path } = fixture(); const { arm, request, approval } = operation(store); const intent = arm();
    const before = inspect(path, (db) => db.query("SELECT * FROM personal_approvals WHERE approval_id=?").get(approval.approvalId));
    const other = open(path);
    if (kind === "provider") other.beginRevoke(A, "dws", NOW); else other.revokeRequest(A, request.requestId, NOW);
    let starts = 0;
    denied(() => store.startClaimedProcess(intent, () => { starts++; return randomUUID(); }, NOW));
    expect(starts).toBe(0); expect(store.readClaimAuthority(intent)).toBe("cancel");
    inspect(path, (db) => expect(db.query("SELECT * FROM personal_approvals WHERE approval_id=?").get(approval.approvalId)).toEqual(before));
  });

  test.each(["reserved", "armed", "spawned"])("revoking closed task A does not poison the fresh %s claim for task B", (phase) => {
    const { store, path } = fixture(); const taskA = operation(store);
    const intentA = taskA.arm();
    store.startClaimedProcess(intentA, randomUUID, NOW); store.acknowledgeClaimClosed(intentA);
    const taskB = store.admitRequest(A, {
      source: { ...taskA.request.source, messageId: randomUUID() }, agent: taskA.request.agent,
      input: "create another todo", policy: taskA.request.policy, idempotencyKey: randomUUID(),
    }, NOW);
    const runtimeB = runtimeFixture(store, taskB.requestId, { runtimeRunId: "runtime-b", executionRunId: "execution-b" });
    const opB = store.registerOperation(A, taskB.requestId, runtimeB,
      { callId: "call-b", actionId: "dws.todo.self.create", arguments: { title: "NEXT_BODY" } }, NOW);
    const approvalB = store.createApproval(A, taskB.requestId, opB.operationId, runtimeB, NOW);
    store.approve(A, taskB.requestId, approvalB.approvalId, approvalB.revision, NOW);
    store.releaseClaim(taskA.claim);
    const claimB = store.claimProvider(A, "dws", "operation", NOW);
    const armB = () => store.armOperation(claimB, taskB.requestId, opB.operationId, runtimeB, opB.revision, approvalB.approvalId, NOW);
    let intentB = phase === "reserved" ? undefined : armB();
    let starts = 0;
    const startB = () => { starts++; return randomUUID(); };
    if (phase === "spawned") store.startClaimedProcess(intentB!, startB, NOW);
    const other = open(path);
    other.revokeRequest(A, taskA.request.requestId, NOW);
    if (!intentB) expect(() => { intentB = armB(); }).not.toThrow();
    expect(store.readClaimAuthority(intentB!)).toBe("allowed");
    if (phase !== "spawned") store.startClaimedProcess(intentB!, startB, NOW);
    expect(starts).toBe(1);
    inspect(path, (db) => {
      expect(db.query("SELECT cancel FROM personal_provider_claims WHERE released_at IS NULL").get()).toEqual({ cancel: 0 });
      expect(db.query("SELECT request_id,cancel FROM personal_process_intents").all()).toContainEqual({ request_id: taskB.requestId, cancel: 0 });
    });
    // Revoking the current task still cancels its process and cannot release an unconfirmed child.
    other.revokeRequest(A, taskB.requestId, NOW);
    expect(store.readClaimAuthority(intentB!)).toBe("cancel");
    denied(() => store.startClaimedProcess(intentB!, startB, NOW));
    expect(starts).toBe(1);
    denied(() => store.releaseClaim(claimB));
    store.acknowledgeClaimClosed(intentB!); store.releaseClaim(claimB);
  });

  test("start wins under the same SQLite gate; reads cannot observe their own uncommitted spawn", () => {
    const { store, path } = fixture(); const { arm, claim } = operation(store); const intent = arm();
    const db = new Database(join(path, "control/personal-tools.sqlite")); db.exec("PRAGMA busy_timeout=0");
    let starts = 0;
    try {
      const handle = randomUUID();
      expect(store.startClaimedProcess(intent, () => {
        starts++; expect(() => db.exec("BEGIN IMMEDIATE")).toThrow();
        expect(store.readClaimAuthority(intent)).toBe("unavailable");
        return handle;
      }, NOW)).toBe(handle);
      denied(() => store.startClaimedProcess(intent, () => { starts++; return randomUUID(); }, NOW));
      expect(starts).toBe(1);
      const other = open(path); other.beginRevoke(A, "dws", NOW);
      expect(store.readClaimAuthority(intent)).toBe("cancel");
      denied(() => store.releaseClaim(claim));
      store.acknowledgeClaimClosed(intent); store.releaseClaim(claim);
    } finally { db.close(); }
  });

  test.each(["direct", "bound"])("obvious %s async callbacks are refused before invocation", (kind) => {
    const { store } = fixture(); const { arm } = operation(store); const intent = arm();
    let starts = 0;
    const asyncStart = async () => { starts++; return randomUUID(); };
    const callback = kind === "bound" ? asyncStart.bind(null) : asyncStart;
    denied(() => store.startClaimedProcess(intent, callback as unknown as () => string, NOW), "INVALID_INPUT");
    expect(starts).toBe(0);
    expect(store.readClaimAuthority(intent)).toBe("allowed");
  });

  test.each(["throw", "malformed", "promise", "thenable", "commit"])("%s failure permanently latches start and preserves the durable arm", (kind) => {
    const { store, path } = fixture(); const { arm, claim } = operation(store); const intent = arm();
    if (kind === "commit") inspect(path, (db) => db.exec(`
      CREATE TABLE proof_parent(id INTEGER PRIMARY KEY);
      CREATE TABLE proof_child(id INTEGER REFERENCES proof_parent(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER fail_commit AFTER UPDATE OF supervisor_handle ON personal_process_intents
      BEGIN INSERT INTO proof_child VALUES(1); END;
    `));
    let starts = 0;
    const callback = () => { starts++; if (kind === "throw") throw new Error("private failure");
      if (kind === "malformed") return "123";
      if (kind === "promise") return Promise.resolve(randomUUID()) as unknown as string;
      if (kind === "thenable") return { then() { throw new Error("must not await"); } } as unknown as string;
      return randomUUID(); };
    expect(() => store.startClaimedProcess(intent, callback, NOW)).toThrow(PersonalControlError);
    denied(() => store.startClaimedProcess(intent, callback, NOW));
    expect(starts).toBe(1);
    inspect(path, (db) => expect(db.query("SELECT phase,supervisor_handle,closed_at FROM personal_process_intents").get())
      .toEqual({ phase: "armed", supervisor_handle: null, closed_at: null }));
    denied(() => store.releaseClaim(claim));
    store.markClaimCleanupPending(intent); denied(() => store.releaseClaim(claim));
    store.acknowledgeClaimClosed(intent); store.releaseClaim(claim);
  });

  test("disabled owner may acknowledge/release cleanup, never begin/arm/activate; finish waits for the claim", () => {
    const { store, disable, path } = fixture(); const { claim, generation } = auth(store);
    const intent = store.armCandidate(claim, "login", generation, NOW);
    const other = open(path); const revoke = other.beginRevoke(A, "dws", NOW);
    disable();
    denied(() => store.beginCandidate(claim, "new", NOW), "NOT_FOUND");
    denied(() => store.armCandidate(claim, "login", generation, NOW), "NOT_FOUND");
    denied(() => store.activateCandidate(claim, "login", generation, identity, capabilities, NOW), "NOT_FOUND");
    denied(() => store.startClaimedProcess(intent, randomUUID, NOW), "NOT_FOUND");
    denied(() => store.claimProvider(A, "a1", "operation", NOW), "NOT_FOUND");
    denied(() => store.finishRevoke(A, "dws", revoke.generation, NOW));
    denied(() => store.acknowledgeClaimClosed({ ...intent } as PersonalProcessIntent), "INVALID_INPUT");
    denied(() => other.acknowledgeClaimClosed(intent), "INVALID_INPUT");
    store.markClaimCleanupPending(intent); store.acknowledgeClaimClosed(intent); store.releaseClaim(claim);
    expect(store.finishRevoke(A, "dws", revoke.generation, NOW).state).toBe("not_connected");
  });

  test.each(["armed", "spawned"])("DWS %s authority survives another parent's A1 first bind and revalidation", (phase) => {
    const { store, path } = fixture(); const { arm, claim, request, op, approval } = operation(store, true);
    const intent = arm(); const other = open(path);
    const released = store.readOperation(A, request.requestId, op.operationId);
    const consumed = inspect(path, (db) => db.query("SELECT * FROM personal_approvals WHERE approval_id=?").get(approval.approvalId));
    if (phase === "spawned") store.startClaimedProcess(intent, randomUUID, NOW);
    const connectA1 = () => {
      const authClaim = other.claimProvider(A, "a1", "auth", NOW);
      const { generation } = other.beginCandidate(authClaim, "a1-login", NOW);
      other.activateCandidate(authClaim, "a1-login", generation, identity,
        [{ id: "a1", ready: true, reason: null }, { id: "acode", ready: true, reason: null }], NOW);
      other.releaseClaim(authClaim); return generation;
    };
    let current = other.readRequest(A, request.requestId);
    current = other.bindRequestAccount(A, request.requestId, current.revision, "a1", connectA1());
    expect(store.readClaimAuthority(intent)).toBe("allowed");
    other.revalidateRequestAccount(A, request.requestId, current.revision, "a1", connectA1());
    expect(store.readClaimAuthority(intent)).toBe("allowed");
    expect(store.readOperation(A, request.requestId, op.operationId)).toEqual(released);
    inspect(path, (db) => expect(db.query("SELECT * FROM personal_approvals WHERE approval_id=?").get(approval.approvalId)).toEqual(consumed));
    denied(() => other.claimProvider(A, "dws", "auth", NOW));
    if (phase === "armed") store.startClaimedProcess(intent, randomUUID, NOW);
    store.acknowledgeClaimClosed(intent); store.releaseClaim(claim);
  });

  test.each(["call", "assignment", "task", "policy", "capability", "generation", "provider_pin", "approval", "missing_approval", "claim_cancel", "intent_cancel", "fence"])(
    "armed %s drift cancels authority and cannot invoke start", (kind) => {
      const { store, path } = fixture(); const { arm, request, op, approval } = operation(store); const intent = arm();
      inspect(path, (db) => {
        switch (kind) {
          case "call": db.query("UPDATE personal_operations SET call_id='changed' WHERE operation_id=?").run(op.operationId); break;
          case "assignment": db.query("UPDATE personal_requests SET runtime_json=? WHERE request_id=?")
            .run(JSON.stringify({ ...assignment, processGeneration: 2 }), request.requestId); break;
          case "task": db.query("UPDATE personal_requests SET input='changed' WHERE request_id=?").run(request.requestId); break;
          case "policy": db.query("UPDATE personal_requests SET policy_json=? WHERE request_id=?")
            .run(JSON.stringify({ ...request.policy, revision: 2 }), request.requestId); break;
          case "capability": db.query("UPDATE personal_accounts SET capabilities_json=? WHERE user_id=? AND provider='dws'")
            .run(JSON.stringify([{ id: "dws", ready: false, reason: "unavailable" }]), A); break;
          case "generation": db.query("UPDATE personal_accounts SET counter=counter+1,generation=generation+1 WHERE user_id=? AND provider='dws'").run(A); break;
          case "provider_pin": db.query("UPDATE personal_request_accounts SET identity_json=? WHERE request_id=? AND provider='dws'")
            .run(JSON.stringify({ ...identity, subjectId: "different" }), request.requestId); break;
          case "approval": db.query("UPDATE personal_approvals SET operation_json='{}' WHERE approval_id=?").run(approval.approvalId); break;
          case "missing_approval": db.query("DELETE FROM personal_approvals WHERE approval_id=?").run(approval.approvalId); break;
          case "claim_cancel": db.exec("UPDATE personal_provider_claims SET cancel=1 WHERE released_at IS NULL"); break;
          case "intent_cancel": db.exec("UPDATE personal_process_intents SET cancel=1"); break;
          case "fence": db.exec("UPDATE personal_provider_fences SET counter=counter+1"); break;
        }
      });
      expect(store.readClaimAuthority(intent)).toBe("cancel");
      let starts = 0;
      expect(() => store.startClaimedProcess(intent, () => { starts++; return randomUUID(); }, NOW)).toThrow(PersonalControlError);
      expect(starts).toBe(0);
    });

  test("a reserved provider does not block intake, and read operations arm without approvals", () => {
    const { store } = fixture(); const generation = connect(store);
    const claim = store.claimProvider(A, "dws", "operation", NOW);
    const request = store.admitRequest(A, {
      source: { provider: "web", connectionScope: "web", conversationId: "read", messageId: randomUUID() },
      agent: { ownerAccountId: A, agentId: "agent", revision: 1 }, input: "read document",
      policy: { revision: 1, catalogRevision: 1, actionIds: ["dws.doc.fetch"] }, idempotencyKey: randomUUID(),
    }, NOW);
    expect(request.accountPins[0]?.generation).toBe(generation);
    expect(runtimeFixture(store, request.requestId)).toEqual(assignment);
    const op = store.registerOperation(A, request.requestId, assignment,
      { callId: "read", actionId: "dws.doc.fetch", arguments: { node: "node" } }, NOW);
    const wrong = store.claimProvider(A, "a1", "operation", NOW);
    denied(() => store.armOperation(wrong, request.requestId, op.operationId, assignment, 1, null, NOW));
    store.releaseClaim(wrong);
    const intent = store.armOperation(claim, request.requestId, op.operationId, assignment, 1, null, NOW);
    expect(store.readClaimAuthority(intent)).toBe("allowed");
    // Admission-class reads have no approval expiry to apply at first start.
    store.startClaimedProcess(intent, randomUUID, NOW + 600_000);
    store.acknowledgeClaimClosed(intent); store.releaseClaim(claim);
    const nextClaim = store.claimProvider(A, "dws", "operation", NOW);
    denied(() => store.armOperation(nextClaim, request.requestId, op.operationId, assignment, 2, null, NOW));
  });

  test("authority read handles unknown SQL failures without changing claim ownership", () => {
    const { store, path } = fixture(); const { arm } = operation(store); const intent = arm();
    inspect(path, (db) => {
      db.exec("ALTER TABLE personal_approvals RENAME TO temporarily_unavailable");
      const before = db.query("SELECT * FROM personal_provider_claims").all();
      expect(store.readClaimAuthority(intent)).toBe("unavailable");
      expect(db.query("SELECT * FROM personal_provider_claims").all()).toEqual(before);
      db.exec("ALTER TABLE temporarily_unavailable RENAME TO personal_approvals");
    });
    expect(store.readClaimAuthority(intent)).toBe("allowed");
  });

  test("authority read is nonmutating, zero-wait on busy, and distinguishes definitive cancellation", () => {
    const { store, path, disable } = fixture(); const { arm } = operation(store); const intent = arm();
    const db = new Database(join(path, "control/personal-tools.sqlite"));
    try {
      const before = db.query("SELECT * FROM personal_provider_claims").all();
      db.exec("BEGIN EXCLUSIVE");
      const start = performance.now(); expect(store.readClaimAuthority(intent)).toBe("unavailable");
      expect(performance.now() - start).toBeLessThan(100); db.exec("COMMIT");
      expect(db.query("SELECT * FROM personal_provider_claims").all()).toEqual(before);
      expect(store.readClaimAuthority(intent)).toBe("allowed");
      disable(); expect(store.readClaimAuthority(intent)).toBe("cancel");
    } finally { if (db.inTransaction) db.exec("ROLLBACK"); db.close(); }
  });
});
