import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelTaskLedger } from "../accounts/personal-tools/channel-ledger.ts";

test("a scheduled cycle keeps its host-only origin across a ledger restart",()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),"loop-intake-")));
 try {
  let ledger=ChannelTaskLedger.open(root);
  const created=ledger.submitIntake({provider:"workbench",hostAccountId:"11111111-1111-4111-8111-111111111111",connectionId:"c",installationId:"i",conversationId:"chat",conversationKind:"direct",messageId:"loop-1",sender:{clientId:"c",corpId:"org",subjectKind:"account",subjectId:"11111111-1111-4111-8111-111111111111",displayName:"Alice"},agentOwnerId:"11111111-1111-4111-8111-111111111111",agentId:"a",agentRevision:1,text:"check",loopOrigin:{loopId:"22222222-2222-4222-8222-222222222222",generation:2,requestId:"33333333-3333-4333-8333-333333333333"}});
  ledger.close();ledger=ChannelTaskLedger.open(root);
  expect(ledger.getIntake(created.intakeId)?.loopOrigin).toEqual({loopId:"22222222-2222-4222-8222-222222222222",generation:2,requestId:"33333333-3333-4333-8333-333333333333"});
  ledger.close();
 } finally {rmSync(root,{recursive:true,force:true});}
});

test("a Workbench source anchor is settled atomically before a worker can claim it",()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),"loop-anchor-")));
 try {
  const ledger=ChannelTaskLedger.open(root);
  const source=ledger.registerLoopAnchor({provider:"workbench",hostAccountId:"11111111-1111-4111-8111-111111111111",connectionId:"c",installationId:"i",conversationId:"chat",conversationKind:"direct",messageId:"human-create-1",sender:{clientId:"c",corpId:"org",subjectKind:"account",subjectId:"11111111-1111-4111-8111-111111111111",displayName:"Alice"},agentOwnerId:"11111111-1111-4111-8111-111111111111",agentId:"a",agentRevision:1,text:"watch"});
  expect(source.state).toBe("settled");
  expect(ledger.claimIntakeById("worker",source.intakeId)).toBeNull();
  ledger.close();
 } finally {rmSync(root,{recursive:true,force:true});}
});
