import { expect, test } from "bun:test";

import {
  chunkTranscript,
  DreamService,
  effectiveDreamTime,
  parseDreamOutput,
} from "../src/dream/dream-service.ts";
import { DynamicKnowledgeService } from "../src/knowledge/dynamic-service.ts";
import { KnowledgeRetriever } from "../src/knowledge/retriever.ts";
import type { GenericRunInput } from "../src/runtime/runtime-host.ts";
import type { WorkspaceStore } from "../src/workspaces/workspace-store.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";
import { citeAllHandles } from "./helpers/dream-handles.ts";

class DreamRuntime {
  readonly calls: GenericRunInput[] = [];

  constructor(
    private readonly handler: (input: GenericRunInput, call: number) => string,
  ) {}

  async run(input: GenericRunInput) {
    this.calls.push(input);
    const resultText = citeAllHandles(this.handler(input, this.calls.length), input.message);
    return {
      correlationId: input.correlationId,
      runtimeSessionId: `session:${input.sessionScopeId}`,
      runtimeRunId: `run:${input.correlationId}`,
      status: "completed" as const,
      resultText,
      errorText: "",
    };
  }
}

function dreamJson(summary: string, entries: { title: string; content: string }[]) {
  return JSON.stringify({ summary, entries });
}

function say(
  store: WorkspaceStore,
  id: string,
  text: string,
  at: number,
  messageType = "text",
  actor: { id: string; name: string } = { id: "u1", name: "小明" },
) {
  store.retainInboundMessage({
    inboxId: `in-${id}`,
    messageType,
    actorId: actor.id,
    actorDisplayName: actor.name,
    text,
    occurredAt: at,
    recordedAt: at,
    // Live channel messages carry their sender kind (history is 'unknown').
    actorKind: "human",
  });
}

test("parseDreamOutput tolerates fences and chatter but rejects invalid shapes", () => {
  const payload = dreamJson("今天讨论了部署。", [
    { title: "端口约定", content: "生产端口是 9443。" },
  ]);
  expect(parseDreamOutput(payload)).toEqual({
    summary: "今天讨论了部署。",
    entries: [{ title: "端口约定", content: "生产端口是 9443。" }],
  });
  expect(parseDreamOutput("```json\n" + payload + "\n```").entries).toHaveLength(1);
  expect(parseDreamOutput("好的，我总结如下：\n" + payload + "\n以上。").summary).toBe(
    "今天讨论了部署。",
  );
  expect(parseDreamOutput(dreamJson("只有摘要", [])).entries).toEqual([]);
  expect(
    parseDreamOutput(
      dreamJson(
        "超量条目",
        Array.from({ length: 12 }, (_item, index) => ({
          title: `条目 ${index}`,
          content: `内容 ${index}`,
        })),
      ),
    ).entries,
  ).toHaveLength(10);
  expect(() => parseDreamOutput("完全没有对象")).toThrow("JSON object");
  expect(() => parseDreamOutput("{ not json }")).toThrow();
  expect(() => parseDreamOutput('{"entries": []}')).toThrow();
});

test("effectiveDreamTime resolves override precedence", () => {
  const agent = { dreamTime: "03:00" };
  const base = { dreamTimeOverride: null };
  expect(effectiveDreamTime({ ...base } as never, agent as never)).toBe("03:00");
  expect(
    effectiveDreamTime({ dreamTimeOverride: "none" } as never, agent as never),
  ).toBeNull();
  expect(
    effectiveDreamTime({ dreamTimeOverride: "09:30" } as never, agent as never),
  ).toBe("09:30");
  expect(
    effectiveDreamTime({ dreamTimeOverride: null } as never, {
      dreamTime: null,
    } as never),
  ).toBeNull();
});

