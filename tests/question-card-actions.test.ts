import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunEventLog } from "../src/accounts/personal-tools/run-events/log-store.ts";
import { QuestionCardActionQueue, createQuestionCardActionAcceptor, validateQuestionCardAction } from "../src/dispatch/question-card-actions.ts";

const token = "10000000-0000-4000-8000-000000000001";
function fixture(root: string) {
  const queue = new QuestionCardActionQueue(root);
  let actor = "u1", robot = "bot", final = false, currentToken = token;
  const intake = { intakeId: "i", provider: "dingtalk", connectionId: "c", conversationId: "cv", installationId: "ins", sender: { clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "u1" }, ingressRobotCode: "bot", userId: "owner", requestId: "req" };
  const accept = createQuestionCardActionAcceptor({ queue,
    ledger: { streamRecord: () => ({ streamId: "i", intakeId: "i", connectionId: "c", conversationId: "cv", createState: "created" }), getIntake: () => intake } as any,
    registry: { getConnection: () => ({ connectionId: "c", provider: "dingtalk", enabled: true, clientId: "app", robotCode: robot }), getInstallation: () => ({ installationId: "ins", connectionId: "c", conversationId: "cv", state: "active", enabled: true }) } as any,
    log: { readPage: () => ({ events: [{ readSeq: 1, event: { kind: "question", text: "确认？", interaction: { token: currentToken, choices: ["确认创建", "改为每天15:00"] } } }, ...(final ? [{ readSeq: 2, event: { kind: "terminal", code: "completed" } }] : [])], next: null, expired: false }) } as any,
  });
  return { queue, accept, intake, event: (id="e", choiceIndex=0) => ({ receiver: {clientId:"app",robotCode:"bot"}, connectionId: "c", providerEventId: id, streamId: "i", actorId: actor, token, choiceIndex, occurredAt: 1 }), actor: (v:string) => actor=v, robot: (v:string) => robot=v, final: () => final=true, stale: () => currentToken="20000000-0000-4000-8000-000000000001" };
}

test("question choices persist exactly once across duplicate callbacks and queue reopen", async () => {
 const root=mkdtempSync(join(tmpdir(),"question-actions-")); const f=fixture(root);
 try {
   expect(await f.accept(f.event())).toEqual({ accepted: true, duplicate: false });
   f.actor("foreign");
   expect(await f.accept(f.event())).toEqual({accepted:false,duplicate:false});
   f.actor("u1");
   f.final();
   expect(await f.accept(f.event("retry"))).toEqual({ accepted: true, duplicate: true });
   expect(await f.accept(f.event("conflict",1))).toEqual({ accepted: false, duplicate: false });
   f.queue.close(); const reopened=new QuestionCardActionQueue(root);
   expect(reopened.listPending()).toHaveLength(1);
   expect(reopened.listPending()[0]).toMatchObject({ userId:"owner",requestId:"req",answer:"确认创建",actorId:"u1",token });
   reopened.settle(reopened.listPending()[0]!.actionId,"consumed"); expect(reopened.listPending()).toHaveLength(0); reopened.close();
 } finally { rmSync(root,{recursive:true,force:true}); }
});
for (const invalid of ["actor","robot","stale","final"] as const) test(`question choice rejects ${invalid} binding`,async()=>{
 const root=mkdtempSync(join(tmpdir(),"question-actions-")),f=fixture(root);
 try { if(invalid==="actor")f.actor("foreign");if(invalid==="robot")f.robot("wrong");if(invalid==="stale")f.stale();if(invalid==="final")f.final();expect(await f.accept(f.event())).toEqual({accepted:false,duplicate:false});expect(f.queue.listPending()).toHaveLength(0); }finally{f.queue.close();rmSync(root,{recursive:true,force:true});}
});


test("validation reads the real request log and rechecks queued choices before consumption", async () => {
  const root=mkdtempSync(join(tmpdir(),"question-real-log-")), f=fixture(root), log=new RunEventLog(root);
  const ledger={streamRecord:()=>({streamId:"i",intakeId:"i",connectionId:"c",conversationId:"cv",createState:"created"}),getIntake:()=>f.intake} as any;
  const registry={getConnection:()=>({provider:"dingtalk",enabled:true,clientId:"app",robotCode:"bot"}),getInstallation:()=>({enabled:true,state:"active",connectionId:"c",conversationId:"cv"})} as any;
  try {
    log.appendBatch("req","owner",false,[{source:{taskId:"req",runRound:1,sourceSeq:1},event:{kind:"question",text:"确认？",interaction:{token,choices:["确认创建"]}}}]);
    expect(validateQuestionCardAction({event:f.event(),ledger,registry,log})?.answer).toBe("确认创建");
    expect(validateQuestionCardAction({event:{...f.event(),receiver:{clientId:"wrong",robotCode:"bot"}},ledger,registry,log})).toBeNull();
    log.appendBatch("req","owner",false,[{source:{taskId:"req",runRound:1,sourceSeq:2},event:{kind:"status",code:"running"}}]);
    expect(validateQuestionCardAction({event:f.event(),ledger,registry,log})).toBeNull();
  }finally{f.queue.close();rmSync(root,{recursive:true,force:true});}
});

