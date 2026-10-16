import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { ChannelTaskLedger, PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { Registry } from "../src/storage/registry.ts";
import { createPersonalReplyReactionHandler } from "../src/dispatch/personal-reply-reaction.ts";
import type { MessageTarget } from "../src/channels/contracts.ts";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const f of cleanup.splice(0).reverse()) f(); });
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-reply-reaction-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  let now = 10;
  const ledger = ChannelTaskLedger.open(root, { now: () => now }); cleanup.push(() => ledger.close());
  const registry = Registry.open(join(root, "registry.sqlite")); cleanup.push(() => registry.close());
  const user = randomUUID(), requestId = randomUUID(), calls: MessageTarget[] = [];
  function intake(messageId: string, outcome: "task" | "reply", questionSeq = 0) {
    const conversationId = "cv";
    const event = { provider: "dingtalk" as const, connectionId: "conn", transportEventId: messageId, conversationId, conversationKind: "direct" as const, conversationTitle: "", senderId: "staff", senderDisplayName: "Test", mentioned: false, messageType: "text" as const, text: "Fixture", occurredAt: now, receivedAt: now };
    const { inboxId } = registry.acceptEvent(event);
    registry.recordReactionState(inboxId, "applied", "", `receipt:${messageId}`);
    const { intakeId } = ledger.submitIntake({ provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn", installationId: "inst", conversationId, conversationKind: "direct", messageId, sender: { clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "staff", displayName: "Test" }, agentOwnerId: user, agentId: "agent", agentRevision: 1, text: "Fixture" });
    ledger.claimIntake("fixture", { limit: 10, staleAfterMs: 1000 });
    ledger.settleIntake("fixture", intakeId, { outcome, userId: user, requestId, ...(questionSeq === 0 ? {} : { reason: `reply_to_question_${questionSeq}` }) });
    return { intake: ledger.getIntake(intakeId)!, inboxId };
  }
  const handler = createPersonalReplyReactionHandler({ registry, ledger, channels: {
    capabilities: () => ({ reaction: true }),
    removeReaction: async (target: MessageTarget, receipt?: string) => { calls.push(target); expect(receipt).toBe(`receipt:${target.inboundTransportEventId}`); },
  } as never });
  return { ledger, registry, requestId, calls, intake, handler, time: (t: number) => { now = t; } };
}

test("each card clears only its own inbound reaction, including delayed old-card sends and restart", async () => {
  const f = fixture();
  const original = f.intake("m1", "task");
  f.time(30); const answer = f.intake("m2", "reply", 2);
  f.time(50); const later = f.intake("m3", "reply", 4);
  const stream = { intakeId: original.intake.intakeId } as never;
  await f.handler.stream(stream, { questionReadSeq: 2 });
  expect(f.calls.map(c => c.inboundTransportEventId)).toEqual(["m2"]);
  expect(f.registry.getMessageEffect(original.inboxId)!.reactionState).toBe("applied");
  expect(f.registry.getMessageEffect(later.inboxId)!.reactionState).toBe("applied");
  await f.handler.stream(stream, { questionReadSeq: 0 });
  await f.handler.stream(stream, { questionReadSeq: 2 });
  expect(f.calls.map(c => c.inboundTransportEventId)).toEqual(["m2", "m1"]);
  expect(f.registry.getMessageEffect(answer.inboxId)!.reactionState).toBe("removed");
  await f.handler.stream(stream, { questionReadSeq: 4 });
  expect(f.calls.map(c => c.inboundTransportEventId)).toEqual(["m2", "m1", "m3"]);
});

test("plain delivery uses the answer that existed when queued, and a reply notice clears itself", async () => {
  const f = fixture(); const original = f.intake("m1", "task");
  f.time(20);
  f.ledger.enqueueDelivery({ intakeId: original.intake.intakeId, requestId: f.requestId, dedupeKey: "question:1", kind: "question", audience: "initiator", targetKind: "direct", recipient: { subjectKind: "staff", subjectId: "staff" }, text: "Question" });
  f.time(30); const answer = f.intake("m2", "reply", 2);
  const [queued] = f.ledger.claimDeliveries("fixture", { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, limit: 10 });
  await f.handler.delivery(queued!, original.intake);
  expect(f.calls.map(c => c.inboundTransportEventId)).toEqual(["m1"]);
  f.ledger.settleDelivery("fixture", queued!.deliveryId, { status: "sent" });
  f.time(40);
  f.ledger.enqueueDelivery({ intakeId: original.intake.intakeId, requestId: f.requestId, dedupeKey: "result", kind: "result", audience: "initiator", targetKind: "direct", recipient: { subjectKind: "staff", subjectId: "staff" }, text: "Answer" });
  const [result] = f.ledger.claimDeliveries("fixture", { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, limit: 10 });
  await f.handler.delivery(result!, original.intake);
  expect(f.calls.map(c => c.inboundTransportEventId)).toEqual(["m1", "m2"]);
  const notice = f.intake("m3", "reply", 4);
  f.ledger.enqueueDelivery({ intakeId: notice.intake.intakeId, requestId: f.requestId, dedupeKey: "notice", kind: "notice", audience: "conversation", text: "Notice" });
  const pending = f.ledger.claimDeliveries("notice", { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, limit: 10 }).find(d => d.intakeId === notice.intake.intakeId)!;
  await f.handler.delivery(pending, notice.intake);
  expect(f.calls.map(c => c.inboundTransportEventId)).toEqual(["m1", "m2", "m3"]);
  expect(f.registry.getMessageEffect(answer.inboxId)!.reactionState).toBe("removed");
});
