import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {SCHEMA_V35} from '../src/accounts/personal-tools/control-store.ts';
import {migrateTwins35To36,migrateTwins36To37} from '../src/accounts/personal-tools/digital-twin/multi-migration.ts';
import {TwinInstances} from '../src/accounts/personal-tools/digital-twin/instances.ts';
import {TwinInstanceCatchupStore,TWIN_INSTANCE_CATCHUP_SCHEMA} from '../src/accounts/personal-tools/digital-twin/instance-catchup-store.ts';
import {TwinStore} from '../src/accounts/personal-tools/digital-twin/store.ts';
const owner='11111111-1111-4111-8111-111111111111',identity={ownerAccountId:owner,organizationId:'org',subjectId:'self',generation:1};
function fixture(callback?:ConstructorParameters<typeof TwinInstanceCatchupStore>[2],observed?:ConstructorParameters<typeof TwinInstanceCatchupStore>[3]){const db=new Database(':memory:');db.exec(SCHEMA_V35);db.transaction(()=>{migrateTwins35To36(db);migrateTwins36To37(db);}).immediate();if(!db.query("SELECT 1 FROM sqlite_master WHERE name='twin_instance_catchup'").get())db.exec(TWIN_INSTANCE_CATCHUP_SCHEMA);db.query("INSERT INTO personal_accounts(user_id,provider,counter,revision,generation,state,identity_json) VALUES(?,'dws',1,1,1,'connected',?)").run(owner,JSON.stringify(identity));const instances=new TwinInstances(db,()=>true,()=>true);const groups=['a','b'].map(alias=>{const i=instances.create(owner,{name:alias,agentId:'agent',identity,defaultAliases:[alias]});const c=instances.saveCandidates(owner,i.id,[{conversationId:'room',name:'Room'}],1)[0]!;const g=instances.selectGroups(owner,i.id,[c.id],2)[0]!;db.query('UPDATE twin_instances SET enabled=1 WHERE id=?').run(i.id);db.query('UPDATE twin_groups SET enabled=1,self_trigger_enabled=1,host_execution_authorized=1,context_epoch=? WHERE id=?').run(alias,g.id);return{twinId:i.id,id:g.id};});const store=new TwinInstanceCatchupStore(db,()=>true,callback,observed);return{db,store,groups};}
const message={type:'message' as const,conversationId:'room',messageId:'new',senderId:'self',text:'@a'};
test('group history admits other members and retains plain context even when self triggering is disabled',async()=>{
 const {TwinReceipts}=await import('../src/accounts/personal-tools/digital-twin/receipts.ts');
 let receipts:InstanceType<typeof TwinReceipts>;
 const f=fixture((w,e,self,now)=>receipts.ingestMember(w,e,self,now));
 receipts=new TwinReceipts(f.db,()=>true,()=>1);
 try {
  f.db.exec('UPDATE twin_groups SET self_trigger_enabled=0');
  const [a]=active(f);expect(a).toBeDefined();
  const batch={identity,conversationId:'room',from:a!.from,to:a!.to,members:[a!]};
  const other={...message,senderId:'member',text:'@a please answer'};
  const context={...other,messageId:'context',text:'ordinary member context'};
  f.store.commitMessages(a!,batch,[context,other,{...message,messageId:'self-disabled'}],'self',130000);
  const rows=f.db.query<{message_json:string},[]>('SELECT message_json FROM twin_instance_context ORDER BY id').all();
  expect(rows.map(r=>JSON.parse(r.message_json).messageId)).toEqual(['context','new','self-disabled']);
  expect(f.db.query<{message_json:string},[]>('SELECT message_json FROM twin_instance_triggers').all().map(r=>JSON.parse(r.message_json).senderId)).toEqual(['member']);
  const next=f.store.windows(owner,160000).find(w=>w.groupId===a!.groupId)!;
  f.store.commitMessages(next,{...batch,from:next.from,to:next.to,members:[next]},[other],'self',160000);
  expect(f.db.query('SELECT * FROM twin_instance_triggers').all()).toHaveLength(1);
 } finally {f.db.close();}
});
function active(f:ReturnType<typeof fixture>){const windows=f.store.windows(owner,100100);for(const w of windows)f.store.commitBaseline(w,['old'],100100);return f.store.windows(owner,130000);}
test('catchup observation runs only after durable commit with the actual route result',async()=>{
 const {TwinReceipts}=await import('../src/accounts/personal-tools/digital-twin/receipts.ts');
 let receipts:InstanceType<typeof TwinReceipts>;const observed:Array<{state:string;inTransaction:boolean}>=[];
 const f=fixture((w,e,self,now)=>receipts.ingestMember(w,e,self,now),(_w,_e,routed,_self,_now)=>{observed.push({state:routed.state,inTransaction:f.db.inTransaction});});
 receipts=new TwinReceipts(f.db,()=>true,()=>1);
 try {
  const [a]=active(f);const batch={identity,conversationId:'room',from:a!.from,to:a!.to,members:[a!]};
  const ordinary={...message,messageId:'ordinary',senderId:'member',text:'ordinary monitor text'};
  const alias={...message,messageId:'alias',senderId:'member',text:'@a please answer'};
  f.store.commitMessages(a!,batch,[ordinary,alias],'self',130000);
  expect(observed).toEqual([{state:'pending_mention',inTransaction:false},{state:'routed_alias',inTransaction:false}]);
 } finally {f.db.close();}
});

