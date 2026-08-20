import { expect, test } from "bun:test";

import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

test("one connection routes two groups to one Runtime run each", async () => {
  const fixture = makeDispatchFixture();
  const a = fixture.bind("group-a", "Agent A", "Instruction A");
  const b = fixture.bind("group-b", "Agent B", "Instruction B");
  fixture.acceptMention("group-a", "event-a", "question a");
  fixture.acceptMention("group-b", "event-b", "question b");
  fixture.acceptMention("group-a", "event-a", "question a");
  const dispatcher = new Dispatcher(fixture.dependencies);

  await dispatcher.tick();
  await dispatcher.tick();
  await dispatcher.tick();

  expect(
    fixture.runtime.calls.map((call) => [
      call.sessionScopeId,
      call.instructions[0],
    ]),
  ).toEqual([
    [a.installationId, "Instruction A"],
    [b.installationId, "Instruction B"],
  ]);
  expect(fixture.channel.sent).toHaveLength(2);
});

test("unbound and non-mentioned group events never reach Runtime", async () => {
  const fixture = makeDispatchFixture();
  fixture.accept("unbound", "event-1", true);
  fixture.bind("bound", "Agent", "Instruction");
  fixture.accept("bound", "event-2", false);
  const dispatcher = new Dispatcher(fixture.dependencies);

  await dispatcher.tick();
  await dispatcher.tick();

  expect(fixture.runtime.calls).toHaveLength(0);
});

test("outbound retry uses the persisted answer without rerunning Runtime", async () => {
  const fixture = makeDispatchFixture({ failFirstSend: true });
  fixture.bind("group-a", "Agent", "Instruction");
  fixture.acceptMention("group-a", "event-a", "question");
  const dispatcher = new Dispatcher(fixture.dependencies);

  await dispatcher.tick(1_000);
  await dispatcher.tick(2_000);

  expect(fixture.runtime.calls).toHaveLength(1);
  expect(fixture.channel.sent).toHaveLength(2);
});

test("defers outbound without consuming attempts while its connection is unavailable", async () => {
  const fixture = makeDispatchFixture();
  fixture.bind("group-a", "Agent", "Instruction");
  const inboxId = fixture.acceptMention("group-a", "event-a", "question");
  fixture.channel.state = "connecting";
  const dispatcher = new Dispatcher(fixture.dependencies);

  await dispatcher.tick(1_000);

  expect(fixture.runtime.calls).toHaveLength(1);
  expect(fixture.channel.sent).toHaveLength(0);
  expect(fixture.registry.getOutboundByInbox(inboxId)).toMatchObject({
    status: "retry",
    attemptCount: 0,
  });

  fixture.channel.state = "ready";
  await dispatcher.tick(2_000);

  expect(fixture.runtime.calls).toHaveLength(1);
  expect(fixture.channel.sent).toHaveLength(1);
});

test("reclaims an expired processing lease and reuses a persisted run", async () => {
  const fixture = makeDispatchFixture();
  const installation = fixture.bind("group-a", "Agent", "Instruction");
  const inboxId = fixture.acceptMention("group-a", "event-a", "question");
  fixture.registry.claimInbox("crashed-worker", 0, 10);
  fixture.registry.recordRun({
    inboxId,
    installationId: installation.installationId,
    runtimeSessionId: "session-1",
    runtimeRunId: "run-1",
    status: "completed",
    resultText: "persisted answer",
    errorText: "",
  });

  await new Dispatcher(fixture.dependencies).tick(20);

  expect(fixture.runtime.calls).toHaveLength(0);
  expect(fixture.channel.sent[0]?.message.text).toBe("persisted answer");
});

test("turns the final Runtime failure into one safe persisted reply", async () => {
  const fixture = makeDispatchFixture({ runtimeFailures: 3 });
  fixture.bind("group-a", "Agent", "Instruction");
  const inboxId = fixture.acceptMention("group-a", "event-a", "question");
  const dispatcher = new Dispatcher(fixture.dependencies);

  await dispatcher.tick(1_000);
  await dispatcher.tick(2_000);
  await dispatcher.tick(4_000);

  expect(fixture.runtime.calls).toHaveLength(3);
  expect(fixture.registry.getRun(inboxId)?.status).toBe("failed");
  expect(fixture.channel.sent.map((item) => item.message.text)).toEqual([
    "这次没有顺利完成，请稍后再试。",
  ]);
});
