import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Registry } from "../src/storage/registry.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { OpsAdmin, type BoardTaskSubmitInput } from "../src/ops/ops-admin.ts";
import { executionTargetConfigDigest } from "../src/ops/target-model.ts";
import type { TaskGrantAuthority } from "../src/ops/task-grant.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "vox-ops-admin-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "registry.sqlite");
  const registry = Registry.open(path);
  cleanups.push(() => registry.close());
  const credentials = CredentialStore.open(join(root, "secrets.json"));
  let time = Date.now() + 1000;
  const now = () => time;
  const admin = new OpsAdmin({ registry, credentials, operatorId: "console:owner", now });
  const agent = registry.createAgent({ displayName: "Ops", modelId: "fixture:model", capabilityPacks: ["assistant", "exec"],
    skills: [{ name: "inspect", digest: "a".repeat(64) }], knowloomKbs: ["团队资料/服务 A", "./configured/知识"] });
  const board = admin.boards.createBoard({ displayName: "Ops board" });
  const binding = admin.boards.bindAgent({ boardId: board.boardId, agentId: agent.agentId, expectedRevision: null });
  const targets = registry.executionTargets();
  for (const targetId of ["host-a", "host-b"]) {
    targets.createTarget({ targetId, displayName: targetId, transport: "ssh", host: "fixture.invalid", user: "fixture",
      credentialRef: "credential:synthetic-never-resolved", knownHostsRef: "known-hosts:synthetic", defaultCwd: "/srv",
      enforcement: "supervised", pathScopes: ["/srv"] });
    targets.bind({ agentId: agent.agentId, targetId });
  }
  const input: BoardTaskSubmitInput = { boardId: board.boardId, agentId: agent.agentId,
    expectedBindingEpoch: binding.bindingEpoch, expectedAgentRevision: agent.revision,
    clientRequestId: "request-1", prompt: "Inspect the service", targets: [{ targetId: "host-a", configVersion: 1 }] };
  const list = () => admin.list({ boardId: board.boardId, agentId: agent.agentId, bindingEpoch: binding.bindingEpoch });
  return { root, path, registry, credentials, admin, agent, board, binding, targets, input, list, now,
    setNow: (value: number) => { time = value; } };
}
const full = { mode: "full_control" as const, durationMs: 60_000 };
const readonly = { mode: "read_only" as const, durationMs: 60_000 };

test("composer uses independent Agent and assigned target facts without credential material", () => {
  const f = fixture();
  const context = f.admin.composerContext({ boardId: f.board.boardId, agentId: f.agent.agentId });
  expect(context.binding).toEqual(f.binding);
  expect(context.agent.revision).toBe(f.agent.revision);
  expect(context.agent.skills).toEqual(f.agent.skills);
  expect(context.agent.knowledgeBases).toEqual(f.agent.knowloomKbs.map(kbId => ({ kbId, revision: null })));
  expect(context.targets.map(item => item.target.targetId).sort()).toEqual(["host-a", "host-b"]);
  expect(context.manualEffectApprovalAvailable).toBe(false);
  expect(JSON.stringify(context)).not.toMatch(/synthetic-never-resolved|known-hosts:synthetic|credentialRef/);
});

test("missing grant admits a genuine pending owner action, never a run or fake grant", () => {
  const f = fixture();
  const accepted = f.admin.admit(f.input);
  const detail = f.admin.detail({ boardId: f.board.boardId, taskId: accepted.task.taskId });
  expect(accepted.duplicate).toBe(false);
  expect(detail.task).toMatchObject({ status: "waiting", grantId: null, runId: null, sessionId: null,
    dispatch: null, terminalAt: null, result: null, executionAt: null });
  expect(detail.pendingAction).toMatchObject({ kind: "grant", ownerOperatorId: "console:owner", status: "pending" });
  expect(detail.pendingAction!.expiresAt).toBeGreaterThan(f.now());
  expect(detail.grants).toEqual([]);
  expect(detail.task.snapshot.targets).toEqual([{ targetId: "host-a", configVersion: 1 }, { targetId: "host-b", configVersion: 1 }]);
  expect(detail.task.explicitTargetIds).toEqual(["host-a"]);
  expect(detail.task.snapshot.skills).toEqual(f.agent.skills);
  expect(detail.task.snapshot.knowledgeBases).toEqual(f.agent.knowloomKbs.map(kbId => ({ kbId, revision: null })));
  expect(f.admin.lookup(f.input)).toEqual(detail.task);
  expect(f.admin.admit(f.input)).toEqual({ task: detail.task, duplicate: true });
});

