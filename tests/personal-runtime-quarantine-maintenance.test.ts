import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {randomUUID,createHash} from 'node:crypto';
import {mkdtempSync,realpathSync,rmSync,readFileSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {SCHEMA_V35} from '../src/accounts/personal-tools/control-store.ts';
import {withOfflineTwinMaintenanceForTest} from '../src/accounts/personal-tools/digital-twin/offline-upgrade-gate.ts';
import {executeQuarantineMaintenance,readStoredQuarantineReceipt,type OfflineQuarantineMaintenance} from '../src/accounts/personal-tools/digital-twin/runtime-quarantine-cli.ts';
import {QuarantinePostFenceFailure} from '../src/accounts/personal-tools/digital-twin/runtime-quarantine-cli.ts';
import {readQuarantineFacts,type ExactClaimKey} from '../src/accounts/personal-tools/digital-twin/runtime-quarantine-producer.ts';
import {quarantineDigest,validatePlan} from '../src/accounts/personal-tools/digital-twin/runtime-quarantine-validation.ts';
function fixture(){const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-maintenance-'))),file=join(root,'control.sqlite'),db=new Database(file);db.exec(SCHEMA_V35);const selected:ExactClaimKey[]=[];for(let i=0;i<3;i++){const k={ticket:randomUUID(),ownerNonce:randomUUID(),requestId:randomUUID(),userId:randomUUID(),generation:1};selected.push(k);db.query(`INSERT INTO personal_requests(request_id,user_id,source_key,idempotency_key,admission_json,source_json,agent_json,input,input_digest,policy_json,catalog_revision,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(k.requestId,k.userId,k.requestId,k.requestId,'{}','{}','{}','private input','digest','{}',1,1);db.query('INSERT INTO personal_runtime_slots VALUES(?,?,?,?,?)').run(k.requestId,k.userId,1,2,'cleanup_pending');db.query('INSERT INTO personal_runtime_claims VALUES(?,?,?,?,?,?,?,?,?,?)').run(k.ticket,k.ownerNonce,k.requestId,k.userId,1,'cleanup_pending',null,null,1,null);}db.close();let bad=false;const evidence=()=>({supported:true,servicesDisabledAndStopped:!bad,otherDatabaseHolders:[],oldWorkers:[]}),boot=()=>({bootId:'fixture-boot',bootTimeMs:1000});const run=<T>(fn:(s:OfflineQuarantineMaintenance)=>T):T=>withOfflineTwinMaintenanceForTest(file,evidence,boot,fn);const manifestPath=join(root,'manifest.json');const prepare=()=>{const value=run(s=>executeQuarantineMaintenance(s,{action:'prepare',selected,manifestPath}));if(value.action!=='prepared')throw Error('wrong fixture result');return value;};return{root,file,selected,run,prepare,manifestPath,bad:()=>{bad=true;},good:()=>{bad=false;},close:()=>rmSync(root,{recursive:true,force:true})};}
test('real maintenance derives a clone target without writing prepare and retains lease through apply backup migration and v38 receipt resume',()=>{const f=fixture();try{
 const original=readFileSync(f.file),p=f.prepare();expect(readFileSync(f.file)).toEqual(original);const manifest=JSON.parse(readFileSync(f.manifestPath,'utf8'));expect(manifest.database.schema.version).toBe(35);expect(manifest.targetSchema.version).toBe(38);expect(p.digest).toBe(quarantineDigest(manifest));
 expect(f.run(s=>s.read(db=>{const context=s.context();return validatePlan(manifest,readQuarantineFacts(db,context),context.now);}))).toEqual({ok:true});
 const result=f.run(s=>{expect(()=>f.run(()=>{})).toThrow();return executeQuarantineMaintenance(s,{action:'apply',manifestPath:f.manifestPath,confirmedDigest:p.digest});});expect(result.action).toBe('migrated');if(result.action!=='migrated')throw Error('wrong result');
 const stored=f.run(s=>s.read(db=>readStoredQuarantineReceipt(db,s.context(),result.receiptNonce)));expect(stored.confirmedDigest).toBe(p.digest);expect(quarantineDigest(stored.plan)).toBe(p.digest);
 const hash=createHash('sha256').update(readFileSync(result.backup.path)).digest('hex');expect(hash).toBe(result.backup.sha256);expect(statSync(result.backup.path).mode&0o777).toBe(0o600);
 const resumed=f.run(s=>executeQuarantineMaintenance(s,{action:'resume',nonce:result.receiptNonce}));expect(resumed).toMatchObject({action:'migrated',schemaVersion:38,authority:'revoked',receiptNonce:result.receiptNonce});
 for(const [file,version] of [[f.file,38],[result.backup.path,35]] as const){const db=new Database(file,{readonly:true});try{expect(db.query('PRAGMA user_version').get()).toEqual({user_version:version});expect(db.query('SELECT phase,closed_at FROM personal_runtime_claims').all()).toEqual(Array(3).fill({phase:'cleanup_pending',closed_at:null}));expect(db.query('SELECT revision FROM personal_requests').all()).toEqual(Array(3).fill({revision:2}));}finally{db.close();}}
 }finally{f.close();}});
test('fresh OS evidence is rechecked inside the write transaction and rejection leaves authority unchanged',()=>{const f=fixture();try{const p=f.prepare(),before=readFileSync(f.file);expect(()=>f.run(s=>{f.bad();return executeQuarantineMaintenance(s,{action:'apply',manifestPath:f.manifestPath,confirmedDigest:p.digest});})).toThrow();expect(readFileSync(f.file)).toEqual(before);}finally{f.close();}});
test('migration rechecks the OS after committed revocation and its failure preserves the fence for fresh retry',()=>{const f=fixture();try{const p=f.prepare();let failure:any;try{f.run(s=>executeQuarantineMaintenance({...s,migrateVerified:nonce=>{f.bad();return s.migrateVerified(nonce);}},{action:'apply',manifestPath:f.manifestPath,confirmedDigest:p.digest}));}catch(error){failure=error;}expect(failure?.message).toBe('runtime_quarantine_post_fence_failure');expect(failure?.backup.path).toBeString();const db=new Database(f.file,{readonly:true});try{expect(db.query('PRAGMA user_version').get()).toEqual({user_version:35});expect(db.query('SELECT count(*) AS n FROM personal_requests WHERE revoked_at IS NOT NULL').get()).toEqual({n:3});}finally{db.close();}f.good();expect(f.run(s=>executeQuarantineMaintenance(s,{action:'resume',nonce:failure.receiptNonce})).action).toBe('migrated');}finally{f.close();}});
test('an unconfirmed manifest cannot create metadata or use the exception for another claim',()=>{const f=fixture();try{const p=f.prepare();expect(()=>f.run(s=>executeQuarantineMaintenance(s,{action:'apply',manifestPath:f.manifestPath,confirmedDigest:'0'.repeat(64)}))).toThrow();const db=new Database(f.file);try{expect(db.query("SELECT name FROM sqlite_master WHERE name='personal_runtime_quarantine_ledger'").get()).toBeNull();db.query('UPDATE personal_requests SET revision=revision+1 WHERE request_id=?').run(f.selected[0]!.requestId);}finally{db.close();}expect(()=>f.run(s=>executeQuarantineMaintenance(s,{action:'apply',manifestPath:f.manifestPath,confirmedDigest:p.digest}))).toThrow();}finally{f.close();}});
test('a permanent receipt cannot approve a different current migration policy with the same target schema',()=>{const f=fixture();try{let p:any;f.run(s=>{const fake={...s,context:()=>{const c=s.context();return {...c,session:{...c.session,migrationDigest:'0'.repeat(64)}};}};p=executeQuarantineMaintenance(fake,{action:'prepare',selected:f.selected,manifestPath:f.manifestPath});});let failure:any;try{f.run(s=>{const fake={...s,context:()=>{const c=s.context();return {...c,session:{...c.session,migrationDigest:'0'.repeat(64)}};}};return executeQuarantineMaintenance(fake,{action:'apply',manifestPath:f.manifestPath,confirmedDigest:p.digest});});}catch(error){failure=error;}expect(failure?.message).toBe('runtime_quarantine_post_fence_failure');expect(failure?.cause?.message).toBe('runtime_quarantine_migration_policy_changed');const db=new Database(f.file,{readonly:true});try{expect(db.query('PRAGMA user_version').get()).toEqual({user_version:35});expect(db.query('SELECT count(*) AS n FROM personal_requests WHERE revoked_at IS NOT NULL').get()).toEqual({n:3});}finally{db.close();}}finally{f.close();}});

test('evidence lost after a successful commit is post-fence failure before backup or migration',()=>{
 const f=fixture();try{
  const prepared=f.prepare();let observed:Database|undefined,wrote=false,backupCalls=0,migrationCalls=0,failure:unknown;
  const evidence=()=>({supported:true,servicesDisabledAndStopped:!(wrote&&observed&&!observed.inTransaction),otherDatabaseHolders:[],oldWorkers:[]});
  try{withOfflineTwinMaintenanceForTest(f.file,evidence,()=>({bootId:'fixture-boot',bootTimeMs:1000}),session=>executeQuarantineMaintenance({
   ...session,
   immediate:fn=>session.immediate(db=>{observed=db;const value=fn(db);wrote=true;return value;}),
   backupAfterFence:()=>{backupCalls++;return{path:'/fixture/post-fence.sqlite',sha256:'0'.repeat(64)};},
   migrateVerified:()=>{migrationCalls++;return{schemaVersion:38};},
  },{action:'apply',manifestPath:f.manifestPath,confirmedDigest:prepared.digest}));}catch(error){failure=error;}
  expect(failure).toBeInstanceOf(QuarantinePostFenceFailure);
  expect(backupCalls).toBe(0);expect(migrationCalls).toBe(0);
  const db=new Database(f.file,{readonly:true});try{
   expect(db.query('SELECT count(*) n FROM personal_requests WHERE revoked_at IS NOT NULL').get()).toEqual({n:3});
   expect(db.query('SELECT count(*) n FROM personal_runtime_quarantine_ledger').get()).toEqual({n:1});
   expect(db.query('PRAGMA user_version').get()).toEqual({user_version:35});
  }finally{db.close();}
 }finally{f.close();}
});

function boundFourth(f:ReturnType<typeof fixture>){
 const db=new Database(f.file),k={ticket:randomUUID(),ownerNonce:randomUUID(),requestId:randomUUID(),userId:randomUUID(),generation:1};
 const identity={ownerAccountId:k.userId,organizationId:'org',subjectId:'self',generation:1};
 try{
  db.query(`INSERT INTO personal_requests(request_id,user_id,source_key,idempotency_key,admission_json,source_json,agent_json,input,input_digest,policy_json,catalog_revision,created_at,runtime_json,runtime_run_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(k.requestId,k.userId,k.requestId,k.requestId,'{}',JSON.stringify({provider:'digital_twin',conversationId:'room',messageId:'m',digitalTwin:{identity}}),'{}','private input','digest','{}',1,1,'{"runtime":"binding"}','run-id');
  db.query('INSERT INTO personal_runtime_slots VALUES(?,?,?,?,?)').run(k.requestId,k.userId,1,2,'cleanup_pending');
  db.query('INSERT INTO personal_runtime_claims VALUES(?,?,?,?,?,?,?,?,?,?)').run(k.ticket,k.ownerNonce,k.requestId,k.userId,1,'cleanup_pending','process','connection',1,null);
  db.query('INSERT INTO twin_active_tasks VALUES(?,?,?,?,?)').run(JSON.stringify(identity),'room','m','sender',k.requestId);
  f.selected.push(k);
 }finally{db.close();}
 return k;
}
test('only the exact revoked fourth active may cross the real maintenance gate and its original bytes survive',()=>{const f=fixture();try{
 boundFourth(f);const before=new Database(f.file,{readonly:true}),claims=before.query('SELECT * FROM personal_runtime_claims').all(),active=before.query('SELECT * FROM twin_active_tasks').all();before.close();
 const p=f.prepare(),result=f.run(s=>executeQuarantineMaintenance(s,{action:'apply',manifestPath:f.manifestPath,confirmedDigest:p.digest}));expect(result.action).toBe('migrated');
 const db=new Database(f.file,{readonly:true});try{expect(db.query('PRAGMA user_version').get()).toEqual({user_version:38});expect(db.query('SELECT * FROM personal_runtime_claims').all()).toEqual(claims);expect(db.query('SELECT * FROM twin_active_tasks').all()).toEqual(active);expect(db.query('SELECT count(*) n FROM personal_requests WHERE revoked_at IS NOT NULL').get()).toEqual({n:4});expect(db.query('SELECT count(*) n FROM twin_instance_active').get()).toEqual({n:0});}finally{db.close();}
 }finally{f.close();}});
test('an extra active after confirmed revocation still prevents migration and preserves all four revocations',()=>{const f=fixture();try{
 boundFourth(f);const p=f.prepare();let failure:any;
 try{f.run(s=>executeQuarantineMaintenance({...s,migrateVerified:nonce=>{const db=new Database(f.file);try{db.query('INSERT INTO twin_active_tasks VALUES(?,?,?,?,?)').run('{}','other','other','sender',randomUUID());}finally{db.close();}return s.migrateVerified(nonce);}},{action:'apply',manifestPath:f.manifestPath,confirmedDigest:p.digest}));}catch(error){failure=error;}
 expect(failure?.message).toBe('runtime_quarantine_post_fence_failure');const db=new Database(f.file,{readonly:true});try{expect(db.query('PRAGMA user_version').get()).toEqual({user_version:35});expect(db.query('SELECT count(*) n FROM personal_requests WHERE revoked_at IS NOT NULL').get()).toEqual({n:4});}finally{db.close();}
 }finally{f.close();}});
