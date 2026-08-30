import { expect, test } from "bun:test";

import { createFeedbackAcceptance } from "../src/app.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

test("positive card feedback is idempotent and creates one pending knowledge hint", async () => {
  const fixture = makeDispatchFixture();
  const installation = fixture.bind("group-a", "Agent", "Answer from context");
  const inboxId = fixture.acceptMention(
    "group-a",
    "event-a",
    "请解释架构层次",
  );
  await new Dispatcher(fixture.dependencies).tick(1_000);

  const responseId = fixture.registry.ensureMessageEffect(inboxId).outTrackId;
  const accept = createFeedbackAcceptance(
    fixture.registry,
    fixture.workspaceManager,
  );
  const event = {
    provider: "dingtalk" as const,
    connectionId: "c1",
    providerEventId: "feedback-1",
    responseId,
    actorId: "user",
    sentiment: "positive" as const,
    occurredAt: 2_000,
  };

  await expect(accept(event)).resolves.toEqual({ inboxId, duplicate: false });
  await expect(accept(event)).resolves.toEqual({ inboxId, duplicate: true });

  const store = fixture.workspaceManager.open(installation);
  expect(store.count("feedback_events")).toBe(1);
  expect(store.count("response_feedback")).toBe(1);
  expect(
    store.listConversationMessages().filter((message) =>
      message.messageType === "feedback"
    ),
  ).toHaveLength(1);
  expect(store.listDynamicCandidates()).toEqual([
    expect.objectContaining({
      status: "pending",
      kind: "solution",
      title: "请解释架构层次",
    }),
  ]);
});

test("feedback cannot cross connection ownership", async () => {
  const fixture = makeDispatchFixture();
  fixture.bind("group-a", "Agent", "Answer from context");
  const inboxId = fixture.acceptMention("group-a", "event-a", "问题");
  await new Dispatcher(fixture.dependencies).tick(1_000);

  const accept = createFeedbackAcceptance(
    fixture.registry,
    fixture.workspaceManager,
  );
  await expect(accept({
    provider: "dingtalk",
    connectionId: "another-connection",
    providerEventId: "feedback-foreign",
    responseId: fixture.registry.ensureMessageEffect(inboxId).outTrackId,
    actorId: "user",
    sentiment: "negative",
    occurredAt: 2_000,
  })).rejects.toThrow("feedback response is not owned by this connection");
});