test("full-control grant enumerates only selected versions, expires finitely, and attaches atomically", () => {
  const f = fixture();
  const accepted = f.admin.admit({ ...f.input, grant: full });
  const detail = f.admin.detail({ boardId: f.board.boardId, taskId: accepted.task.taskId });
  expect(detail.task.status).toBe("queued");
  expect(detail.task.pendingActionId).toBeNull();
  const grant = detail.grants[0]!;
  expect(grant.scope.targetIds).toEqual(f.input.targets);
  expect(grant.scope.operationKinds).toEqual(expect.arrayContaining(["exec", "handle_read", "handle_cancel"]));
  expect(grant.scope.sideEffectCeiling).toBe("mutating");
  expect(grant.expiresAt).toBe(f.now() + 60_000);
  expect(grant.grantee.operatorId).toBe("console:owner");
  expect(grant.issuer.surface).toBe("console");
  expect(detail.task.grantId).toBe(grant.grantId);
  expect(detail.grantAudit[0]!.sourceEventId).toBe(grant.issuer.sourceEventId);
  expect(detail.task.runId).toBeNull();
});

test("read-only grants are refused because no read or collect operation exists; empty targets are not wildcard", () => {
  const f = fixture();
  // The approved design gives read/collect to attested restricted_ro targets.
  // Neither those runtime tools nor the attestation probe ship in this release,
  // so a read-only grant would promise operations nothing can perform.
  expect(() => f.admin.admit({ ...f.input, grant: readonly })).toThrow(/read-only|read_only/i);
  const task = f.admin.admit({ ...f.input, clientRequestId: "exec-only", grant: full }).task;
  const grant = f.admin.detail({ boardId: f.board.boardId, taskId: task.taskId }).grants[0]!;
  expect(grant.scope).toMatchObject({ targetIds: f.input.targets, sideEffectCeiling: "mutating", pathScopes: ["/srv"] });
  expect(grant.scope.operationKinds).toEqual(expect.arrayContaining(["exec", "handle_read", "handle_cancel"]));
  expect(grant.scope.operationKinds).not.toContain("read");
  expect(grant.scope.operationKinds).not.toContain("collect");
  const noTargets = f.admin.admit({ ...f.input, clientRequestId: "local", targets: [] }).task;
  expect(noTargets).toMatchObject({ status: "queued", grantId: null, pendingActionId: null });
  expect(() => f.admin.admit({ ...f.input, clientRequestId: "wildcard", targets: [], grant: full })).toThrow();
});

test("restricted_ro can never receive exec, and this release has no grant it could receive", () => {
  const f = fixture();
  let target = f.targets.updateTarget("host-a", 1, { enforcement: "restricted_ro" });
  const input = { ...f.input, targets: [{ targetId: target.targetId, configVersion: target.configVersion }] };
  expect(() => f.admin.admit({ ...input, grant: full })).toThrow();
  expect(() => f.admin.admit({ ...input, grant: readonly })).toThrow(/eligible|attestation/i);
  const probedAt = Date.now();
  target = f.targets.recordAttestation({ targetId: target.targetId, configVersion: target.configVersion,
    configDigest: executionTargetConfigDigest(target), probedAt, probes: [{ path: "/srv", result: "write_denied" }], verifier: "synthetic-test" });
  // Fresh attestation makes the target eligible, but a restricted identity still
  // cannot receive exec, and read_only has no runtime operation behind it yet.
  expect(() => f.admin.admit({ ...input, grant: full })).toThrow(/restricted_ro|exec/i);
  expect(() => f.admin.admit({ ...input, clientRequestId: "attested-readonly", grant: readonly })).toThrow(/read-only|read_only/i);
  f.setNow(probedAt + 8 * 86_400_000);
  expect(() => f.admin.admit({ ...input, clientRequestId: "stale-probe", grant: readonly })).toThrow(/eligible|attestation/i);
});

