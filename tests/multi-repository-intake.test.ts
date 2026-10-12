import { expect, test } from "bun:test";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import type { UnifiedIntakeDecision } from "../src/intake/intake-model.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

function fixture() {
  const f = makeDispatchFixture();
  const a = f.bind("alpha", "Builder", "Inspect selected repositories", { capabilityPacks: ["assistant", "coding"], codingWorkspace: true });
  const b = f.bind("bravo", "Other", "Other conversation", { capabilityPacks: ["coding"], codingWorkspace: true });
  const installation = f.registry.rebindInstallation(a.installationId, a.agentId, a.revision, { repositoryBindings: [
    { codingWorkspaceId: a.codingWorkspaceId!, isDefault: true },
    { codingWorkspaceId: b.codingWorkspaceId!, accessMode: "read_only" },
  ] });
  const decision: UnifiedIntakeDecision = {
    schemaVersion: "voxloom.intake-decision.v3", status: "ready", route: "coding_task", confidence: 0.99,
    requiresWrite: false, needsRepository: true, defaultRepositoryId: b.codingWorkspaceId!,
    repositories: [a, b].map(item => ({ codingWorkspaceId: item.codingWorkspaceId!, accessMode: "read_only" })),
    brief: { schemaVersion: "voxloom.coding-task-brief.v2", intention: "核对两个仓库的接口", steps: ["阅读双方接口", "核对兼容性"], deliverables: ["结论"], assumptions: [], userVisibleScope: "只读两个仓库", source: "model" },
    source: "model",
  };
  return { f, a, b, installation, decision };
}

test("intake selects two bound repositories and keeps the chosen default in one immutable task", async () => {
  const { f, a, b, installation, decision } = fixture();
  f.runtime.intakeDecision = decision;
  f.acceptMention("alpha", "multi", "请核对 alpha 和 bravo 的接口");
  await new Dispatcher({ ...f.dependencies, codingExecutorCapabilities: { repositoryScopeV1: { maxRepositories: 16 } } }).tick(1000);
  const store = f.workspaceManager.open(installation);
  const tasks = store.listCodingTasks();
  expect(tasks).toHaveLength(1);
  expect(tasks[0]!.codingWorkspaceId).toBe(b.codingWorkspaceId!);
  const attempt = store.listCodingTaskAttempts(tasks[0]!.taskId)[0]!;
  const permission = store.getCodingPermissionSnapshot(attempt.permissionSnapshotId)!;
  expect(permission.repositoryScope?.repositories.map(item => item.codingWorkspaceId)).toEqual([a.codingWorkspaceId!, b.codingWorkspaceId!]);
  expect(permission.repositoryScope?.defaultRepositoryId).toBe(b.codingWorkspaceId!);
  expect(f.runtime.intakeCalls[0]!.repositories?.map(item => item.codingWorkspaceId)).toEqual([a.codingWorkspaceId!, b.codingWorkspaceId!]);
  expect(JSON.stringify(f.runtime.intakeCalls[0])).not.toContain(f.registry.getCodingWorkspace(b.codingWorkspaceId!)!.rootPath);
});

test("legacy ambiguous intake never silently executes just the first repository", async () => {
  const { f, installation } = fixture();
  f.runtime.intentPreview.selectedCapability = "coding";
  f.acceptMention("alpha", "legacy", "请检查实现");
  await new Dispatcher(f.dependencies).tick(1000);
  expect(f.workspaceManager.open(installation).listCodingTasks()).toHaveLength(0);
  expect(f.runtime.calls).toHaveLength(0);
  expect(f.channel.sent.map(item => item.message.text).join(" ")).toContain("多个仓库");
});

test("sync answers in a multi-repository conversation anchor on the default repository through the fenced aggregate scope", async () => {
  const { f } = fixture();
  f.runtime.intakeDecision = { schemaVersion: "voxloom.intake-decision.v2", status: "ready", route: "sync_answer", confidence: 1, source: "model" };
  f.acceptMention("alpha", "hello", "你好");
  await new Dispatcher(f.dependencies).tick(1000);
  expect(f.runtime.calls).toHaveLength(1);
  const call = f.runtime.calls[0]!;
  // The aggregate anchor restores the single-binding shape for a bound coding
  // chat: a write-eligible session anchored on the default repository, with
  // every member carried and fenced by its binding access mode. Writes can
  // never reach a read-only member, so no implicit authority escapes the
  // explicit bindings, and read-only MCP tools resolve through the default
  // repository's server group again.
  expect(call.repositoryRoot).toBeDefined();
  expect(call.requestedCapabilities).toEqual(["read", "write"]);
  expect(call.defaultRepositoryId).toBeDefined();
  expect(call.repositories!.map(item => item.accessMode)).toEqual(["controlled_write", "read_only"]);
  expect(call.repositories!.find(item => item.repositoryId === call.defaultRepositoryId)!.accessMode).toBe("controlled_write");
});
