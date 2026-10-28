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
test('a logical loop stream can retarget only after its previous update settles', () => {
 const {dir,l,base}=ledger();
 try {
  const next=l.submitIntake({provider:'dingtalk',hostAccountId:PLATFORM_OWNER_ACCOUNT_ID,connectionId:'c',installationId:'inst',conversationId:'cv',conversationKind:'direct',messageId:'m-2',sender:{clientId:'app',corpId:'corp',subjectKind:'staff',subjectId:'staff-1',displayName:'Ada'},agentOwnerId:PLATFORM_OWNER_ACCOUNT_ID,agentId:'assistant',agentRevision:1,text:'next'}).intakeId;
  l.ensureStreamRecord({streamId:'loop-card',...base,mode:'streaming'});
  l.publishStreamVersion('loop-card',1,'d');
  expect(() => l.retargetStream('loop-card',base.intakeId,next)).toThrow();
  l.claimStreamSend('owner','loop-card'); l.settleStreamSend('owner','loop-card',1,{status:'created',receipt:'receipt'});
  l.retargetStream('loop-card',base.intakeId,next);
  expect(l.streamRecord('loop-card')).toMatchObject({intakeId:next,createState:'created',providerReceipt:'receipt',terminalVersion:null});
 } finally {l.close();rmSync(dir,{recursive:true,force:true});}
});
test('loop card state survives retarget and reopening the ledger', () => {
 const {dir,l,base}=ledger();
 const id='22222222-2222-4222-8222-222222222222';
 l.ensureStreamRecord({streamId:'loop-card',...base,mode:'streaming'});
 l.setLoopStreamState('loop-card',{loopId:id,status:'running',summary:'',nextWakeAt:null});
 l.setLoopStreamState('loop-card',{loopId:id,status:'waiting',summary:'Checked',nextWakeAt:123});
 expect(l.findLoopStream(id)?.streamId).toBe('loop-card'); l.close();
 const reopened=ChannelTaskLedger.open(dir);
 try {expect(reopened.loopStreamState('loop-card')).toEqual({loopId:id,status:'waiting',summary:'Checked',nextWakeAt:123});}
 finally {reopened.close();rmSync(dir,{recursive:true,force:true});}
});