test("the shared group card accepts its latest second question and rejects old or foreign card tokens", () => {
  const root=mkdtempSync(join(tmpdir(),"question-rounds-")), f=fixture(root),log=new RunEventLog(root);
  const secondToken="20000000-0000-4000-8000-000000000001";
  const ledger={streamRecord:(streamId:string)=>({streamId,intakeId:"i",connectionId:"c",conversationId:streamId==="foreign"?"other":"cv",conversationKind:"group",createState:"created"}),getIntake:()=>({...f.intake,agentId:"agent",conversationKind:"group"})} as any;
  const registry={getConnection:()=>({provider:"dingtalk",enabled:true,clientId:"app",robotCode:"bot"}),getInstallation:()=>({enabled:true,state:"active",connectionId:"c",conversationId:"cv",agentId:"agent"})} as any;
  log.appendBatch("req","owner",false,[
    {source:{taskId:"req",runRound:1,sourceSeq:1},event:{kind:"question",text:"第一次",interaction:{token,choices:["第一次确认"]}}},
    {source:{taskId:"req",runRound:2,sourceSeq:1},event:{kind:"status",code:"running"}},
    {source:{taskId:"req",runRound:2,sourceSeq:2},event:{kind:"question",text:"第二次",interaction:{token:secondToken,choices:["第二次确认"]}}},
  ]);
  try {
    expect(validateQuestionCardAction({event:{...f.event(),token:secondToken},ledger,registry,log})?.answer).toBe("第二次确认");
    expect(validateQuestionCardAction({event:f.event(),ledger,registry,log})).toBeNull();
    expect(validateQuestionCardAction({event:{...f.event(),token:secondToken,streamId:"foreign"},ledger,registry,log})).toBeNull();
    const directLedger={...ledger,streamRecord:(streamId:string)=>({...ledger.streamRecord(streamId),conversationKind:"direct"})};
    expect(validateQuestionCardAction({event:{...f.event(),token:secondToken},ledger:directLedger,registry,log})).toBeNull();
    expect(validateQuestionCardAction({event:{...f.event(),token:secondToken,streamId:"i:after-question:1"},ledger:directLedger,registry,log})?.answer).toBe("第二次确认");
    const changedAgent={...registry,getInstallation:()=>({...registry.getInstallation(),agentId:"other-agent"})};
    expect(validateQuestionCardAction({event:{...f.event(),token:secondToken},ledger,registry:changedAgent,log})).toBeNull();
  }finally{f.queue.close();rmSync(root,{recursive:true,force:true});}
});

test("question validation resolves bot and installation in the frozen host namespace", () => {
 const root=mkdtempSync(join(tmpdir(),"question-tenant-")),f=fixture(root),log=new RunEventLog(root);let scopedReads=0;
 const intake={...f.intake,hostAccountId:"tenant-host",agentId:"agent"};
 const ledger={streamRecord:()=>({streamId:"i",intakeId:"i",connectionId:"c",conversationId:"cv",conversationKind:"group",createState:"created"}),getIntake:()=>intake} as any;
 const registry={getConnection:()=>{throw Error("must not read the platform namespace");},getInstallation:()=>{throw Error("must not read the platform namespace");}} as any;
 const scopedRegistry={connection:(host:string)=>{expect(host).toBe("tenant-host");scopedReads++;return {provider:"dingtalk",enabled:true,clientId:"app",robotCode:"bot"};},installation:(host:string)=>{expect(host).toBe("tenant-host");scopedReads++;return {enabled:true,state:"active",connectionId:"c",conversationId:"cv",agentId:"agent"};}} as any;
 log.appendBatch("req","owner",false,[{source:{taskId:"req",runRound:1,sourceSeq:1},event:{kind:"question",text:"确认",interaction:{token,choices:["确认创建"]}}}]);
 try{expect(validateQuestionCardAction({event:f.event(),ledger,registry,scopedRegistry,log})?.answer).toBe("确认创建");expect(scopedReads).toBe(2);}finally{f.queue.close();rmSync(root,{recursive:true,force:true});}
});