test("an empty period records skipped_empty without calling the Runtime", async () => {
  const fixture = makeDispatchFixture();
  const installation = fixture.bind("g1", "Dreamer", "你是助手。", {
    dreamTime: "03:00",
  });
  const agent = fixture.registry.resolveInstallationAgent(installation)!;
  const runtime = new DreamRuntime(() => dreamJson("不应该被调用", []));
  const service = new DreamService({
    registry: fixture.registry,
    workspaces: fixture.workspaceManager,
    runtime,
    now: () => 1_000,
  });

  const journal = await service.dream(installation, agent, "2026-09-01");

  expect(journal).toMatchObject({
    dreamDay: "2026-09-01",
    status: "skipped_empty",
    messageCount: 0,
    entryCount: 0,
  });
  expect(runtime.calls).toHaveLength(0);
  const store = fixture.workspaceManager.open(installation);
  expect(store.getDreamState()).toMatchObject({
    lastDreamDay: "2026-09-01",
    cursorRecordedAt: 0,
    cursorMessageId: "",
  });
});

test("dreaming distills active knowledge, advances the cursor, and replays idempotently", async () => {
  const fixture = makeDispatchFixture();
  const installation = fixture.bind("g1", "Dreamer", "你是助手。", {
    dreamTime: "03:00",
  });
  const originalAgent = fixture.registry.resolveInstallationAgent(installation)!;
  const agent = fixture.registry.updateAgent(originalAgent.agentId, originalAgent.revision, {
    thinkingEffort: "medium",
  });
  const store = fixture.workspaceManager.open(installation);
  say(store, "1", "生产部署端口改成 9443 了", 100);
  // Two members speak, so the entries are observations (M2-c single-member rule not triggered).
  say(store, "2", "记住负责人是小明", 200, "text", { id: "u2", name: "小红" });
  say(store, "3", "", 250);
  say(store, "4", "[图片]", 260, "picture");
  const runtime = new DreamRuntime(() =>
    dreamJson("讨论了部署端口与负责人。", [
      { title: "部署端口", content: "生产部署端口是 dreamneedle 9443。" },
      { title: "负责人", content: "部署负责人是小明。" },
    ]),
  );
  const service = new DreamService({
    registry: fixture.registry,
    workspaces: fixture.workspaceManager,
    runtime,
    now: () => 5_000,
  });

  const journal = await service.dream(installation, agent, "2026-09-01");

  expect(journal).toMatchObject({
    dreamDay: "2026-09-01",
    status: "completed",
    messageCount: 2,
    chunkCount: 1,
    entryCount: 2,
    summary: "讨论了部署端口与负责人。",
  });
  expect(runtime.calls).toHaveLength(1);
  expect(runtime.calls[0]).toMatchObject({
    correlationId: `dream:${installation.installationId}:${store.listDreamChunks()[0]!.chunk_key}:1`,
    // L3: Dream sessions carry the forget epoch of their input.
    sessionScopeId: `${installation.installationId}:dream:2026-09-01:fe0`,
    requestedCapabilities: ["read"],
    modelId: "fixture:model",
    thinkingEffort: "medium",
    agentId: agent.agentId,
    telemetry: { source: "analysis", installationId: installation.installationId },
  });
  expect(runtime.calls[0]).not.toHaveProperty("hostGrant");
  expect(runtime.calls[0]).not.toHaveProperty("telemetry.taskId");
  expect(runtime.calls[0]).not.toHaveProperty("telemetry.attemptId");
  expect(runtime.calls[0]!.instructions).toEqual([
    "你是助手。",
    expect.stringContaining("自省"),
  ]);
  expect(runtime.calls[0]!.message).toContain("9443");
  expect(runtime.calls[0]!.message).not.toContain("图片");

  const candidates = store.listDynamicCandidates();
  expect(candidates).toHaveLength(2);
  expect(candidates.every((candidate) => candidate.status === "active" && candidate.tier === "observation")).toBe(true);
  expect(
    new KnowledgeRetriever(store, { now: () => 5_000 }).search("dreamneedle").hits[0],
  ).toMatchObject({ bundleLabel: "会话积累" });

  const messages = store.listConversationMessages();
  const lastText = messages.filter((message) => message.text === "记住负责人是小明")[0]!;
  expect(store.getDreamState().lastDreamDay).toBe("2026-09-01");
  expect(store.getDreamState().cursorRecordedAt).toBeGreaterThanOrEqual(
    lastText.recordedAt,
  );

  const replay = await service.dream(installation, agent, "2026-09-01");
  expect(replay.status).toBe("completed");
  expect(store.listDreamJournal()).toHaveLength(1);
  expect(runtime.calls).toHaveLength(1);
  expect(store.listDynamicCandidates()).toHaveLength(2);

  say(store, "5", "补充：预发端口是 8443", 300);
  const next = await service.dream(installation, agent, "2026-09-02");
  expect(next).toMatchObject({ dreamDay: "2026-09-02", messageCount: 1 });
  expect(runtime.calls).toHaveLength(2);
  expect(runtime.calls[1]!.message).toContain("8443");
  expect(runtime.calls[1]!.message).not.toContain("9443");
});