test('known sent echo stays ignored when self triggering and monitoring are enabled',async()=>{
 const {TwinReceipts}=await import('../src/accounts/personal-tools/digital-twin/receipts.ts');
 const {TwinMonitorRunner}=await import('../src/accounts/personal-tools/digital-twin/monitor-runner.ts');
 let receipts:InstanceType<typeof TwinReceipts>,calls=0,runner:InstanceType<typeof TwinMonitorRunner>;
 const f=fixture((w,e,self,now)=>receipts.ingestMember(w,e,self,now),(w,e,routed,self)=>runner.observe(w.identity,e,routed,self));
 receipts=new TwinReceipts(f.db,()=>true,()=>1);runner=new TwinMonitorRunner(f.db,{identity,evaluator:{evaluate:async()=>{calls++;return{decision:'act' as const,reason:'must not run'};}},maxConcurrentInbox:1,now:()=>130000});
 try{
  const [a]=active(f);f.db.query('UPDATE twin_groups SET monitor_enabled=1 WHERE id=?').run(a!.groupId);
  f.db.query('INSERT INTO twin_drafts(id,task_id,owner,identity_json,conversation_id,trigger_message_id,status,revision,draft_json) VALUES(?,?,?,?,?,?,?,?,?)')
   .run('draft-echo','task-echo',owner,JSON.stringify(identity),'room','trigger','accepted',1,JSON.stringify({receipt:{messageId:'echo'}}));
  const echo={...message,messageId:'echo',senderId:'self',text:'answer'};
  f.store.commitMessages(a!,{identity,conversationId:'room',from:a!.from,to:a!.to,members:[a!]},[echo],'self',130000);
  await runner.drain();expect(calls).toBe(0);
  expect(f.db.query('SELECT state FROM twin_monitor_evaluations').get()).toEqual({state:'ignored'});
 }finally{await runner.stop();f.db.close();}
});

