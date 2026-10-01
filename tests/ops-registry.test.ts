import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Registry } from "../src/storage/registry.ts";
import type { OpsTaskStore } from "../src/ops/ops-task-store.ts";
import type { TaskGrantAuthority, TaskGrantStore } from "../src/ops/task-grant.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

test("registry owns additive board task and grant stores while retaining scoped identity", () => {
  const root = mkdtempSync(join(tmpdir(), "vox-ops-registry-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "registry.sqlite");
  const registry = Registry.open(path);
  cleanups.push(() => registry.close());
  const factories = registry as unknown as {
    opsTasks?: () => OpsTaskStore;
    taskGrants?: (authority: TaskGrantAuthority) => TaskGrantStore;
  };
  expect(factories.opsTasks).toBeFunction();
  expect(factories.taskGrants).toBeFunction();
  if (!factories.opsTasks || !factories.taskGrants) return;
  const agent = registry.createAgent({ displayName: "Ops", modelId: "fixture:model", capabilityPacks: ["exec"] });
  const scope = { provider: "board" as const, boardId: crypto.randomUUID(), installationId: crypto.randomUUID(),
    bindingEpoch: 1, agentId: agent.agentId, operatorId: "console:owner" };
  const tasks = factories.opsTasks.call(registry);
  const accepted = tasks.admit({ scope, clientRequestId: "request-1", prompt: "Inspect the fixture",
    explicitTargetIds: [], snapshot: { agentRevision: agent.revision, skills: [], knowledgeBases: [], targets: [] } });
  const facts = { taskId: accepted.task.taskId, installationId: scope.installationId, bindingEpoch: scope.bindingEpoch,
    agentId: scope.agentId, operatorId: scope.operatorId };
  const authority: TaskGrantAuthority = {
    verifyIssue: input => ({ task: facts, assignedTargets: [], issuer: { operatorId: "console:owner", surface: "console", sourceEventId: "intent-1" } }),
    verifyManualApproval: () => false,
    readCurrentTask: () => ({ task: facts, assignedTargets: [], admissionTargetVersions: [] }),
  };
  const grants = factories.taskGrants.call(registry, authority);
  const grant = grants.issue({ taskId: accepted.task.taskId, grantee: scopeToGrantee(scope),
    issuer: { operatorId: "console:owner", surface: "console", sourceEventId: "intent-1" },
    scope: { targetIds: [], operationKinds: [], sideEffectCeiling: "read_only", pathScopes: [] }, expiresAt: Date.now() + 60_000 });
  expect(grants.getLatest(grant.grantId)).toEqual(grant);
  expect(tasks.getScoped(accepted.task.taskId, { ...scope, installationId: crypto.randomUUID() })).toBeNull();
  const reopened = Registry.open(path);
  try {
    const other = reopened as unknown as { opsTasks(): OpsTaskStore; taskGrants(authority: TaskGrantAuthority): TaskGrantStore };
    expect(other.opsTasks().getScoped(accepted.task.taskId, scope)).toEqual(accepted.task);
    expect(other.taskGrants(authority).getLatest(grant.grantId)).toEqual(grant);
  } finally { reopened.close(); }
});

test("registry atomic admission rolls back task creation with related control work", () => {
  const root = mkdtempSync(join(tmpdir(), "vox-ops-atomic-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const registry = Registry.open(join(root, "registry.sqlite"));
  cleanups.push(() => registry.close());
  const atomic = (registry as unknown as { atomic?: <T>(operation: () => T) => T }).atomic;
  expect(atomic).toBeFunction();
  if (!atomic) return;
  const scope = { provider: "board" as const, boardId: crypto.randomUUID(), installationId: crypto.randomUUID(),
    bindingEpoch: 1, agentId: crypto.randomUUID(), operatorId: "console:owner" };
  const input = { scope, clientRequestId: "atomic-1", prompt: "No half-admission", explicitTargetIds: [],
    snapshot: { agentRevision: 1, skills: [], knowledgeBases: [], targets: [] } };
  expect(() => atomic.call(registry, () => {
    registry.opsTasks().admit(input);
    throw new Error("synthetic grant persistence failure");
  })).toThrow("synthetic grant persistence failure");
  expect(registry.opsTasks().lookupRequest({ scope, clientRequestId: input.clientRequestId,
    prompt: input.prompt, explicitTargetIds: [] })).toBeNull();
});

test("owner board listing spans its Agent bindings but not another board or operator", () => {
  const root = mkdtempSync(join(tmpdir(), "vox-board-owner-list-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const registry = Registry.open(join(root, "registry.sqlite")); cleanups.push(() => registry.close());
  const tasks = registry.opsTasks();
  const list = (tasks as unknown as { listBoardForOwner?: (boardId: string, operatorId: string, page?: { after?: number; limit?: number }) => { items: { taskId: string }[]; nextCursor: number | null } }).listBoardForOwner;
  expect(list).toBeFunction(); if (!list) return;
  const boardId = crypto.randomUUID(), operatorId = "console:owner";
  const make = (board = boardId, operator = operatorId) => tasks.admit({
    scope: { provider: "board", boardId: board, operatorId: operator, installationId: crypto.randomUUID(), bindingEpoch: 1, agentId: crypto.randomUUID() },
    clientRequestId: crypto.randomUUID(), prompt: "Owner-scoped fixture", explicitTargetIds: [],
    snapshot: { agentRevision: 1, skills: [], knowledgeBases: [], targets: [] },
  }).task;
  const first = make(), second = make(); make(crypto.randomUUID()); make(boardId, "console:other");
  const page = list.call(tasks, boardId, operatorId, { limit: 1 });
  expect(page.items.map(task => task.taskId)).toEqual([first.taskId]);
  expect(page.nextCursor).not.toBeNull();
  expect(list.call(tasks, boardId, operatorId, { after: page.nextCursor!, limit: 10 }).items.map(task => task.taskId)).toEqual([second.taskId]);
});

function scopeToGrantee(scope: { installationId: string; operatorId: string; agentId: string; bindingEpoch: number }) {
  return { installationId: scope.installationId, operatorId: scope.operatorId, agentId: scope.agentId, bindingEpoch: scope.bindingEpoch };
}