test("long transcripts split into ordered chunks that share one dream session", async () => {
  const fixture = makeDispatchFixture();
  const installation = fixture.bind("g1", "Dreamer", "你是助手。", {
    dreamTime: "03:00",
  });
  const agent = fixture.registry.resolveInstallationAgent(installation)!;
  const store = fixture.workspaceManager.open(installation);
  for (let index = 0; index < 20; index += 1) {
    say(store, String(index), `第 ${index} 条 ` + "长".repeat(1_900), index + 1);
  }
  const runtime = new DreamRuntime((_input, call) =>
    dreamJson(`第 ${call} 段摘要`, [
      { title: `条目 ${call}`, content: `第 ${call} 段的知识内容。` },
      { title: "重复条目", content: "重复的知识内容。" },
    ]),
  );
  const service = new DreamService({
    registry: fixture.registry,
    workspaces: fixture.workspaceManager,
    runtime,
    now: () => 9_000,
  });

  const journal = await service.dream(installation, agent, "2026-09-01");

  expect(journal.chunkCount).toBeGreaterThan(1);
  expect(runtime.calls).toHaveLength(journal.chunkCount);
  for (let index = 0; index < runtime.calls.length; index += 1) {
    expect(runtime.calls[index]!.correlationId).toBe(
      `dream:${installation.installationId}:${store.listDreamChunks()[index]!.chunk_key}:1`,
    );
    expect(runtime.calls[index]!.sessionScopeId).toBe(
      `${installation.installationId}:dream:2026-09-01:fe0`,
    );
    expect(runtime.calls[index]!.message).toContain(
      `第 ${index + 1} 段`,
    );
  }
  expect(journal.summary).toBe(
    runtime.calls.map((_call, index) => `第 ${index + 1} 段摘要`).join("\n\n"),
  );
  // 每块两条，其中"重复的知识内容"跨块按内容去重，只保留一条。
  expect(journal.entryCount).toBe(journal.chunkCount + 1);
  expect(store.listDynamicCandidates()).toHaveLength(journal.chunkCount + 1);
});

test("chunkTranscript never splits a message and truncates oversized text", () => {
  const messages = [
    {
      messageId: "m1",
      retentionKey: null,
      inboxId: null,
      runtimeRunId: null,
      direction: "inbound" as const,
      messageType: "text",
      actorId: "u1",
      actorDisplayName: " ",
      text: "a".repeat(5_000),
      occurredAt: 0,
      recordedAt: 0,
      expiresAt: 1,
    },
  ];
  const chunks = chunkTranscript(messages);
  expect(chunks).toHaveLength(1);
  expect(chunks[0]!).toContain("u1(user)");
  expect(chunks[0]!.length).toBeLessThan(2_200);
});

test("a fully failed dream keeps the cursor so the next day retries the same messages", async () => {
  const fixture = makeDispatchFixture();
  const installation = fixture.bind("g1", "Dreamer", "你是助手。", {
    dreamTime: "03:00",
  });
  const agent = fixture.registry.resolveInstallationAgent(installation)!;
  const store = fixture.workspaceManager.open(installation);
  say(store, "1", "重要：数据库口令周五轮换", 100);
  let healthy = false;
  const runtime = new DreamRuntime(() => {
    if (!healthy) return "模型今天没有输出 JSON";
    return dreamJson("记录了口令轮换安排。", [
      { title: "口令轮换", content: "数据库口令每周五轮换。" },
    ]);
  });
  const service = new DreamService({
    registry: fixture.registry,
    workspaces: fixture.workspaceManager,
    runtime,
    now: () => 7_000,
  });

  const failed = await service.dream(installation, agent, "2026-09-01");
  expect(failed.status).toBe("failed");
  expect(failed.errorText).toContain("chunk 1");
  expect(store.getDreamState()).toMatchObject({
    lastDreamDay: "2026-09-01",
    cursorRecordedAt: 0,
  });
  expect(store.listDynamicCandidates()).toHaveLength(0);

  healthy = true;
  const retried = await service.dream(installation, agent, "2026-09-02");
  expect(retried).toMatchObject({ status: "completed", messageCount: 1, entryCount: 1 });
  expect(store.getDreamState().cursorRecordedAt).toBeGreaterThan(0);
});

