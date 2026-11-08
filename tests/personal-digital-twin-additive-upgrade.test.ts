import {expect,test} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {SCHEMA_V35} from '../src/accounts/personal-tools/control-store.ts';
import {migrateTwins35To36,migrateTwins36To37} from '../src/accounts/personal-tools/digital-twin/multi-migration.ts';
import {QUARANTINE_DDL} from '../src/accounts/personal-tools/digital-twin/runtime-quarantine-producer.ts';
import * as gates from '../src/accounts/personal-tools/digital-twin/offline-upgrade-gate.ts';
const safe=():gates.OfflineEvidence=>({supported:true,servicesDisabledAndStopped:true,otherDatabaseHolders:[],oldWorkers:[]});
type Run=(db:Database,dir:string,evidence:typeof safe,afterMigration?:(db:Database)=>void)=>void;
const run=()=>{const value=(gates as unknown as Record<string,unknown>).runOfflineAdditiveGateForTest;expect(typeof value).toBe('function');return value as Run;};
const provider="INSERT INTO personal_accounts(user_id,provider) VALUES('owner','dws'); INSERT INTO personal_provider_fences VALUES('owner','dws',1); INSERT INTO personal_provider_claims(ticket,owner_nonce,user_id,provider,generation,purpose,phase,fence,created_at,claim_kind) VALUES('p','o','owner','dws',1,'operation','reserved',1,1,'ordinary');";
function fixture(version=36){
 const dir=mkdtempSync(join(tmpdir(),'twin-additive-')),db=new Database(join(dir,'db.sqlite'));
 db.exec(SCHEMA_V35);if(version>=36)db.transaction(()=>migrateTwins35To36(db)).immediate();if(version>=37)db.transaction(()=>migrateTwins36To37(db)).immediate();
 for(let i=0;i<2;i++){
  db.query(`INSERT INTO personal_requests(request_id,user_id,source_key,idempotency_key,admission_json,source_json,agent_json,input,input_digest,policy_json,catalog_revision,created_at,revoked_at) VALUES(?,?,?,?,?,?,?,?,?,?,1,1,?)`).run(`r${i}`,'owner',`s${i}`,`i${i}`,'{}','{}','{}','original','digest','{}',i===0?12:null);
  db.query('INSERT INTO personal_runtime_slots VALUES(?,?,?,?,?)').run(`r${i}`,'owner',1,2,'cleanup_pending');
  db.query('INSERT INTO personal_runtime_claims VALUES(?,?,?,?,?,?,?,?,?,?)').run(`t${i}`,'old-owner',`r${i}`,'owner',1,'cleanup_pending',null,null,1,null);
 }
 return{dir,db,close(){db.close();rmSync(dir,{recursive:true,force:true});}};
}
// Catch an accidentally strict default or an upgrade which revokes, closes or rewrites retained authority.
test('explicit additive upgrade preserves mixed revoked and live cleanup fences through 36 and 37',()=>{
 for(const version of [36,37]){const f=fixture(version);try{
  f.db.exec("INSERT INTO twin_instances VALUES('tw','owner','Twin','agent','{}',1,1,'[]',NULL); INSERT INTO twin_groups(id,owner,identity_json,organization_id,subject_id,generation,conversation_id,name,enabled,reply_mode,scope_json,revision,twin_id) VALUES('g','owner','{}','org','subject',1,'room','Group',1,'approval','{}',1,'tw')");
  f.db.exec("INSERT INTO twin_instance_triggers(twin_id,group_id,identity_json,conversation_id,message_id,message_json,expires_at,config_revision,group_revision,agent_id,agent_revision,scope_fingerprint,claim_token,claim_until) VALUES('tw','g','{}','room','m','{}',999,1,1,'agent',1,'fp',NULL,NULL)");
  f.db.exec('CREATE TABLE legacy_audit(receipt BLOB, approval TEXT); INSERT INTO legacy_audit VALUES(x\'0001ff\',\'old immutable receipt\')');
  const claims=f.db.query('SELECT * FROM personal_runtime_claims').all(),slots=f.db.query('SELECT * FROM personal_runtime_slots').all(),requests=f.db.query('SELECT * FROM personal_requests').all();
  run()(f.db,f.dir,safe);
  expect(f.db.query('PRAGMA user_version').get()).toEqual({user_version:38});
  expect(f.db.query('SELECT monitor_enabled,monitor_action FROM twin_groups').get()).toEqual({monitor_enabled:0,monitor_action:'prompt'});
  expect(f.db.query('SELECT trigger_reason,evaluation_id,monitor_action FROM twin_instance_triggers').get()).toEqual({trigger_reason:'platform_mention',evaluation_id:null,monitor_action:'prompt'});
  expect(f.db.query('SELECT * FROM twin_monitor_evaluations').all()).toEqual([]);expect(f.db.query('SELECT * FROM twin_instance_instructions').all()).toEqual([]);
  expect(f.db.query('SELECT * FROM personal_runtime_claims').all()).toEqual(claims);expect(f.db.query('SELECT * FROM personal_runtime_slots').all()).toEqual(slots);expect(f.db.query('SELECT * FROM personal_requests').all()).toEqual(requests);
  expect(f.db.query('SELECT hex(receipt) AS receipt,approval FROM legacy_audit').get()).toEqual({receipt:'0001FF',approval:'old immutable receipt'});
  const before=Buffer.from(f.db.serialize());run()(f.db,f.dir,safe);expect(f.db.serialize()).toEqual(before);
 }finally{f.close();}}
});
// Catch a broad relaxation of the existing default occupied gate.
test('strict default continues rejecting retained runtime claims without writes',()=>{const f=fixture();try{const before=Buffer.from(f.db.serialize());expect(()=>gates.runOfflineGateForTest(f.db,f.dir,safe,()=>{})).toThrow('twin_upgrade_durable_work_outstanding');expect(f.db.serialize()).toEqual(before);}finally{f.close();}});
// Each corrupted closure must fail before its schema or authority is touched.
for(const [name,sql] of [
 ['source35','PRAGMA user_version=35'],
 ['unknown runtime projection','ALTER TABLE personal_runtime_claims ADD COLUMN unknown_authority TEXT'],
 ['reserved',"UPDATE personal_runtime_slots SET phase='reserved' WHERE request_id='r0'; UPDATE personal_runtime_claims SET phase='reserved' WHERE request_id='r0'"],
 ['bound',"UPDATE personal_runtime_slots SET phase='bound' WHERE request_id='r0'; UPDATE personal_runtime_claims SET phase='bound',process_ref='p',connection_ref='c' WHERE request_id='r0'"],
 ['foreign owner',"UPDATE personal_runtime_slots SET user_id='foreign' WHERE request_id='r0'"],
 ['generation mismatch',"UPDATE personal_runtime_slots SET generation=2 WHERE request_id='r0'"],
 ['orphan claim',"DELETE FROM personal_runtime_slots WHERE request_id='r0'"],
 ['orphan slot',"DELETE FROM personal_runtime_claims WHERE request_id='r0'"],
 ['missing request',"DELETE FROM personal_requests WHERE request_id='r0'"],
 ['active twin',"INSERT INTO twin_instance_active VALUES('twin','{}','room','m','r0')"],
 ['active legacy twin',"INSERT INTO twin_active_tasks VALUES('{}','room','m','sender','r0')"],
 ['live provider',provider],
 ['live intent',provider+"UPDATE personal_provider_claims SET phase='released',released_at=2; INSERT INTO personal_process_intents(nonce,ticket,snapshot_json,phase,armed_at) VALUES('n','p','{}','armed',1)"],
] as const)test(`additive mode rejects ${name} atomically`,()=>{const f=fixture();try{f.db.exec(sql);const before=Buffer.from(f.db.serialize());expect(()=>run()(f.db,f.dir,safe)).toThrow();expect(f.db.serialize()).toEqual(before);}finally{f.close();}});
test('additive mode rolls back row mutations from a hostile trigger',()=>{const f=fixture();try{
 f.db.exec("CREATE TABLE audit_trigger_source(x); CREATE TRIGGER hostile AFTER INSERT ON audit_trigger_source BEGIN UPDATE personal_requests SET input='rewritten'; END");
 const before=Buffer.from(f.db.serialize());expect(()=>run()(f.db,f.dir,safe,db=>db.exec('INSERT INTO audit_trigger_source VALUES(1)'))).toThrow();expect(f.db.serialize()).toEqual(before);
}finally{f.close();}});
test('additive mode rejects schema mutation and lost OS evidence atomically',()=>{const f=fixture();try{
 const before=readFileSync(join(f.dir,'db.sqlite'));expect(()=>run()(f.db,f.dir,safe,db=>db.exec('CREATE TABLE unexpected(x)'))).toThrow();expect(readFileSync(join(f.dir,'db.sqlite'))).toEqual(before);expect(f.db.query("SELECT name FROM sqlite_master WHERE name='unexpected'").get()).toBeNull();
 let calls=0;expect(()=>run()(f.db,f.dir,()=>++calls>=3?{...safe(),oldWorkers:[9]}:safe())).toThrow();expect(readFileSync(join(f.dir,'db.sqlite'))).toEqual(before);
}finally{f.close();}});