test("grant path scopes intersect target roots instead of granting another target's paths", () => {
  const f = fixture();
  f.targets.updateTarget("host-b", 1, { pathScopes: ["/srv/log", "/private-b"] });
  const task = f.admin.admit({ ...f.input, targets: [{ targetId: "host-a", configVersion: 1 }, { targetId: "host-b", configVersion: 2 }], grant: full }).task;
  expect(f.admin.detail({ boardId: f.board.boardId, taskId: task.taskId }).grants[0]!.scope.pathScopes).toEqual(["/srv/log"]);
  f.targets.updateTarget("host-b", 2, { pathScopes: ["/private-b"] });
  const disjoint = f.admin.admit({ ...f.input, clientRequestId: "disjoint", targets: [{ targetId: "host-a", configVersion: 1 }, { targetId: "host-b", configVersion: 3 }], grant: full }).task;
  expect(f.admin.detail({ boardId: f.board.boardId, taskId: disjoint.taskId }).grants[0]!.scope.pathScopes).toEqual([]);
});

test("new submissions reject stale epochs, Agent/target revisions and unassigned targets", () => {
  const f = fixture();
  expect(() => f.admin.admit({ ...f.input, expectedBindingEpoch: 2 })).toThrow(/epoch/i);
  expect(() => f.admin.admit({ ...f.input, expectedAgentRevision: 2 })).toThrow(/revision/i);
  expect(() => f.admin.admit({ ...f.input, targets: [{ targetId: "host-a", configVersion: 2 }] })).toThrow(/version/i);
  const binding = f.targets.bindingFor(f.agent.agentId, "host-a")!;
  f.targets.unbind(binding.bindingId, binding.revision);
  expect(() => f.admin.admit(f.input)).toThrow(/assigned/i);
  expect(f.list().items).toEqual([]);
});

test("lost-response replay precedes active resource resolution and retains original snapshots", () => {
  const f = fixture();
  const task = f.admin.admit({ ...f.input, grant: full }).task;
  f.targets.retireTarget("host-a", 1);
  f.registry.updateAgent(f.agent.agentId, f.agent.revision, { skills: [], knowloomKbs: ["changed"] });
  f.admin.boards.unbindAgent({ boardId: f.board.boardId, agentId: f.agent.agentId, expectedRevision: f.binding.revision });
  const reopened = Registry.open(f.path);
  try {
    const admin = new OpsAdmin({ registry: reopened, credentials: f.credentials, operatorId: "console:owner", now: f.now });
    expect(admin.lookup({ ...f.input, grant: full })).toEqual(task);
    expect(admin.admit({ ...f.input, grant: full })).toEqual({ task, duplicate: true });
    expect(() => admin.admit({ ...f.input, clientRequestId: "new", grant: full })).toThrow();
    expect(admin.detail({ boardId: f.board.boardId, taskId: task.taskId }).task.snapshot).toEqual(task.snapshot);
  } finally { reopened.close(); }
});

test("same accepted key rejects changed prompt, selected targets, requested versions, or grant choice", () => {
  const f = fixture();
  const task = f.admin.admit({ ...f.input, grant: full }).task;
  for (const changed of [
    { prompt: "Restart the service" }, { targets: [{ targetId: "host-b", configVersion: 1 }] },
    { targets: [{ targetId: "host-a", configVersion: 2 }] }, { expectedAgentRevision: 2 },
    { grant: { ...full, durationMs: 90_000 } }, { grant: { ...full, durationMs: 120_000 } }, { grant: undefined },
  ]) expect(() => f.admin.admit({ ...f.input, grant: full, ...changed } as BoardTaskSubmitInput)).toThrow(/conflict/i);
  expect(f.list().items).toEqual([task]);
});

