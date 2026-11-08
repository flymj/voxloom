import {expect,test} from 'bun:test';
import {buildTwinBatchInput,readTwinBatchInput} from '../src/accounts/personal-tools/digital-twin/batch-input.ts';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
const message=(messageId:string,text:string,senderId='member')=>({type:'message' as const,conversationId:'room',messageId,senderId,text});
test('four original requests become three exact request groups with every original ID and full context retained',()=>{
 const records=[message('1','compare versions'),message('2','compare versions'),message('3','which model'),message('4','read the article')];
 const context=[message('context','ordinary context from another member','another'),...records];
 const result=buildTwinBatchInput(records,context),body=JSON.parse(result.input);
 expect(result.attachment).toBeNull();
 expect(body.collection).toEqual({messageCount:4,requestGroupCount:3});
 expect(body.requests.map((r:{messageIds:string[]})=>r.messageIds)).toEqual([['1','2'],['3'],['4']]);
 expect(body.context[0].text).toBe(context[0]!.text);
 expect(body.instructions).toContain('先整理');expect(body.instructions).toContain('事项数量');
 expect(body.instructions).toContain('只处理 requests');
});
test('monitor metadata and owner idempotency guidance stay trusted and singleton',()=>{
 const evaluationId='a'.repeat(32),result=buildTwinBatchInput([message('monitor','release incident')],[],{instructions:'关注事故和发布',monitorAction:'owner',evaluationId});
 const body=JSON.parse(result.input);
 expect(body.group).toEqual({instructions:'关注事故和发布',monitorAction:'owner',evaluationId});
 expect(body.instructions).toContain('group.monitorAction=owner');
 expect(body.instructions).toContain('idempotency_key 必须等于 group.evaluationId');
 expect(()=>buildTwinBatchInput([message('one','one'),message('two','two')],[],{monitorAction:'group',evaluationId})).toThrow();
});

test('assistant answers stay in context and are never request groups',()=>{
 const records=[message('q','@a follow up')];
 const context=[{...message('assistant:task-1','previous answer','assistant'),assistant:true,senderName:'数字分身',replyToMessageId:'q0'},message('q','@a follow up')];
 const body=JSON.parse(buildTwinBatchInput(records,context).input);
 expect(body.context[0]).toMatchObject({assistant:true,text:'previous answer'});
 expect(body.requests.flatMap((r:{messageIds:string[]})=>r.messageIds)).toEqual(['q']);
 expect(body.instructions).toContain('assistant=true');
});
test('oversized text is delivered in a full immutable attachment instead of clipping it to the task input budget',()=>{
 const text='完整原文'.repeat(20000),result=buildTwinBatchInput([message('long',text)],[]);
 expect(Buffer.byteLength(result.input)).toBeLessThan(65536);
 expect(JSON.parse(result.input).sourceFile).toBe('group-batch.json');
 expect(JSON.parse(new TextDecoder().decode(result.attachment!)).requests[0].text).toBe(text);
});
test('the organizer cannot combine requesters, conversations or duplicate message IDs',()=>{
 expect(()=>buildTwinBatchInput([message('1','one'),message('2','two','other')],[])).toThrow();
 expect(()=>buildTwinBatchInput([message('1','one'),{...message('2','two'),conversationId:'elsewhere'}],[])).toThrow();
 expect(()=>buildTwinBatchInput([message('1','one'),message('1','one')],[])).toThrow();
 expect(()=>buildTwinBatchInput([],[])).toThrow();
});
test('attachment manifest stays bounded even with maximum-length source IDs',()=>{
 const records=Array.from({length:32},(_,i)=>message(String(i).padStart(4096,'m'),'@a question '+i,'s'.repeat(4096)));
 const payload=buildTwinBatchInput(records,[]);
 expect(payload.attachment).not.toBeNull();expect(Buffer.byteLength(payload.input)).toBeLessThan(64*1024);
 const full=JSON.parse(new TextDecoder().decode(payload.attachment!));
 expect(full.requests).toHaveLength(32);expect(full.requests[31].messageIds).toEqual([records[31]!.messageId]);
});
test('restoring a private batch snapshot checks content identity and refuses replacement',()=>{
 const root=mkdtempSync(join(tmpdir(),'twin-batch-snapshot-'));
 try{
  const text=JSON.stringify({format:'voxloom.twin.batch.v1',requests:[{text:'完整请求'}]}),path=join(root,'batch.json');
  writeFileSync(path,text,{mode:0o600});
  const file={path,filename:'group-batch.json',mime:'application/json',sizeBytes:Buffer.byteLength(text),sha256:createHash('sha256').update(text).digest('hex')};
  expect(readTwinBatchInput(file)).toBe(text);
  writeFileSync(path,text.replace('完整请求','篡改请求'));
  expect(()=>readTwinBatchInput(file)).toThrow('twin_batch_snapshot_invalid');
 }finally{rmSync(root,{recursive:true,force:true});}
});
test('batch carries group identity, reply mode and owner instructions',()=>{
 const custom='[待审批] 群：<群名>；触发消息：<摘要>；回复：<摘要>；处理：Console。';
 const result=buildTwinBatchInput([message('1','@a 需要你确认')],[],{id:'g1',name:'flyclaw通信群',replyMode:'approval',instructions:custom});
 const body=JSON.parse(result.input);
 expect(body.group).toEqual({id:'g1',name:'flyclaw通信群',replyMode:'approval',instructions:custom});
 expect(body.instructions).toContain('group.instructions');
 expect(body.instructions).toContain('agent_self.send_owner_message');
 expect(body.instructions).toContain('NO_REPLY');
});
