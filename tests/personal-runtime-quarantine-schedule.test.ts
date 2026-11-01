import {test,expect,setDefaultTimeout} from 'bun:test';
import {Database} from 'bun:sqlite';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,realpathSync,rmSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {SCHEMA_V26,SCHEMA_V35,personalTwinQuarantineMigration} from '../src/accounts/personal-tools/control-store.ts';
import {withOfflineTwinMaintenanceForTest} from '../src/accounts/personal-tools/digital-twin/offline-upgrade-gate.ts';
import {executeQuarantineMaintenance,QuarantinePostFenceFailure,type OfflineQuarantineMaintenance} from '../src/accounts/personal-tools/digital-twin/runtime-quarantine-cli.ts';
import {quarantineDigest} from '../src/accounts/personal-tools/digital-twin/runtime-quarantine-validation.ts';
import {ScheduleConversationDelivery,scheduleStreamFence,type ScheduleConversationPorts} from '../src/accounts/personal-tools/schedule-conversation.ts';
import {PersonalScheduleStore} from '../src/accounts/personal-tools/schedule-store.ts';
import type {IntakeView} from '../src/accounts/personal-tools/channel-ledger.ts';
import {applyQuarantineInTransaction,readQuarantineFacts,type TrustedReadContext} from '../src/accounts/personal-tools/digital-twin/runtime-quarantine-producer.ts';
import type {ExactClaimKey} from '../src/accounts/personal-tools/digital-twin/runtime-quarantine-producer.ts';
setDefaultTimeout(60_000);
const RETIRED='fallback:quarantine_delivery_unconfirmed';
function fixture(version:26|35=26){
 const root=realpathSync(mkdtempSync(join(tmpdir(),'quarantine-schedules-'))),file=join(root,'control.sqlite'),db=new Database(file),keys:ExactClaimKey[]=[],user=randomUUID();db.exec(version===26?SCHEMA_V26:SCHEMA_V35);
 for(let i=0;i<30;i++){
  const k={ticket:randomUUID(),ownerNonce:randomUUID(),requestId:randomUUID(),userId:user,generation:1},bound=version===26&&i===29,refs=i>=16;keys.push(k);
  db.query(`INSERT INTO personal_requests(request_id,user_id,source_key,idempotency_key,admission_json,source_json,agent_json,input,input_digest,policy_json,catalog_revision,created_at,runtime_json,runtime_run_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(k.requestId,user,k.requestId,k.requestId,'{}','{}',JSON.stringify({ownerAccountId:user,agentId:'agent',revision:1}),'private input','digest','{}',1,1,refs?'{}':null,refs?'run-'+i:null);
  db.query('INSERT INTO personal_runtime_slots VALUES(?,?,?,?,?)').run(k.requestId,user,1,3,bound?'bound':'cleanup_pending');db.query('INSERT INTO personal_runtime_claims VALUES(?,?,?,?,?,?,?,?,?,?)').run(k.ticket,k.ownerNonce,k.requestId,user,1,bound?'bound':'cleanup_pending',refs?'p-'+i:null,refs?'c-'+i:null,1,null);
 }
 const deliveries:Array<{scheduleId:string;requestId:string;scheduledFor:number}>=[],skips:string[]=[];
 for(let i=0;i<6;i++){
  const scheduleId=randomUUID(),creator=randomUUID(),scheduledFor=1000+i,requestId=i<3?keys[i===2?29:i]!.requestId:null;
  const destination={kind:'conversation',provider:'dingtalk',installationId:'installation',connectionId:'connection',connectionScope:'dingtalk:client:corp',hostAccountId:'host',conversationId:'direct-chat',conversationKind:'direct',recipient:{clientId:'client',corpId:'corp',subjectKind:'staff',subjectId:'person',displayName:'Owner'},agentId:'agent',ownerAccountId:user,consent:{at:1,requestId:creator}};
  const {consent,...source}=destination;const executionSource=i===0||i>=3?null:JSON.stringify(source);
  db.query(`INSERT INTO personal_schedules(schedule_id,user_id,owner_account_id,agent_id,message,schedule_json,timezone,destination_json,enabled,revision,next_run_at,last_fired_at,created_from_request_id,created_at,updated_at,deleted_at,execution_source_json) VALUES(?,?,?,?,?,?,?,?,1,1,NULL,?,?,?,?,NULL,?)`).run(scheduleId,user,user,'agent','private schedule message','{"kind":"interval","everySeconds":900}','UTC',JSON.stringify(destination),scheduledFor,creator,1,1,executionSource);
  db.query(`INSERT INTO personal_schedule_runs(schedule_id,scheduled_for,outcome,request_id,reason,created_at,destination_json,delivery_outcome,send_key,delivery_traced,execution_source_json) VALUES(?,?,?,?,?,1,?,'pending',NULL,0,?)`).run(scheduleId,scheduledFor,i<3?'created':'skipped',requestId,i<3?null:'agent_unavailable',JSON.stringify(destination),executionSource);
  if(requestId){const requestSource={provider:'routine',connectionScope:destination.connectionScope,conversationId:destination.conversationId,messageId:`schedule:${scheduleId}:${scheduledFor}`,schedule:{scheduleId,scheduledFor,userId:user},installation:{installationId:destination.installationId,hostAccountId:destination.hostAccountId,conversationKind:'direct'},correlationId:'fixture-correlation',ingressContext:{}};db.query('UPDATE personal_requests SET source_json=? WHERE request_id=?').run(JSON.stringify(requestSource),requestId);deliveries.push({scheduleId,requestId,scheduledFor});}else skips.push(scheduleId);
 }
 const originalRuns=db.query('SELECT * FROM personal_schedule_runs ORDER BY schedule_id,scheduled_for').all(),claims=db.query('SELECT * FROM personal_runtime_claims ORDER BY ticket').all(),slots=db.query('SELECT * FROM personal_runtime_slots ORDER BY request_id').all();db.close();
 const run=<T>(fn:(s:OfflineQuarantineMaintenance)=>T)=>withOfflineTwinMaintenanceForTest(file,()=>({supported:true,servicesDisabledAndStopped:true,otherDatabaseHolders:[],oldWorkers:[]}),()=>({bootId:'boot',bootTimeMs:1}),fn,personalTwinQuarantineMigration);
 const manifestPath=join(root,'manifest.json'),prepare=()=>{const p=run(s=>executeQuarantineMaintenance(s,{action:'prepare',selected:keys,manifestPath}));if(p.action!=='prepared')throw Error('prepare expected');return p;};
 const apply=(digest:string)=>run(s=>executeQuarantineMaintenance(s,{action:'apply',manifestPath,confirmedDigest:digest}));
 return{root,file,keys,user,deliveries,skips,originalRuns,claims,slots,manifestPath,run,prepare,apply,close:()=>rmSync(root,{recursive:true,force:true})};
}
test('schema26 manifest binds30 exact revocations,3 unknown delivery retirements and3 unchanged no-admission skips',()=>{
 const f=fixture();try{const bytes=readFileSync(f.file),p=f.prepare();expect(readFileSync(f.file)).toEqual(bytes);const plan=JSON.parse(readFileSync(f.manifestPath,'utf8'));expect(plan.effects.pendingEffects).toBe(3);expect(plan.effects.scheduleDeliveries).toHaveLength(3);expect(plan.effects.scheduleNoAdmissions).toHaveLength(3);
 const result=f.apply(p.digest);expect(result.action).toBe('migrated');if(result.action!=='migrated')throw Error('migration expected');
 for(const path of [f.file,result.backup.path]){const db=new Database(path,{readonly:true});try{expect(db.query('SELECT * FROM personal_schedule_runs ORDER BY schedule_id,scheduled_for').all()).toEqual(f.originalRuns.map((row:any)=>({...row,delivery_outcome:row.outcome==='created'?RETIRED:'pending'})));expect(db.query('SELECT * FROM personal_runtime_claims ORDER BY ticket').all()).toEqual(f.claims);expect(db.query('SELECT * FROM personal_runtime_slots ORDER BY request_id').all()).toEqual(f.slots);expect(db.query('SELECT count(*) n FROM personal_requests WHERE revoked_at IS NOT NULL').get()).toEqual({n:30});}finally{db.close();}}
 expect(f.run(s=>executeQuarantineMaintenance(s,{action:'resume',nonce:result.receiptNonce})).action).toBe('migrated');
 }finally{f.close();}
});
test('actual schedule check and durable beginSend refuse retired queues without reaching sender',()=>{
 const f=fixture();try{const p=f.prepare();f.apply(p.digest);const db=new Database(f.file);try{const store=new PersonalScheduleStore(db);let sends=0,otherPorts=0;const origin=f.deliveries[0]!,intake={scheduleOrigin:{...origin,userId:f.user},requestId:origin.requestId,scopeKey:null,userId:f.user} as unknown as IntakeView;
 const delivery=new ScheduleConversationDelivery({store,ledger:{getIntake:()=>intake,requestUsedKnowledge:()=>false} as unknown as ScheduleConversationPorts['ledger'],installation:()=>{otherPorts++;return null;},connection:()=>{otherPorts++;return null;},resolveSender:()=>{otherPorts++;return null;}});
 expect(delivery.check(intake)).toBe(false);expect(scheduleStreamFence(delivery).before({intakeId:'old-queue'},'send-key')).toBe(false);if(delivery.check(intake))sends++;expect(sends).toBe(0);expect(otherPorts).toBe(0);expect(store.beginSend(origin.scheduleId,origin.scheduledFor,'new-send')).toBe(false);expect(store.listPending(50)).toHaveLength(0);
 }finally{db.close();}}finally{f.close();}
});

test('only exact no-admission skips qualify; ambiguous skips and truly pending work remain blocking',()=>{
 for(const field of ['reason','request_id','send_key','execution_source_json','outcome']){const f=fixture();try{const db=new Database(f.file);const row=db.query<any,[]>('SELECT * FROM personal_schedule_runs WHERE outcome=\'skipped\' LIMIT 1').get();const value=field==='reason'?'admission_failed':field==='request_id'?f.keys[0]!.requestId:field==='send_key'?'unknown-send':field==='execution_source_json'?'{}':'pending';db.query(`UPDATE personal_schedule_runs SET ${field}=? WHERE schedule_id=?`).run(value,row.schedule_id);db.close();const bytes=readFileSync(f.file);expect(()=>f.prepare()).toThrow();expect(readFileSync(f.file)).toEqual(bytes);}finally{f.close();}}
});
test('delivery retirement rejects unselected requests, wrong owners, altered source and routing before any writes',()=>{
 const mutations=[
  "UPDATE personal_schedule_runs SET send_key='uncertain-send' WHERE outcome='created'",
  "UPDATE personal_schedule_runs SET request_id='aaaaaaaa-1111-4111-8111-111111111111' WHERE outcome='created'",
  "UPDATE personal_schedules SET user_id='aaaaaaaa-1111-4111-8111-111111111111'",
  "UPDATE personal_schedule_runs SET destination_json='{\"kind\":\"task_page\"}' WHERE outcome='created'",
  "UPDATE personal_requests SET source_json=json_set(source_json,'$.messageId','wrong-occurrence') WHERE json_extract(source_json,'$.provider')='routine'",
  "UPDATE personal_requests SET source_json=json_set(source_json,'$.installation.installationId','other-installation') WHERE json_extract(source_json,'$.provider')='routine'",
  "UPDATE personal_requests SET agent_json=json_set(agent_json,'$.ownerAccountId','other-owner') WHERE json_extract(source_json,'$.provider')='routine'",
  "UPDATE personal_schedule_runs SET execution_source_json=json_set(execution_source_json,'$.recipient.subjectId','someone-else') WHERE execution_source_json IS NOT NULL",
 ];
 for(const mutation of mutations){const f=fixture();try{const db=new Database(f.file);db.exec(mutation);db.close();const before=readFileSync(f.file);expect(()=>f.prepare()).toThrow();expect(readFileSync(f.file)).toEqual(before);}finally{f.close();}}
});
test('operator manifest cannot omit/add delivery rows or skipped no-ops, change raw hashes, or suppress pending effects',()=>{
 for(const mutation of [(p:any)=>p.effects.scheduleDeliveries.pop(),(p:any)=>p.effects.scheduleDeliveries.push(p.effects.scheduleDeliveries[0]),(p:any)=>p.effects.scheduleNoAdmissions.pop(),(p:any)=>p.effects.scheduleNoAdmissions.push(p.effects.scheduleNoAdmissions[0]),(p:any)=>p.effects.scheduleDeliveries[0].rowHash='0'.repeat(64),(p:any)=>p.effects.scheduleDeliveries[0].run.reason='altered',(p:any)=>p.effects.pendingEffects=0]){
 const f=fixture();try{f.prepare();const plan=JSON.parse(readFileSync(f.manifestPath,'utf8'));mutation(plan);writeFileSync(f.manifestPath,JSON.stringify(plan));const before=readFileSync(f.file);expect(()=>f.apply(quarantineDigest(plan))).toThrow();expect(readFileSync(f.file)).toEqual(before);}finally{f.close();}}
});
test('source or recipient changes after confirmation cannot reuse the former manifest',()=>{
 for(const mutation of ["UPDATE personal_schedule_runs SET destination_json=json_set(destination_json,'$.recipient.subjectId','changed') WHERE outcome='created'","UPDATE personal_schedules SET revision=revision+1","UPDATE personal_schedule_runs SET reason='changed' WHERE outcome='created'"]){const f=fixture();try{const p=f.prepare(),db=new Database(f.file);db.exec(mutation);db.close();const before=readFileSync(f.file);expect(()=>f.apply(p.digest)).toThrow();expect(readFileSync(f.file)).toEqual(before);}finally{f.close();}}
});
test('migration failure and resume preserve unknown retired deliveries and post-fence backup without restoring authority',()=>{
 const f=fixture();try{const p=f.prepare();let failure:any;try{f.run(s=>executeQuarantineMaintenance({...s,migrateVerified:()=>{throw Error('migration failure');}},{action:'apply',manifestPath:f.manifestPath,confirmedDigest:p.digest}));}catch(error){failure=error;}
 expect(failure).toBeInstanceOf(QuarantinePostFenceFailure);expect(failure.backup.path).toBeString();
 for(const file of [f.file,failure.backup.path]){const db=new Database(file,{readonly:true});try{expect(db.query("SELECT count(*) n FROM personal_schedule_runs WHERE delivery_outcome=?").get(RETIRED)).toEqual({n:3});expect(db.query('PRAGMA user_version').get()).toEqual({user_version:26});expect(db.query('SELECT count(*) n FROM personal_requests WHERE revoked_at IS NOT NULL').get()).toEqual({n:30});}finally{db.close();}}
 expect(f.run(s=>executeQuarantineMaintenance(s,{action:'resume',nonce:failure.receiptNonce})).action).toBe('migrated');
 const db=new Database(f.file);try{const store=new PersonalScheduleStore(db),d=f.deliveries[0]!;expect(store.recordDelivery(d.scheduleId,d.scheduledFor,'delivered')).toBe(false);expect(store.beginSend(d.scheduleId,d.scheduledFor,'restored')).toBe(false);}finally{db.close();}
 }finally{f.close();}
});
test('post-fence raw-row drift invalidates receipt instead of normalizing any column beyond approved outcome',()=>{
 for(const mutation of ["UPDATE personal_schedule_runs SET reason='changed' WHERE outcome='created'","UPDATE personal_schedule_runs SET delivery_traced=1 WHERE outcome='created'","UPDATE personal_schedule_runs SET delivery_outcome='pending' WHERE outcome='created'","UPDATE personal_schedule_runs SET destination_json=json_set(destination_json,'$.recipient.subjectId','changed') WHERE outcome='created'"]){
 const f=fixture();try{const p=f.prepare();let failure:any;try{f.run(s=>executeQuarantineMaintenance({...s,migrateVerified:()=>{throw Error('hold');}},{action:'apply',manifestPath:f.manifestPath,confirmedDigest:p.digest}));}catch(error){failure=error;}
 const db=new Database(f.file);db.exec(mutation);db.close();const before=readFileSync(f.file);expect(()=>f.run(s=>executeQuarantineMaintenance(s,{action:'resume',nonce:failure.receiptNonce}))).toThrow();expect(readFileSync(f.file)).toEqual(before);
 }finally{f.close();}}
});

test('unassociated retirement markers cannot impersonate an audited terminal delivery',()=>{
 const f=fixture();try{const db=new Database(f.file);db.query("UPDATE personal_schedule_runs SET delivery_outcome=?,request_id=? WHERE schedule_id=?").run(RETIRED,randomUUID(),f.deliveries[0]!.scheduleId);db.close();expect(()=>f.prepare()).toThrow();}finally{f.close();}
});

test('a skipped no-admission row cannot hide an orphan admission from an earlier crash',()=>{
 const f=fixture();try{const db=new Database(f.file),row=db.query<any,[]>('SELECT * FROM personal_schedule_runs WHERE outcome=\'skipped\' LIMIT 1').get(),id=randomUUID();
 db.query(`INSERT INTO personal_requests(request_id,user_id,source_key,idempotency_key,admission_json,source_json,agent_json,input,input_digest,policy_json,catalog_revision,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,1,1)`).run(id,f.user,id,id,'{}',JSON.stringify({provider:'routine',schedule:{scheduleId:row.schedule_id,scheduledFor:row.scheduled_for,userId:f.user}}),'{}','orphan admission','digest','{}');db.close();expect(()=>f.prepare()).toThrow('runtime_quarantine_schedule_skip_has_admission');
 }finally{f.close();}
});
test('raw-row CAS failure rolls back all thirty revocations and every prior retirement even if caller catches it',()=>{
 const f=fixture();try{const p=f.prepare(),manifest=JSON.parse(readFileSync(f.manifestPath,'utf8')),db=new Database(f.file);
 try{
  const context:TrustedReadContext={file:manifest.database,session:{bootId:manifest.bootId,operatorUid:manifest.operatorUid,migrationDigest:manifest.migrationDigest,targetSchema:manifest.targetSchema,observedAt:manifest.createdAt},now:manifest.createdAt};
  const facts=readQuarantineFacts(db,context),beforeRequests=db.query('SELECT * FROM personal_requests ORDER BY request_id').all(),beforeSchema=db.query('SELECT name,sql FROM sqlite_master ORDER BY type,name').all(),originalQuery=db.query.bind(db),driftSchedule=manifest.effects.scheduleDeliveries.at(-1).run.schedule_id;let changed=false;
  // Inject drift after the fresh facts check, inside the same transaction. A
  // real external writer cannot cross SQLite IMMEDIATE; this checks the CAS
  // and savepoint boundary even against a hidden side effect.
  (db as unknown as {query:(sql:string,...args:unknown[])=>unknown}).query=(sql,...args)=>{
   const statement=Reflect.apply(originalQuery,db,[sql,...args]);if(!sql.startsWith('UPDATE personal_requests SET revoked_at'))return statement;
   return new Proxy(statement,{get(target,field){if(field==='run')return(...bindings:unknown[])=>{const result=Reflect.apply(target.run,target,bindings);if(!changed){changed=true;originalQuery('UPDATE personal_schedule_runs SET reason=? WHERE schedule_id=?').run('CAS drift',driftSchedule);}return result;};const value=Reflect.get(target,field);return typeof value==='function'?value.bind(target):value;}});
  };
  db.transaction(()=>{expect(()=>applyQuarantineInTransaction(db,manifest,facts,p.digest,context.now)).toThrow('runtime_quarantine_schedule_delivery_cas');}).immediate();
  expect(changed).toBe(true);expect(db.query('SELECT * FROM personal_requests ORDER BY request_id').all()).toEqual(beforeRequests);expect(db.query('SELECT name,sql FROM sqlite_master ORDER BY type,name').all()).toEqual(beforeSchema);expect(db.query('SELECT count(*) n FROM personal_requests WHERE revoked_at IS NOT NULL').get()).toEqual({n:0});expect(db.query('SELECT * FROM personal_schedule_runs ORDER BY schedule_id,scheduled_for').all()).toEqual(f.originalRuns);expect(db.query("SELECT name FROM sqlite_master WHERE name='personal_runtime_quarantine_ledger'").get()).toBeNull();
 }finally{db.close();}
 }finally{f.close();}
});
test('backup failure keeps all unknown retirements durable and fresh resume backs up before migration',()=>{
 const f=fixture();try{const p=f.prepare();let failure:any;try{f.run(s=>executeQuarantineMaintenance({...s,backupAfterFence:()=>{throw Error('backup unavailable');}},{action:'apply',manifestPath:f.manifestPath,confirmedDigest:p.digest}));}catch(error){failure=error;}
 expect(failure).toBeInstanceOf(QuarantinePostFenceFailure);expect(failure.backup).toBeNull();const db=new Database(f.file,{readonly:true});try{expect(db.query('SELECT count(*) n FROM personal_schedule_runs WHERE delivery_outcome=?').get(RETIRED)).toEqual({n:3});expect(db.query('PRAGMA user_version').get()).toEqual({user_version:26});}finally{db.close();}
 const result=f.run(s=>executeQuarantineMaintenance(s,{action:'resume',nonce:failure.receiptNonce}));expect(result.action).toBe('migrated');if(result.action==='migrated'){const backup=new Database(result.backup.path,{readonly:true});try{expect(backup.query('SELECT count(*) n FROM personal_schedule_runs WHERE delivery_outcome=?').get(RETIRED)).toEqual({n:3});expect(backup.query('PRAGMA user_version').get()).toEqual({user_version:26});}finally{backup.close();}}
 }finally{f.close();}
});

test('new schedule retirement authority is limited to the audited schema26 source, while schema35 keeps its existing pending gate',()=>{const f=fixture(35);try{expect(()=>f.prepare()).toThrow();}finally{f.close();}});
