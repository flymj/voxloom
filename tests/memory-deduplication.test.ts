import { expect, test } from "bun:test";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { DynamicKnowledgeService } from "../src/knowledge/dynamic-service.ts";
import { createFeedbackAcceptance } from "../src/app.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

function world() {
  const fixture = makeDispatchFixture();
  const installation = fixture.bind("g1", "Agent", "协助群成员。");
  const store = fixture.workspaceManager.open(installation);
  return { fixture, store, service: new DynamicKnowledgeService(store) };
}

for (const status of ["pending", "active", "rejected"] as const) {
  test(`M1-b Dream suppresses normalized duplicate body in ${status}, regardless of title`, () => {
    const { store, service } = world();
    const first = service.proposeExtracted({ sourceForgetEpoch: 0, sourceRuntimeRunId: "first", kind: "decision",
      title: "旧标题", content: "发布端口是 ABC。", sourceMessageIds: [], createdAt: 1 });
    if (status === "active") service.confirm(first.candidateId, first.revision, 2);
    if (status === "rejected") service.reject(first.candidateId, first.revision, 2);
    expect(service.ingestDistilled({ sourceMessageIds: [], kind: "solution", source: "dream_fact", installationKind: "group", sourceForgetEpoch: 0, sourceRuntimeRunId: "dream:new", title: "不同标题",
      content: "  发布端口是 ＡＢＣ。  ", createdAt: 3 })).toBeNull();
    expect(store.listDynamicCandidates()).toHaveLength(1);
    expect(store.getDynamicCandidate(first.candidateId)?.status).toBe(status);
  });
}

test("M1-b same title with different content remains eligible", () => {
  const { store, service } = world();
  service.ingestDistilled({ sourceMessageIds: [], kind: "solution", source: "dream_fact", installationKind: "group", sourceForgetEpoch: 0, sourceRuntimeRunId: "dream:1", title: "端口", content: "端口是 8443。", createdAt: 1 });
  expect(service.ingestDistilled({ sourceMessageIds: [], kind: "solution", source: "dream_fact", installationKind: "group", sourceForgetEpoch: 0, sourceRuntimeRunId: "dream:2", title: "端口", content: "端口是 9443。", createdAt: 2 })?.status).toBe("active");
  expect(store.listDynamicCandidates()).toHaveLength(2);
});

test("M2 explicit 沉淀一下 of a rejected body requires an explicit restore (M1-b row 3 as amended by M2)", () => {
  const { store, service } = world();
  const previous = service.propose({ sourceForgetEpoch: 0, sourceRuntimeRunId: "old-run", question: "端口", answer: "9443", createdAt: 1 });
  service.reject(previous.candidateId, previous.revision, 2);
  store.retainInboundMessage({ inboxId: "new-question", actorId: "alice", actorDisplayName: "Alice",
    messageType: "text", text: "端口", occurredAt: 3, recordedAt: 3 });
  store.retainAssistantMessage({ sourceForgetEpoch: 0, runtimeRunId: "new-run", actorId: "agent", actorDisplayName: "Agent", text: "9443", recordedAt: 4 });
  const result = service.handleControl("沉淀一下", 5, "alice");
  expect(result.candidate).toBeNull();
  expect(result.message).toContain(`恢复记忆 ${previous.shortCode}`);
  expect(store.listDynamicCandidates()).toHaveLength(1);
});

test("M1-b observer duplicate creates neither candidate nor prompt", async () => {
  const { fixture, store, service } = world();
  const previous = service.proposeExtracted({ sourceForgetEpoch: 0, sourceRuntimeRunId: "old", kind: "decision", title: "旧标题",
    content: "发布使用灰度。", sourceMessageIds: [], createdAt: 1 });
  service.reject(previous.candidateId, previous.revision, 2);
  fixture.runtime.knowledgeResult = { kind: "decision", title: "新标题", content: "发布使用灰度。",
    confidence: 0.95, sourceRuntimeRunId: "new", sourceMessageIds: [] };
  fixture.acceptText("g1", "event", false, "决定：发布使用灰度。");
  await new Dispatcher(fixture.dependencies).tick(100);
  expect(fixture.runtime.knowledgeCalls).toHaveLength(1);
  expect(store.listDynamicCandidates()).toHaveLength(1);
  expect(fixture.channel.sent).toHaveLength(0);
});

test("M1-b fifth-turn duplicate does not append a confirmation prompt", async () => {
  const { fixture, store, service } = world();
  service.propose({ sourceForgetEpoch: 0, sourceRuntimeRunId: "previous", question: "请描述状态", answer: "一切正常", createdAt: 1 });
  for (let i = 0; i < 4; i++) store.retainAssistantMessage({ sourceForgetEpoch: 0, runtimeRunId: `history-${i}`,
    actorId: "agent", actorDisplayName: "Agent", text: "旧回复", recordedAt: i + 2 });
  fixture.runtime.runResultText = "一切正常";
  fixture.acceptMention("g1", "fifth", "请描述状态");
  await new Dispatcher(fixture.dependencies).tick(100);
  expect(store.listDynamicCandidates()).toHaveLength(1);
  expect(fixture.channel.updates.filter(item => item.final).map(item => item.content).join("\n")).not.toContain("确认沉淀");
});

test("M1-b two people liking the same foreground answer produce one candidate", async () => {
  const { fixture, store } = world();
  fixture.runtime.runResultText = "检查配置即可";
  const inboxId = fixture.acceptMention("g1", "answer", "请解释配置");
  await new Dispatcher(fixture.dependencies).tick(100);
  const responseId = fixture.registry.ensureMessageEffect(inboxId).outTrackId;
  const accept = createFeedbackAcceptance(fixture.registry, fixture.workspaceManager);
  for (const actorId of ["alice", "bob"]) await accept({ provider: "dingtalk", connectionId: "c1",
    providerEventId: `like-${actorId}`, responseId, actorId, sentiment: "positive", occurredAt: 200 });
  expect(store.listDynamicCandidates()).toHaveLength(1);
  expect(store.count("feedback_events")).toBe(2);
});