test("ingestDistilled activates once and suppresses replay without changing the candidate", () => {
  const fixture = makeDispatchFixture();
  const installation = fixture.bind("g1", "Dreamer", "你是助手。");
  const store = fixture.workspaceManager.open(installation);
  const knowledge = new DynamicKnowledgeService(store);

  const first = knowledge.ingestDistilled({ sourceMessageIds: [], kind: "solution", source: "dream_fact", installationKind: "group", sourceForgetEpoch: 0,
    sourceRuntimeRunId: "run:dream:x:1#1",
    title: "标题",
    content: "自包含的知识 replayneedle。",
    createdAt: 1,
  });
  expect(first?.status).toBe("active");
  // M2-a2: an observation expires with its earliest source (here created_at + 30 days).
  expect(first).toMatchObject({ origin: "dream", tier: "observation", expiresAt: 1 + 30 * 24 * 60 * 60 * 1_000 });
  expect(new KnowledgeRetriever(store, { now: () => 2 }).search("replayneedle").hits).toHaveLength(1);

  const replay = knowledge.ingestDistilled({ sourceMessageIds: [], kind: "solution", source: "dream_fact", installationKind: "group", sourceForgetEpoch: 0,
    sourceRuntimeRunId: "run:dream:x:1#1",
    title: "标题",
    content: "自包含的知识 replayneedle。",
    createdAt: 2,
  });
  expect(replay).toBeNull();
  expect(store.listDynamicCandidates()[0]?.candidateId).toBe(first?.candidateId);
  expect(store.listDynamicCandidates()).toHaveLength(1);
});

// M3 (B1): Dream resolves the configured model like a dispatch; the platform-default sentinel never reaches the Runtime.
test("a platform:default Agent dreams with the resolved model id, and without a resolver the sentinel is refused", async () => {
  const fixture = makeDispatchFixture();
  const installation = fixture.bind("g1", "Dreamer", "你是助手。", { dreamTime: "03:00" });
  const base = fixture.registry.resolveInstallationAgent(installation)!;
  const agent = { ...base, modelId: "platform:default", memoryModelId: null };
  const store = fixture.workspaceManager.open(installation);
  say(store, "1", "生产部署端口改成 9443 了", 100);
  const runtime = new DreamRuntime(() => dreamJson("摘要。", []));
  const resolved = new DreamService({
    registry: fixture.registry, workspaces: fixture.workspaceManager, runtime, now: () => 5_000,
    resolveModelId: (_agent, id) => (id === "platform:default" ? "shared.gpt-a" : id),
  });
  await resolved.dream(installation, agent, "2026-09-01");
  expect(runtime.calls).toHaveLength(1);
  expect(runtime.calls[0]!.modelId).toBe("shared.gpt-a");

  const other = makeDispatchFixture();
  const inst2 = other.bind("g2", "Dreamer", "你是助手。", { dreamTime: "03:00" });
  const agent2 = { ...other.registry.resolveInstallationAgent(inst2)!, modelId: "platform:default", memoryModelId: null };
  say(other.workspaceManager.open(inst2), "1", "生产部署端口改成 9443 了", 100);
  const runtime2 = new DreamRuntime(() => dreamJson("摘要。", []));
  const journal = await new DreamService({ registry: other.registry, workspaces: other.workspaceManager, runtime: runtime2, now: () => 5_000 })
    .dream(inst2, agent2, "2026-09-01");
  expect(runtime2.calls).toHaveLength(0);
  expect(journal.status).toBe("failed");
  expect(journal.errorText).toContain("personal_model_unavailable");
});
