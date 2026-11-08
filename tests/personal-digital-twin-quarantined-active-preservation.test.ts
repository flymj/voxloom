import {expect,test} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {SCHEMA_V35} from '../src/accounts/personal-tools/control-store.ts';
import {migrateTwins35To36} from '../src/accounts/personal-tools/digital-twin/multi-migration.ts';
import {QUARANTINE_DDL} from '../src/accounts/personal-tools/digital-twin/runtime-quarantine-producer.ts';
import {quarantineDigest,quarantineRowHash,readHistoricalQuarantineReceiptAudit,type RuntimeQuarantineReceipt} from '../src/accounts/personal-tools/digital-twin/runtime-quarantine-validation.ts';
import {runOfflineAdditiveGateForTest,runOfflineGateForTest,type OfflineEvidence} from '../src/accounts/personal-tools/digital-twin/offline-upgrade-gate.ts';
const safe=():OfflineEvidence=>({supported:true,servicesDisabledAndStopped:true,otherDatabaseHolders:[],oldWorkers:[]});
const id=(n:number)=>`11111111-1111-4111-8111-${String(n).padStart(12,'0')}`;
function fixture(mutate?:(receipt:RuntimeQuarantineReceipt)=>void){
 const dir=mkdtempSync(join(tmpdir(),'twin-old-receipt-')),path=join(dir,'control.sqlite'),db=new Database(path);db.exec(SCHEMA_V35);db.transaction(()=>migrateTwins35To36(db)).immediate();
 const task=id(1),user=id(2),ticket=id(3),owner=id(4),nonce=id(5),uuid=id(6),identity=JSON.stringify({ownerAccountId:user,organizationId:'org',subjectId:'subject',generation:1});
 db.query("INSERT INTO personal_requests(request_id,user_id,source_key,idempotency_key,admission_json,source_json,agent_json,input,input_digest,policy_json,catalog_revision,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,1,1)").run(task,user,'source','idem','{}','{}','{}','preserved','digest','{}');
 db.query("INSERT INTO personal_runtime_slots VALUES(?,?,1,1,'cleanup_pending')").run(task,user);db.query("INSERT INTO personal_runtime_claims VALUES(?,?,?,?,1,'cleanup_pending',NULL,NULL,2,NULL)").run(ticket,owner,task,user);
 db.query('INSERT INTO twin_active_tasks VALUES(?,?,?,?,?)').run(identity,'room','message','sender',task);
 const request=db.query<Record<string,unknown>,[]>('SELECT * FROM personal_requests').get()!;
 const immutable=Object.fromEntries(Object.keys(request).filter(key=>key!=='revision'&&key!=='revoked_at').map(key=>[key,request[key]]));
 const claim={ticket,ownerNonce:owner,requestId:task,userId:user,generation:1,phase:'cleanup_pending' as const,processRef:null,connectionRef:null,createdAt:2,closedAt:null};
 const slot={requestId:task,userId:user,generation:1,revision:1,phase:'cleanup_pending' as const};
 const beforeRequest={requestId:task,userId:user,revision:1,revokedAt:null,runtimeJsonHash:null,runId:null,immutableHash:quarantineDigest(immutable)};
 const entry={claim,claimHash:quarantineRowHash('claim',claim),slot,slotHash:quarantineRowHash('slot',slot),request:beforeRequest,requestHash:quarantineRowHash('request',beforeRequest)};
 const row={identity_json:identity,conversation_id:'room',message_id:'message',sender_id:'sender',task_id:task};
 const active={identityJson:identity,conversationId:'room',messageId:'message',senderId:'sender',taskId:task,rowHash:quarantineDigest({kind:'twin_active',row})};
 const effects={complete:true,digest:'d'.repeat(64),snapshotDigest:'e'.repeat(64),unreleasedProviderClaims:0,unclosedIntents:0,activeTasks:1,quarantinedActive:[active],sendingDrafts:0,pendingEffects:0,streamOwners:0,liveSubscriptions:0};
 const database={canonicalPath:'/historical/control.sqlite',device:'1',inode:'2',ownerUid:501,uuid:null,schema:{version:35,digest:'a'.repeat(64)}};
 const plan={version:1 as const,operation:'quarantine_runtime_authority' as const,database,proposedUuid:uuid,entries:[entry],effects,bootId:'historical-boot',operatorUid:501,migrationDigest:'b'.repeat(64),targetSchema:{version:36,digest:'c'.repeat(64)},nonce,createdAt:90,expiresAt:190};
 const postRequest={...beforeRequest,revision:2,revokedAt:100};
 const receipt:RuntimeQuarantineReceipt={version:1,plan,confirmedDigest:quarantineDigest(plan),confirmedAt:100,appliedAt:100,physicalCleanup:'unknown',authority:'revoked',postDatabase:{...database,uuid,schema:{version:35,digest:'f'.repeat(64)}},postEntries:[{...entry,request:postRequest,requestHash:quarantineRowHash('request',postRequest)}],effects:structuredClone(effects)};
 mutate?.(receipt);
 db.exec(QUARANTINE_DDL);db.query('INSERT INTO personal_runtime_quarantine_metadata VALUES(1,?)').run(uuid);db.query('INSERT INTO personal_runtime_quarantine_ledger VALUES(?,?,?)').run(nonce,quarantineDigest(plan),JSON.stringify(receipt));
 db.exec('UPDATE personal_requests SET revision=2,revoked_at=100');
 return{dir,path,db,receipt,close(){db.close();rmSync(dir,{recursive:true,force:true});}};
}
test('historical first quarantine overlay may change source schema digest while preserving revoked active marker',()=>{const f=fixture();try{
 expect(f.receipt.plan.database.uuid).toBeNull();expect(f.receipt.postDatabase.schema.digest).not.toBe(f.receipt.plan.database.schema.digest);expect(readHistoricalQuarantineReceiptAudit(f.receipt)).not.toBeNull();
 const rows=f.db.query('SELECT * FROM twin_active_tasks').all(),ledger=f.db.query('SELECT * FROM personal_runtime_quarantine_ledger').all();runOfflineAdditiveGateForTest(f.db,f.dir,safe);
 expect(f.db.query('PRAGMA user_version').get()).toEqual({user_version:38});expect(f.db.query('SELECT * FROM twin_active_tasks').all()).toEqual(rows);expect(f.db.query('SELECT * FROM personal_runtime_quarantine_ledger').all()).toEqual(ledger);
}finally{f.close();}});
for(const [name,mutate] of [
 ['manifest digest',(r:RuntimeQuarantineReceipt)=>{r.confirmedDigest='0'.repeat(64);} ],
 ['post source version',(r:RuntimeQuarantineReceipt)=>{r.postDatabase.schema.version=36;}],
 ['post UUID',(r:RuntimeQuarantineReceipt)=>{r.postDatabase.uuid=id(99);} ],
 ['active row hash',(r:RuntimeQuarantineReceipt)=>{r.effects.quarantinedActive![0]!.rowHash='0'.repeat(64);} ],
 ['post request revocation',(r:RuntimeQuarantineReceipt)=>{r.postEntries[0]!.request.revokedAt=101;} ],
 ['post claim hash',(r:RuntimeQuarantineReceipt)=>{r.postEntries[0]!.claimHash='0'.repeat(64);} ],
] as const)test(`historical active preservation rejects invalid ${name}`,()=>{const f=fixture(mutate);try{const before=readFileSync(f.path);expect(()=>runOfflineAdditiveGateForTest(f.db,f.dir,safe)).toThrow();expect(readFileSync(f.path)).toEqual(before);}finally{f.close();}});
for(const [name,sql] of [
 ['current request not revoked','UPDATE personal_requests SET revoked_at=NULL'],
 ['changed current active row',"UPDATE twin_active_tasks SET sender_id='changed'"],
 ['changed request history',"UPDATE personal_requests SET input='changed'"],
 ['wrong metadata UUID',"DROP TRIGGER runtime_quarantine_metadata_no_update; UPDATE personal_runtime_quarantine_metadata SET db_uuid='11111111-1111-4111-8111-000000000099'; CREATE TRIGGER runtime_quarantine_metadata_no_update BEFORE UPDATE ON personal_runtime_quarantine_metadata BEGIN SELECT RAISE(ABORT,'immutable quarantine identity'); END"],
 ['missing trusted ledger trigger','DROP TRIGGER runtime_quarantine_ledger_no_delete'],
 ['missing retained cleanup claim',"UPDATE personal_runtime_slots SET phase='closed'; UPDATE personal_runtime_claims SET phase='closed',closed_at=101"],
] as const)test(`historical active preservation rejects ${name}`,()=>{const f=fixture();try{f.db.exec(sql);const before=readFileSync(f.path);expect(()=>runOfflineAdditiveGateForTest(f.db,f.dir,safe)).toThrow();expect(readFileSync(f.path)).toEqual(before);}finally{f.close();}});
test('default gate still rejects an already quarantined active marker',()=>{const f=fixture();try{const before=readFileSync(f.path);expect(()=>runOfflineGateForTest(f.db,f.dir,safe,()=>{})).toThrow('twin_upgrade_durable_work_outstanding');expect(readFileSync(f.path)).toEqual(before);}finally{f.close();}});
