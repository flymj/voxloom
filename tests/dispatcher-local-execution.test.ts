import { expect, test } from "bun:test";

import { conversationRunAuthority } from "../src/runtime/runtime-host.ts";
import { conversationSessionScopeId } from "../src/dispatch/dispatcher.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

const NOTICE = "此实例已开启多人私有任务模式，管理员账号下不执行编码任务。";

test("conversationRunAuthority yields read-only authority when local execution is disabled", () => {
  expect(conversationRunAuthority({ hasCoding: true, codingWorkspaceRoot: "/r", localExecutionDisabled: true }))
    .toEqual({ requestedCapabilities: ["read"] });
  expect(conversationRunAuthority({ hasCoding: true, codingWorkspaceRoot: "/r", localExecutionDisabled: false }))
    .toEqual({ requestedCapabilities: ["read", "write"], repositoryRoot: "/r" });
});

test("disabled: a coding-capable Agent with a bound workspace still answers, read-only", async () => {
  const fixture = makeDispatchFixture();
  const installed = fixture.bind("group-a", "Builder", "Build", { capabilityPacks: ["assistant", "coding"], codingWorkspace: true });
  fixture.acceptMention("group-a", "event-a", "PZ1 属于哪个 palladium");
  await new Dispatcher({ ...fixture.dependencies, localExecutionDisabled: true }).tick(1_000);
  expect(fixture.runtime.calls).toHaveLength(1);
  expect(fixture.runtime.calls[0]).toMatchObject({
    sessionScopeId: conversationSessionScopeId(installed.installationId, "user"),
    requestedCapabilities: ["read"],
  });
  expect(fixture.runtime.calls[0]?.repositoryRoot).toBeUndefined();
});

test("disabled: a coding request gets the fixed text and creates no coding task", async () => {
  const fixture = makeDispatchFixture();
  const installation = fixture.bind("group-a", "Builder", "Build", { capabilityPacks: ["coding"], codingWorkspace: true });
  fixture.runtime.intentPreview = { selectedCapability: "coding", intent: "change", workflow: "implementation", confidence: 0.99, requiresWrite: true };
  fixture.runtime.preparationResult = {
    status: "ready",
    brief: {
      schemaVersion: "voxloom.coding-task-brief.v2", intention: "修改 README 并运行测试", steps: ["检查 README 和项目约定", "完成修改并运行测试"], deliverables: ["Commit"],
      assumptions: ["默认使用当前检出版本"], userVisibleScope: "在绑定编程空间内修改 README 并运行相关测试", source: "model",
    },
  };
  fixture.acceptMention("group-a", "event-a", "请修改 README 并运行测试");
  await new Dispatcher({ ...fixture.dependencies, localExecutionDisabled: true }).tick(1_000);
  expect(fixture.workspaceManager.open(installation).listCodingTasks()).toHaveLength(0);
  expect(fixture.runtime.calls).toHaveLength(0);
  expect(fixture.channel.sent[0]?.message.text).toBe(NOTICE);
});
