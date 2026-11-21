import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import type { PersonalTaskPolicy } from "../src/accounts/personal-tools/model.ts";
import { installAccountTestPlugin, removeAccountTestRoot } from "./helpers/plugin-account.ts";

const A = "11111111-1111-4111-8111-111111111111", B = "22222222-2222-4222-8222-222222222222";
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
function fixture(rehearsal = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-service-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const disabled = new Set<string>();
  let policy: PersonalTaskPolicy | null = { revision: 1, catalogRevision: 1, actionIds: ["dws.todo.self.create"] };
  const options = { platformRoot: root, rehearsal, isUserEnabled: (id: string) => !disabled.has(id), resolveAgent: () => policy };
  const service = new PersonalToolsService(options);
  cleanups.push(() => service.close());
  const input = { agent: { ownerAccountId: A, agentId: "assistant", revision: 3 }, input: "Private exact input.\n\t", idempotencyKey: randomUUID() };
  return { root, service, options, disabled, input, policy: (value: PersonalTaskPolicy | null) => { policy = value; } };
}

test("service retains exact owner input and admission across reopen without Runtime metadata", async () => {
  const f = fixture();
  const first = await f.service.createTask(A, f.input);
  expect(first).toMatchObject({ status: "unavailable", input: f.input.input, approvals: [], request: { userId: A, source: { provider: "web", connectionScope: "web:" + A, conversationId: A } } });
  expect(first.request.source.messageId).toMatch(/^[a-f0-9]{64}$/);
  expect(Object.keys(first.request)).not.toContain("input");
  expect(JSON.stringify(first)).not.toMatch(/runtimeAssignment|runtimeRunId|executionRunId|personal-service-/);
  expect(await f.service.createTask(A, f.input)).toEqual(first);
  expect(await f.service.tasks(B, 100)).toEqual([]);
  await expect(f.service.task(B, first.request.requestId)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(f.service.task(B, randomUUID())).rejects.toMatchObject({ code: "NOT_FOUND" });
  f.service.close();
  const reopened = new PersonalToolsService(f.options); cleanups.push(() => reopened.close());
  expect(await reopened.task(A, first.request.requestId)).toEqual(first);
  // List views never carry the owner-only operation summaries (detail reads only).
  const { operations: _detailOnly, ...listShape } = first;
  expect(await reopened.tasks(A, 1)).toEqual([listShape]);
  await reopened.cancelTask(A, first.request.requestId);
  await reopened.cancelTask(A, first.request.requestId);
  expect(await reopened.task(A, first.request.requestId)).toMatchObject({ status: "unavailable", request: { revokedAt: expect.any(Number) } });
});

test("service rejects changed admission or policy and unavailable policy before writing", async () => {
  const f = fixture();
  await f.service.createTask(A, f.input);
  await expect(f.service.createTask(A, { ...f.input, input: "changed" })).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(f.service.createTask(A, { ...f.input, agent: { ...f.input.agent, revision: 4 } })).rejects.toMatchObject({ code: "CONFLICT" });
  f.policy({ revision: 2, catalogRevision: 1, actionIds: ["dws.doc.search"] });
  await expect(f.service.createTask(A, f.input)).rejects.toMatchObject({ code: "CONFLICT" });
  f.policy(null);
  await expect(f.service.createTask(A, { ...f.input, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "UNAVAILABLE" });
  f.policy({ revision: 1, catalogRevision: 1, actionIds: ["unknown" as never] });
  await expect(f.service.createTask(A, { ...f.input, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  expect(await f.service.tasks(A, 100)).toHaveLength(1);
});

test("a followup refused by a cancelled task is explicitly unconsumed instead of stranded awaiting a receipt", async () => {
  const f = fixture();
  const task = await f.service.createTask(A, f.input);
  const id = task.request.requestId;
  await f.service.cancelTask(A, id);
  const followup = { id: "after-cancel", text: "Keep the SAIL ecosystem items" };
  expect(await f.service.steerChannelTask(A, id, followup)).toEqual({ status: "unconsumed", followupId: "after-cancel" });
  expect(await f.service.steerChannelTask(A, id, followup)).toEqual({ status: "unconsumed", followupId: "after-cancel" });
  await expect(f.service.steerChannelTask(B, id, followup)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(f.service.steerChannelTask(A, id, { ...followup, text: "Changed source" })).rejects.toMatchObject({ code: "CONFLICT" });
});

test("disabled caller never admits and unavailable rehearsal account hosts preserve cached states", async () => {
  const f = fixture(true); const task = await f.service.createTask(A, f.input);
  // Rehearsal explicitly omits account hosts. The real installed package permits an owned stored session,
  // while an unknown or another caller's session is refused before provider routing.
  const sessions = PersonalControlStore.open(f.root, { isUserEnabled: f.options.isUserEnabled });
  let sessionId: string;
  try { installAccountTestPlugin(sessions, A, "dws"); sessionId = sessions.reserveAuthSession(A, "dws", 60_000).session.sessionId; }
  finally { sessions.close(); }
  const before = await f.service.accounts(A);
  for (const effect of [() => f.service.authorize(A, "dws"), () => f.service.check(A, "dws"), () => f.service.revoke(A, "dws"),
    () => f.service.authSession(A, sessionId), () => f.service.callback(A, sessionId, "https://callback.invalid/"), () => f.service.cancelAuth(A, sessionId),
    () => f.service.decideApproval(A, task.request.requestId, randomUUID(), 1, "approve")]) {
    await expect(effect()).rejects.toMatchObject({ code: "UNAVAILABLE" });
  }
  // Rehearsal tasks never wait for an account, so resumption is an explicit state conflict.
  await expect(f.service.resumeTask(A, task.request.requestId, 1)).rejects.toMatchObject({ code: "CONFLICT" });
  for (const [user, id] of [[A, randomUUID()], [B, sessionId], [B, randomUUID()]] as const) {
    await expect(f.service.authSession(user, id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(f.service.callback(user, id, "https://callback.invalid/")).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(f.service.cancelAuth(user, id)).rejects.toMatchObject({ code: "NOT_FOUND" });
  }
  expect(await f.service.accounts(A)).toEqual(before);
  for (const id of [task.request.requestId, randomUUID()]) {
    await expect(f.service.resumeTask(B, id, 1)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(f.service.decideApproval(B, id, randomUUID(), 1, "approve")).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(f.service.cancelTask(B, id)).rejects.toMatchObject({ code: "NOT_FOUND" });
  }
  f.disabled.add(A);
  await expect(f.service.createTask(A, { ...f.input, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(f.service.accounts(A)).rejects.toMatchObject({ code: "NOT_FOUND" });
  f.disabled.delete(A); expect(await f.service.tasks(A, 100)).toHaveLength(1);
});

test("approval listing is bounded and owner-private with frozen review projection", async () => {
  const f = fixture();
  const store = PersonalControlStore.open(f.root, { isUserEnabled: f.options.isUserEnabled }); cleanups.push(() => store.close());
  installAccountTestPlugin(store, A, "dws");
  const claim = store.claimProvider(A, "dws", "auth"); const attempt = randomUUID();
  const candidate = store.beginCandidate(claim, attempt);
  store.activateCandidate(claim, attempt, candidate.generation, { subjectId: "caller-a", displayName: "A", organizationId: null }, [{ id: "dws", ready: true, reason: null }]); store.releaseClaim(claim);
  const task = await f.service.createTask(A, f.input);
  const runtime = store.reserveRuntimeStart(A, task.request.requestId, task.request.revision);
  const connection = {}; store.startReservedRuntime(runtime, randomUUID); store.bindReservedRuntime(runtime, connection, { runtimeRunId: "private-runtime", executionRunId: "private-execution" });
  const assignment = store.assertRuntimeConnection(runtime, connection).assignment;
  const operation = store.registerOperation(A, task.request.requestId, assignment, { callId: "call-1", actionId: "dws.todo.self.create", arguments: { title: "Frozen review" } });
  const approval = store.createApproval(A, task.request.requestId, operation.operationId, assignment, Date.now() - 700_000);
  const secondOperation = store.registerOperation(A, task.request.requestId, assignment, { callId: "call-2", actionId: "dws.todo.self.create", arguments: { title: "Second review" } });
  const secondApproval = store.createApproval(A, task.request.requestId, secondOperation.operationId, assignment);
  expect(store.listApprovals(A, task.request.requestId, 1)).toEqual([secondApproval]);
  expect(() => store.listApprovals(B, task.request.requestId, 1)).toThrow();
  expect(() => store.listApprovals(A, task.request.requestId, 101)).toThrow();
  const view = await f.service.task(A, task.request.requestId);
  expect(view.approvals).toEqual([secondApproval, approval]);
  expect(approval.expiresAt).toBeLessThan(Date.now()); expect(view.status).toBe("unavailable");
  expect(JSON.stringify(view)).not.toMatch(/private-runtime|private-execution|runtimeAssignment|normalizedArguments/);
  await expect(f.service.decideApproval(A, task.request.requestId, approval.approvalId, approval.revision, "approve")).rejects.toMatchObject({ code: "UNAVAILABLE" });
  expect(store.listApprovals(A, task.request.requestId, 100)).toEqual([secondApproval, approval]);
  await f.service.cancelTask(A, task.request.requestId);
  expect(await f.service.task(A, task.request.requestId)).toMatchObject({ status: "unavailable", approvals: [], request: { revokedAt: expect.any(Number) } });
});

test("service refuses old schema without reinterpreting persisted storage", () => {
  const f = fixture(); f.service.close();
  const db = new Database(join(f.root, "control/personal-tools.sqlite")); db.exec("PRAGMA user_version=3"); db.close();
  expect(() => new PersonalToolsService(f.options)).toThrow();
});

test("Console schedule creation rechecks the active account and Agent grant without starting a run", () => {
 const f=fixture(); expect(()=>f.service.assertScheduleCreate(A,f.input.agent)).not.toThrow();
 expect(f.service.schedules().list(A)).toHaveLength(0);
 f.policy(null);expect(()=>f.service.assertScheduleCreate(A,f.input.agent)).toThrow();
 f.disabled.add(A);expect(()=>f.service.assertScheduleCreate(A,f.input.agent)).toThrow();
 const rehearsal=fixture(true);expect(()=>rehearsal.service.assertScheduleCreate(A,rehearsal.input.agent)).toThrow();
});