test('new-only instances initialize separately; scoped status includes B; baseline IDs persist',()=>{const f=fixture();try{expect(f.store.windows(owner,100100)).toHaveLength(2);active(f);expect(f.store.status(owner,f.groups[1]!.twinId)).toHaveLength(1);expect(f.store.status(owner).every(r=>r.state==='active')).toBe(true);expect(f.store.acceptsSelfMessage(f.groups[0]!.id,'old')).toBe(false);}finally{f.db.close();}});
test('member commit advances only its cursor and invokes only member intake in transaction',()=>{let db:Database;const seen:string[]=[];const f=fixture((w)=>{expect(db.inTransaction).toBe(true);seen.push(w.twinId);});db=f.db;try{const [a,b]=active(f);const batch={identity,conversationId:'room',from:a!.from,to:a!.to,members:[a!,b!]};f.store.commitMessages(a!,batch,[message], 'self',130000);expect(seen).toEqual([a!.twinId]);expect(f.store.status(owner,b!.twinId)[0]!.through).toBe(b!.through);expect(()=>f.store.commitMessages(a!,batch,[message],'self',130000)).toThrow();}finally{f.db.close();}});
test('rollback includes intake and cursor; unrelated member can commit after failure',()=>{const f=fixture(w=>{f.db.query('INSERT INTO probe VALUES(?)').run(w.twinId);if(w.twinId===f.groups[0]!.twinId)throw Error('fail');});f.db.exec('CREATE TABLE probe(id TEXT)');try{const [a,b]=active(f);const batch={identity,conversationId:'room',from:a!.from,to:a!.to,members:[a!,b!]};expect(()=>f.store.commitMessages(a!,batch,[message],'self',130000)).toThrow();expect(f.db.query('SELECT * FROM probe').all()).toEqual([]);f.store.commitMessages(b!,batch,[message],'self',130000);expect(f.db.query('SELECT * FROM probe').all()).toHaveLength(1);}finally{f.db.close();}});
test('ordinary revision preserves cursor, binding epoch resets it, pin loss rejects stale windows',()=>{const f=fixture(()=>{});try{const [a]=active(f);f.db.exec('UPDATE twin_groups SET revision=revision+1');expect(()=>f.store.assertCurrent(a!,130000)).toThrow();expect(f.store.windows(owner,131000)[0]!.kind).toBe('messages');f.db.query('UPDATE twin_groups SET context_epoch=? WHERE id=?').run('new',a!.groupId);expect(f.store.windows(owner,132000).find(w=>w.groupId===a!.groupId)!.kind).toBe('baseline');f.db.exec("UPDATE personal_accounts SET state='not_connected'");expect(f.store.windows(owner,133000)).toEqual([]);expect(()=>f.store.assertCurrent(a!,133000)).toThrow();}finally{f.db.close();}});
test('out-of-member range, foreign instance, nonself records, and missing intake fail closed',()=>{const f=fixture();try{const [a,b]=active(f);const batch={identity,conversationId:'room',from:a!.from,to:a!.to,members:[a!]};const foreign={...a!,twinId:b!.twinId};expect(()=>f.store.assertCurrent(foreign,130000)).toThrow();expect(()=>f.store.commitMessages(a!,{...batch,from:a!.from-1},[], 'self',130000)).toThrow();expect(()=>f.store.commitMessages(a!,batch,[message],'self',130000)).toThrow();}finally{f.db.close();}});
test('temporary disconnection preserves durable cursor; baseline and message input are fenced',()=>{const f=fixture(()=>{});try{const [a]=active(f),before=f.store.status(owner,a!.twinId);f.db.exec("UPDATE personal_accounts SET state='not_connected'");expect(f.store.windows(owner,140000)).toEqual([]);expect(f.store.status(owner,a!.twinId)).toEqual(before);f.db.exec("UPDATE personal_accounts SET state='connected'");const w=f.store.windows(owner,140000).find(w=>w.groupId===a!.groupId)!;const batch={identity,conversationId:'room',from:w.from,to:w.to,members:[w]};expect(()=>f.store.commitMessages(w,batch,[{...message,senderId:''}],'self',140000)).toThrow();expect(()=>f.store.commitMessages(w,batch,[{...message,conversationId:'other'}],'self',140000)).toThrow();expect(f.store.status(owner,a!.twinId)).toEqual(before);}finally{f.db.close();}});
test('baseline known IDs never ingest; expired gap never advances or silently renews epoch',()=>{const seen:string[]=[];const f=fixture((_w,e)=>seen.push(e.messageId));try{const [a]=active(f);const batch={identity,conversationId:'room',from:a!.from,to:a!.to,members:[a!]};f.store.commitMessages(a!,batch,[{...message,messageId:'old'},message],'self',130000);expect(seen).toEqual(['new']);expect(f.store.windows(owner,2000000)).toEqual([]);expect(f.store.status(owner).every(r=>r.reason==='catchup_gap')).toBe(true);}finally{f.db.close();}});
test('actual receipt intake isolates members, deduplicates overlapping reads and rolls back receipt writes',async()=>{const {TwinReceipts}=await import('../src/accounts/personal-tools/digital-twin/receipts.ts');let receipts:InstanceType<typeof TwinReceipts>;let failAfter=false;const f=fixture((w,e,self,now)=>{receipts.ingestMember(w,e,self,now);if(failAfter)throw Error('crash');});receipts=new TwinReceipts(f.db,()=>true,()=>1);try{const [a,b]=active(f),event={...message,text:'@a @b'};const batch={identity,conversationId:'room',from:a!.from,to:a!.to,members:[a!,b!]};failAfter=true;expect(()=>f.store.commitMessages(a!,batch,[event],'self',130000)).toThrow();expect(f.db.query('SELECT * FROM twin_instance_history_seen').all()).toEqual([]);expect(f.db.query('SELECT * FROM twin_route_receipts').all()).toEqual([]);failAfter=false;f.store.commitMessages(a!,batch,[event],'self',130000);expect(f.db.query('SELECT twin_id FROM twin_instance_triggers').all()).toEqual([{twin_id:a!.twinId}]);f.store.commitMessages(b!,batch,[event],'self',130000);expect(f.db.query('SELECT * FROM twin_instance_triggers').all()).toHaveLength(2);const next=f.store.windows(owner,160000).find(w=>w.groupId===a!.groupId)!;f.store.commitMessages(next,{identity,conversationId:'room',from:next.from,to:next.to,members:[next]},[event],'self',160000);expect(f.db.query('SELECT * FROM twin_instance_triggers').all()).toHaveLength(2);}finally{f.db.close();}});
test('a delivered answer is retained as assistant context and never becomes a trigger',async()=>{
 const {TwinReceipts}=await import('../src/accounts/personal-tools/digital-twin/receipts.ts');
 const f=fixture();
 const receipts=new TwinReceipts(f.db,()=>true,()=>1);
 try {
  const a=f.groups[0]!;
  const authority={version:2 as const,twinId:a.twinId,identity,conversationId:'room',triggerMessageId:'q',senderId:'member',groupId:a.id,groupRevision:1,configRevision:1,replyMode:'automatic' as const,agentId:'agent',agentRevision:1,scopeFingerprint:'fp'};
  const store=new TwinStore(f.db,()=>true);
  store.recordAnswerContext('task-1',authority,'完整回答',123);
  const context=receipts.context(owner,a.twinId,identity,'room');
  const answer=context.find(m=>m.assistant===true);
  expect(answer?.text).toBe('完整回答');
  expect(answer?.replyToMessageId).toBe('q');
  expect(f.db.query('SELECT * FROM twin_instance_triggers').all()).toHaveLength(0);
  store.recordAnswerContext('task-1',authority,'完整回答',124);
  expect(f.db.query<{n:number},[]>("SELECT count(*) AS n FROM twin_instance_context WHERE message_id='assistant:task-1'").get()).toEqual({n:1});
 } finally {f.db.close();}
});
test('late sibling history cannot reroute old raw after its alias changes',async()=>{const {TwinReceipts}=await import('../src/accounts/personal-tools/digital-twin/receipts.ts');let receipts:InstanceType<typeof TwinReceipts>;const f=fixture((w,e,self,now)=>receipts.ingestMember(w,e,self,now));receipts=new TwinReceipts(f.db,()=>true,()=>1);try{const [a,b]=active(f);const event={...message,text:'@a @c'};f.store.commitMessages(a!,{identity,conversationId:'room',from:a!.from,to:a!.to,members:[a!]},[event],'self',130000);new TwinInstances(f.db,()=>true,()=>true).update(owner,b!.twinId,1,{defaultAliases:['c']});const later=f.store.windows(owner,160000).find(w=>w.groupId===b!.groupId)!;f.store.commitMessages(later,{identity,conversationId:'room',from:later.from,to:later.to,members:[later]},[event],'self',160000);expect(f.db.query('SELECT twin_id FROM twin_instance_triggers ORDER BY twin_id').all()).toEqual([{twin_id:a!.twinId}]);}finally{f.db.close();}});