test("board/operator scope protects get, list, detail, lookup, grants, cancellation and retry", () => {
  const f = fixture();
  const task = f.admin.admit({ ...f.input, grant: full }).task;
  const other = new OpsAdmin({ registry: f.registry, credentials: f.credentials, operatorId: "other:operator", now: f.now });
  const second = f.admin.boards.createBoard({ displayName: "Other board" });
  for (const [admin, boardId] of [[other, f.board.boardId], [f.admin, second.boardId]] as const) {
    expect(admin.get({ boardId, taskId: task.taskId })).toBeNull();
    expect(() => admin.detail({ boardId, taskId: task.taskId })).toThrow(/not found|scope/i);
    expect(() => admin.cancel({ boardId, taskId: task.taskId, expectedRevision: task.revision })).toThrow(/not found|scope/i);
    expect(() => admin.issueGrant({ boardId, taskId: task.taskId, expectedRevision: task.revision, choice: full })).toThrow(/not found|scope/i);
  }
  expect(other.list({ boardId: f.board.boardId, agentId: f.agent.agentId, bindingEpoch: f.binding.bindingEpoch }).items).toEqual([]);
  expect(() => other.lookup({ ...f.input, grant: full })).toThrow(/scope/i);
  expect(() => f.admin.admit({ ...f.input, operatorId: "other:operator" } as never)).toThrow();
  expect(() => f.admin.admit({ ...f.input, issuer: { sourceEventId: "forged" } } as never)).toThrow();
});

test("owner board list spans Agent slots and epochs with stable scoped pagination", () => {
  const f = fixture();
  const first = f.admin.admit(f.input).task;
  const rebound = f.admin.boards.bindAgent({ boardId: f.board.boardId, agentId: f.agent.agentId, expectedRevision: f.binding.revision });
  const second = f.admin.admit({ ...f.input, expectedBindingEpoch: rebound.bindingEpoch }).task;
  expect(f.admin.admit(f.input)).toEqual({ task: first, duplicate: true });
  expect(second.taskId).not.toBe(first.taskId);
  const otherAgent = f.registry.createAgent({ displayName: "Other", modelId: "fixture:model" });
  const slot = f.admin.boards.bindAgent({ boardId: f.board.boardId, agentId: otherAgent.agentId, expectedRevision: null });
  const third = f.admin.admit({ ...f.input, agentId: otherAgent.agentId, expectedAgentRevision: otherAgent.revision,
    expectedBindingEpoch: slot.bindingEpoch, targets: [] }).task;
  const firstPage = f.admin.listBoard({ boardId: f.board.boardId, limit: 2 });
  const secondPage = f.admin.listBoard({ boardId: f.board.boardId, limit: 2, after: firstPage.nextCursor! });
  expect([...firstPage.items, ...secondPage.items]).toEqual([first, second, third]);
  expect(secondPage.nextCursor).toBeNull();
  expect(f.list().items).toEqual([first]);
  const foreign = new OpsAdmin({ registry: f.registry, credentials: f.credentials, operatorId: "foreign", now: f.now });
  expect(foreign.listBoard({ boardId: f.board.boardId }).items).toEqual([]);
  const otherBoard = f.admin.boards.createBoard({ displayName: "Other" });
  expect(f.admin.listBoard({ boardId: otherBoard.boardId }).items).toEqual([]);
  expect(() => f.admin.listBoard({ boardId: f.board.boardId, operatorId: "foreign" } as never)).toThrow();
});

