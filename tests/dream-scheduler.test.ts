import { expect, test } from "bun:test";

import { DreamScheduler } from "../src/dream/dream-scheduler.ts";
import { DreamService } from "../src/dream/dream-service.ts";
import type { GenericRunInput } from "../src/runtime/runtime-host.ts";
import type { WorkspaceStore } from "../src/workspaces/workspace-store.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";
import { citeAllHandles } from "./helpers/dream-handles.ts";

class DreamRuntime {
  readonly calls: GenericRunInput[] = [];

  constructor(
    private readonly handler: (input: GenericRunInput) => string = () =>
      JSON.stringify({
        summary: "自省完成。",
        entries: [{ title: "结论", content: "调度器提炼的知识。" }],
      }),
  ) {}

  async run(input: GenericRunInput) {
    this.calls.push(input);
    return {
      correlationId: input.correlationId,
      runtimeSessionId: `session:${input.sessionScopeId}`,
      runtimeRunId: `run:${input.correlationId}`,
      status: "completed" as const,
      resultText: citeAllHandles(this.handler(input), input.message),
      errorText: "",
    };
  }
}

function at(day: number, hour: number, minute = 0): number {
  return new Date(2026, 8, day, hour, minute, 0, 0).getTime();
}

function say(store: WorkspaceStore, id: string, text: string, recordedAt: number) {
  store.retainInboundMessage({
    inboxId: `in-${id}`,
    messageType: "text",
    actorId: "u1",
    actorDisplayName: "小明",
    text,
    occurredAt: recordedAt,
    recordedAt,
  });
}

function makeScheduler(options: {
  dreamTime?: string | null;
  dreamTimeOverride?: string | null;
  handler?: (input: GenericRunInput) => string;
}) {
  const fixture = makeDispatchFixture();
  const installation = fixture.bind("g1", "Dreamer", "你是助手。", {
    ...(options.dreamTime === undefined ? {} : { dreamTime: options.dreamTime }),
    ...(options.dreamTimeOverride === undefined
      ? {}
      : { dreamTimeOverride: options.dreamTimeOverride }),
  });
  const store = fixture.workspaceManager.open(installation);
  say(store, "1", "生产端口是 9443", at(1, 8));
  const runtime =
    options.handler === undefined
      ? new DreamRuntime()
      : new DreamRuntime(options.handler);
  let now = at(1, 0);
  const clock = () => now;
  const service = new DreamService({
    registry: fixture.registry,
    workspaces: fixture.workspaceManager,
    runtime,
    now: clock,
  });
  const scheduler = new DreamScheduler({
    registry: fixture.registry,
    workspaces: fixture.workspaceManager,
    service,
    now: clock,
  });
  return {
    fixture,
    installation,
    store,
    runtime,
    scheduler,
    setNow(value: number) {
      now = value;
    },
  };
}

test("nothing runs before the configured time and exactly one dream runs after it", async () => {
  const world = makeScheduler({ dreamTime: "22:00" });

  world.setNow(at(1, 12));
  await world.scheduler.tick();
  expect(world.runtime.calls).toHaveLength(0);
  expect(world.store.listDreamJournal()).toHaveLength(0);

  world.setNow(at(1, 22, 5));
  await world.scheduler.tick();
  expect(world.runtime.calls).toHaveLength(1);
  expect(world.store.listDreamJournal()[0]).toMatchObject({
    dreamDay: "2026-09-01",
    status: "completed",
    entryCount: 1,
  });

  world.setNow(at(1, 23));
  await world.scheduler.tick();
  expect(world.runtime.calls).toHaveLength(1);
  expect(world.store.listDreamJournal()).toHaveLength(1);
});

test("a same-day restart catches up but a missed day is not replayed", async () => {
  const world = makeScheduler({ dreamTime: "03:00" });

  // 进程在 03:00 时未运行；同日 20:00 首个 tick 补跑当天。
  world.setNow(at(1, 20));
  await world.scheduler.tick();
  expect(world.store.listDreamJournal()[0]).toMatchObject({ dreamDay: "2026-09-01" });

  // 整个 9/2 都停机，9/3 02:00（未到点）不触发。
  world.setNow(at(3, 2));
  await world.scheduler.tick();
  expect(world.store.listDreamJournal()).toHaveLength(1);

  // 9/3 到点后只以 9/3 为梦境日补跑一次，不追 9/2。
  say(world.store, "2", "新消息", at(3, 1));
  world.setNow(at(3, 4));
  await world.scheduler.tick();
  const journal = world.store.listDreamJournal();
  expect(journal).toHaveLength(2);
  expect(journal.map((item) => item.dreamDay).sort()).toEqual([
    "2026-09-01",
    "2026-09-03",
  ]);
});

test("an installation override of none disables dreaming despite the agent default", async () => {
  const world = makeScheduler({ dreamTime: "03:00", dreamTimeOverride: "none" });
  world.setNow(at(1, 23));
  await world.scheduler.tick();
  expect(world.runtime.calls).toHaveLength(0);
  expect(world.store.listDreamJournal()).toHaveLength(0);
});

test("an installation override supplies the time when the agent has none", async () => {
  const world = makeScheduler({ dreamTime: null, dreamTimeOverride: "10:00" });

  world.setNow(at(1, 9));
  await world.scheduler.tick();
  expect(world.runtime.calls).toHaveLength(0);

  world.setNow(at(1, 10, 1));
  await world.scheduler.tick();
  expect(world.runtime.calls).toHaveLength(1);
});

test("paused installations and agents without a dream time are skipped", async () => {
  const world = makeScheduler({ dreamTime: "03:00" });
  world.fixture.registry.pauseInstallation(
    world.installation.installationId,
    world.installation.revision,
  );
  world.setNow(at(1, 12));
  await world.scheduler.tick();
  expect(world.runtime.calls).toHaveLength(0);

  const silent = makeScheduler({});
  silent.setNow(at(1, 23));
  await silent.scheduler.tick();
  expect(silent.runtime.calls).toHaveLength(0);
});

test("a failed dream day is journaled once and not retried until the next day", async () => {
  const world = makeScheduler({
    dreamTime: "03:00",
    handler: () => "今天不输出 JSON",
  });

  world.setNow(at(1, 4));
  await world.scheduler.tick();
  expect(world.store.listDreamJournal()[0]).toMatchObject({
    dreamDay: "2026-09-01",
    status: "failed",
  });
  expect(world.store.listDreamJournal()[0]!.errorText).toContain("chunk 1");

  world.setNow(at(1, 5));
  await world.scheduler.tick();
  expect(world.runtime.calls).toHaveLength(1);
  expect(world.store.listDreamJournal()).toHaveLength(1);
});
