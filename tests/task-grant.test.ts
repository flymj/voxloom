import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TaskGrantStore, TaskGrantConflictError, TaskGrantDeniedError,
  taskGrantSchema, taskGrantIssueSchema, taskGrantScopeSchema, taskGrantCallDigestSchema,
  type TaskGrantIssueInput, type TaskGrantScope, type TaskGrantAuthority,
  type VerifiedTaskGrantIssue, type CurrentTaskGrantContext,
  type ApprovalExceptionInput, type VerifiedManualApproval,
} from "../src/ops/task-grant.ts";
import { TASK_GRANT_TABLES_DDL } from "../src/ops/task-grant-schema.ts";
import { prepareRemoteExecutionBinding } from "../../flyclaw-runtime/agent-core/src/in-process/remote-execution.ts";
import {
  evaluateRemoteExecutionPreflight, type RemoteExecutionAuthorityFacts, type RemoteExecutionCall,
} from "../../flyclaw-runtime/agent-core/src/tool-execution/remote-exec-preflight.ts";

const TASK = "10000000-0000-4000-8000-000000000001";
const INSTALLATION = "20000000-0000-4000-8000-000000000001";
const AGENT = "30000000-0000-4000-8000-000000000001";
const OTHER = "40000000-0000-4000-8000-000000000001";
const NOW = 1_800_000_000_000;
const issuer = { operatorId: "owner", surface: "console" as const, sourceEventId: "human:issue-1" };
const grantee = { installationId: INSTALLATION, operatorId: "owner", agentId: AGENT, bindingEpoch: 3 };
const targets = [{ targetId: "lab-1", configVersion: 7 }, { targetId: "lab-2", configVersion: 4 }];
const scope: TaskGrantScope = {
  targetIds: targets, operationKinds: ["exec", "read", "collect", "handle_read", "handle_cancel"],
  sideEffectCeiling: "mutating", pathScopes: ["/srv/app", "/var/log"],
};
const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

// These are server-known fixtures, never derived from the requested grant.
function issueContext() {
  return { task: { taskId: TASK, ...grantee }, assignedTargets: structuredClone(targets) };
}
function context(): CurrentTaskGrantContext {
  return { ...issueContext(), admissionTargetVersions: structuredClone(targets) };
}
type IssuePatch = Partial<Omit<TaskGrantIssueInput, "supersedes" | "expectedSupersededRevision">> &
  ({ supersedes?: null } | { supersedes: string; expectedSupersededRevision: number });
function issue(patch: IssuePatch = {}): TaskGrantIssueInput {
  return { taskId: TASK, grantee: { ...grantee }, issuer: { ...issuer }, scope: structuredClone(scope), expiresAt: NOW + 60_000, ...patch };
}
function fixture(filename = ":memory:") {
  const db = new Database(filename);
  cleanup.push(() => db.close());
  db.exec("CREATE TABLE IF NOT EXISTS schema_meta(singleton INTEGER PRIMARY KEY, version INTEGER); INSERT OR IGNORE INTO schema_meta VALUES(1,53);");
  db.exec(TASK_GRANT_TABLES_DDL);
  let now = NOW;
  let trusted: CurrentTaskGrantContext | false = context();
  let verified: VerifiedTaskGrantIssue | false | null | undefined = { ...issueContext(), issuer: { ...issuer } };
  const authority: TaskGrantAuthority = {
    verifyIssue: () => structuredClone(verified),
    verifyManualApproval: () => false,
    readCurrentTask: () => structuredClone(trusted),
  };
  const options = { now: () => now, authority };
  return {
    db, store: new TaskGrantStore(db, options), options, authority,
    setNow: (value: number) => { now = value; },
    setVerified: (value: typeof verified) => { verified = value; },
    setContext: (value: typeof trusted) => { trusted = value; },
  };
}

