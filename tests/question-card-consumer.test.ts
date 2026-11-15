import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunEventLog } from "../src/accounts/personal-tools/run-events/log-store.ts";
import { QuestionCardActionQueue } from "../src/dispatch/question-card-actions.ts";
import { createQuestionCardActionConsumer } from "../src/accounts/personal-tools/question-card-consumer.ts";
import { PersonalControlError } from "../src/accounts/personal-tools/control-validation.ts";

const token="10000000-0000-4000-8000-000000000001";
function fixture() {
 const root=mkdtempSync(join(tmpdir(),"question-consumer-")),queue=new QuestionCardActionQueue(root),log=new RunEventLog(root);
 const intake={intakeId:"i",provider:"dingtalk",connectionId:"c",conversationId:"cv",installationId:"ins",agentId:"agent",sender:{clientId:"app",corpId:"corp",subjectKind:"staff",subjectId:"staff"},ingressRobotCode:"bot",userId:"user",requestId:"req"};
 const ledger={streamRecord:()=>({streamId:"i",intakeId:"i",connectionId:"c",conversationId:"cv",createState:"created"}),getIntake:()=>intake} as any;
 const registry={getConnection:()=>({provider:"dingtalk",enabled:true,clientId:"app",robotCode:"bot"}),getInstallation:()=>({enabled:true,state:"active",connectionId:"c",conversationId:"cv",agentId:"agent"})} as any;
 log.appendBatch("req","user",false,[{source:{taskId:"req",runRound:1,sourceSeq:1},event:{kind:"question",text:"确认？",interaction:{token,choices:["确认创建","修改时间"]}}}]);
 queue.enqueue({connectionId:"c",providerEventId:"event",streamId:"i",actorId:"staff",receiver:{clientId:"app",robotCode:"bot"},token,choiceIndex:1,occurredAt:1,userId:"user",requestId:"req",intakeId:"i",answer:"修改时间"});
 return {root,queue,log,ports:{queue,log,ledger,registry,isUserEnabled:()=>true,resolveSender:()=>({userId:"user"})},clean:()=>{queue.close();rmSync(root,{recursive:true,force:true});}};
}

test("consumer delivers the frozen owner token and choice once across overlapping ticks",async()=>{
 const f=fixture();let calls:unknown[][]=[];let finish!:()=>void;const gate=new Promise<void>(r=>finish=r);
 const consumer=createQuestionCardActionConsumer({...f.ports,replyChoice:async(...args)=>{calls.push(args);await gate;}});
 try {const first=consumer.tick(),second=consumer.tick();await Promise.resolve();expect(calls).toEqual([["user","req",token,1]]);finish();await Promise.all([first,second]);await consumer.tick();expect(calls).toHaveLength(1);expect(f.queue.listPending()).toHaveLength(0);}finally{await consumer.stop();f.clean();}
});

test("consumer rejects a revoked sender binding without resuming",async()=>{
 const f=fixture();let calls=0;const consumer=createQuestionCardActionConsumer({...f.ports,resolveSender:()=>null,replyChoice:async()=>{calls++;}});
 try{await consumer.tick();expect(calls).toBe(0);expect(f.queue.listPending()).toHaveLength(0);}finally{await consumer.stop();f.clean();}
});

test("consumer retries unavailable service and settles only after successful consumption",async()=>{
 const f=fixture();let calls=0;const consumer=createQuestionCardActionConsumer({...f.ports,replyChoice:async()=>{if(++calls===1)throw new PersonalControlError("UNAVAILABLE");}});
 try{await consumer.tick();expect(f.queue.listPending()).toHaveLength(1);await consumer.tick();expect(calls).toBe(2);expect(f.queue.listPending()).toHaveLength(0);}finally{await consumer.stop();f.clean();}
});

test("consumer rejects a stale choice after a crash already resumed its question",async()=>{
 const f=fixture();let calls=0;const consumer=createQuestionCardActionConsumer({...f.ports,replyChoice:async()=>{calls++;}});
 f.log.appendBatch("req","user",false,[{source:{taskId:"req",runRound:1,sourceSeq:2},event:{kind:"status",code:"running"}}]);
 try{await consumer.tick();expect(calls).toBe(0);expect(f.queue.listPending()).toHaveLength(0);}finally{await consumer.stop();f.clean();}
});

test("consumer keeps retrying a transient failure inside the retry window and rejects the click once the window is over",async()=>{
 const f=fixture();let calls=0;const clock={t:1_000};
 const consumer=createQuestionCardActionConsumer({...f.ports,retryWindowMs:10_000,now:()=>clock.t,replyChoice:async()=>{calls++;throw new PersonalControlError("UNAVAILABLE");}});
 try{await consumer.tick();clock.t+=9_000;await consumer.tick();expect(f.queue.listPending()).toHaveLength(1);clock.t+=2_000;await consumer.tick();expect(calls).toBe(3);expect(f.queue.listPending()).toHaveLength(0);}finally{await consumer.stop();f.clean();}
});

for (const code of ["CONFLICT","NOT_FOUND","INVALID_INPUT"] as const) test(`consumer permanently rejects ${code} choices`,async()=>{
 const f=fixture();const consumer=createQuestionCardActionConsumer({...f.ports,replyChoice:async()=>{throw new PersonalControlError(code);}});
 try{await consumer.tick();expect(f.queue.listPending()).toHaveLength(0);}finally{await consumer.stop();f.clean();}
});

test("consumer stop waits for active reply before caller closes its queue",async()=>{
 const f=fixture();let finish!:()=>void;const gate=new Promise<void>(resolve=>finish=resolve);
 const consumer=createQuestionCardActionConsumer({...f.ports,replyChoice:async()=>gate});
 try{const tick=consumer.tick();await Promise.resolve();let stopped=false;const stop=consumer.stop().then(()=>{stopped=true;});await Promise.resolve();expect(stopped).toBe(false);finish();await Promise.all([tick,stop]);expect(f.queue.listPending()).toHaveLength(0);}finally{await consumer.stop();f.clean();}
});
