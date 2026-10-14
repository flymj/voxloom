import { describe, expect, test } from "bun:test";
import { dingtalkTaskCardAdapter } from "./helpers/dingtalk-task-card-fixture.ts";
import type { TaskCardVerdict } from "../src/accounts/personal-tools/run-events/e0-verdict.ts";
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

const verdict: TaskCardVerdict = { verifiedAt: 1, connectionId: "c", templateId: "tpl", createIdempotent: true, resumeUpdateByStreamId: true, terminalRetryOk: true, isolatesStaleUpdates: true, maxUpdateChars: 12, minUpdateIntervalMs: 1000, notes: "synthetic" };

test.each([
  { ...verdict, connectionId: "other" },
  { ...verdict, templateId: "other-template" },
])("task card updates ignore limits and throttling from unmatched evidence %j", async (taskCardVerdict) => {
  const { adapter, api } = dingtalkTaskCardAdapter({ taskCardVerdict });
  try {
    await adapter.startStream({ target: { connectionId: "c", conversationId: "cv", inboundTransportEventId: "l", conversationKind: "direct", senderId: "u1", addressing: "originator", replyToMessageId: null }, streamId: "s1", templateId: "tpl", contentKey: "content", content: "status", title: "T", feedbackEnabled: false });
    await adapter.updateStream({ connectionId: "c", streamId: "s1", operationId: "s1:1", contentKey: "content", content: "First complete candidate body", full: true, final: false, error: false });
    await adapter.updateStream({ connectionId: "c", streamId: "s1", operationId: "s1:2", contentKey: "content", content: "Second complete candidate body", full: true, final: false, error: false });
    expect(api.updates.map(update => update.content)).toEqual(["First complete candidate body", "Second complete candidate body"]);
  } finally { await adapter.disconnect("c"); }
});

test("a shared group task delivers and finalizes the original card in IM_GROUP, never to an account UUID", async () => {
  const { adapter, api } = dingtalkTaskCardAdapter();
  try {
    const input = { target: { connectionId: "c", conversationId: "test-group", inboundTransportEventId: "intake", conversationKind: "group" as const,
      senderId: "platform-account-uuid", replyToMessageId: null }, streamId: "group-task", templateId: "run-event-card", contentKey: "content",
      content: "执行中", title: "任务进度", feedbackEnabled: false };
    await adapter.startStream(input);
    await adapter.startStream(input);
    await adapter.updateStream({ connectionId: "c", streamId: "group-task", operationId: "final", contentKey: "content", content: "任务已完成\nResult", full: true, final: true, error: false });
    expect(api.createdCards).toHaveLength(1);
    expect(api.createdCards[0]?.space).toBe("dtv1.card//IM_GROUP.test-group");
    expect(api.updates.at(-1)).toMatchObject({ streamId: "group-task", final: true });
  } finally { await adapter.disconnect("c"); }
});