describe("task grant issuance", () => {
  test("persists a versioned full grant with normalized paths and additive DDL", () => {
    const { store, db } = fixture();
    const grant = store.issue(issue({ scope: { ...scope, pathScopes: ["/srv//app/./", "/var/log/"] } }));
    expect(taskGrantSchema.parse(grant)).toEqual(grant);
    expect(grant).toMatchObject({ revision: 1, supersedes: null, taskId: TASK, grantee, issuer, issuedAt: NOW, expiresAt: NOW + 60_000, revokedAt: null });
    expect(grant.scope).toEqual(scope);
    expect(store.getLatest(grant.grantId)).toEqual(grant);
    expect(store.listForTask(TASK)).toEqual([grant]);
    expect(store.listForTask(OTHER)).toEqual([]);
    expect(store.getLatest(OTHER)).toBeNull();
    db.exec(TASK_GRANT_TABLES_DDL);
    expect(db.query("SELECT version FROM schema_meta").get()).toEqual({ version: 53 });
    expect(store.auditForTask(TASK)).toMatchObject([{ action: "issue", grantId: grant.grantId, grantRevision: 1, operatorId: "owner", sourceEventId: "human:issue-1" }]);
  });

  test("requires an explicit finite expiry in grant inputs and persisted DTOs", () => {
    const f = fixture();
    for (const expiresAt of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      const input = { ...issue(), expiresAt };
      expect(taskGrantIssueSchema.safeParse(input).success).toBe(false);
      expect(() => f.store.issue(input as never)).toThrow();
    }
    expect(f.store.historyForTask(TASK)).toEqual([]);
    const grant = f.store.issue(issue());
    expect(taskGrantSchema.safeParse({ ...grant, expiresAt: null }).success).toBe(false);
    expect(() => f.store.narrow(grant.grantId, 1, { expiresAt: null } as never, issuer)).toThrow();
    expect(f.store.narrow(grant.grantId, 1, { scope: { ...scope, operationKinds: ["read"] } }, issuer).expiresAt).toBe(NOW + 60_000);
  });

  test("requires host-only verifiers even when invoked from untyped code", () => {
    const { db } = fixture();
    for (const authority of [undefined, {}, { verifyIssue: () => context() }]) {
      expect(() => new TaskGrantStore(db, { now: () => NOW, authority } as never)).toThrow();
    }
  });

  test.each([false, null, undefined])("denies absent verified human authority (%s)", (value) => {
    const f = fixture(); f.setVerified(value);
    expect(() => f.store.issue(issue())).toThrow(TaskGrantDeniedError);
    expect(f.store.historyForTask(TASK)).toEqual([]);
    expect(f.store.auditForTask(TASK)).toEqual([]);
  });

  test("matches verified issuer and human source, not caller assertions", () => {
    const f = fixture();
    for (const patch of [{ operatorId: "intruder" }, { surface: "human_turn" as const }, { sourceEventId: "automatic:allow" }]) {
      expect(() => f.store.issue(issue({ issuer: { ...issuer, ...patch } }))).toThrow(TaskGrantDeniedError);
    }
    f.setVerified({ ...issueContext(), issuer: { ...issuer, surface: "workbench" } });
    expect(f.store.issue(issue({ issuer: { ...issuer, surface: "workbench" } })).issuer.surface).toBe("workbench");
  });

  test("rejects independently mismatched task and every grantee identity component", () => {
    const { store } = fixture();
    expect(() => store.issue(issue({ taskId: OTHER }))).toThrow(TaskGrantDeniedError);
    for (const patch of [{ installationId: OTHER }, { agentId: OTHER }, { operatorId: "intruder" }, { bindingEpoch: 4 }]) {
      expect(() => store.issue(issue({ grantee: { ...grantee, ...patch } }))).toThrow(TaskGrantDeniedError);
    }
    expect(store.historyForTask(TASK)).toEqual([]);
  });

  test("checks independently assigned target IDs and exact current config versions", () => {
    const f = fixture();
    for (const targetIds of [[{ targetId: "unassigned", configVersion: 7 }], [{ targetId: "lab-1", configVersion: 6 }]]) {
      expect(() => f.store.issue(issue({ scope: { ...scope, targetIds } }))).toThrow(TaskGrantDeniedError);
    }
    f.setVerified({ ...issueContext(), assignedTargets: [targets[0]!], issuer });
    expect(() => f.store.issue(issue())).toThrow(TaskGrantDeniedError);
    expect(f.store.issue(issue({ scope: { ...scope, targetIds: [targets[0]!] } })).scope.targetIds).toEqual([targets[0]!]);
  });

  test("strict schemas reject privilege switches, credential fields, duplicate/unbounded arrays and invalid values", () => {
    const invalid: unknown[] = [
      { ...issue(), fullAccess: true }, { ...issue(), password: "DO_NOT_PERSIST" },
      { ...issue(), verifyIssue: () => context() }, { ...issue(), taskId: "task" },
      issue({ grantee: { ...grantee, bindingEpoch: 0 } }), issue({ grantee: { ...grantee, operatorId: " " } }),
      issue({ issuer: { ...issuer, operatorId: "x".repeat(129) } }),
      issue({ scope: { ...scope, targetIds: [{ targetId: "*", configVersion: 1 }] } }),
      issue({ scope: { ...scope, targetIds: [targets[0]!, targets[0]!] } }),
      issue({ scope: { ...scope, targetIds: [{ targetId: "lab-1", configVersion: 7 }, { targetId: "lab-1", configVersion: 8 }] } }),
      issue({ scope: { ...scope, targetIds: Array.from({ length: 65 }, (_, i) => ({ targetId: `t${i}`, configVersion: 1 })) } }),
      issue({ scope: { ...scope, operationKinds: ["read", "read"] } }),
      issue({ scope: { ...scope, pathScopes: ["/srv/app", "/srv//app/"] } }),
      issue({ scope: { ...scope, pathScopes: Array.from({ length: 65 }, (_, i) => `/p${i}`) } }),
      issue({ scope: { ...scope, pathScopes: ["/srv/../etc"] } }),
      issue({ scope: { ...scope, pathScopes: ["relative"] } }),
      issue({ scope: { ...scope, sideEffectCeiling: "diagnostic" } }),
    ];
    const f = fixture();
    for (const input of invalid) {
      expect(taskGrantIssueSchema.safeParse(input).success).toBe(false);
      expect(() => f.store.issue(input as TaskGrantIssueInput)).toThrow();
    }
    for (const expiresAt of [NOW, NOW - 1]) expect(() => f.store.issue(issue({ expiresAt }))).toThrow();
    const grant = f.store.issue(issue());
    for (const patch of [{ revision: 0 }, { expiresAt: NOW }, { revokedAt: NOW - 1 }, { issuedAt: null }, { fullAccess: true }]) {
      expect(taskGrantSchema.safeParse({ ...grant, ...patch }).success).toBe(false);
    }
    expect(f.db.query("SELECT COUNT(*) AS n FROM task_grant_revisions").get()).toEqual({ n: 1 });
  });
});