test("admission and grant attach or pending action creation roll back on real SQLite failures", () => {
  for (const kind of ["grant", "pending"] as const) {
    const f = fixture();
    const db = new Database(f.path);
    try {
      if (kind === "grant") db.exec(`CREATE TRIGGER synthetic_failure BEFORE UPDATE ON ops_tasks
        WHEN json_extract(NEW.document_json,'$.grantId') IS NOT NULL BEGIN SELECT RAISE(ABORT,'synthetic attach failure'); END;`);
      else db.exec(`CREATE TRIGGER synthetic_failure BEFORE INSERT ON ops_task_actions BEGIN SELECT RAISE(ABORT,'synthetic action failure'); END;`);
      expect(() => f.admin.admit(kind === "grant" ? { ...f.input, grant: full } : f.input)).toThrow(/synthetic/i);
      expect(f.list().items).toEqual([]);
      expect(db.query("SELECT COUNT(*) AS count FROM task_grant_revisions").get()).toEqual({ count: 0 });
      expect(db.query("SELECT COUNT(*) AS count FROM ops_task_events").get()).toEqual({ count: 0 });
    } finally { db.close(); }
  }
});

test("pending owner grant answer, issued grant and attach form one atomic operation", () => {
  const f = fixture();
  const task = f.admin.admit(f.input).task;
  const action = f.admin.detail({ boardId: f.board.boardId, taskId: task.taskId }).pendingAction!;
  const db = new Database(f.path);
  try {
    db.exec(`CREATE TRIGGER synthetic_failure BEFORE UPDATE ON ops_tasks
      WHEN json_extract(NEW.document_json,'$.grantId') IS NOT NULL BEGIN SELECT RAISE(ABORT,'synthetic attach failure'); END;`);
    expect(() => f.admin.issueGrant({ boardId: f.board.boardId, taskId: task.taskId, expectedRevision: task.revision,
      choice: full, pendingAction: { actionId: action.actionId, expectedRevision: action.revision } })).toThrow(/synthetic/);
    expect(f.admin.detail({ boardId: f.board.boardId, taskId: task.taskId }).pendingAction).toEqual(action);
    expect(db.query("SELECT COUNT(*) AS count FROM task_grant_revisions").get()).toEqual({ count: 0 });
    db.exec("DROP TRIGGER synthetic_failure");
  } finally { db.close(); }
  const result = f.admin.issueGrant({ boardId: f.board.boardId, taskId: task.taskId, expectedRevision: task.revision,
    choice: full, pendingAction: { actionId: action.actionId, expectedRevision: action.revision } });
  expect(result.task.grantId).toBe(result.grant.grantId);
  expect(result.task.pendingActionId).toBeNull();
  expect(result.task.runId).toBeNull();
  expect(f.admin.admit(f.input).duplicate).toBe(true);
  expect(() => f.admin.admit({ ...f.input, grant: { ...full, durationMs: 120_000 } })).toThrow(/conflict/i);
});

test("authority rereads independent assignments and immutable admission versions; recorded issuer IDs cannot authorize replay", () => {
  const f = fixture();
  let captured: TaskGrantAuthority | undefined;
  const createStore = f.registry.taskGrants.bind(f.registry);
  // Observe the host port while still using the real Registry/SQLite stores.
  f.registry.taskGrants = (authority, now) => { captured = authority; return createStore(authority, now); };
  const admin = new OpsAdmin({ registry: f.registry, credentials: f.credentials, operatorId: "console:owner", now: f.now });
  const task = admin.admit({ ...f.input, grant: full }).task;
  const grant = admin.detail({ boardId: f.board.boardId, taskId: task.taskId }).grants[0]!;
  const authority = captured!;
  expect(authority.readCurrentTask(task.taskId)).toEqual({ task: { taskId: task.taskId, ...grant.grantee },
    assignedTargets: task.snapshot.targets, admissionTargetVersions: task.snapshot.targets });
  expect(authority.verifyIssue({ action: "issue", taskId: task.taskId, grantee: grant.grantee, issuer: grant.issuer,
    scope: grant.scope, expiresAt: grant.expiresAt, previous: null })).toBe(false);
  const binding = f.targets.bindingFor(f.agent.agentId, "host-a")!;
  f.targets.unbind(binding.bindingId, binding.revision);
  expect(authority.readCurrentTask(task.taskId)).toEqual({ task: { taskId: task.taskId, ...grant.grantee },
    assignedTargets: [{ targetId: "host-b", configVersion: 1 }], admissionTargetVersions: task.snapshot.targets });
  f.admin.boards.bindAgent({ boardId: f.board.boardId, agentId: f.agent.agentId, expectedRevision: f.binding.revision });
  expect(authority.readCurrentTask(task.taskId)).toBe(false);
});

