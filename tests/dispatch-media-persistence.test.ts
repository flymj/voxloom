import { expect, test } from "bun:test";

import { normalizeDingTalkCallback } from "../src/channels/dingtalk/payload.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { IntegrationCoordinator } from "../src/coding/integration-coordinator.ts";
import { CodingTaskScheduler } from "../src/coding/task-scheduler.ts";
import { TaskRunner, type CodingRuntimePort, type CodingRuntimeTaskInput } from "../src/coding/task-runner.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";
import mentioned from "./fixtures/dingtalk/text-mentioned.json";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

test("a normalized picture with unavailable bytes returns a retry hint instead of a text run", async () => {
  const fixture = makeDispatchFixture();
  fixture.bind("group-a", "Assistant", "Read images");
  fixture.channel.fetchInboundMedia = async () => { throw new Error("expired"); };
  fixture.registry.acceptEvent(normalizeDingTalkCallback("c1", JSON.stringify({
    ...mentioned, conversationId: "group-a", msgtype: "picture", content: { downloadCode: "picture-code" },
  }), 1_000).event);
  const dispatcher = new Dispatcher(fixture.dependencies);
  await dispatcher.tick(1_000);
  await dispatcher.tick(1_001);
  expect(fixture.runtime.calls).toHaveLength(0);
  expect(fixture.channel.sent.filter(item => item.message.text.includes("图片暂时无法读取"))).toHaveLength(1);
});

test("a queued coding task reloads the original image after the workspace reopens", async () => {
  const fixture = makeDispatchFixture();
  const installation = fixture.bind("group-a", "Coder", "Use screenshots", {
    capabilityPacks: ["assistant", "coding"], codingWorkspace: true,
  });
  fixture.runtime.intentPreview.selectedCapability = "coding";
  let downloads = 0;
  fixture.channel.fetchInboundMedia = async () => { downloads++; return { mime: "image/png", bytes: PNG }; };
  fixture.acceptImage("group-a", "image-for-coding", ["expiring-code"], "检查截图中的布局");
  await new Dispatcher(fixture.dependencies).tick(1_000);
  expect(fixture.runtime.intakeCalls[0]?.attachments).toHaveLength(1);
  fixture.workspaceManager.close();
  fixture.channel.fetchInboundMedia = async () => { throw new Error("expired after admission"); };
  const calls: CodingRuntimeTaskInput[] = [];
  const runtime: CodingRuntimePort = {
    async runCodingTask(input) {
      calls.push(input);
      return { correlationId: input.correlationId, runtimeSessionId: "session-image", runtimeRunId: "run-image", runtimeTaskId: "task-image", status: "completed", resultText: "完成", errorText: "", childRuns: [] };
    },
    async mergeCodingChild() { return {}; },
    async cancelCodingTask() {},
  };
  const runner = new TaskRunner({ registry: fixture.registry, workspaces: fixture.workspaceManager, runtime,
    integration: new IntegrationCoordinator({ registry: fixture.registry, runtime, workerId: "image-integration", leaseMs: 1_000 }), now: () => 2_000,
  });
  const scheduler = new CodingTaskScheduler({ registry: fixture.registry, workspaces: fixture.workspaceManager, executor: runner, workerId: "image-worker", leaseMs: 1_000 });
  await scheduler.tick(2_000);
  await scheduler.stop();
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ attachments: [{ mime: "image/png", filename: "image-1", dataBase64: PNG.toString("base64") }] });
  expect(downloads).toBe(1);
  const store = fixture.workspaceManager.open(installation);
  expect(JSON.stringify(store.listCodingTasks())).not.toContain(PNG.toString("base64"));
  expect(JSON.stringify(store.domainEvents().readAfter(0, 100))).not.toContain(PNG.toString("base64"));
});

test("retrying an inbox reuses downloaded image bytes after the provider credential expires", async () => {
  const fixture = makeDispatchFixture({ runtimeFailures: 1 });
  fixture.bind("group-a", "Assistant", "Read images");
  let downloads = 0;
  fixture.channel.fetchInboundMedia = async () => {
    downloads++;
    if (downloads > 1) throw new Error("expired");
    return { mime: "image/png", bytes: PNG };
  };
  const inboxId = fixture.acceptImage("group-a", "retry-image", ["one-use-code"]);
  const dispatcher = new Dispatcher(fixture.dependencies);
  await dispatcher.tick(1_000);
  fixture.workspaceManager.close();
  await dispatcher.tick(fixture.registry.getInbox(inboxId)!.availableAt + 1);
  expect(fixture.runtime.calls).toHaveLength(2);
  expect(fixture.runtime.calls[1]?.attachments?.[0]?.dataBase64).toBe(PNG.toString("base64"));
  expect(downloads).toBe(1);
});
