import {test,expect,setDefaultTimeout} from 'bun:test';
import {Database} from 'bun:sqlite';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,realpathSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import * as control from '../src/accounts/personal-tools/control-store.ts';
import {withOfflineTwinMaintenanceForTest} from '../src/accounts/personal-tools/digital-twin/offline-upgrade-gate.ts';
import {executeQuarantineMaintenance,QuarantinePostFenceFailure,type OfflineQuarantineMaintenance} from '../src/accounts/personal-tools/digital-twin/runtime-quarantine-cli.ts';
import {quarantineDigest} from '../src/accounts/personal-tools/digital-twin/runtime-quarantine-validation.ts';
import type {ExactClaimKey} from '../src/accounts/personal-tools/digital-twin/runtime-quarantine-producer.ts';
setDefaultTimeout(60_000);
function fixture(count=30){
 const root=realpathSync(mkdtempSync(join(tmpdir(),'quarantine26-'))),file=join(root,'personal-tools.sqlite'),db=new Database(file),selected:ExactClaimKey[]=[];
 db.exec(control.SCHEMA_V26);const userId=randomUUID();
 for(let i=0;i<count;i++){
  const bound=i===count-1,hasRefs=bound||i>=16,k={ticket:randomUUID(),ownerNonce:randomUUID(),requestId:randomUUID(),userId,generation:1};selected.push(k);
  db.query(`INSERT INTO personal_requests(request_id,user_id,source_key,idempotency_key,admission_json,source_json,agent_json,input,input_digest,policy_json,catalog_revision,created_at,runtime_json,runtime_run_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(k.requestId,userId,k.requestId,k.requestId,'{}','{}','{}','opaque private input','digest','{}',1,1,hasRefs?' { "opaque": "binding" } ':null,hasRefs?'run-id-'+i:null);
  db.query('INSERT INTO personal_runtime_slots VALUES(?,?,?,?,?)').run(k.requestId,userId,1,7,bound?'bound':'cleanup_pending');
  db.query('INSERT INTO personal_runtime_claims VALUES(?,?,?,?,?,?,?,?,?,?)').run(k.ticket,k.ownerNonce,k.requestId,userId,1,bound?'bound':'cleanup_pending',hasRefs?'process-ref-'+i:null,hasRefs?'connection-ref-'+i:null,1,null);
 }
 const claims=db.query('SELECT * FROM personal_runtime_claims ORDER BY ticket').all(),slots=db.query('SELECT * FROM personal_runtime_slots ORDER BY request_id').all(),requests=db.query('SELECT * FROM personal_requests ORDER BY request_id').all();db.close();
 let bad=false;const evidence=()=>({supported:true,servicesDisabledAndStopped:!bad,otherDatabaseHolders:[],oldWorkers:[]});
 const run=<T>(fn:(s:OfflineQuarantineMaintenance)=>T,migration=control.personalTwinQuarantineMigration):T=>withOfflineTwinMaintenanceForTest(file,evidence,()=>({bootId:'schema26-boot',bootTimeMs:1000}),fn,migration);
 const manifestPath=join(root,'manifest.json');
 const prepare=(keys=selected)=>run(s=>executeQuarantineMaintenance(s,{action:'prepare',selected:keys,manifestPath}));
 return {root,file,selected,claims,slots,requests,run,prepare,manifestPath,bad:()=>{bad=true;},good:()=>{bad=false;},close:()=>rmSync(root,{recursive:true,force:true})};
}
test('schema26 exact thirty including bound prepare is read-only; fence preserves occupations and migration reaches38',()=>{
 const f=fixture();try{
  const original=new Database(f.file,{readonly:true}),sourceDigest=quarantineDigest(original.query("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type,name").all());original.close();
  const bytes=readFileSync(f.file),prepared=f.prepare();expect(prepared.action).toBe('prepared');if(prepared.action!=='prepared')throw Error('expected prepare');expect(readFileSync(f.file)).toEqual(bytes);
  const plan=JSON.parse(readFileSync(f.manifestPath,'utf8'));expect(plan.database.schema.version).toBe(26);expect(plan.database.schema.digest).toBe(sourceDigest);expect(plan.targetSchema.version).toBe(38);expect(plan.entries).toHaveLength(30);expect(plan.entries.filter((e:any)=>e.claim.phase==='bound')).toHaveLength(1);
  const result=f.run(s=>executeQuarantineMaintenance(s,{action:'apply',manifestPath:f.manifestPath,confirmedDigest:prepared.digest}));expect(result.action).toBe('migrated');if(result.action!=='migrated')throw Error('expected migration');
  for(const [file,version] of [[f.file,38],[result.backup.path,26]] as const){const db=new Database(file,{readonly:true});try{
   expect(db.query('PRAGMA user_version').get()).toEqual({user_version:version});expect(db.query('SELECT * FROM personal_runtime_claims ORDER BY ticket').all()).toEqual(f.claims);expect(db.query('SELECT * FROM personal_runtime_slots ORDER BY request_id').all()).toEqual(f.slots);
   const requests=db.query('SELECT * FROM personal_requests ORDER BY request_id').all() as any[];expect(requests.map(r=>({...r,revision:1,revoked_at:null}))).toEqual(f.requests);expect(requests.every(r=>r.revision===2&&Number.isSafeInteger(r.revoked_at))).toBe(true);
  }finally{db.close();}}
  expect(f.run(s=>executeQuarantineMaintenance(s,{action:'resume',nonce:result.receiptNonce})).action).toBe('migrated');
 }finally{f.close();}
});
test('schema26 post-fence failure retains revoked backup and exact bound claim for resume',()=>{
 const f=fixture();try{const p=f.prepare();if(p.action!=='prepared')throw Error('expected prepare');let failure:any;
  try{f.run(s=>executeQuarantineMaintenance({...s,migrateVerified:nonce=>{f.bad();return s.migrateVerified(nonce);}},{action:'apply',manifestPath:f.manifestPath,confirmedDigest:p.digest}));}catch(error){failure=error;}
  expect(failure).toBeInstanceOf(QuarantinePostFenceFailure);expect(failure.backup.path).toBeString();
  const db=new Database(failure.backup.path,{readonly:true});try{expect(db.query('PRAGMA user_version').get()).toEqual({user_version:26});expect(db.query('SELECT count(*) n FROM personal_requests WHERE revoked_at IS NOT NULL').get()).toEqual({n:30});expect(db.query('SELECT * FROM personal_runtime_claims ORDER BY ticket').all()).toEqual(f.claims);}finally{db.close();}
  f.good();expect(f.run(s=>executeQuarantineMaintenance(s,{action:'resume',nonce:failure.receiptNonce})).action).toBe('migrated');
 }finally{f.close();}
});
test('schema26 selection is complete exact tuples; fewer, extra, changed-owner and duplicates fail',()=>{
 const f=fixture();try{
  for(const keys of [f.selected.slice(1),[...f.selected,{...f.selected[0]!,ticket:randomUUID()}],[{...f.selected[0]!,ownerNonce:randomUUID()},...f.selected.slice(1)],[...f.selected.slice(1),f.selected[1]!]])expect(()=>f.prepare(keys)).toThrow();
  expect(readFileSync(f.file)).toBeDefined();
 }finally{f.close();}
});
test('schema26 unexpected twin table, unknown object or column and incoherent bound refs never write',()=>{
 for(const mutation of ["CREATE TABLE twin_active_tasks(task_id TEXT)","CREATE TABLE unknown_projection(id TEXT)","CREATE TABLE runtime_quarantine_metadata_no_update(id TEXT)","ALTER TABLE personal_requests ADD COLUMN unknown_projection TEXT","UPDATE personal_runtime_slots SET phase='cleanup_pending' WHERE phase='bound'","UPDATE personal_runtime_slots SET generation=2 WHERE phase='bound'","UPDATE personal_requests SET runtime_json=NULL,runtime_run_id=NULL WHERE runtime_json IS NOT NULL","PRAGMA ignore_check_constraints=ON; UPDATE personal_runtime_claims SET connection_ref=NULL WHERE phase='bound'"]){
  const f=fixture();try{const db=new Database(f.file);db.exec(mutation);db.close();const bytes=readFileSync(f.file);expect(()=>f.prepare()).toThrow();expect(readFileSync(f.file)).toEqual(bytes);}finally{f.close();}
 }
});
test('schema26 one explicit bound tuple is supported without any phase rewrite',()=>{const f=fixture(1);try{expect(f.prepare().action).toBe('prepared');}finally{f.close();}});

test('schema26 full five hundred tuple cohort can be confirmed and resumed; 501 is refused',()=>{
 const f=fixture(500);try{const p=f.prepare();if(p.action!=='prepared')throw Error('expected prepare');const result=f.run(s=>executeQuarantineMaintenance(s,{action:'apply',manifestPath:f.manifestPath,confirmedDigest:p.digest}));expect(result.action).toBe('migrated');if(result.action!=='migrated')throw Error('expected migration');expect(f.run(s=>executeQuarantineMaintenance(s,{action:'resume',nonce:result.receiptNonce})).action).toBe('migrated');}finally{f.close();}
 const extra=fixture(501);try{expect(()=>extra.prepare()).toThrow();}finally{extra.close();}
});
test('schema26 receipt cannot resume under a changed complete migration policy or callback',()=>{
 const f=fixture();try{const p=f.prepare();if(p.action!=='prepared')throw Error('expected prepare');let failure:any;
 try{f.run(s=>executeQuarantineMaintenance({...s,migrateVerified:()=>{throw Error('hold migration');}},{action:'apply',manifestPath:f.manifestPath,confirmedDigest:p.digest}));}catch(error){failure=error;}
 expect(failure).toBeInstanceOf(QuarantinePostFenceFailure);
 for(const migration of [{...control.personalTwinQuarantineMigration,policy:{...control.personalTwinQuarantineMigration.policy,versionMatrix:[]}},{...control.personalTwinQuarantineMigration,migrate:(db:Database)=>control.migratePersonalControlToCurrent(db)}]){
  expect(()=>f.run(s=>executeQuarantineMaintenance(s,{action:'resume',nonce:failure.receiptNonce}),migration)).toThrow('runtime_quarantine_post_fence_failure');
 }
 const db=new Database(f.file,{readonly:true});try{expect(db.query('PRAGMA user_version').get()).toEqual({user_version:26});expect(db.query('SELECT * FROM personal_runtime_claims ORDER BY ticket').all()).toEqual(f.claims);expect(db.query('SELECT count(*) n FROM personal_requests WHERE revoked_at IS NOT NULL').get()).toEqual({n:30});}finally{db.close();}
 expect(f.run(s=>executeQuarantineMaintenance(s,{action:'resume',nonce:failure.receiptNonce})).action).toBe('migrated');
 }finally{f.close();}
});

test('schema26 released provider history has an exact ordinary/null migration projection',()=>{
 const f=fixture();try{const db=new Database(f.file),k=f.selected[0]!;
 db.query("INSERT INTO personal_accounts(user_id,provider) VALUES(?,'dws')").run(k.userId);db.query("INSERT INTO personal_provider_fences VALUES(?,'dws',1)").run(k.userId);
 db.query("INSERT INTO personal_provider_claims(ticket,owner_nonce,user_id,provider,fence,purpose,phase,created_at,released_at,consumer_request_id,consumer_runtime_ticket) VALUES(?,?,?,'dws',1,'operation','released',1,2,?,?)").run(randomUUID(),randomUUID(),k.userId,k.requestId,k.ticket);
 const history=db.query<Record<string,unknown>,[]>('SELECT * FROM personal_provider_claims').all();db.close();
 const p=f.prepare();if(p.action!=='prepared')throw Error('expected prepare');const result=f.run(s=>executeQuarantineMaintenance(s,{action:'apply',manifestPath:f.manifestPath,confirmedDigest:p.digest}));expect(result.action).toBe('migrated');
 const after=new Database(f.file,{readonly:true});try{expect(after.query('SELECT * FROM personal_provider_claims').all()).toEqual(history.map(row=>({...row,claim_kind:'ordinary',stream_slot:null})));}finally{after.close();}
 if(result.action==='migrated')expect(f.run(s=>executeQuarantineMaintenance(s,{action:'resume',nonce:result.receiptNonce})).action).toBe('migrated');
 }finally{f.close();}
});
test('schema26 confirmed manifest never authorizes changed bound process evidence',()=>{
 const f=fixture();try{const p=f.prepare();if(p.action!=='prepared')throw Error('expected prepare');const db=new Database(f.file);db.query("UPDATE personal_runtime_claims SET process_ref='changed' WHERE phase='bound'").run();db.close();const bytes=readFileSync(f.file);
 expect(()=>f.run(s=>executeQuarantineMaintenance(s,{action:'apply',manifestPath:f.manifestPath,confirmedDigest:p.digest}))).toThrow();expect(readFileSync(f.file)).toEqual(bytes);
 }finally{f.close();}
});
