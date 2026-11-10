import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {createHash,randomUUID} from 'node:crypto';
import {SCHEMA_V35} from '../src/accounts/personal-tools/control-store.ts';
import {migrateTwins35To36,migrateTwins36To37} from '../src/accounts/personal-tools/digital-twin/multi-migration.ts';
import {TwinInstances} from '../src/accounts/personal-tools/digital-twin/instances.ts';
import {TwinReceipts} from '../src/accounts/personal-tools/digital-twin/receipts.ts';
import {TwinInstanceTriggerConsumer,type TwinInstanceAdmissionInput} from '../src/accounts/personal-tools/digital-twin/instance-admission.ts';
import {twinInstanceScopeFingerprint} from '../src/accounts/personal-tools/digital-twin/knowledge-admission.ts';
const owner='11111111-1111-4111-8111-111111111111',identity={ownerAccountId:owner,organizationId:'org',subjectId:'subject',generation:1};
function deferred(){let resolve!:()=>void;const promise=new Promise<void>(r=>resolve=r);return{promise,resolve};}
function fixture(){
 const db=new Database(':memory:');db.exec(SCHEMA_V35);db.transaction(()=>{migrateTwins35To36(db);migrateTwins36To37(db);}).immediate();
 db.query("INSERT INTO personal_accounts(user_id,provider,counter,revision,generation,state,identity_json) VALUES(?,'dws',1,1,1,'connected',?)").run(owner,JSON.stringify({organizationId:'org',subjectId:'subject'}));
 const instances=new TwinInstances(db,()=>true),a=instances.create(owner,{name:'A',agentId:'a',identity,defaultAliases:['a']}),b=instances.create(owner,{name:'B',agentId:'b',identity,defaultAliases:['b']});db.exec('UPDATE twin_instances SET enabled=1');
 for(const [id,twin] of [['ga',a],['gb',b]] as const)db.query(`INSERT INTO twin_groups(id,owner,identity_json,organization_id,subject_id,generation,conversation_id,name,enabled,reply_mode,scope_json,revision,twin_id,host_execution_authorized) VALUES(?,?,?,?,?,1,'room','R',1,'approval','{"fingerprint":"scope"}',1,?,1)`).run(id,owner,JSON.stringify(identity),'org','subject',twin.id);
 let now=100;const receipts=new TwinReceipts(db,()=>true,()=>1);
 function enqueue(id='one'){receipts.ingest(identity,{type:'message',conversationId:'room',messageId:id,senderId:'member',text:'@a @b run'},'self',1);}
 function admit(input:TwinInstanceAdmissionInput){return db.transaction(()=>{const taskId=randomUUID(),{claim,twinId}=input,source={provider:'digital_twin',conversationId:claim.record.conversationId,messageId:claim.record.messageId,digitalTwin:{version:2,twinId,identity,configRevision:1,groupId:claim.groupId,groupRevision:1,agentId:claim.agentId,scopeFingerprint:'scope',...(claim.records && claim.records.length>1?{batchMessageIds:claim.records.map(r=>r.messageId)}:{})}};
  db.query(`INSERT INTO personal_requests(request_id,user_id,source_key,idempotency_key,admission_json,source_json,agent_json,input,input_digest,policy_json,catalog_revision,created_at,requester_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(taskId,owner,twinId+':'+claim.record.messageId,twinId+':'+claim.record.messageId,'{}',JSON.stringify(source),JSON.stringify({ownerAccountId:owner,agentId:claim.agentId,revision:claim.agentRevision}),'','digest','{}',1,now,JSON.stringify({kind:'twin_member',organization_id:'org',subject_id:claim.record.senderId}));
  receipts.markAdmitted(owner,twinId,claim.token,taskId,now);return {taskId};}).immediate();}
 const consumer=(twinId:string,callback:(input:TwinInstanceAdmissionInput)=>Promise<{taskId:string}>=async input=>admit(input),queue=receipts)=>new TwinInstanceTriggerConsumer(owner,twinId,identity,queue,{admit:callback},()=>now);
 return {db,a,b,instances,receipts,enqueue,admit,consumer,time:(time:number)=>{now=time;},close:()=>db.close()};
}
test('batch claim collects one requester, freezes its members, and releases all members on failure',()=>{
 const f=fixture();try{
  for(const [id,sender] of [['one','member'],['two','member'],['other','another']])f.receipts.ingest(identity,{type:'message',conversationId:'room',messageId:id!,senderId:sender!,text:'@a question'},'self',100);
  expect(f.receipts.claimBatch(owner,f.a.id,1000)).toBeNull();
  const batch=f.receipts.claimBatch(owner,f.a.id,3000)!;
  expect(batch.records.map(r=>r.messageId)).toEqual(['one','two']);
  f.receipts.ingest(identity,{type:'message',conversationId:'room',messageId:'later',senderId:'member',text:'@a later'},'self',3100);
  expect(f.receipts.claimBatch(owner,f.a.id,6000)).toBeNull();
  expect(batch.records.map(r=>r.messageId)).toEqual(['one','two']);
  f.receipts.releaseClaim(owner,f.a.id,batch.token);
  expect(f.receipts.claimBatch(owner,f.a.id,6000)!.records.map(r=>r.messageId)).toEqual(['one','two','later']);
 }finally{f.close();}
});
test('batch consumer freezes one burst while another instance can admit concurrently',async()=>{
 const f=fixture();try{
  f.enqueue('one');f.enqueue('two');f.time(3000);
  const started=deferred(),release=deferred();let captured:TwinInstanceAdmissionInput|undefined;
  const consumer=new TwinInstanceTriggerConsumer(owner,f.a.id,identity,f.receipts,{admit:async input=>{captured=input;started.resolve();await release.promise;return f.admit(input);}},()=>3000,{batch:true});
  const pending=consumer.consumeNext();await started.promise;
  expect(captured!.claim.records?.map(r=>r.messageId)).toEqual(['one','two']);
  f.enqueue('later');expect(await consumer.consumeNext()).toBeNull();
  expect((await f.consumer(f.b.id).consumeNext())?.twinId).toBe(f.b.id);
  release.resolve();await pending;
  expect(f.db.query('SELECT message_id FROM twin_instance_triggers WHERE twin_id=?').all(f.a.id)).toEqual([{message_id:'later'}]);
 }finally{f.close();}
});
test('batch waits for complete catchup coverage but a lagging group does not block another group',()=>{
 const f=fixture();try{
  f.enqueue('pending');
  f.db.query("INSERT INTO twin_instance_catchup VALUES(?,?,?,?,?,?,?,?,1,NULL,'active','[]')").run('ga',f.a.id,owner,JSON.stringify(identity),'','epoch',0,100);
  expect(f.receipts.claimBatch(owner,f.a.id,5000)).toBeNull();
  const candidate=f.instances.saveCandidates(owner,f.a.id,[{conversationId:'other-room',name:'Other'}],1)[0]!;
  const group=f.instances.selectGroups(owner,f.a.id,[candidate.id],2)[0]!;
  f.db.query('UPDATE twin_groups SET enabled=1,host_execution_authorized=1 WHERE id=?').run(group.id);
  f.receipts.ingest(identity,{type:'message',conversationId:'other-room',messageId:'other-room-message',senderId:'member',text:'@a go'},'self',100);
  expect(f.receipts.claimBatch(owner,f.a.id,5000)?.record.conversationId).toBe('other-room');
 }finally{f.close();}
});
test('batch claim stays bounded and never combines different authority snapshots',()=>{
 const f=fixture();try{
  for(let i=0;i<40;i++)f.receipts.ingest(identity,{type:'message',conversationId:'room',messageId:String(i).padStart(2,'0'),senderId:'member',text:'@a work'},'self',100);
  const batch=f.receipts.claimBatch(owner,f.a.id,3000)!;
  expect(batch.records).toHaveLength(32);
  expect(f.db.query('SELECT count(*) AS n FROM twin_instance_triggers WHERE claim_token IS NULL AND twin_id=?').get(f.a.id)).toEqual({n:8});
  f.receipts.releaseClaim(owner,f.a.id,batch.token);
  f.db.query('UPDATE twin_instance_triggers SET group_revision=99 WHERE message_id=? AND twin_id=?').run('01',f.a.id);
  expect(f.receipts.claimBatch(owner,f.a.id,3000)!.records.map(r=>r.messageId)).not.toContain('01');
 }finally{f.close();}
});
test('batch byte budget keeps whole messages and leaves recent unsettled arrivals queued',()=>{
 const f=fixture();try{
  const text='@a '+ 'x'.repeat(220000);
  for(let i=0;i<24;i++)f.receipts.ingest(identity,{type:'message',conversationId:'room',messageId:String(i).padStart(2,'0'),senderId:'member',text},'self',100);
  f.receipts.ingest(identity,{type:'message',conversationId:'room',messageId:'recent',senderId:'member',text:'@a recent'},'self',2900);
  const batch=f.receipts.claimBatch(owner,f.a.id,3000)!;
  expect(batch.records.length).toBeGreaterThan(1);expect(batch.records.length).toBeLessThan(24);
  expect(batch.records.reduce((sum,r)=>sum+Buffer.byteLength(JSON.stringify(r)),0)).toBeLessThanOrEqual(4*1024*1024);
  expect(batch.records.every(r=>r.text===text)).toBe(true);expect(batch.records.map(r=>r.messageId)).not.toContain('recent');
 }finally{f.close();}
});
test('one admitted batch consumes every member once, attributes telemetry, and leaves later arrivals for the next task',()=>{
 const f=fixture();try{
  f.enqueue('one');f.enqueue('two');const claim=f.receipts.claimBatch(owner,f.a.id,3000)!;f.time(3000);
  f.enqueue('later');
  const result=f.admit({twinId:f.a.id,claim,agent:{agentId:'a',revision:1},context:[]});
  expect(f.db.query('SELECT message_id FROM twin_instance_triggers WHERE twin_id=?').all(f.a.id)).toEqual([{message_id:'later'}]);
  const telemetry=f.receipts.telemetry(owner,f.a.id,3001);
  expect(telemetry.totals.tasks.active).toBe(1);
  expect(telemetry.messages.filter(m=>m.id==='one'||m.id==='two').map(m=>[m.outcome,m.taskId])).toEqual([['active',result.taskId],['active',result.taskId]]);
  expect(f.receipts.claimBatch(owner,f.a.id,6000)).toBeNull();
  f.db.query('INSERT INTO twin_result_facts VALUES(?,?,?,?)').run(result.taskId,'completed',null,3002);
  f.receipts.complete(owner,f.a.id,result.taskId);
  expect(f.receipts.claimBatch(owner,f.a.id,6000)?.records.map(r=>r.messageId)).toEqual(['later']);
 }finally{f.close();}
});
test('a changed batch member rolls back the complete admission without consuming any message',()=>{
 const f=fixture();try{
  f.enqueue('one');f.enqueue('two');const claim=f.receipts.claimBatch(owner,f.a.id,3000)!;f.time(3000);
  f.db.query("UPDATE twin_instance_triggers SET message_json=json_set(message_json,'$.senderId','another') WHERE twin_id=? AND message_id='two'").run(f.a.id);
  expect(()=>f.admit({twinId:f.a.id,claim,agent:{agentId:'a',revision:1},context:[]})).toThrow('twin_admission_conflict');
  expect(f.db.query('SELECT count(*) AS n FROM personal_requests').get()).toEqual({n:0});
  expect(f.db.query('SELECT count(*) AS n FROM twin_instance_triggers WHERE twin_id=?').get(f.a.id)).toEqual({n:2});
 }finally{f.close();}
});
test('unavailable batch resources settle all claimed messages with one notice and retain other requesters',()=>{
 const f=fixture();try{
  f.enqueue('one');f.enqueue('two');
  f.receipts.ingest(identity,{type:'message',conversationId:'room',messageId:'another',senderId:'another',text:'@a run'},'self',200);
  const claim=f.receipts.claimBatch(owner,f.a.id,3000)!;
  expect(f.receipts.refuseUnauthorized(owner,f.a.id,3001,claim.token)?.kind).toBe('resource_notice');
  expect(f.db.query('SELECT message_id FROM twin_instance_triggers WHERE twin_id=?').all(f.a.id)).toEqual([{message_id:'another'}]);
  expect(f.db.query('SELECT count(*) AS n FROM twin_instance_notices WHERE twin_id=?').get(f.a.id)).toEqual({n:1});
  expect(f.db.query('SELECT count(*) AS n FROM twin_instance_trigger_history WHERE twin_id=?').get(f.a.id)).toEqual({n:2});
 }finally{f.close();}
});
test('one group admits A and B independently while each instance retains its own active lock',async()=>{const f=fixture();try{
 f.enqueue();const started=deferred(),release=deferred();let captured:TwinInstanceAdmissionInput|undefined;
 const a=f.consumer(f.a.id,async input=>{captured=input;started.resolve();await release.promise;return f.admit(input);}),b=f.consumer(f.b.id);
 const pending=a.consumeNext();await started.promise;expect(await a.consumeNext()).toBeNull();const rb=await b.consumeNext();expect(rb?.twinId).toBe(f.b.id);
 expect(captured).toMatchObject({twinId:f.a.id,agent:{agentId:'a',revision:1},claim:{expiresAt:86_400_001,groupId:'ga'}});expect(captured!.context).toHaveLength(1);
 release.resolve();const ra=await pending;expect(ra?.twinId).toBe(f.a.id);expect(ra?.taskId).not.toBe(rb?.taskId);expect(f.db.query('SELECT count(*) AS n FROM twin_instance_active').get()).toEqual({n:2});
 }finally{f.close();}});
test('admission failure releases once without refreshing original trigger lifetime',async()=>{const f=fixture();try{f.enqueue();const original=Error('host refused');const a=f.consumer(f.a.id,async()=>{throw original;});await expect(a.consumeNext()).rejects.toBe(original);expect(f.db.query('SELECT claim_token,expires_at FROM twin_instance_triggers WHERE twin_id=?').get(f.a.id)).toEqual({claim_token:null,expires_at:86_400_001});expect((await f.consumer(f.a.id).consumeNext())?.taskId).toBeString();}finally{f.close();}});
test('a revoke during asynchronous admission rolls back A without blocking sibling B',async()=>{const f=fixture();try{f.enqueue();const started=deferred(),release=deferred();const a=f.consumer(f.a.id,async input=>{started.resolve();await release.promise;return f.admit(input);});const pending=a.consumeNext();await started.promise;f.db.query('UPDATE twin_instances SET enabled=0 WHERE id=?').run(f.a.id);release.resolve();await expect(pending).rejects.toThrow('twin_admission_conflict');expect(f.db.query('SELECT count(*) AS n FROM personal_requests').get()).toEqual({n:0});expect((await f.consumer(f.b.id).consumeNext())?.twinId).toBe(f.b.id);}finally{f.close();}});
test('crossing intake expiry during admission cannot create a new request',async()=>{const f=fixture();try{f.enqueue();const a=f.consumer(f.a.id,async input=>{f.time(input.claim.expiresAt);return f.admit(input);});await expect(a.consumeNext()).rejects.toThrow('twin_admission_conflict');expect(f.db.query('SELECT count(*) AS n FROM personal_requests').get()).toEqual({n:0});}finally{f.close();}});
test('drain fences new calls and joins accepted asynchronous admission before database close',async()=>{const f=fixture();try{f.enqueue();const started=deferred(),release=deferred();const a=f.consumer(f.a.id,async input=>{started.resolve();await release.promise;return f.admit(input);});const pending=a.consumeNext();await started.promise;let drained=false;const closing=a.drain().then(()=>{drained=true;});await Promise.resolve();expect(drained).toBe(false);await expect(a.consumeNext()).rejects.toThrow('twin_consumer_stopped');release.resolve();await pending;await closing;expect(drained).toBe(true);await expect(a.complete('irrelevant')).rejects.toThrow('twin_consumer_stopped');}finally{f.close();}});
test('complete requires a durable terminal result and releases only the named instance task',async()=>{const f=fixture();try{f.enqueue();const a=f.consumer(f.a.id),b=f.consumer(f.b.id),ra=await a.consumeNext(),rb=await b.consumeNext();expect(ra).not.toBeNull();expect(rb).not.toBeNull();await expect(a.complete(ra!.taskId)).rejects.toThrow('twin_result_not_durable');f.db.query('INSERT INTO twin_result_facts VALUES(?,?,?,?)').run(ra!.taskId,'completed',null,100);await expect(b.complete(ra!.taskId)).rejects.toThrow('twin_admission_conflict');await a.complete(ra!.taskId);expect(f.db.query('SELECT twin_id,task_id FROM twin_instance_active').all()).toEqual([{twin_id:f.b.id,task_id:rb!.taskId}]);}finally{f.close();}});

test('knowledge preparation freezes a durable queue fingerprint before claim',async()=>{
 const f=fixture();try{
  const knowledge=createHash('sha256').update('knowledge-v1').digest('hex');
  const queue=new TwinReceipts(f.db,()=>true,()=>1,async(_owner,_twinId,_groupId,expected)=>{
   expect(expected).toMatchObject({configRevision:1,groupRevision:1,agentId:'a',agentRevision:1,groupFingerprint:'scope'});return knowledge;
  });
  queue.ingest(identity,{type:'message',conversationId:'room',messageId:'one',senderId:'member',text:'@a run'},'self',100);
  expect(queue.claimNext(owner,f.a.id,1000)).toBeNull();
  for(let i=0;i<20&&f.db.query<{scope_fingerprint:string},[]>('SELECT scope_fingerprint FROM twin_instance_triggers').get()!.scope_fingerprint==='scope';i++)await Bun.sleep(5);
  const row=f.db.query<{scope_fingerprint:string},[]>('SELECT scope_fingerprint FROM twin_instance_triggers').get()!;
  expect(row.scope_fingerprint).toBe(twinInstanceScopeFingerprint('scope',knowledge));
  const recovered=new TwinReceipts(f.db,()=>true,()=>1);
  const claim=recovered.claimNext(owner,f.a.id,1000)!;
  expect(claim.knowledgeFingerprint).toBe(knowledge);
 }finally{f.close();}
});

test('resource notices unwrap the group fingerprint and malformed composites cannot create notices',async()=>{
 const f=fixture();try{
  const knowledge=createHash('sha256').update('notice-knowledge').digest('hex');
  const queue=new TwinReceipts(f.db,()=>true,()=>1,async()=>knowledge);
  queue.ingest(identity,{type:'message',conversationId:'room',messageId:'notice',senderId:'member',text:'@a run'},'self',100);
  for(let i=0;i<20;i++){const row=f.db.query<{scope_fingerprint:string},[string]>('SELECT scope_fingerprint FROM twin_instance_triggers WHERE message_id=?').get('notice')!;if(row.scope_fingerprint!=='scope')break;await Bun.sleep(5);}
  let claim:ReturnType<TwinReceipts['claimNext']>=null;
  for(let i=0;i<20&&!(claim=queue.claimNext(owner,f.a.id,1000));i++)await Bun.sleep(5);
  expect(claim).not.toBeNull();
  const draft=queue.refuseUnauthorized(owner,f.a.id,1001,claim!.token)!;
  expect(draft.authority.scopeFingerprint).toBe('scope');
  const stored=f.db.query<{authority_json:string},[]>('SELECT authority_json FROM twin_instance_notices').get()!;
  expect(JSON.parse(stored.authority_json).scopeFingerprint).toBe('scope');
  queue.ingest(identity,{type:'message',conversationId:'room',messageId:'broken',senderId:'member',text:'@a run'},'self',100);
  f.db.query("UPDATE twin_instance_triggers SET scope_fingerprint=? WHERE message_id='broken'").run(JSON.stringify({version:2,group:'scope'}));
  expect(queue.refuseUnauthorized(owner,f.a.id,1001)).toBeNull();
  expect(f.db.query<{n:number},[]>('SELECT count(*) AS n FROM twin_instance_notices').get()!.n).toBe(1);
 }finally{f.close();}
});

test('batch never merges different knowledge fingerprints and malformed composites stay fenced',()=>{
 const f=fixture();try{
  for(const id of ['one','two','three'])f.receipts.ingest(identity,{type:'message',conversationId:'room',messageId:id,senderId:'member',text:'@a run'},'self',100);
  const a=createHash('sha256').update('a').digest('hex'),b=createHash('sha256').update('b').digest('hex');
  f.db.query('UPDATE twin_instance_triggers SET scope_fingerprint=? WHERE message_id IN (?,?)').run(twinInstanceScopeFingerprint('scope',a),'one','two');
  f.db.query('UPDATE twin_instance_triggers SET scope_fingerprint=? WHERE message_id=?').run(twinInstanceScopeFingerprint('scope',b),'three');
  const batch=f.receipts.claimBatch(owner,f.a.id,3000)!;
  expect(batch.records.map(record=>record.messageId)).toEqual(['one','two']);
  expect(batch.knowledgeFingerprint).toBe(a);
  f.receipts.releaseClaim(owner,f.a.id,batch.token);
  f.db.query("DELETE FROM twin_instance_triggers WHERE message_id IN ('one','two')").run();
  f.db.query('UPDATE twin_instance_triggers SET scope_fingerprint=? WHERE message_id=?').run(JSON.stringify({version:2,group:'scope'}),'three');
  expect(f.receipts.claimNext(owner,f.a.id,3000)).toBeNull();
 }finally{f.close();}
});