describe("immutable grant lifecycle", () => {
  const restricted: TaskGrantScope = { targetIds: [targets[0]!], operationKinds: ["read"], sideEffectCeiling: "read_only", pathScopes: ["/srv/app/logs"] };

  test("narrows targets, operations, ceiling, path descendants and expiry without overwriting history", () => {
    const f = fixture(); const original = f.store.issue(issue());
    f.setNow(NOW + 1);
    const narrowed = f.store.narrow(original.grantId, 1, { scope: restricted, expiresAt: NOW + 30_000 }, issuer);
    expect(narrowed).toMatchObject({ revision: 2, scope: restricted, issuedAt: NOW, expiresAt: NOW + 30_000 });
    expect(f.store.historyForTask(TASK)).toEqual([original, narrowed]);
    expect(f.store.listForTask(TASK)).toEqual([narrowed]);
    expect(f.store.auditForTask(TASK).map((a) => a.action)).toEqual(["issue", "narrow"]);
    expect(() => f.db.run("UPDATE task_grant_revisions SET document_json='{}' WHERE grant_id=?", [original.grantId])).toThrow();
    expect(() => f.db.run("DELETE FROM task_grant_audit")).toThrow();
  });

  test("rejects every form of narrowing expansion and invalid CAS inputs", () => {
    const f = fixture(); const grant = f.store.issue(issue());
    const narrowed = f.store.narrow(grant.grantId, 1, { scope: restricted, expiresAt: NOW + 30_000 }, issuer);
    const invalidScopes: TaskGrantScope[] = [
      { ...restricted, targetIds: targets },
      { ...restricted, targetIds: [{ targetId: "lab-1", configVersion: 8 }] },
      { ...restricted, operationKinds: ["read", "collect"] },
      { ...restricted, sideEffectCeiling: "diagnostic" },
      { ...restricted, pathScopes: ["/srv/app"] },
      { ...restricted, pathScopes: ["/srv/app/logs-sibling"] },
      { ...restricted, pathScopes: ["/"] },
    ];
    for (const scope of invalidScopes) expect(() => f.store.narrow(grant.grantId, 2, { scope }, issuer)).toThrow();
    for (const expiresAt of [NOW + 30_001, null]) expect(() => f.store.narrow(grant.grantId, 2, { expiresAt } as never, issuer)).toThrow();
    expect(() => f.store.narrow(grant.grantId, 0, { scope: restricted }, issuer)).toThrow();
    expect(() => f.store.narrow(grant.grantId, 2, { fullAccess: true } as never, issuer)).toThrow();
    expect(() => f.store.narrow(grant.grantId, 2, { scope: restricted }, { ...issuer, sourceEventId: "forged" })).toThrow(TaskGrantDeniedError);
    expect(f.store.getLatest(grant.grantId)).toEqual(narrowed);
  });

  test("narrows finite expiry and root containment; empty arrays confer nothing", () => {
    const f = fixture();
    const grant = f.store.issue(issue({ scope: { ...scope, pathScopes: ["/"] } }));
    const next = f.store.narrow(grant.grantId, 1, { scope, expiresAt: NOW + 1 }, issuer);
    expect(next.expiresAt).toBe(NOW + 1);
    const empty = { targetIds: [], operationKinds: [], pathScopes: [], sideEffectCeiling: "read_only" as const };
    expect(taskGrantScopeSchema.parse(empty)).toEqual(empty);
    expect(f.store.narrow(grant.grantId, 2, { scope: empty }, issuer).scope).toEqual(empty);
  });

  test("CAS spans two database connections and history survives closing/reopening", () => {
    const dir = mkdtempSync(join(tmpdir(), "voxloom-grants-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "grants.sqlite");
    const a = fixture(file); const b = fixture(file);
    const original = a.store.issue(issue());
    expect(b.store.getLatest(original.grantId)?.revision).toBe(1);
    const narrowed = a.store.narrow(original.grantId, 1, { scope: restricted }, issuer);
    expect(() => b.store.revoke(original.grantId, 1, issuer)).toThrow(TaskGrantConflictError);
    expect(() => b.store.narrow(original.grantId, 1, { scope: restricted }, issuer)).toThrow(TaskGrantConflictError);
    const revoked = b.store.revoke(original.grantId, 2, issuer);
    expect(revoked).toMatchObject({ revision: 3, revokedAt: NOW });
    a.db.close(); b.db.close();
    const reopened = fixture(file);
    expect(reopened.store.historyForTask(TASK)).toEqual([original, narrowed, revoked]);
    expect(() => reopened.store.narrow(original.grantId, 3, { scope: restricted }, issuer)).toThrow(TaskGrantDeniedError);
    expect(() => reopened.store.revoke(original.grantId, 3, issuer)).toThrow(TaskGrantDeniedError);
  });

  test("reissue requires an expected predecessor revision and forbids it without a predecessor", () => {
    const f = fixture(); const previous = f.store.issue(issue());
    for (const patch of [
      { supersedes: previous.grantId }, { expectedSupersededRevision: 1 },
      { supersedes: null, expectedSupersededRevision: 1 },
      { supersedes: previous.grantId, expectedSupersededRevision: 0 },
    ]) {
      const input = { ...issue(), ...patch };
      expect(taskGrantIssueSchema.safeParse(input).success).toBe(false);
      expect(() => f.store.issue(input as never)).toThrow();
    }
    expect(f.store.historyForTask(TASK)).toEqual([previous]);
    const input = issue({ supersedes: previous.grantId, expectedSupersededRevision: 1 });
    expect(taskGrantIssueSchema.safeParse(input).success).toBe(true);
    expect(f.store.issue(input).supersedes).toBe(previous.grantId);
  });

  test.each(["narrow", "revoke"] as const)("stale reissue CAS cannot overwrite an intervening %s from another connection", (action) => {
    const dir = mkdtempSync(join(tmpdir(), "voxloom-reissue-cas-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "grants.sqlite");
    const a = fixture(file); const b = fixture(file);
    const previous = a.store.issue(issue());
    const revisionSeenByB = b.store.getLatest(previous.grantId)!.revision;
    const current = action === "narrow"
      ? a.store.narrow(previous.grantId, 1, { scope: restricted }, issuer)
      : a.store.revoke(previous.grantId, 1, issuer);
    expect(() => b.store.issue(issue({ supersedes: previous.grantId, expectedSupersededRevision: revisionSeenByB }))).toThrow(TaskGrantConflictError);
    expect(b.store.historyForTask(TASK)).toEqual([previous, current]);
    expect(b.store.auditForTask(TASK)).toHaveLength(2);
  });

  test("reissue atomically supersedes with a new ID and permanently invalidates its predecessor", () => {
    const f = fixture(); const old = f.store.issue(issue());
    const next = f.store.issue(issue({ supersedes: old.grantId, expectedSupersededRevision: 1 }));
    expect(next.grantId).not.toBe(old.grantId);
    expect(next).toMatchObject({ revision: 1, supersedes: old.grantId });
    expect(next).not.toHaveProperty("expectedSupersededRevision");
    expect(f.store.getLatest(old.grantId)).toMatchObject({ revision: 2, revokedAt: NOW });
    expect(() => f.store.issue(issue({ supersedes: old.grantId, expectedSupersededRevision: 2 }))).toThrow(TaskGrantDeniedError);
    expect(() => f.store.revoke(old.grantId, 2, issuer)).toThrow(TaskGrantDeniedError);
    expect(f.store.auditForTask(TASK).map((a) => a.action)).toEqual(["issue", "supersede", "issue"]);
  });

  test("reissue independently verifies task, new binding and targets before invalidation", () => {
    const f = fixture(); const old = f.store.issue(issue());
    expect(() => f.store.issue(issue({ supersedes: old.grantId, expectedSupersededRevision: 1, scope: { ...scope, targetIds: [{ targetId: "lab-1", configVersion: 8 }] } }))).toThrow(TaskGrantDeniedError);
    f.setVerified({ ...issueContext(), task: { ...context().task, taskId: OTHER }, issuer });
    expect(() => f.store.issue(issue({ taskId: OTHER, supersedes: old.grantId, expectedSupersededRevision: 1 }))).toThrow(TaskGrantDeniedError);
    expect(f.store.getLatest(old.grantId)).toEqual(old);
    f.setVerified({ ...issueContext(), task: { ...context().task, bindingEpoch: 4 }, assignedTargets: [{ targetId: "lab-1", configVersion: 8 }], issuer });
    const next = f.store.issue(issue({ supersedes: old.grantId, expectedSupersededRevision: 1, grantee: { ...grantee, bindingEpoch: 4 }, scope: { ...scope, targetIds: [{ targetId: "lab-1", configVersion: 8 }] } }));
    expect(next.grantee.bindingEpoch).toBe(4);
    expect(next.scope.targetIds).toEqual([{ targetId: "lab-1", configVersion: 8 }]);
  });

  test("audit insertion failure rolls back grant issuance and supersession together", () => {
    const f = fixture(); const old = f.store.issue(issue());
    f.db.exec("CREATE TRIGGER reject_grant_audit BEFORE INSERT ON task_grant_audit BEGIN SELECT RAISE(ABORT,'audit unavailable'); END;");
    expect(() => f.store.issue(issue({ supersedes: old.grantId, expectedSupersededRevision: 1 }))).toThrow("audit unavailable");
    expect(f.store.historyForTask(TASK)).toEqual([old]);
  });
});

const DIGEST = "sha256:" + "a".repeat(64);
const OTHER_DIGEST = "sha256:" + "b".repeat(64);
const waives = { targetIds: [targets[0]!], operationKinds: ["exec" as const] };
function manualFixture(grantScope: TaskGrantScope = { ...scope, operationKinds: ["read"] }, approvedWaivers: ApprovalExceptionInput["waives"] = waives) {
  const f = fixture(); const grant = f.store.issue(issue({ scope: grantScope }));
  const verified: VerifiedManualApproval = {
    kind: "manual_checkpoint", task: context().task, operatorId: "owner", grantId: grant.grantId, grantRevision: 1,
    callDigest: DIGEST, waives: structuredClone(approvedWaivers), expiresAt: NOW + 30_000,
    checkpointId: "checkpoint:7", sourceEventId: "human:approval-1",
  };
  let manual: VerifiedManualApproval | false | null | undefined = structuredClone(verified);
  f.authority.verifyManualApproval = () => structuredClone(manual);
  const input: ApprovalExceptionInput = {
    grantId: grant.grantId, grantRevision: 1, callDigest: DIGEST, operatorId: "owner", expiresAt: NOW + 10_000,
    waives: structuredClone(approvedWaivers), evidence: { checkpointId: "checkpoint:7", sourceEventId: "human:approval-1" },
  };
  return { ...f, grant, verified, input, setManual: (value: typeof manual) => { manual = value; } };
}

describe("manual approval exceptions", () => {
  test("accepts only the Runtime-native canonical SHA256 digest", () => {
    expect(taskGrantCallDigestSchema.safeParse(DIGEST).success).toBe(true);
    const f = manualFixture();
    for (const callDigest of ["a".repeat(64), "sha256:" + "A".repeat(64), "SHA256:" + "a".repeat(64), "sha256:abc"]) {
      expect(taskGrantCallDigestSchema.safeParse(callDigest).success).toBe(false);
      expect(() => f.store.addApprovalException({ ...f.input, callDigest })).toThrow();
      expect(() => f.store.effectiveApprovalExceptions(f.grant.grantId, callDigest)).toThrow();
    }
    const approval = f.store.addApprovalException(f.input);
    expect(f.db.query("SELECT call_digest FROM task_grant_approval_exceptions").get()).toEqual({ call_digest: DIGEST });
    expect(f.store.approvalHistory(f.grant.grantId)).toEqual([approval]);
  });

  test("stores an immutable, digest-scoped manual exception and ID-only audit", () => {
    const f = manualFixture();
    const approval = f.store.addApprovalException(f.input);
    expect(approval).toMatchObject({ grantId: f.grant.grantId, grantRevision: 1, callDigest: DIGEST, operatorId: "owner", issuedAt: NOW, expiresAt: NOW + 10_000, waives });
    expect(approval).not.toHaveProperty("evidence");
    expect(f.store.approvalHistory(f.grant.grantId)).toEqual([approval]);
    expect(f.store.effectiveApprovalExceptions(f.grant.grantId, DIGEST)).toEqual([approval]);
    expect(f.store.effectiveApprovalExceptions(f.grant.grantId, OTHER_DIGEST)).toEqual([]);
    expect(f.store.effectiveApprovalExceptions(OTHER, DIGEST)).toEqual([]);
    expect(f.store.getLatest(f.grant.grantId)).toEqual(f.grant);
    const audit = f.store.auditForTask(TASK).at(-1)!;
    expect(audit).toMatchObject({ action: "approve", approvalId: approval.approvalId, grantId: f.grant.grantId, grantRevision: 1, sourceEventId: "human:approval-1" });
    expect(audit).not.toHaveProperty("callDigest");
    expect(audit).not.toHaveProperty("waives");
    expect(() => f.db.run("UPDATE task_grant_approval_exceptions SET document_json='{}'")).toThrow();
    expect(() => f.db.run("DELETE FROM task_grant_approval_exceptions")).toThrow();
  });

  test.each([false, null, undefined])("requires a successful manual-checkpoint verification (%s)", (value) => {
    const f = manualFixture(); f.setManual(value);
    expect(() => f.store.addApprovalException(f.input)).toThrow(TaskGrantDeniedError);
    expect(f.store.approvalHistory(f.grant.grantId)).toEqual([]);
    expect(f.store.auditForTask(TASK)).toHaveLength(1);
  });

  test("rejects automatic policy evidence even when it otherwise matches", () => {
    const f = manualFixture();
    for (const value of [{ ...f.verified, kind: "automatic_policy" }, { ...f.verified, policy: "allow" }]) {
      f.setManual(value as never);
      expect(() => f.store.addApprovalException(f.input)).toThrow(TaskGrantDeniedError);
    }
  });

  test("binds manual evidence to independently known task, actor, grant, revision, digest and checkpoint", () => {
    const f = manualFixture();
    const invalid = [
      { task: { ...context().task, taskId: OTHER } }, { task: { ...context().task, installationId: OTHER } },
      { task: { ...context().task, agentId: OTHER } }, { task: { ...context().task, operatorId: "intruder" } },
      { task: { ...context().task, bindingEpoch: 4 } }, { operatorId: "intruder" },
      { grantId: OTHER }, { grantRevision: 2 }, { callDigest: OTHER_DIGEST },
      { checkpointId: "checkpoint:other" }, { sourceEventId: "human:other" },
    ];
    for (const patch of invalid) {
      f.setManual({ ...f.verified, ...patch });
      expect(() => f.store.addApprovalException(f.input)).toThrow(TaskGrantDeniedError);
    }
    f.setManual(f.verified);
    for (const patch of [{ operatorId: "intruder" }, { callDigest: OTHER_DIGEST }, { expiresAt: NOW + 30_001 }]) {
      expect(() => f.store.addApprovalException({ ...f.input, ...patch })).toThrow(TaskGrantDeniedError);
    }
    expect(() => f.store.addApprovalException({ ...f.input, grantRevision: 2 })).toThrow(TaskGrantConflictError);
  });

  test("rejects unverified waiver additions and targets outside trusted admission", () => {
    const f = manualFixture();
    expect(() => f.store.addApprovalException({ ...f.input, waives: { ...waives, operationKinds: ["exec", "collect"] } })).toThrow(TaskGrantDeniedError);
    expect(() => f.store.addApprovalException({ ...f.input, waives: { ...waives, targetIds: targets } })).toThrow(TaskGrantDeniedError);
    const outside = { targetIds: [{ targetId: "lab-3", configVersion: 1 }], operationKinds: ["read" as const] };
    f.setManual({ ...f.verified, waives: outside });
    f.setContext({ ...context(), assignedTargets: [...targets, outside.targetIds[0]!] });
    expect(() => f.store.addApprovalException({ ...f.input, waives: outside })).toThrow(TaskGrantDeniedError);
  });

  test.each(["target-only", "operation-only"] as const)("persists a %s waiver without demanding both gaps", (gap) => {
    const targetOnly = gap === "target-only";
    const approved = { targetIds: targetOnly ? [targets[0]!] : [], operationKinds: targetOnly ? [] : ["exec" as const] };
    const f = manualFixture({ ...scope, targetIds: targetOnly ? [targets[1]!] : targets, operationKinds: ["read"] }, approved);
    const saved = f.store.addApprovalException(f.input);
    expect(saved.waives).toEqual(approved);
    expect(f.store.effectiveApprovalExceptions(f.grant.grantId, DIGEST)).toEqual([saved]);
    expect(f.store.getLatest(f.grant.grantId)?.scope.targetIds).toEqual(targetOnly ? [targets[1]!] : targets);
  });

  test("omitted-target waivers require independent assignment and admission versions on write and read", () => {
    const f = manualFixture({ ...scope, targetIds: [targets[1]!] });
    const saved = f.store.addApprovalException(f.input);
    const invalidContexts: CurrentTaskGrantContext[] = [
      { ...context(), assignedTargets: [targets[1]!] },
      { ...context(), assignedTargets: [{ targetId: "lab-1", configVersion: 8 }, targets[1]!] },
      { ...context(), admissionTargetVersions: [targets[1]!] },
      { ...context(), admissionTargetVersions: [{ targetId: "lab-1", configVersion: 8 }, targets[1]!] },
    ];
    for (const trusted of invalidContexts) {
      f.setContext(trusted);
      expect(() => f.store.addApprovalException(f.input)).toThrow(TaskGrantDeniedError);
      expect(f.store.effectiveApprovalExceptions(f.grant.grantId, DIGEST)).toEqual([]);
    }
    f.setContext({ ...context(), admissionTargetVersions: undefined } as never);
    expect(() => f.store.addApprovalException(f.input)).toThrow(TaskGrantDeniedError);
    expect(f.store.effectiveApprovalExceptions(f.grant.grantId, DIGEST)).toEqual([]);
    expect(f.store.approvalHistory(f.grant.grantId)).toEqual([saved]);
  });

  test("a checkpoint cannot replace an omitted target's independently admitted version", () => {
    const f = manualFixture({ ...scope, targetIds: [targets[1]!] });
    const newVersion = { targetIds: [{ targetId: "lab-1", configVersion: 8 }], operationKinds: ["exec" as const] };
    f.setManual({ ...f.verified, waives: newVersion });
    expect(() => f.store.addApprovalException({ ...f.input, waives: newVersion })).toThrow(TaskGrantDeniedError);
    f.setContext({ ...context(), assignedTargets: [{ targetId: "lab-1", configVersion: 8 }, targets[1]!] });
    expect(() => f.store.addApprovalException({ ...f.input, waives: newVersion })).toThrow(TaskGrantDeniedError);
    expect(f.store.approvalHistory(f.grant.grantId)).toEqual([]);
  });

  test("reads independent current target assignment/version, not requested or checkpoint target pairs", () => {
    const f = manualFixture();
    f.setContext({ ...context(), assignedTargets: [targets[1]!] });
    expect(() => f.store.addApprovalException(f.input)).toThrow(TaskGrantDeniedError);
    f.setContext({ ...context(), assignedTargets: [{ targetId: "lab-1", configVersion: 8 }, targets[1]!] });
    expect(() => f.store.addApprovalException(f.input)).toThrow(TaskGrantDeniedError);
    const updated = { ...waives, targetIds: [{ targetId: "lab-1", configVersion: 8 }] };
    f.setManual({ ...f.verified, waives: updated });
    expect(() => f.store.addApprovalException({ ...f.input, waives: updated })).toThrow(TaskGrantDeniedError);
  });

  test("effective reads fail closed on changed task identity and any changed grant target", () => {
    const f = manualFixture(); f.store.addApprovalException(f.input);
    for (const patch of [{ taskId: OTHER }, { installationId: OTHER }, { agentId: OTHER }, { operatorId: "other" }, { bindingEpoch: 4 }]) {
      f.setContext({ ...context(), task: { ...context().task, ...patch } });
      expect(f.store.effectiveApprovalExceptions(f.grant.grantId, DIGEST)).toEqual([]);
    }
    for (const assignedTargets of [[], [targets[0]!], [targets[0]!, { targetId: "lab-2", configVersion: 5 }]]) {
      f.setContext({ ...context(), assignedTargets });
      expect(f.store.effectiveApprovalExceptions(f.grant.grantId, DIGEST)).toEqual([]);
    }
    f.setContext(false);
    expect(f.store.effectiveApprovalExceptions(f.grant.grantId, DIGEST)).toEqual([]);
    expect(() => f.store.addApprovalException(f.input)).toThrow(TaskGrantDeniedError);
    expect(f.store.approvalHistory(f.grant.grantId)).toHaveLength(1);
  });

  test.each(["read_only", "diagnostic"] as const)("never waives exec below a mutating ceiling (%s)", (sideEffectCeiling) => {
    const f = manualFixture({ ...scope, operationKinds: ["read"], sideEffectCeiling });
    expect(() => f.store.addApprovalException(f.input)).toThrow(TaskGrantDeniedError);
  });

  test("strict approval input permits no path/ceiling expansion, credentials, or malformed digest", () => {
    const f = manualFixture();
    for (const patch of [
      { fullAccess: true }, { password: "DO_NOT_PERSIST" }, { policy: "allow" },
      { waives: { ...waives, pathScopes: ["/"] } }, { waives: { ...waives, sideEffectCeiling: "mutating" } },
      { evidence: { ...f.input.evidence, token: "DO_NOT_PERSIST" } },
      { callDigest: "sha256:abc" }, { callDigest: "A".repeat(64) }, { expiresAt: NOW },
      { waives: { ...waives, operationKinds: ["exec", "exec"] } },
      { waives: { ...waives, targetIds: [targets[0]!, targets[0]!] } },
      { waives: { targetIds: [], operationKinds: [] } },
      { waives: { ...waives, targetIds: ["lab-1"] } },
    ]) expect(() => f.store.addApprovalException({ ...f.input, ...patch } as never)).toThrow();
    expect(f.store.approvalHistory(f.grant.grantId)).toEqual([]);
  });

  test("expires at the exact boundary and never outlives the grant or approved interval", () => {
    const f = manualFixture();
    f.setManual({ ...f.verified, expiresAt: NOW + 90_000 });
    expect(() => f.store.addApprovalException({ ...f.input, expiresAt: NOW + 60_001 })).toThrow(TaskGrantDeniedError);
    const approval = f.store.addApprovalException(f.input);
    f.setNow(NOW + 9_999);
    expect(f.store.effectiveApprovalExceptions(f.grant.grantId, DIGEST)).toEqual([approval]);
    f.setNow(NOW + 10_000);
    expect(f.store.effectiveApprovalExceptions(f.grant.grantId, DIGEST)).toEqual([]);
    f.setNow(NOW + 60_000);
    expect(() => f.store.addApprovalException({ ...f.input, expiresAt: NOW + 70_000 })).toThrow(TaskGrantDeniedError);
  });

  test.each(["narrow", "revoke", "supersede"] as const)("%s invalidates old exceptions without deleting their audit history", (action) => {
    const f = manualFixture(); const approval = f.store.addApprovalException(f.input);
    if (action === "narrow") f.store.narrow(f.grant.grantId, 1, { expiresAt: NOW + 40_000 }, issuer);
    if (action === "revoke") f.store.revoke(f.grant.grantId, 1, issuer);
    if (action === "supersede") {
      const replacement = f.store.issue(issue({ supersedes: f.grant.grantId, expectedSupersededRevision: 1 }));
      expect(f.store.effectiveApprovalExceptions(replacement.grantId, DIGEST)).toEqual([]);
    }
    expect(f.store.effectiveApprovalExceptions(f.grant.grantId, DIGEST)).toEqual([]);
    expect(f.store.approvalHistory(f.grant.grantId)).toEqual([approval]);
    expect(() => f.store.addApprovalException(f.input)).toThrow(TaskGrantConflictError);
    if (action !== "narrow") expect(() => f.store.addApprovalException({ ...f.input, grantRevision: 2 })).toThrow(TaskGrantDeniedError);
  });

  test("an audit failure rolls back the exception insert", () => {
    const f = manualFixture();
    f.db.exec("CREATE TRIGGER reject_approval_audit BEFORE INSERT ON task_grant_audit WHEN NEW.action='approve' BEGIN SELECT RAISE(ABORT,'audit unavailable'); END;");
    expect(() => f.store.addApprovalException(f.input)).toThrow("audit unavailable");
    expect(f.store.approvalHistory(f.grant.grantId)).toEqual([]);
  });
});

describe("persisted exceptions roundtrip through real Runtime preflight", () => {
  test.each(["target-only", "operation-only", "both"] as const)("%s gap: persisted approval is call-bound; changed version/ceiling deny", async (gap) => {
    const targetMissing = gap !== "operation-only";
    const operationMissing = gap !== "target-only";
    const approved: ApprovalExceptionInput["waives"] = {
      targetIds: targetMissing ? [targets[0]!] : [], operationKinds: operationMissing ? ["exec"] : [],
    };
    const f = manualFixture({
      ...scope, targetIds: targetMissing ? [targets[1]!] : targets,
      operationKinds: operationMissing ? ["read"] : ["read", "exec"],
    }, approved);
    const binding = prepareRemoteExecutionBinding({
      schema_version: "flyclaw.runtime.remote-execution-binding.v1", subject_id: AGENT, subject_revision: 1,
      installation_id: INSTALLATION, binding_epoch: 3, operator_id: "owner", task_id: TASK,
      grant_id: f.grant.grantId, grant_revision: 1, source_provider: "voxloom",
      target_versions: structuredClone(targets),
    });
    const call: RemoteExecutionCall = {
      callId: `call-grant-roundtrip-${gap}-1`,
      operation: "exec", targetId: "lab-1", toolId: "remote.exec", arguments: { command: "printf fixture", cwd: "/srv/app" },
    };
    // Each test owns fresh facts. No Runtime module/global state is mutated.
    const originalFacts: RemoteExecutionAuthorityFacts = {
      task: { ...context().task, active: true },
      agent: { agentId: AGENT, enabled: true, capabilityPacks: ["exec"] },
      installation: { installationId: INSTALLATION, agentId: AGENT, bindingEpoch: 3, enabled: true, active: true, executionAllowed: true },
      grant: f.store.getLatest(f.grant.grantId)!,
      target: { targetId: "lab-1", configVersion: 7, enabled: true, retiredAt: null, enforcement: "supervised", pathScopes: ["/srv/app"], attestationStatus: "n/a" },
      assignment: { agentId: AGENT, targetId: "lab-1", revision: 1, enabled: true, unboundAt: null },
      exceptions: [],
    };
    const evaluate = (facts: RemoteExecutionAuthorityFacts, requested: RemoteExecutionCall = call) => evaluateRemoteExecutionPreflight({
      binding, call: requested, services: { resolveAuthority: () => structuredClone(facts) }, now: NOW,
    });
    const before = await evaluate(originalFacts);
    expect(before).toMatchObject({ status: "authorization_required", missingScope: approved });
    expect(before.callDigest).toMatch(/^sha256:[0-9a-f]{64}$/u);
    if (before.status !== "authorization_required") throw new Error("expected a manual checkpoint");
    // Server-known checkpoint binds the real Runtime digest, independently of save input.
    f.setManual({ ...f.verified, callDigest: before.callDigest });
    const saved = f.store.addApprovalException({ ...f.input, callDigest: before.callDigest });
    const exceptions: RemoteExecutionAuthorityFacts["exceptions"] = f.store.effectiveApprovalExceptions(f.grant.grantId, before.callDigest);
    expect(exceptions).toEqual([saved]);
    const roundtripped: RemoteExecutionAuthorityFacts = JSON.parse(JSON.stringify({ ...originalFacts, exceptions }));
    expect(roundtripped.exceptions[0]?.waives).toEqual(approved);
    expect(await evaluate(roundtripped)).toMatchObject({ status: "allow", callDigest: before.callDigest, usedExceptionIds: [saved.approvalId] });

    // Identical tool/arguments, but a distinct logical call cannot replay approval.
    const differentCall = { ...call, callId: `call-grant-roundtrip-${gap}-2` };
    const replay = await evaluate(roundtripped, differentCall);
    expect(replay).toMatchObject({ status: "authorization_required", reasonCode: "enumeration_required", missingScope: approved });
    expect(replay.callDigest).toMatch(/^sha256:[0-9a-f]{64}$/u);
    expect(replay.callDigest).not.toBe(before.callDigest);
    expect(f.store.effectiveApprovalExceptions(f.grant.grantId, replay.callDigest!)).toEqual([]);
    expect(await evaluate(originalFacts, differentCall)).toMatchObject({ status: "authorization_required", callDigest: replay.callDigest });
    // Checkpoint resume retains callId, not an attempt nonce; the original still works.
    expect(await evaluate(roundtripped)).toMatchObject({ status: "allow", callDigest: before.callDigest, usedExceptionIds: [saved.approvalId] });

    if (targetMissing) {
      const staleWaiver = { ...roundtripped, exceptions: roundtripped.exceptions.map((exception) => ({
        ...exception, waives: { ...exception.waives, targetIds: [{ targetId: "lab-1", configVersion: 8 }] },
      })) };
      expect(await evaluate(staleWaiver)).toMatchObject({ status: "denied", reasonCode: "exception_not_applicable" });
    }
    expect(await evaluate({ ...roundtripped, target: { ...roundtripped.target, configVersion: 8 } }))
      .toMatchObject({ status: "denied", reasonCode: "target_version_mismatch" });
    const narrowed = f.store.narrow(f.grant.grantId, 1, {
      scope: { ...f.grant.scope, operationKinds: ["read"], sideEffectCeiling: "read_only" },
    }, issuer);
    expect(f.store.effectiveApprovalExceptions(f.grant.grantId, before.callDigest)).toEqual([]);
    expect(await evaluate({ ...roundtripped, grant: narrowed })).toMatchObject({ status: "denied", reasonCode: "side_effect_ceiling" });
    expect(f.store.approvalHistory(f.grant.grantId)).toEqual([saved]);
  });
});