test('a passive binding receives live and recovered context without host access or a task; pausing and switching roles fence it',async()=>{
 const {TwinReceipts}=await import('../src/accounts/personal-tools/digital-twin/receipts.ts');
 let receipts:InstanceType<typeof TwinReceipts>;
 const f=fixture((w,e,self,now)=>receipts.ingestMember(w,e,self,now));
 receipts=new TwinReceipts(f.db,()=>true,()=>1);
 try{
  const group=f.groups[0]!,instances=new TwinInstances(f.db,()=>true,()=>true);
  const update=(patch:Parameters<typeof instances.updateGroupRouting>[4])=>instances.updateGroupRouting(owner,group.twinId,group.id,instances.listGroups(owner,group.twinId)[0]!.revision,patch);
  update({hostExecutionAuthorized:false,aliasOverride:[],defaultReceiver:false});
  const w=active(f).find(w=>w.groupId===group.id)!;expect(w.kind).toBe('messages');
  const incoming={...message,senderId:'member',messageId:'live',text:'@a 生产阻塞'};
  expect(receipts.ingest(identity,{...incoming,type:'mention'},'self',129000).recipients).toEqual([]);
  f.store.commitMessages(w,{identity,conversationId:'room',from:w.from,to:w.to,members:[w]},[{...incoming,messageId:'recovered',text:'历史补收'}],'self',130000);
  expect(receipts.context(owner,group.twinId,identity,'room').map(m=>m.text)).toEqual(['@a 生产阻塞','历史补收']);
  expect(f.db.query("SELECT * FROM twin_instance_triggers WHERE twin_id=?").all(group.twinId)).toEqual([]);
  expect(f.db.query("SELECT * FROM twin_monitor_evaluations WHERE twin_id=?").all(group.twinId)).toEqual([]);
  update({enabled:false});
  expect(f.store.windows(owner,160000).some(w=>w.groupId===group.id)).toBe(false);
  receipts.ingest(identity,{...incoming,messageId:'paused'},'self',160000);
  expect(receipts.context(owner,group.twinId,identity,'room')).toHaveLength(0);
  expect(f.db.query('SELECT * FROM twin_instance_context WHERE twin_id=? AND message_id=?').get(group.twinId,'paused')).toBeNull();
  update({enabled:true,aliasOverride:['a']});
  expect(f.store.windows(owner,170000).some(w=>w.groupId===group.id)).toBe(false);
  update({aliasOverride:[],instructions:'留意延期',monitorEnabled:true});
  expect(f.store.windows(owner,180000).some(w=>w.groupId===group.id)).toBe(false);
  update({monitorEnabled:false});
  expect(f.store.windows(owner,190000).find(w=>w.groupId===group.id)?.kind).toBe('baseline');
 }finally{f.db.close();}
});
