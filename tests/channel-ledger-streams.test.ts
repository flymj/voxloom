import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelTaskLedger, ChannelLedgerError, PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
function ledger() {
  const dir = mkdtempSync(join(tmpdir(), "led-"));
  const l = ChannelTaskLedger.open(dir);
  const intakeId = l.submitIntake({
    provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "c", installationId: "inst",
    conversationId: "cv", conversationKind: "direct", messageId: "m-1",
    sender: { clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "staff-1", displayName: "Ada" },
    agentOwnerId: PLATFORM_OWNER_ACCOUNT_ID, agentId: "assistant", agentRevision: 1, text: "hello",
  }).intakeId;
  const base = { intakeId, targetKind: "direct" as const, hostAccountId: "h", connectionId: "c", conversationId: "cv", conversationKind: "direct" as const };
  return { dir, l, base };
}
test("claim returns only newer versions and serialises inflight", () => {
  const { dir, l, base } = ledger();
  try {
    l.ensureStreamRecord({ streamId: "s1", ...base, mode: "streaming" });
    l.publishStreamVersion("s1", 1, "d1");
    const c1 = l.claimStreamSend("o", "s1");
    expect(c1?.version).toBe(1);
    expect(l.claimStreamSend("o2", "s1")).toBeNull();
    l.settleStreamSend("o", "s1", 1, { status: "created", receipt: "r" });
    l.publishStreamVersion("s1", 2, "d2");
    expect(l.claimStreamSend("o", "s1")?.version).toBe(2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("terminal barrier rejects later publishes", () => {
  const { dir, l, base } = ledger();
  try {
    l.ensureStreamRecord({ streamId: "s2", ...base, mode: "streaming" });
    l.markStreamTerminal("s2", 1);
    expect(() => l.publishStreamVersion("s2", 2, "d")).toThrow(ChannelLedgerError);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