test("grant issue rejects stale binding/assignments and ignores no caller-supplied evidence", () => {
  const f = fixture();
  const task = f.admin.admit({ ...f.input, grant: full }).task;
  const grant = f.admin.detail({ boardId: f.board.boardId, taskId: task.taskId }).grants[0]!;
  expect(() => f.admin.issueGrant({ boardId: f.board.boardId, taskId: task.taskId, expectedRevision: task.revision,
    choice: full, issuer: { sourceEventId: "forged" } } as never)).toThrow();
  f.targets.updateTarget("host-a", 1, { host: "changed.invalid" });
  expect(() => f.admin.issueGrant({ boardId: f.board.boardId, taskId: task.taskId, expectedRevision: task.revision,
    choice: full, supersedes: { grantId: grant.grantId, expectedRevision: grant.revision } })).toThrow(/version|assigned|snapshot/i);
  const rebound = f.admin.boards.bindAgent({ boardId: f.board.boardId, agentId: f.agent.agentId, expectedRevision: f.binding.revision });
  expect(() => f.admin.issueGrant({ boardId: f.board.boardId, taskId: task.taskId, expectedRevision: task.revision,
    choice: full, supersedes: { grantId: grant.grantId, expectedRevision: grant.revision } })).toThrow(/epoch|binding/i);
  expect(rebound.bindingEpoch).toBeGreaterThan(task.scope.bindingEpoch);
});

test("narrow never expands targets, paths, operations or expiry and persists an explicit new revision", () => {
  const f = fixture();
  const task = f.admin.admit({ ...f.input, grant: full }).task;
  const grant = f.admin.detail({ boardId: f.board.boardId, taskId: task.taskId }).grants[0]!;
  const base = { boardId: f.board.boardId, taskId: task.taskId, grantId: grant.grantId, expectedGrantRevision: grant.revision };
  expect(() => f.admin.narrowGrant({ ...base, restriction: { expiresAt: grant.expiresAt + 1 } })).toThrow();
  expect(() => f.admin.narrowGrant({ ...base, restriction: { scope: { ...grant.scope, targetIds: [{ targetId: "host-b", configVersion: 1 }] } } })).toThrow();
  expect(() => f.admin.narrowGrant({ ...base, restriction: { scope: { ...grant.scope, pathScopes: ["/"] } } })).toThrow();
  const narrowed = f.admin.narrowGrant({ ...base, restriction: { scope: { ...grant.scope, operationKinds: ["handle_read"], sideEffectCeiling: "read_only", pathScopes: ["/srv/log"] }, expiresAt: grant.expiresAt - 1000 } });
  expect(narrowed.revision).toBe(2);
  expect(narrowed.expiresAt).toBe(grant.expiresAt - 1000);
  expect(() => f.admin.narrowGrant({ ...base, restriction: { expiresAt: grant.expiresAt - 2000 } })).toThrow(/revision/i);
});

test("expired grants need explicit reissue; expired pending source cannot be approved", () => {
  const f = fixture();
  const task = f.admin.admit({ ...f.input, grant: full }).task;
  const detail = f.admin.detail({ boardId: f.board.boardId, taskId: task.taskId });
  const grant = detail.grants[0]!;
  f.setNow(grant.expiresAt);
  expect(f.admin.detail({ boardId: f.board.boardId, taskId: task.taskId }).grants[0]).toEqual(grant);
  expect(() => f.admin.narrowGrant({ boardId: f.board.boardId, taskId: task.taskId, grantId: grant.grantId, expectedGrantRevision: grant.revision,
    restriction: { scope: { ...grant.scope, operationKinds: [] } } })).toThrow(/expired/i);
  const reissued = f.admin.issueGrant({ boardId: f.board.boardId, taskId: task.taskId, expectedRevision: task.revision,
    choice: full, supersedes: { grantId: grant.grantId, expectedRevision: grant.revision } });
  expect(reissued.grant.supersedes).toBe(grant.grantId);
  expect(reissued.grant.expiresAt).toBe(f.now() + 60_000);
  const pending = f.admin.admit({ ...f.input, clientRequestId: "pending" }).task;
  const action = f.admin.detail({ boardId: f.board.boardId, taskId: pending.taskId }).pendingAction!;
  f.setNow(action.expiresAt);
  expect(() => f.admin.issueGrant({ boardId: f.board.boardId, taskId: pending.taskId, expectedRevision: pending.revision,
    choice: full, pendingAction: { actionId: action.actionId, expectedRevision: action.revision } })).toThrow(/expired/i);
});

