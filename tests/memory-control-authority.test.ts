import { expect, test } from "bun:test";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { DynamicKnowledgeService } from "../src/knowledge/dynamic-service.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

function world() {
  const fixture = makeDispatchFixture();
  const registry = fixture.registry;
  registry.createConnection({ connectionId: "p1", provider: "pzone", displayName: "Room channel",
    clientId: "https://pzone.example.com", robotCode: "helper", secretRef: "pzone/p1", secretGeneration: 1 });
  registry.discover({ provider: "pzone", connectionId: "p1", conversationId: "room:test",
    conversationKind: "group", displayName: "Test room", seenAt: 1 });
  const agent = registry.createAgent({ displayName: "Assistant", instructions: "协助群成员。",
    modelId: "fixture:model", capabilityPacks: ["assistant"] });
  const installation = registry.bindGroup("p1", "room:test", agent.agentId, null);
  const store = fixture.workspaceManager.open(installation);
  const candidate = new DynamicKnowledgeService(store).proposeExtracted({ sourceForgetEpoch: 0,
    sourceRuntimeRunId: "seed", kind: "decision", title: "发布约定", content: "发布前先做灰度。",
    sourceMessageIds: [], createdAt: 1,
  });
  const dispatcher = new Dispatcher(fixture.dependencies);
  async function send(text: string, kind: "human" | "bot" | "unknown" | undefined, id = "event") {
    const accepted = registry.acceptEvent({ provider: "pzone", connectionId: "p1", conversationId: "room:test",
      conversationKind: "group", conversationTitle: "Test room", senderId: "actor", senderDisplayName: "Actor",
      ...(kind === undefined ? {} : { senderKind: kind }), transportEventId: id, mentioned: false,
      messageType: "text", text, occurredAt: 1_000, receivedAt: 1_000 });
    await dispatcher.tick(1_000);
    expect(registry.getInbox(accepted.inboxId)?.status).toBe("completed");
  }
  return { ...fixture, store, candidate, send };
}

for (const kind of ["bot", "unknown"] as const) {
  for (const command of ["确认沉淀", "先不要沉淀", "沉淀一下"]) {
    test(`M1-d PZone ${kind} cannot control memory or receive a control reply: ${command}`, async () => {
      const fixture = world();
      await fixture.send(command, kind);
      expect(fixture.store.getDynamicCandidate(fixture.candidate.candidateId)?.status).toBe("pending");
      expect(fixture.channel.sent).toHaveLength(0);
      expect(fixture.runtime.calls).toHaveLength(0);
      expect(fixture.runtime.knowledgeCalls).toHaveLength(0);
      expect(fixture.store.listConversationMessages().some(row => row.text === command)).toBe(true);
    });
  }
  for (const trigger of ["strong", "periodic"] as const) {
    test(`M1-d PZone ${kind} does not trigger a ${trigger} observer pass or fallback`, async () => {
      const fixture = world();
      fixture.runtime.knowledgeFailuresRemaining = 1;
      const count = trigger === "periodic" ? 5 : 1;
      for (let i = 0; i < count; i++) {
        await fixture.send(trigger === "strong" ? "决定：发布统一走灰度" : "大家下午好", kind, `event-${i}`);
      }
      expect(fixture.runtime.knowledgeCalls).toHaveLength(0);
      expect(fixture.store.listDynamicCandidates()).toHaveLength(1);
      expect(fixture.channel.sent).toHaveLength(0);
    });
  }
}

test.each(["human", undefined] as const)("M1-d humanTriggeredEvent-compatible sender %s still confirms", async kind => {
  const fixture = world();
  await fixture.send("确认沉淀", kind);
  expect(fixture.store.getDynamicCandidate(fixture.candidate.candidateId)?.status).toBe("active");
  expect(fixture.channel.sent).toHaveLength(1);
  expect(fixture.runtime.calls).toHaveLength(0);
});

test.each(["strong", "periodic"] as const)("M1-d human %s observation still proposes", async trigger => {
  const fixture = world();
  fixture.runtime.knowledgeResult = { kind: "decision", title: "新流程", content: "发布前检查指标。",
    confidence: 0.9, sourceRuntimeRunId: "observation", sourceMessageIds: [] };
  const count = trigger === "periodic" ? 5 : 1;
  for (let i = 0; i < count; i++) {
    await fixture.send(trigger === "strong" ? "决定：发布前检查指标" : "大家下午好", "human", `event-${i}`);
  }
  expect(fixture.runtime.knowledgeCalls).toHaveLength(1);
  expect(fixture.store.listDynamicCandidates()).toHaveLength(2);
  expect(fixture.channel.sent).toHaveLength(1);
});
