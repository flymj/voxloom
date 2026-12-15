import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DreamScheduler } from "../src/dream/dream-scheduler.ts";
import { DreamService } from "../src/dream/dream-service.ts";
import { PersonalMemoryManager } from "../src/knowledge/personal-memory.ts";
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

test("DreamService uses plain complete port without invoking runtime.run or agent skills, and falls back to skills: [] without complete", async () => {
  const fixture = makeDispatchFixture();
  const installation = fixture.bind("g-complete", "Dreamer", "你是助手。", { dreamTime: "03:00" });
  const agent = {
    ...fixture.registry.resolveInstallationAgent(installation)!,
    skills: [{ name: "missing-skill", path: "/nonexistent/skill.md", source: "library" as const }] as never,
  };
  const store = fixture.workspaceManager.open(installation);
  say(store, "1", "我们统一在每周二下午做发布评审。", at(1, 1));

  // 1) With complete port: runtime.run is never called.
  const completeCalls: Array<{ modelId: string; key: string }> = [];
  const runtime = new DreamRuntime();
  const service = new DreamService({
    registry: fixture.registry,
    workspaces: fixture.workspaceManager,
    runtime,
    complete: async (input) => {
      completeCalls.push({ modelId: input.modelId, key: input.key });
      return citeAllHandles(JSON.stringify({ summary: "完成", entries: [{ title: "评审时间", content: "每周二下午做发布评审。" }] }), input.user);
    },
    now: () => at(1, 4),
  });
  const journal = await service.dream(installation, agent, "2026-09-01");
  expect(journal.status).toBe("completed");
  expect(completeCalls).toHaveLength(1);
  expect(runtime.calls).toHaveLength(0);

  // 2) Without complete port: runtime.run receives skills: [] (never agent.skills).
  say(store, "2", "我们另外约定周五下午封板。", at(2, 1));
  const fallbackService = new DreamService({
    registry: fixture.registry,
    workspaces: fixture.workspaceManager,
    runtime,
    now: () => at(2, 4),
  });
  const second = await fallbackService.dream(installation, agent, "2026-09-02");
  expect(second.status).toBe("completed");
  expect(runtime.calls).toHaveLength(1);
  expect(runtime.calls[0]!.skills).toEqual([]);
});

test("person consolidation does not stamp dream.person_day on 100% failure and DreamScheduler falls back to the next healthy agent", async () => {
  const fixture = makeDispatchFixture();
  const dir = mkdtempSync(join(tmpdir(), "dream-person-fallback-"));
  const manager = new PersonalMemoryManager(dir, { now: () => at(1, 4) });
  try {
    const person = manager.openPerson("acct-1");
    // Seed two near-duplicate preferences so planPersonalConsolidation builds one cluster.
    for (const [idx, text] of [
      [1, "用户偏好回答简洁清晰有条理，并且优先使用中文回复。"],
      [2, "用户偏好回答简洁清晰有条理，并且优先使用中文输出。"],
    ] as const) {
      person.memory().create({
        origin: "extractor",
        sourceRuntimeRunId: `run-${idx}`,
        kind: "convention",
        installationKind: "direct",
        title: `偏好 ${idx}`,
        content: text,
        factType: "preference",
        subject: "回复风格",
        learning: { sourceForgetEpoch: 0 },
        activate: { tier: "observation" },
        createdAt: at(1, 1) + idx * 1000,
      });
    }
    // Create two agent stores for the same account: first agent fails model completion, second succeeds.
    manager.open({ accountId: "acct-1", agentId: "broken-agent" });
    manager.open({ accountId: "acct-1", agentId: "healthy-agent" });
    const baseAgent = fixture.registry.listAgents()[0] ?? fixture.registry.createAgent({ displayName: "Base", modelId: "m-healthy", instructions: "Be brief." });
    const agents: Record<string, typeof baseAgent> = {
      "broken-agent": { ...baseAgent, agentId: "broken-agent", modelId: "m-broken", dreamTime: "03:00" },
      "healthy-agent": { ...baseAgent, agentId: "healthy-agent", modelId: "m-healthy", dreamTime: "03:00" },
    };
    const seenModels: string[] = [];
    const service = new DreamService({
      registry: fixture.registry,
      workspaces: fixture.workspaceManager,
      runtime: new DreamRuntime(),
      complete: async (input) => {
        seenModels.push(input.modelId);
        if (input.modelId === "m-broken") throw new Error("broken model");
        return JSON.stringify({
          merged: {
            kind: "preference",
            content: "用户偏好回答简洁清晰有条理，并优先使用中文回复。",
            rationale: "merge duplicate preference",
          },
        });
      },
      now: () => at(1, 4),
    });
    const scheduler = new DreamScheduler({
      registry: fixture.registry,
      workspaces: fixture.workspaceManager,
      service,
      installations: false,
      personalMemory: {
        stores: () => [
          { accountId: "acct-1", agentId: "broken-agent", installationIds: [] },
          { accountId: "acct-1", agentId: "healthy-agent", installationIds: [] },
        ],
        open: key => manager.open(key),
        personStores: () => manager.personStores(),
        openPerson: accountId => manager.openPerson(accountId),
      },
      resolveOwnerAgent: key => agents[key.agentId] ?? null,
      now: () => at(1, 4),
    });

    await scheduler.tick(at(1, 4));
    expect(seenModels).toEqual(["m-broken", "m-healthy"]);
    expect(person.memory().audits().some(a => a.action === "dream.person_day" && a.detail.day === "2026-09-01")).toBe(true);
    expect(person.memory().audits().some(a => a.action === "dream.consolidated" && Number(a.detail.merged) === 1)).toBe(true);
    expect(person.memory().list({ status: "active" })).toHaveLength(1);
  } finally {
    manager.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
