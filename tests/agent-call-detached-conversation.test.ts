// Which lead requests have a conversation a later turn can be started in (design 2026-11-12 §8), and the follow-up intake's guards.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { ChannelTaskCoordinator } from "../src/accounts/personal-tools/channel-coordinator.ts";
import { ChannelTaskLedger } from "../src/accounts/personal-tools/channel-ledger.ts";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "detached-conversation-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const ledger = ChannelTaskLedger.open(root); cleanups.push(() => ledger.close());
  const coordinator = new ChannelTaskCoordinator({ ledger, tasks: {} as never, resolveSender: () => null, admission: () => ({ allowed: true }), loadAgent: () => null, policyFor: () => ({}) as never });
  let n = 0;
  /** A settled `task` intake: returns the request id the lead would run under. */
  const lead = (over: Record<string, unknown> = {}): string => {
    const input = { provider: "workbench", hostAccountId: A, connectionId: "c1", installationId: "inst", conversationId: "priv", conversationKind: "direct", messageId: `m-${++n}`,
      sender: { clientId: "c1", corpId: A, subjectKind: "account", subjectId: A, displayName: "Op" }, agentOwnerId: A, agentId: "agent", agentRevision: 1, text: "go", ...over };
    const { intakeId } = ledger.submitIntake(input as never);
    ledger.claimIntakeById("t", intakeId);
    const requestId = randomUUID();
    ledger.settleIntake("t", intakeId, { outcome: "task", userId: A, requestId });
    return requestId;
  };
  return { coordinator, lead, ledger };
}

test("a private-task conversation has an identity; shared, room, group, capability-source and unknown requests have none", () => {
  const f = fixture();
  const own = f.coordinator.agentCallConversation(f.lead());
  expect(own).not.toBeNull();
  // The same conversation, Agent and requester yield the same identity; another conversation or requester does not.
  expect(f.coordinator.agentCallConversation(f.lead())).toBe(own);
  expect(f.coordinator.agentCallConversation(f.lead({ conversationId: "other" }))).not.toBe(own);
  expect(f.coordinator.agentCallConversation(f.lead({ sender: { clientId: "c1", corpId: B, subjectKind: "account", subjectId: B, displayName: "B" } }))).not.toBe(own);
  for (const refused of [{ conversationId: "shared:x" }, { conversationId: "room:x" }, { conversationId: "roomtask:x" }, { conversationKind: "group" },
    { capabilitySource: { accountId: B, pluginIds: [], bindingEpoch: 1 } }]) {
    expect(f.coordinator.agentCallConversation(f.lead(refused))).toBeNull();
  }
  expect(f.coordinator.agentCallConversation(randomUUID())).toBeNull();
  expect(f.coordinator.agentCallConversation("not-a-request-id")).toBeNull();
});

test("the ledger finds a sender's message by its exact id", () => {
  const f = fixture();
  f.lead({ messageId: "known" });
  const row = f.ledger.findIntakeByMessage({ provider: "workbench", sender: { clientId: "c1", corpId: A, subjectKind: "account", subjectId: A, displayName: "Op" },
    conversationId: "priv", messageId: "known", agentOwnerId: A, agentId: "agent" });
  expect(row?.messageId).toBe("known");
  expect(f.ledger.findIntakeByMessage({ provider: "workbench", sender: { clientId: "c1", corpId: A, subjectKind: "account", subjectId: A, displayName: "Op" },
    conversationId: "priv", messageId: "unknown", agentOwnerId: A, agentId: "agent" })).toBeNull();
});
