import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {randomUUID} from 'node:crypto';
import {migrateTwins35To36,migrateTwins37To38} from '../src/accounts/personal-tools/digital-twin/multi-migration.ts';
import {migrateTwins36To37WithKnowledge} from '../src/accounts/personal-tools/digital-twin/offline-upgrade-gate.ts';
import {SCHEMA_V35} from '../src/accounts/personal-tools/control-store.ts';
import {prepareQuarantine,applyQuarantineInTransaction,readQuarantineFacts,type TrustedReadContext,type ExactClaimKey} from '../src/accounts/personal-tools/digital-twin/runtime-quarantine-producer.ts';
import {quarantineDigest,validatePlan,validateReceipt} from '../src/accounts/personal-tools/digital-twin/runtime-quarantine-validation.ts';
import {TwinInstances} from '../src/accounts/personal-tools/digital-twin/instances.ts';
import {TwinMonitorStore} from '../src/accounts/personal-tools/digital-twin/monitor-store.ts';
const now=1_000_000;
function fixture(){
 const db=new Database(':memory:');db.exec(SCHEMA_V35);
 const selected:ExactClaimKey[]=[];
 function add(){const k={ticket:randomUUID(),ownerNonce:randomUUID(),requestId:randomUUID(),userId:randomUUID(),generation:1};selected.push(k);
 db.query(`INSERT INTO personal_requests(request_id,user_id,source_key,idempotency_key,admission_json,source_json,agent_json,input,input_digest,policy_json,catalog_revision,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(k.requestId,k.userId,k.requestId,k.requestId,'{}','{}','{}','private input','digest','{}',1,1);
 db.query('INSERT INTO personal_runtime_slots VALUES(?,?,?,?,?)').run(k.requestId,k.userId,1,2,'cleanup_pending');
 db.query('INSERT INTO personal_runtime_claims VALUES(?,?,?,?,?,?,?,?,?,?)').run(k.ticket,k.ownerNonce,k.requestId,k.userId,1,'cleanup_pending',null,null,1,null);return k;}
 add();add();add();
 const context:TrustedReadContext={file:{canonicalPath:'/test/control.sqlite',device:'1',inode:'2',ownerUid:501},session:{bootId:'boot',observedAt:now,operatorUid:501,migrationDigest:'a'.repeat(64),targetSchema:{version:38,digest:'b'.repeat(64)}},now};
 const facts=()=>readQuarantineFacts(db,context);
 const apply=(p=prepareQuarantine(db,context,selected))=>db.transaction(()=>applyQuarantineInTransaction(db,p,facts(),quarantineDigest(p),now)) .immediate();
 return {db,selected,context,add,facts,apply};
}
function snapshot(db:Database){return db.query("SELECT name,sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name").all();}
test('real schema35 readonly prepare; exact three revocations preserve slots/claims and receipt verifies',()=>{
 const f=fixture();try{const before=snapshot(f.db),claims=f.db.query('SELECT * FROM personal_runtime_claims').all(),slots=f.db.query('SELECT * FROM personal_runtime_slots').all();
 const plan=prepareQuarantine(f.db,f.context,f.selected);expect(snapshot(f.db)).toEqual(before);expect(plan.database.uuid).toBeNull();
 const r=f.apply(plan);expect(validateReceipt(r,f.facts())).toEqual({ok:true});
 expect(f.db.query('SELECT * FROM personal_runtime_claims').all()).toEqual(claims);expect(f.db.query('SELECT * FROM personal_runtime_slots').all()).toEqual(slots);
 expect(f.db.query('SELECT revision,revoked_at FROM personal_requests').all()).toEqual(Array(3).fill({revision:2,revoked_at:now}));
 expect(()=>f.apply(plan)).toThrow();
 }finally{f.db.close();}
});
test('schema36 quarantine prepares and applies toward38 without reopening legacy grants',()=>{
 const f=fixture();try{
  f.db.transaction(()=>migrateTwins35To36(f.db)).immediate();
  f.context.session.targetSchema={version:38,digest:'c'.repeat(64)};
  const plan=prepareQuarantine(f.db,f.context,f.selected);expect(plan.database.schema.version).toBe(36);
  const receipt=f.apply(plan);expect(validateReceipt(receipt,f.facts())).toEqual({ok:true});
  expect(receipt.plan.targetSchema.version).toBe(38);
 }finally{f.db.close();}
});
test('requires caller transaction, exact digest and rereads changed real rows instead of trusting cached facts',()=>{const f=fixture();try{
 const p=prepareQuarantine(f.db,f.context,f.selected),facts=f.facts();
 expect(()=>applyQuarantineInTransaction(f.db,p,facts,quarantineDigest(p),now)).toThrow();
 expect(()=>f.db.transaction(()=>applyQuarantineInTransaction(f.db,p,facts,'0'.repeat(64),now)).immediate()).toThrow();
 f.db.query('UPDATE personal_requests SET input=? WHERE request_id=?').run('changed',f.selected[0]!.requestId);
 expect(()=>f.db.transaction(()=>applyQuarantineInTransaction(f.db,p,facts,quarantineDigest(p),now)).immediate()).toThrow();
 expect(f.db.query('SELECT COUNT(*) n FROM personal_requests WHERE revoked_at IS NOT NULL').get()).toEqual({n:0});
 }finally{f.db.close();}});
test('rejects missing/extra fourth runtime claim and wrong exact owner tuple',()=>{const f=fixture();try{
 expect(()=>prepareQuarantine(f.db,f.context,f.selected.slice(0,2))).toThrow();
 expect(()=>prepareQuarantine(f.db,f.context,[{...f.selected[0]!,ownerNonce:randomUUID()},...f.selected.slice(1)])).toThrow();
 const p=prepareQuarantine(f.db,f.context,f.selected),original=[...f.selected];f.add();expect(()=>f.apply(p)).toThrow();expect(()=>prepareQuarantine(f.db,f.context,original)).toThrow();
 }finally{f.db.close();}});
test('outer failure rolls back new metadata, every request and receipt atomically',()=>{const f=fixture();try{
 const p=prepareQuarantine(f.db,f.context,f.selected),before=snapshot(f.db);
 expect(()=>f.db.transaction(()=>{applyQuarantineInTransaction(f.db,p,f.facts(),quarantineDigest(p),now);throw Error('injected_after_apply');}).immediate()).toThrow('injected_after_apply');
 expect(snapshot(f.db)).toEqual(before);expect(f.db.query('SELECT COUNT(*) n FROM personal_requests WHERE revoked_at IS NOT NULL').get()).toEqual({n:0});
 expect(validateReceipt(f.apply(p),f.facts())).toEqual({ok:true});
 }finally{f.db.close();}});
test('failure on second CAS cannot leave partial revocation, even when caller catches inside transaction',()=>{const f=fixture();try{
 f.db.exec(`CREATE TRIGGER injected BEFORE UPDATE OF revoked_at ON personal_requests WHEN OLD.request_id='${f.selected[1]!.requestId}' BEGIN SELECT RAISE(ABORT,'injected'); END`);
 const p=prepareQuarantine(f.db,f.context,f.selected);
 f.db.transaction(()=>{expect(()=>applyQuarantineInTransaction(f.db,p,f.facts(),quarantineDigest(p),now)).toThrow();}).immediate();
 expect(f.db.query('SELECT COUNT(*) n FROM personal_requests WHERE revoked_at IS NOT NULL').get()).toEqual({n:0});
 }finally{f.db.close();}});
test('resource_notice outbox blocks even without selected task_id; unknown bytes remain untouched',()=>{const f=fixture();try{
 const id=randomUUID();f.db.query('INSERT INTO twin_drafts(id,task_id,owner,identity_json,conversation_id,trigger_message_id,status,revision,draft_json) VALUES(?,?,?,?,?,?,?,?,?)').run(id,randomUUID(),f.selected[0]!.userId,'{}','conversation','trigger','pending',1,'{ "exact": "bytes" }');
 f.db.query('INSERT INTO twin_resource_notices VALUES(?,?,?,?,?,?,?,?,?)').run(randomUUID(),id,'{}','conversation','trigger','sender','resource_changed','task','{}');
 expect(()=>prepareQuarantine(f.db,f.context,f.selected)).toThrow();
 f.db.query("UPDATE twin_drafts SET status='unknown'").run();const before=f.db.query('SELECT * FROM twin_drafts').all();
 const r=f.apply();expect(f.db.query('SELECT * FROM twin_drafts').all()).toEqual(before);expect(validateReceipt(r,f.facts()).ok).toBe(true);
 }finally{f.db.close();}});
test('pending descendant waiter and schedule delivery prevent closed effects attestation',()=>{const f=fixture();try{
 f.db.query('INSERT INTO agent_waiters VALUES(?,?,?,?,?,?,?,?,?)').run(randomUUID(),randomUUID(),f.selected[0]!.requestId,1,'call',now+1000,'pending',1,1);
 expect(()=>prepareQuarantine(f.db,f.context,f.selected)).toThrow();
 f.db.query("UPDATE agent_waiters SET state='expired'").run();
 f.db.query('INSERT INTO personal_schedule_runs(schedule_id,scheduled_for,outcome,request_id,created_at,delivery_outcome) VALUES(?,?,?,?,?,?)').run(randomUUID(),1,'created',f.selected[0]!.requestId,1,'pending');
 expect(()=>prepareQuarantine(f.db,f.context,f.selected)).toThrow();
 }finally{f.db.close();}});
test('pending approvals and released operations retain exact bytes; changed historical evidence rejects prepare snapshot',()=>{const f=fixture();try{
 const request=f.selected[0]!.requestId,op=randomUUID();
 f.db.query('INSERT INTO personal_operations VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(op,request,'call','{}','action','dws',1,'{}','{}',' { "opaque": true } ','digest',null,null,'caller_exact','target','effect',1,1,2);
 f.db.query('INSERT INTO personal_approvals VALUES(?,?,?,?,?,?,?,?,?)').run(randomUUID(),request,op,1,' { "opaque": true } ',1,'pending',1,2000000);
 const p=prepareQuarantine(f.db,f.context,f.selected),before=f.db.query('SELECT * FROM personal_approvals').all();
 const r=f.apply(p);expect(f.db.query('SELECT * FROM personal_approvals').all()).toEqual(before);expect(validateReceipt(r,f.facts()).ok).toBe(true);
 f.db.query("UPDATE personal_operations SET arguments_json='changed'").run();expect(validateReceipt(r,f.facts()).ok).toBe(false);
 }finally{f.db.close();}});
test('untrusted ledger DDL and insertion trigger are rejected before any request update',()=>{const f=fixture();try{
 f.db.exec(`CREATE TABLE personal_runtime_quarantine_metadata(singleton INTEGER PRIMARY KEY,db_uuid TEXT NOT NULL);
 CREATE TABLE personal_runtime_quarantine_ledger(nonce TEXT PRIMARY KEY,manifest_digest TEXT,receipt_json TEXT);
 CREATE TRIGGER injected_ledger BEFORE INSERT ON personal_runtime_quarantine_ledger BEGIN SELECT RAISE(ABORT,'ledger_failure'); END;`);
 f.db.query('INSERT INTO personal_runtime_quarantine_metadata VALUES(1,?)').run(randomUUID());
 const before=f.db.serialize();expect(()=>prepareQuarantine(f.db,f.context,f.selected)).toThrow('runtime_quarantine_untrusted_audit_schema');expect(f.db.serialize()).toEqual(before);
 expect(f.db.query('SELECT COUNT(*) n FROM personal_requests WHERE revoked_at IS NOT NULL').get()).toEqual({n:0});
 expect(f.db.query('SELECT * FROM personal_runtime_quarantine_ledger').all()).toEqual([]);
 }finally{f.db.close();}});
test('a newly unclosed unrelated provider blocks apply',()=>{const f=fixture();try{
 const p=prepareQuarantine(f.db,f.context,f.selected);
 f.db.query('INSERT INTO personal_provider_claims(ticket,owner_nonce,user_id,provider,fence,purpose,phase,created_at,consumer_request_id,consumer_runtime_ticket) VALUES(?,?,?,?,?,?,?,?,?,?)').run(randomUUID(),randomUUID(),randomUUID(),'dws',1,'operation','reserved',now,null,null);
 expect(()=>f.apply(p)).toThrow();expect(()=>prepareQuarantine(f.db,f.context,f.selected)).toThrow();
 }finally{f.db.close();}});
test('schema36 instance activity cannot hide behind the empty legacy active table',()=>{const f=fixture();try{
 f.db.transaction(()=>migrateTwins35To36(f.db)).immediate();
 f.db.query('INSERT INTO twin_instance_active VALUES(?,?,?,?,?)').run(randomUUID(),'{}','conversation','message',randomUUID());
 expect(f.facts().effects.activeTasks).toBe(1);
 f.db.query('INSERT INTO twin_instance_triggers VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(randomUUID(),randomUUID(),'{}','conversation','message','{}',now+1000,1,1,'agent',1,'scope',null,null);
 expect(f.facts().effects.pendingEffects).toBeGreaterThan(0);
 f.db.exec('DROP TABLE twin_instance_context');expect(()=>f.facts()).toThrow();
 }finally{f.db.close();}});
test('schema37 pending monitor work blocks closure and later invalidates a permanent receipt',()=>{const f=fixture();try{
 let target=f.context.session.targetSchema;try{f.db.transaction(()=>{f.apply();migrateTwins35To36(f.db);migrateTwins36To37WithKnowledge(f.db);migrateTwins37To38(f.db);target=f.facts().database.schema;throw Error('preview_rollback');}).immediate();}catch(error){expect(String(error)).toContain('preview_rollback');}f.context.session.targetSchema=target;
 const receipt=f.apply();f.db.transaction(()=>{migrateTwins35To36(f.db);migrateTwins36To37WithKnowledge(f.db);migrateTwins37To38(f.db);}).immediate();expect(validateReceipt(receipt,f.facts()).ok).toBe(true);
 const owner=f.selected[0]!.userId,identity={ownerAccountId:owner,organizationId:'org',subjectId:'self',generation:1},instances=new TwinInstances(f.db,()=>true);
 const twin=instances.create(owner,{name:'Monitor',agentId:'agent',identity,defaultAliases:['helper']}),[candidate]=instances.saveCandidates(owner,twin.id,[{conversationId:'room',name:'Room'}],1),[selected]=instances.selectGroups(owner,twin.id,[candidate!.id],2);
 const group=instances.updateGroupRouting(owner,twin.id,selected!.id,1,{instructions:'incidents',monitorEnabled:true,monitorAction:'prompt'});f.db.query('UPDATE twin_instances SET enabled=1 WHERE id=?').run(twin.id);f.db.query('UPDATE twin_groups SET enabled=1,host_execution_authorized=1 WHERE id=?').run(group.id);
 const store=new TwinMonitorStore(f.db,()=>1),evaluation=store.enqueue(group,{type:'message',conversationId:'room',messageId:'pending-monitor',senderId:'member',text:'incident'},now);
 expect(f.facts().effects.pendingEffects).toBeGreaterThan(0);expect(validateReceipt(receipt,f.facts()).ok).toBe(false);
 store.markStale(evaluation.evaluationId,now+1);expect(validateReceipt(receipt,f.facts()).ok).toBe(true);
}finally{f.db.close();}});

test('schema38 empty instance instructions preserve a permanent receipt',()=>{const f=fixture();try{
 let target=f.context.session.targetSchema;try{f.db.transaction(()=>{f.apply();migrateTwins35To36(f.db);migrateTwins36To37WithKnowledge(f.db);migrateTwins37To38(f.db);target=f.facts().database.schema;throw Error('preview_rollback');}).immediate();}catch(error){expect(String(error)).toContain('preview_rollback');}f.context.session.targetSchema=target;
 const receipt=f.apply();f.db.transaction(()=>{migrateTwins35To36(f.db);migrateTwins36To37WithKnowledge(f.db);migrateTwins37To38(f.db);}).immediate();expect(validateReceipt(receipt,f.facts()).ok).toBe(true);expect(f.db.query('SELECT count(*) AS n FROM twin_instance_instructions').get()).toEqual({n:0});
}finally{f.db.close();}});

test('schema37 quiescent facts preserve v36 effects, bound occupation and legacy group authority bytes',()=>{const f=fixture();try{
 const bound=f.add(),identity={ownerAccountId:bound.userId,organizationId:'org',subjectId:'subject',generation:1},ident=JSON.stringify(identity);
 const scope=JSON.stringify({plugins:[],mcp:[],confirmations:[],skills:{items:[],maxLevel:'read'},knowledge:{items:['kb_old'],mode:'subset'}});
 f.db.query("UPDATE personal_runtime_slots SET phase='bound' WHERE request_id=?").run(bound.requestId);
 f.db.query("UPDATE personal_runtime_claims SET phase='bound',process_ref='process-ref',connection_ref='connection-ref' WHERE ticket=?").run(bound.ticket);
 f.db.query('UPDATE personal_requests SET runtime_json=?,runtime_run_id=? WHERE request_id=?').run('{"runtime":"binding"}','run-id',bound.requestId);
 f.db.query('INSERT INTO twin_configs VALUES(?,?,?,?,?)').run(bound.userId,'agent',ident,1,1);
 f.db.query("INSERT INTO twin_groups(id,owner,identity_json,organization_id,subject_id,generation,conversation_id,name,enabled,reply_mode,scope_json,revision) VALUES(?,?,?,?,?,?,?,?,1,'approval',?,1)").run('legacy-group',bound.userId,ident,'org','subject',1,'room','Room',scope);
 f.db.transaction(()=>migrateTwins35To36(f.db)).immediate();
 const twinId=f.db.query<{twin_id:string},[string]>('SELECT twin_id FROM twin_legacy_defaults WHERE owner=?').get(bound.userId)!.twin_id,draftId=randomUUID();
 f.db.exec('ALTER TABLE twin_drafts ADD COLUMN twin_id TEXT; ALTER TABLE twin_resource_notices ADD COLUMN twin_id TEXT;');
 f.db.query('INSERT INTO twin_drafts(id,task_id,owner,identity_json,conversation_id,trigger_message_id,status,revision,draft_json,twin_id) VALUES(?,?,?,?,?,?,?,?,?,?)').run(draftId,bound.requestId,bound.userId,ident,'room','trigger','unknown',1,'{"exact":"bytes"}',twinId);
 f.db.query('INSERT INTO twin_resource_notices(notice_id,draft_id,identity_json,conversation_id,trigger_message_id,sender_id,reason,source,authority_json,twin_id) VALUES(?,?,?,?,?,?,?,?,?,?)').run(randomUUID(),draftId,ident,'room','trigger','sender','resource_changed','task','{"authority":true}',twinId);
 const before=f.facts(),groups=f.db.query('SELECT * FROM twin_groups').all();expect(before.database.schema.version).toBe(36);expect(before.openClaims.some(e=>e.claim.phase==='bound')).toBe(true);expect(before.effects.pendingEffects).toBe(0);
 f.db.transaction(()=>migrateTwins36To37WithKnowledge(f.db)).immediate();
 const after=f.facts();expect(after.database.schema.version).toBe(37);expect(after.database.schema.digest).not.toBe(before.database.schema.digest);
 expect(after.openClaims).toEqual(before.openClaims);expect(after.effects).toEqual(before.effects);expect(after.effects.digest).toBe(before.effects.digest);
 expect(f.db.query('SELECT * FROM twin_groups').all()).toEqual(groups.map(group=>({...(group as Record<string,unknown>),monitor_enabled:0,monitor_action:'prompt'})));expect(f.db.query('SELECT scope_json FROM twin_groups').get()).toEqual({scope_json:scope});expect(scope).not.toContain('follow_twin');
 expect(f.db.query('SELECT knowledge_json FROM twin_instances WHERE owner=?').get(bound.userId)).toEqual({knowledge_json:'{"mode":"inherit"}'});
 }finally{f.db.close();}});
test('schema35 to38 plan and permanent receipt accept only the 38 target with exact digest binding',()=>{const f=fixture();try{
 let target=f.context.session.targetSchema;
 try{f.db.transaction(()=>{f.apply();migrateTwins35To36(f.db);migrateTwins36To37WithKnowledge(f.db);migrateTwins37To38(f.db);target=f.facts().database.schema;throw Error('preview_rollback');}).immediate();}catch(e){expect(String(e)).toContain('preview_rollback');}
 f.context.session.targetSchema=target;expect(target.version).toBe(38);
 const p=prepareQuarantine(f.db,f.context,f.selected),confirmedDigest=quarantineDigest(p);
 for(const version of [38]){
  const candidate=structuredClone(p);candidate.targetSchema={version,digest:'b'.repeat(64)};
  const facts=structuredClone(f.facts());facts.session.targetSchema=structuredClone(candidate.targetSchema);
  expect(validatePlan(candidate,facts,now)).toEqual({ok:true});
 }
 for(const version of [25,26,34,35,36,37,39]){
  const candidate=structuredClone(p);candidate.targetSchema={...candidate.targetSchema,version};
  const facts=structuredClone(f.facts());facts.session.targetSchema=structuredClone(candidate.targetSchema);
  expect(validatePlan(candidate,facts,now)).toEqual({ok:false,reason:'projection_invalid'});
 }
 const receipt=f.apply(p);expect(receipt.confirmedDigest).toBe(confirmedDigest);expect(validateReceipt(receipt,f.facts())).toEqual({ok:true});
 f.db.transaction(()=>{migrateTwins35To36(f.db);migrateTwins36To37WithKnowledge(f.db);migrateTwins37To38(f.db);}).immediate();expect(f.facts().database.schema).toEqual(target);expect(validateReceipt(receipt,f.facts())).toEqual({ok:true});
 const edited=structuredClone(receipt);edited.plan.targetSchema.digest='0'.repeat(64);expect(validateReceipt(edited,f.facts())).toEqual({ok:false,reason:'digest_mismatch'});
 const unsupported=structuredClone(receipt);unsupported.plan.targetSchema.version=39;unsupported.confirmedDigest=quarantineDigest(unsupported.plan);expect(validateReceipt(unsupported,f.facts())).toEqual({ok:false,reason:'projection_invalid'});
 }finally{f.db.close();}});
test('terminal sibling history does not invalidate permanent receipt; pending sibling send still blocks',()=>{const f=fixture();try{
 const r=f.apply();f.db.query('INSERT INTO twin_drafts(id,task_id,owner,identity_json,conversation_id,trigger_message_id,status,revision,draft_json) VALUES(?,?,?,?,?,?,?,?,?)').run(randomUUID(),randomUUID(),randomUUID(),'{}','other','other','expired',1,'{}');
 expect(validateReceipt(r,f.facts()).ok).toBe(true);
 f.db.query('INSERT INTO personal_schedule_runs(schedule_id,scheduled_for,outcome,request_id,created_at,delivery_outcome) VALUES(?,?,?,?,?,?)').run(randomUUID(),1,'created',randomUUID(),1,'delivered');
 expect(validateReceipt(r,f.facts()).ok).toBe(true);
 f.db.query("UPDATE personal_schedule_runs SET delivery_outcome='fallback:send_rejected:send_timeout'").run();expect(validateReceipt(r,f.facts()).ok).toBe(true);
 f.db.query("UPDATE twin_drafts SET status='pending'").run();expect(validateReceipt(r,f.facts()).ok).toBe(false);
 }finally{f.db.close();}});
test('missing mandatory closure columns fail closed rather than treating undefined as released',()=>{for(const [table,column] of [['personal_provider_claims','released_at'],['personal_process_intents','closed_at'],['agent_waiters','state']]){const f=fixture();try{f.db.exec(`ALTER TABLE ${table} RENAME COLUMN ${column} TO unsupported_column`);expect(()=>prepareQuarantine(f.db,f.context,f.selected)).toThrow();}finally{f.db.close();}}});
test('source-linked resource notice is in immutable cohort closure independently of notice task id',()=>{const f=fixture();try{
 const identity={ownerAccountId:f.selected[0]!.userId,organizationId:'org',subjectId:'self',generation:1};
 f.db.query('UPDATE personal_requests SET source_json=? WHERE request_id=?').run(JSON.stringify({provider:'digital_twin',conversationId:'group',messageId:'trigger',digitalTwin:{identity}}),f.selected[0]!.requestId);
 const draft=randomUUID();f.db.query('INSERT INTO twin_drafts(id,task_id,owner,identity_json,conversation_id,trigger_message_id,status,revision,draft_json) VALUES(?,?,?,?,?,?,?,?,?)').run(draft,randomUUID(),identity.ownerAccountId,JSON.stringify(identity),'group','trigger','unknown',1,'unchanged bytes');
 f.db.query('INSERT INTO twin_resource_notices VALUES(?,?,?,?,?,?,?,?,?)').run(randomUUID(),draft,JSON.stringify(identity),'group','trigger','sender','resource_changed','task','{}');
 const r=f.apply();expect(validateReceipt(r,f.facts()).ok).toBe(true);
 f.db.query("UPDATE twin_drafts SET draft_json='changed bytes'").run();expect(validateReceipt(r,f.facts()).ok).toBe(false);
 }finally{f.db.close();}});
test('permanent receipt survives real35-to36 migration and new unrelated terminal instance history',()=>{const f=fixture();try{
 let target=f.context.session.targetSchema;
 try{f.db.transaction(()=>{f.apply();migrateTwins35To36(f.db);migrateTwins36To37WithKnowledge(f.db);migrateTwins37To38(f.db);target=f.facts().database.schema;throw Error('preview_rollback');}).immediate();}catch(e){expect(String(e)).toContain('preview_rollback');}
 f.context.session.targetSchema=target;
 const r=f.apply();f.db.transaction(()=>{migrateTwins35To36(f.db);migrateTwins36To37WithKnowledge(f.db);migrateTwins37To38(f.db);}).immediate();expect(validateReceipt(r,f.facts()).ok).toBe(true);
 f.db.query('INSERT INTO twin_instance_trigger_history VALUES(?,?,?,?,?,?)').run(randomUUID(),'{}','other','other','settled',now);expect(validateReceipt(r,f.facts()).ok).toBe(true);
 }finally{f.db.close();}});
test('unrelated prepared operation metadata is retained without pretending it is an executing provider',()=>{const f=fixture();try{
 f.db.query('INSERT INTO personal_operations VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(randomUUID(),randomUUID(),'call','{}','action','dws',1,'{}','{}','{}','digest',null,null,'caller_exact','target','effect',1,1,null);
 const before=f.db.query('SELECT * FROM personal_operations').all();expect(f.apply().authority).toBe('revoked');expect(f.db.query('SELECT * FROM personal_operations').all()).toEqual(before);
 }finally{f.db.close();}});
test('prepared descendant operation belongs to the selected cohort and blocks quarantine',()=>{const f=fixture();try{
 const child=randomUUID(),parent=f.selected[0]!.requestId;
 f.db.query('INSERT INTO personal_requests(request_id,user_id,source_key,idempotency_key,admission_json,source_json,agent_json,input,input_digest,policy_json,catalog_revision,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(child,f.selected[0]!.userId,child,child,'{}','{}','{}','input','digest','{}',1,1);
 f.db.query('INSERT INTO agent_calls(call_id,chain_id,user_id,parent_request_id,parent_tool_call_id,child_kind,child_request_id,caller_owner_account_id,caller_agent_id,target_owner_account_id,target_agent_id,depth,path_json,state,deadline_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(randomUUID(),randomUUID(),f.selected[0]!.userId,parent,'call','personal',child,f.selected[0]!.userId,'a',f.selected[0]!.userId,'b',1,'[]','completed',now,1,1);
 f.db.query('INSERT INTO personal_operations VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(randomUUID(),child,'call','{}','action','dws',1,'{}','{}','{}','digest',null,null,'caller_exact','target','effect',1,1,null);
 expect(()=>prepareQuarantine(f.db,f.context,f.selected)).toThrow();
 }finally{f.db.close();}});
test('schema36 instance resource notices require an outbox and cannot hide pending delivery',()=>{const f=fixture();try{f.db.transaction(()=>migrateTwins35To36(f.db)).immediate();const nid=randomUUID(),did=randomUUID();f.db.query('INSERT INTO twin_instance_notices VALUES(?,?,?,?,?,?,?,?,?,?)').run(nid,did,randomUUID(),'{}','room','message','sender','resource_changed','trigger','{}');expect(()=>f.facts()).toThrow();f.db.query('INSERT INTO twin_drafts(id,task_id,owner,identity_json,conversation_id,trigger_message_id,status,revision,draft_json) VALUES(?,?,?,?,?,?,?,?,?)').run(did,nid,f.selected[0]!.userId,'{}','room','message','pending',1,'{}');expect(f.facts().effects.pendingEffects).toBeGreaterThan(0);}finally{f.db.close();}});
test('exact four quarantines bound runtime references and one associated legacy active without pretending closure',()=>{const f=fixture();try{
 const fourth=f.add(),ident={ownerAccountId:fourth.userId,organizationId:'org',subjectId:'subject',generation:2};
 f.db.query('UPDATE personal_runtime_claims SET process_ref=?,connection_ref=? WHERE ticket=?').run('process-ref','connection-ref',fourth.ticket);
 f.db.query('UPDATE personal_requests SET runtime_json=?,runtime_run_id=?,source_json=? WHERE request_id=?').run('{"opaque":"runtime"}','run-id',JSON.stringify({provider:'digital_twin',conversationId:'room',messageId:'m',digitalTwin:{identity:ident}}),fourth.requestId);
 f.db.query('INSERT INTO twin_configs VALUES(?,?,?,?,?)').run(fourth.userId,'agent',JSON.stringify(ident),1,1);
 f.db.query("INSERT INTO twin_groups(id,owner,identity_json,organization_id,subject_id,generation,conversation_id,name,enabled,reply_mode,scope_json,revision) VALUES(?,?,?,?,?,?,?, ?,1,'approval','{}',1)").run('legacy-group',fourth.userId,JSON.stringify(ident),'org','subject',2,'room','Room');
 f.db.query('INSERT INTO twin_active_tasks VALUES(?,?,?,?,?)').run(JSON.stringify(ident),'room','m','sender',fourth.requestId);
 const claims=f.db.query('SELECT * FROM personal_runtime_claims').all(),slots=f.db.query('SELECT * FROM personal_runtime_slots').all(),active=f.db.query('SELECT * FROM twin_active_tasks').all();
 let target=f.context.session.targetSchema;try{f.db.transaction(()=>{f.apply();migrateTwins35To36(f.db);migrateTwins36To37WithKnowledge(f.db);migrateTwins37To38(f.db);target=f.facts().database.schema;throw Error('preview_rollback');}).immediate();}catch(e){expect(String(e)).toContain('preview_rollback');}f.context.session.targetSchema=target;
 const p=prepareQuarantine(f.db,f.context,f.selected);expect(p.effects.activeTasks).toBe(1);expect(p.effects.quarantinedActive).toHaveLength(1);const receipt=f.apply(p);
 expect(validateReceipt(receipt,f.facts())).toEqual({ok:true});expect(f.db.query('SELECT * FROM personal_runtime_claims').all()).toEqual(claims);expect(f.db.query('SELECT * FROM personal_runtime_slots').all()).toEqual(slots);expect(f.db.query('SELECT * FROM twin_active_tasks').all()).toEqual(active);
 f.db.transaction(()=>{migrateTwins35To36(f.db);migrateTwins36To37WithKnowledge(f.db);migrateTwins37To38(f.db);}).immediate();expect(validateReceipt(receipt,f.facts())).toEqual({ok:true});expect(f.db.query('SELECT * FROM twin_active_tasks').all()).toEqual(active);expect(f.db.query('SELECT task_id FROM twin_legacy_task_owners WHERE task_id=?').get(fourth.requestId)).toEqual({task_id:fourth.requestId});
 f.db.query('UPDATE personal_runtime_claims SET connection_ref=? WHERE ticket=?').run('changed',fourth.ticket);expect(validateReceipt(receipt,f.facts()).ok).toBe(false);f.db.query('UPDATE personal_runtime_claims SET connection_ref=? WHERE ticket=?').run('connection-ref',fourth.ticket);
 f.db.query("UPDATE twin_active_tasks SET sender_id='changed'").run();expect(validateReceipt(receipt,f.facts()).ok).toBe(false);
 }finally{f.db.close();}});
test('four-entry exception rejects unknown active, stale references and forged active source',()=>{const f=fixture();try{
 const fourth=f.add(),ident={ownerAccountId:fourth.userId,organizationId:'org',subjectId:'subject',generation:1};f.db.query('UPDATE personal_runtime_claims SET process_ref=?,connection_ref=? WHERE ticket=?').run('process-ref','connection-ref',fourth.ticket);f.db.query('UPDATE personal_requests SET runtime_json=?,runtime_run_id=?,source_json=? WHERE request_id=?').run('{}','run-id',JSON.stringify({provider:'digital_twin',conversationId:'room',messageId:'m',digitalTwin:{identity:ident}}),fourth.requestId);f.db.query('INSERT INTO twin_active_tasks VALUES(?,?,?,?,?)').run(JSON.stringify(ident),'room','m','sender',fourth.requestId);
 const p=prepareQuarantine(f.db,f.context,f.selected);f.db.query('UPDATE personal_runtime_claims SET process_ref=? WHERE ticket=?').run('changed',fourth.ticket);expect(()=>f.apply(p)).toThrow();f.db.query('UPDATE personal_runtime_claims SET process_ref=? WHERE ticket=?').run('process-ref',fourth.ticket);
 f.db.query('INSERT INTO twin_active_tasks VALUES(?,?,?,?,?)').run(JSON.stringify({...ident,ownerAccountId:randomUUID()}),'other','x','sender',randomUUID());expect(()=>prepareQuarantine(f.db,f.context,f.selected)).toThrow();f.db.query("DELETE FROM twin_active_tasks WHERE conversation_id='other'").run();f.db.query("UPDATE twin_active_tasks SET message_id='forged'").run();expect(()=>prepareQuarantine(f.db,f.context,f.selected)).toThrow();
 }finally{f.db.close();}});
test('exact four preserves an already revoked request and only revokes remaining requests',()=>{const f=fixture();try{
 const fourth=f.add();f.db.query('UPDATE personal_requests SET revision=4,revoked_at=? WHERE request_id=?').run(now-50,fourth.requestId);
 const before=f.db.query('SELECT * FROM personal_requests WHERE request_id=?').get(fourth.requestId),plan=prepareQuarantine(f.db,f.context,f.selected),receipt=f.apply(plan);
 expect(f.db.query('SELECT * FROM personal_requests WHERE request_id=?').get(fourth.requestId)).toEqual(before);
 expect(f.db.query('SELECT count(*) AS n FROM personal_requests WHERE revoked_at=? AND revision=2').get(now)).toEqual({n:3});expect(validateReceipt(receipt,f.facts())).toEqual({ok:true});
 f.db.query('UPDATE personal_requests SET revoked_at=? WHERE request_id=?').run(now-51,fourth.requestId);expect(validateReceipt(receipt,f.facts()).ok).toBe(false);
 }finally{f.db.close();}});
test('legacy exact three still rejects a previously revoked member',()=>{const f=fixture();try{f.db.query('UPDATE personal_requests SET revoked_at=? WHERE request_id=?').run(now-1,f.selected[0]!.requestId);expect(()=>prepareQuarantine(f.db,f.context,f.selected)).toThrow();}finally{f.db.close();}});
