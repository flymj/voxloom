import { realpathSync } from "node:fs";
import { expect, test } from "bun:test";

import { conversationSessionScopeId, Dispatcher } from "../src/dispatch/dispatcher.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

// Multi-repository installations previously collapsed to an unbound foreground
// run: `hasCoding` required `repositoryBindings.length <= 1`, so a coding-capable
// Agent bound to two or more repositories lost repositoryRoot, the aggregate
// repository scope, and therefore every MCP tool resolved through the default
// repository group. These tests pin the aggregate-anchor contract: the run
// anchors on the default binding and carries every enabled member, while
// single-binding runs keep their exact legacy shape.

test("multi-repository bindings anchor the foreground run on the default repository with an aggregate scope", async () => {
  const fixture = makeDispatchFixture();
  const installed = fixture.bind("group-a", "Builder", "Build", {
    capabilityPacks: ["assistant", "coding"],
    repositoryBindings: [
      { isDefault: true },
      { accessMode: "read_only" },
    ],
  });
  fixture.acceptMention("group-a", "event-a", "对比这两个仓库里的实现");
  await new Dispatcher(fixture.dependencies).tick(1_000);
  expect(fixture.runtime.calls).toHaveLength(1);
  const call = fixture.runtime.calls[0]!;
  expect(call.sessionScopeId).toBe(conversationSessionScopeId(installed.installationId, "user"));
  // A multi-repository coding run stays write-eligible exactly like the
  // single-binding coding run; per-member access modes fence the writes.
  expect(call.requestedCapabilities).toEqual(["read", "write"]);
  expect(call.repositoryRoot).toBeDefined();
  expect(call.defaultRepositoryId).toBeDefined();
  expect(call.repositories).toHaveLength(2);
  expect(call.repositories!.map((member) => member.accessMode)).toEqual(["controlled_write", "read_only"]);
  const defaultMember = call.repositories!.find((member) => member.repositoryId === call.defaultRepositoryId)!;
  expect(defaultMember).toBeDefined();
  expect(defaultMember.accessMode).toBe("controlled_write");
  // The aggregate anchor root is the default binding's registered root.
  expect(realpathSync(call.repositoryRoot!)).toBe(realpathSync(defaultMember.rootPath));
  // Every bound repository is a distinct member of the scope.
  expect(new Set(call.repositories!.map((member) => member.repositoryId)).size).toBe(2);
  expect(new Set(call.repositories!.map((member) => realpathSync(member.rootPath))).size).toBe(2);
});

test("multi-repository bindings keep read-only members fenced and still answer when execution is disabled", async () => {
  const fixture = makeDispatchFixture();
  fixture.bind("group-b", "Builder", "Build", {
    capabilityPacks: ["assistant", "coding"],
    repositoryBindings: [
      { isDefault: true },
      { accessMode: "read_only" },
    ],
  });
  fixture.acceptMention("group-b", "event-b", "查一下流水线状态");
  await new Dispatcher({ ...fixture.dependencies, localExecutionDisabled: true }).tick(1_000);
  expect(fixture.runtime.calls).toHaveLength(1);
  const call = fixture.runtime.calls[0]!;
  expect(call.requestedCapabilities).toEqual(["read"]);
  expect(call.repositoryRoot).toBeUndefined();
  expect(call.defaultRepositoryId).toBeUndefined();
  expect(call.repositories).toBeUndefined();
});

test("single-binding controlled_write runs keep the legacy single-root shape", async () => {
  const fixture = makeDispatchFixture();
  const installed = fixture.bind("group-c", "Builder", "Build", {
    capabilityPacks: ["assistant", "coding"],
    codingWorkspace: true,
  });
  fixture.acceptMention("group-c", "event-c", "检查当前实现");
  await new Dispatcher(fixture.dependencies).tick(1_000);
  expect(fixture.runtime.calls).toHaveLength(1);
  const call = fixture.runtime.calls[0]!;
  expect(call.sessionScopeId).toBe(conversationSessionScopeId(installed.installationId, "user"));
  expect(call.requestedCapabilities).toEqual(["read", "write"]);
  expect(call.repositoryRoot).toBeDefined();
  expect(call.repositories).toBeUndefined();
  expect(call.defaultRepositoryId).toBeUndefined();
});

test("single-binding read_only runs keep the fenced single-member scope", async () => {
  const fixture = makeDispatchFixture();
  fixture.bind("group-d", "Builder", "Build", {
    capabilityPacks: ["assistant", "coding"],
    repositoryBindings: [{ isDefault: true, accessMode: "read_only" }],
  });
  fixture.acceptMention("group-d", "event-d", "读一下这个仓库的文件");
  await new Dispatcher(fixture.dependencies).tick(1_000);
  expect(fixture.runtime.calls).toHaveLength(1);
  const call = fixture.runtime.calls[0]!;
  expect(call.requestedCapabilities).toEqual(["read", "write"]);
  expect(call.repositoryRoot).toBeDefined();
  expect(call.repositories).toHaveLength(1);
  expect(call.repositories![0]!.accessMode).toBe("read_only");
  expect(call.repositories![0]!.repositoryId).toBe(call.defaultRepositoryId!);
});