test("queued cancellation is undispatched, while reserved and running work only record intent", () => {
  const f = fixture();
  const queued = f.admin.admit(f.input).task;
  const cancelled = f.admin.cancel({ boardId: f.board.boardId, taskId: queued.taskId, expectedRevision: queued.revision });
  expect(cancelled).toMatchObject({ status: "cancelled", runId: null, executionAt: null, terminalOrigin: { kind: "never_dispatched" }, pendingActionId: null });
  for (const attach of [false, true]) {
    let task = f.admin.admit({ ...f.input, clientRequestId: `reserved-${attach}`, grant: full }).task;
    task = f.registry.opsTasks(f.now).reserveDispatch({ taskId: task.taskId, scope: task.scope, expectedRevision: task.revision,
      source: "synthetic-worker", submissionId: `submission-${attach}` });
    if (attach) {
      task = f.registry.opsTasks(f.now).attachRun({ taskId: task.taskId, scope: task.scope, expectedRevision: task.revision,
        source: "synthetic-worker", submissionId: `submission-${attach}`, runId: "actual-fixture-run", sessionId: "actual-fixture-session" });
      task = f.registry.opsTasks(f.now).projectRuntimeEvent({ taskId: task.taskId, scope: task.scope, source: "synthetic-worker",
        runId: task.runId!, sessionId: task.sessionId!, eventId: "synthetic-running", eventAt: f.now(), kind: "running" }).task;
      expect(task.status).toBe("running");
    }
    const result = f.admin.cancel({ boardId: f.board.boardId, taskId: task.taskId, expectedRevision: task.revision });
    expect(result).toMatchObject({ status: "cancelling", terminalAt: null, terminalOrigin: null, result: null });
    expect(result.runId).toBe(task.runId);
    expect(result.executionAt).toBe(task.executionAt);
    expect(result.cancellationRequestedAt).toBe(f.now());
  }
});

test("revoke-only and revoke-and-cancel differ; expired/revoked/unassigned grants never orphan cancellation", () => {
  const f = fixture();
  const task = f.admin.admit({ ...f.input, grant: full }).task;
  const grant = f.admin.detail({ boardId: f.board.boardId, taskId: task.taskId }).grants[0]!;
  f.targets.retireTarget("host-a", 1);
  f.admin.boards.unbindAgent({ boardId: f.board.boardId, agentId: f.agent.agentId, expectedRevision: f.binding.revision });
  f.setNow(grant.expiresAt + 1);
  const revoked = f.admin.revokeGrant({ boardId: f.board.boardId, taskId: task.taskId, grantId: grant.grantId,
    expectedGrantRevision: grant.revision, expectedRevision: task.revision, mode: "revoke_only" });
  expect(revoked.grant.revokedAt).toBe(f.now());
  expect(revoked.task.status).toBe("queued");
  expect(revoked.task.cancellationRequestedAt).toBeNull();
  const cancelled = f.admin.revokeGrant({ boardId: f.board.boardId, taskId: task.taskId, grantId: grant.grantId,
    expectedGrantRevision: revoked.grant.revision, expectedRevision: revoked.task.revision, mode: "revoke_and_cancel" });
  expect(cancelled.task.status).toBe("cancelled");
  expect(cancelled.grant).toEqual(revoked.grant);
  expect(() => f.admin.issueGrant({ boardId: f.board.boardId, taskId: task.taskId, expectedRevision: cancelled.task.revision,
    choice: full, supersedes: { grantId: grant.grantId, expectedRevision: revoked.grant.revision } })).toThrow();
});

