import { test, expect } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";

const owner="11111111-1111-4111-8111-111111111111";
const identity={ownerAccountId:owner,organizationId:"org",subjectId:"subject",generation:1};
for(const status of ["sending","unknown","accepted","sent","pending","awaiting_approval","failed"] as const) test(`self reply echo is suppressed only for attempted delivery: ${status}`,()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),"twin-echo-")));let control=PersonalControlStore.open(root,{isUserEnabled:()=>true});
 try {
  let store=control.digitalTwins();store.saveConfig(owner,{agentId:"own",identity},0);store.saveConfig(owner,{agentId:"own",identity,enabled:true},1);
  const [candidate]=store.saveCandidates(identity,[{conversationId:"room",name:"Room"}],10);const [selected]=store.selectGroups(identity,[candidate!.id],11);
  store.updateGroup(owner,selected!.id,{enabled:true,selfTriggerEnabled:true,triggerAliases:["kafe"]},1);
  store.insertDelivery({id:"draft",taskId:"task",authority:{identity,conversationId:"room",triggerMessageId:"question"},status,revision:1,text:'@kafe "done"\n\nsecond line'} as never);
  const echo={type:"message" as const,conversationId:"room",messageId:"echo",senderId:"self",replyToMessageId:"question",text:'@kafe "done"  \nsecond line'};
  const attempted=["sending","unknown","accepted","sent"].includes(status);
  expect(store.knownTwinReplyEcho(identity,echo,"self")).toBe(attempted);
  expect(store.knownTwinReplyEcho(identity,{...echo,senderId:"other"},"self")).toBe(false);
  expect(store.knownTwinReplyEcho(identity,{...echo,text:"@kafe next question"},"self")).toBe(false);
  expect(store.knownTwinReplyEcho(identity,{...echo,text:'@kafe "done" secondline'},"self")).toBe(false);
  expect(store.knownTwinReplyEcho(identity,{...echo,replyToMessageId:"other"},"self")).toBe(false);
  expect(store.knownTwinReplyEcho(identity,{...echo,conversationId:"other"},"self")).toBe(false);
  expect(store.knownTwinReplyEcho({...identity,generation:2},echo,"self")).toBe(false);
  control.close();control=PersonalControlStore.open(root,{isUserEnabled:()=>true});store=control.digitalTwins();
  expect(store.knownTwinReplyEcho(identity,echo,"self")).toBe(attempted);
  store.ingest(identity,echo,"self",20,1);
  expect(store.pendingTriggers(identity)).toHaveLength(attempted?0:1);
  store.ingest(identity,{...echo,messageId:"manual",text:"@kafe next question"},"self",21,1);
  expect(store.pendingTriggers(identity).map(e=>e.messageId)).toContain("manual");
 } finally {control.close();rmSync(root,{recursive:true,force:true});}
});

test("echo matching permits DWS list line concatenation but never erases an inline argument boundary",()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),"twin-echo-lines-"))),control=PersonalControlStore.open(root,{isUserEnabled:()=>true});
 try {
  const store=control.digitalTwins();
  store.insertDelivery({id:"list",taskId:"list",authority:{identity,conversationId:"room",triggerMessageId:"list-question"},status:"unknown",revision:1,text:'**验证**\n1. 触发是通的。\n2. 授权恢复正常。\n3. rm /tmp/a b\n\n- 第一项\n- 第二项'} as never);
  const event={type:"message" as const,conversationId:"room",messageId:"echo",senderId:"self",replyToMessageId:"list-question",text:'**验证**  \n1. 触发是通的。2. 授权恢复正常。3. rm /tmp/a b  \n- 第一项- 第二项'};
  expect(store.knownTwinReplyEcho(identity,event,"self")).toBe(true);
  expect(store.knownTwinReplyEcho(identity,{...event,text:event.text.replace("/tmp/a b","/tmp/ab")},"self")).toBe(false);
 } finally {control.close();rmSync(root,{recursive:true,force:true});}
});
