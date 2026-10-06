import { describe, expect, test } from "bun:test";
import { dingtalkTaskCardAdapter } from "./helpers/dingtalk-task-card-fixture.ts";
test("proactive single-chat card is addressed by originator and idempotent by streamId", async () => {
  const { adapter, api } = dingtalkTaskCardAdapter();
  await adapter.startStream({ target: { connectionId: "c", conversationId: "cv", inboundTransportEventId: "local-1", conversationKind: "direct", senderId: "u1", addressing: "originator", replyToMessageId: null }, streamId: "s9", templateId: "tpl", contentKey: "content", content: "hi", title: "任务", feedbackEnabled: false });
  await adapter.startStream({ target: { connectionId: "c", conversationId: "cv", inboundTransportEventId: "local-1", conversationKind: "direct", senderId: "u1", addressing: "originator", replyToMessageId: null }, streamId: "s9", templateId: "tpl", contentKey: "content", content: "hi", title: "任务", feedbackEnabled: false });
  expect(api.createdCards).toHaveLength(1);
  expect(api.createdCards[0]?.userId).toBe("u1");
});
test("oto rejection on text port does not mark card unusable", async () => {
  const { adapter, api } = dingtalkTaskCardAdapter({ otoRejected: true });
  await adapter.startStream({ target: { connectionId: "c", conversationId: "cv", inboundTransportEventId: "l", conversationKind: "direct", senderId: "u1", addressing: "originator", replyToMessageId: null }, streamId: "s1", templateId: "tpl", contentKey: "content", content: "x", title: "T", feedbackEnabled: false });
  expect(api.createdCards).toHaveLength(1);
});