test("revocation of an expired grant on reserved work records cancellation intent after assignment loss", () => {
  const f = fixture();
  let task = f.admin.admit({ ...f.input, grant: full }).task;
  const grant = f.admin.detail({ boardId: f.board.boardId, taskId: task.taskId }).grants[0]!;
  task = f.registry.opsTasks(f.now).reserveDispatch({ taskId: task.taskId, scope: task.scope, expectedRevision: task.revision,
    source: "synthetic-worker", submissionId: "reserved-revoke" });
  f.targets.retireTarget("host-a", 1);
  f.setNow(grant.expiresAt + 1);
  const result = f.admin.revokeGrant({ boardId: f.board.boardId, taskId: task.taskId, grantId: grant.grantId,
    expectedGrantRevision: grant.revision, expectedRevision: task.revision, mode: "revoke_and_cancel" });
  expect(result.grant.revokedAt).toBe(f.now());
  expect(result.task).toMatchObject({ status: "cancelling", terminalAt: null, executionAt: null, runId: null, result: null });
});

test("linked retry is an explicit new task with fresh prompt/choice, not terminal reset or hidden context", () => {
  const f = fixture();
  let task = f.admin.admit(f.input).task;
  expect(() => f.admin.retry({ ...f.input, clientRequestId: "retry", predecessorTaskId: task.taskId })).toThrow(/terminal/i);
  task = f.admin.cancel({ boardId: f.board.boardId, taskId: task.taskId, expectedRevision: task.revision });
  const retry = f.admin.retry({ ...f.input, clientRequestId: "retry", prompt: "Explicit fresh attempt", predecessorTaskId: task.taskId });
  expect(retry.task.taskId).not.toBe(task.taskId);
  expect(retry.task.retryOfTaskId).toBe(task.taskId);
  expect(retry.task.prompt).toBe("Explicit fresh attempt");
  expect(retry.task.grantId).toBeNull();
  expect(retry.task.runId).toBeNull();
  expect(f.admin.get({ boardId: f.board.boardId, taskId: task.taskId })).toEqual(task);
  expect(f.admin.retry({ ...f.input, clientRequestId: "retry", prompt: "Explicit fresh attempt", predecessorTaskId: task.taskId }).duplicate).toBe(true);
  const other = new OpsAdmin({ registry: f.registry, credentials: f.credentials, operatorId: "other:operator", now: f.now });
  expect(() => other.retry({ ...f.input, clientRequestId: "foreign", predecessorTaskId: task.taskId })).toThrow(/scope/i);
  const board = f.admin.boards.createBoard({ displayName: "Foreign board" });
  expect(() => f.admin.retry({ ...f.input, boardId: board.boardId, clientRequestId: "foreign", predecessorTaskId: task.taskId })).toThrow(/scope/i);
});

test("strict payloads reject unbounded expiry, duplicated targets, fake manual approvals and caller actors", () => {
  const f = fixture();
  for (const changed of [
    { grant: { mode: "full_control", durationMs: Infinity } }, { grant: { mode: "full_control", durationMs: 0 } },
    { grant: { mode: "read_only", expiresAt: f.now() } }, { grant: { mode: "read_only", durationMs: 1, expiresAt: f.now() + 1 } },
    { targets: [f.input.targets[0], f.input.targets[0]] }, { sourceEventId: "forged" }, { scope: {} },
  ]) expect(() => f.admin.admit({ ...f.input, ...changed } as never)).toThrow();
  const task = f.admin.admit({ ...f.input, grant: full }).task;
  expect(() => f.admin.approveEffect({ boardId: f.board.boardId, taskId: task.taskId })).toThrow(/Runtime checkpoint|unavailable/i);
  expect(f.admin.detail({ boardId: f.board.boardId, taskId: task.taskId }).manualEffectApprovalAvailable).toBe(false);
});