// Catch a partial closure snapshot which omits approvals, old audit receipts or integer/blob precision.
test('additive upgrade preserves approvals, immutable quarantine ledger and typed row multisets',()=>{const f=fixture();try{
 f.db.exec(provider+"UPDATE personal_provider_claims SET phase='released',released_at=2; INSERT INTO personal_request_accounts VALUES('r0','owner','dws',NULL,NULL); INSERT INTO personal_request_actions VALUES('r0','action','dws','{}'); INSERT INTO personal_operations(operation_id,request_id,call_id,admission_json,action_id,provider,catalog_revision,descriptor_json,runtime_json,arguments_json,digest,approval_class,target_summary,effect_summary,created_at) VALUES('op','r0','call','{}','action','dws',1,'{}','{}','{}','digest','caller_exact','target','effect',1); INSERT INTO personal_approvals(approval_id,request_id,operation_id,operation_revision,operation_json,created_at,expires_at) VALUES('approval','r0','op',1,' { \"exact\": true } ',1,99)");
 f.db.exec(QUARANTINE_DDL);f.db.exec("INSERT INTO personal_runtime_quarantine_metadata VALUES(1,'old-uuid'); INSERT INTO personal_runtime_quarantine_ledger VALUES('old-nonce','old-digest',' { \"authority\": \"revoked\" } '); CREATE TABLE exact_values(i INTEGER,b BLOB,t TEXT); INSERT INTO exact_values VALUES(9223372036854775807,x'00ff','opaque'); INSERT INTO exact_values VALUES(9223372036854775807,x'00ff','opaque')");
 const approval=f.db.query('SELECT * FROM personal_approvals').all(),receipt=f.db.query('SELECT * FROM personal_runtime_quarantine_ledger').all(),triggers=f.db.query("SELECT name,sql FROM sqlite_master WHERE type='trigger' ORDER BY name").all();
 run()(f.db,f.dir,safe);expect(f.db.query('SELECT * FROM personal_approvals').all()).toEqual(approval);expect(f.db.query('SELECT * FROM personal_runtime_quarantine_ledger').all()).toEqual(receipt);expect(f.db.query("SELECT name,sql FROM sqlite_master WHERE type='trigger' ORDER BY name").all()).toEqual(triggers);
 expect(f.db.query('SELECT CAST(i AS TEXT) AS i,hex(b) AS b,t FROM exact_values').all()).toEqual([{i:'9223372036854775807',b:'00FF',t:'opaque'},{i:'9223372036854775807',b:'00FF',t:'opaque'}]);
}finally{f.close();}});
for(const sql of ["UPDATE personal_requests SET input='changed'",'PRAGMA user_version=36','DROP TRIGGER personal_runtime_claim_immutable'])test(`additive upgrade rolls back injected mutation: ${sql}`,()=>{const f=fixture();try{
 const before=readFileSync(join(f.dir,'db.sqlite'));expect(()=>run()(f.db,f.dir,safe,db=>db.exec(sql))).toThrow();expect(readFileSync(join(f.dir,'db.sqlite'))).toEqual(before);
}finally{f.close();}});
test('preservation detects a one-unit change above the JavaScript safe integer range',()=>{const f=fixture();try{
 f.db.exec('CREATE TABLE exact_integer(i INTEGER); INSERT INTO exact_integer VALUES(9223372036854775807)');
 const before=readFileSync(join(f.dir,'db.sqlite'));expect(()=>run()(f.db,f.dir,safe,db=>db.exec('UPDATE exact_integer SET i=9223372036854775806'))).toThrow();expect(readFileSync(join(f.dir,'db.sqlite'))).toEqual(before);
}finally{f.close();}});
// Catch a leaked cursor after the preview exceeds older Bun's 20-query cache.
test('checked schema38 no-op finalizes every statement before returning',()=>{const f=fixture();try{
 run()(f.db,f.dir,safe);
 const prepare=f.db.prepare.bind(f.db),live=new Set<object>();let prepared=0;
 f.db.prepare=((...args:Parameters<Database['prepare']>)=>{
  const statement=prepare(...args),finalize=statement.finalize.bind(statement);prepared++;live.add(statement);
  statement.finalize=()=>{live.delete(statement);finalize();};return statement;
 }) as Database['prepare'];
 try{run()(f.db,f.dir,safe);expect(prepared).toBeGreaterThan(20);expect(live.size).toBe(0);}finally{f.db.prepare=prepare;}
}finally{f.close();}});
const legacyPluginOrphans="INSERT INTO plugin_references VALUES('run','retained','missing','1','digest'); INSERT INTO plugin_dependency_bindings VALUES('binding','missing','1','digest','{}'); INSERT INTO plugin_dependency_selections VALUES('missing','1','digest','binding',1)";
test('additive upgrade preserves only known existing plugin-version foreign key gaps',()=>{const f=fixture();try{
 f.db.exec(legacyPluginOrphans);const before=f.db.query('PRAGMA foreign_key_check').all();expect(before).toHaveLength(3);
 run()(f.db,f.dir,safe);expect(f.db.query('PRAGMA foreign_key_check').all()).toEqual(before);expect(f.db.query('SELECT * FROM plugin_references').get()).toEqual({owner_kind:'run',owner_id:'retained',plugin_id:'missing',version:'1',digest:'digest'});
}finally{f.close();}});
for(const [name,sql] of [
 ['new plugin-version gap',"INSERT INTO plugin_references VALUES('run','new','missing','1','digest')"],
 ['changed existing gap rowid','UPDATE plugin_references SET rowid=rowid+100'],
] as const)test(`additive upgrade rejects ${name} atomically`,()=>{const f=fixture();try{
 f.db.exec(legacyPluginOrphans);const before=readFileSync(join(f.dir,'db.sqlite'));expect(()=>run()(f.db,f.dir,safe,db=>db.exec(sql))).toThrow();expect(readFileSync(join(f.dir,'db.sqlite'))).toEqual(before);
}finally{f.close();}});
test('preexisting foreign key gaps outside the three plugin-version edges still reject',()=>{const f=fixture();try{
 f.db.exec("INSERT INTO plugin_dependency_selections VALUES('missing','1','digest','missing-binding',1)");const before=readFileSync(join(f.dir,'db.sqlite'));expect(()=>run()(f.db,f.dir,safe)).toThrow();expect(readFileSync(join(f.dir,'db.sqlite'))).toEqual(before);
}finally{f.close();}});
