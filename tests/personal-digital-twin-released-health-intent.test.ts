import {expect,test} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {SCHEMA_V35} from '../src/accounts/personal-tools/control-store.ts';
import {migrateTwins35To36} from '../src/accounts/personal-tools/digital-twin/multi-migration.ts';
import {runOfflineAdditiveGateForTest,runOfflineGateForTest,type OfflineEvidence} from '../src/accounts/personal-tools/digital-twin/offline-upgrade-gate.ts';
const safe=():OfflineEvidence=>({supported:true,servicesDisabledAndStopped:true,otherDatabaseHolders:[],oldWorkers:[]});
import type {HealthProcessEvidence} from '../src/accounts/personal-tools/digital-twin/released-health-intents.ts';
const gone:HealthProcessEvidence={readIdentity:()=>null,probeGroup:()=> 'gone' as const};
const run=runOfflineAdditiveGateForTest;
function fixture(){
 const dir=mkdtempSync(join(tmpdir(),'twin-released-health-')),path=join(dir,'control.sqlite'),db=new Database(path);db.exec(SCHEMA_V35);db.transaction(()=>migrateTwins35To36(db)).immediate();
 db.exec("INSERT INTO personal_accounts(user_id,provider) VALUES('owner','dws'); INSERT INTO personal_provider_fences VALUES('owner','dws',1); INSERT INTO personal_provider_claims(ticket,owner_nonce,user_id,provider,generation,purpose,phase,fence,created_at,released_at,claim_kind) VALUES('health','old-owner','owner','dws',1,'health','released',1,1,3,'ordinary')");
 db.query("INSERT INTO personal_process_intents(nonce,ticket,snapshot_json,phase,armed_at,supervisor_handle,os_pgid,os_start_fingerprint) VALUES('intent','health',?,'spawned',2,'proc_0123456789abcdef',424242,'ps:Fri Nov 6 16:09:53 2026')").run(JSON.stringify({kind:'health',generation:1,attemptId:null,accountHash:'a'.repeat(64)}));
 return{db,dir,path,close(){db.close();rmSync(dir,{recursive:true,force:true});}};
}
test('additive upgrade preserves released ordinary health intent after two positive absence samples',()=>{const f=fixture();try{
 const before=f.db.query('SELECT * FROM personal_process_intents').all(),claim=f.db.query('SELECT * FROM personal_provider_claims').all(),calls:string[]=[];
 run(f.db,f.dir,safe,undefined,{readIdentity:()=>{calls.push('identity');return null;},probeGroup:()=>{calls.push('group');return 'gone';}});
 expect(f.db.query('PRAGMA user_version').get()).toEqual({user_version:38});expect(f.db.query('SELECT * FROM personal_process_intents').all()).toEqual(before);expect(f.db.query('SELECT * FROM personal_provider_claims').all()).toEqual(claim);expect(calls).toEqual(['identity','group','identity','group']);
}finally{f.close();}});
test('default gate keeps rejecting a released health orphan intent',()=>{const f=fixture();try{const before=readFileSync(f.path);expect(()=>runOfflineGateForTest(f.db,f.dir,safe,()=>{})).toThrow('twin_upgrade_durable_work_outstanding');expect(readFileSync(f.path)).toEqual(before);}finally{f.close();}});
// Build adversarial historical rows, then reinstate the exact immutable triggers.
function corruptFixture(db:Database,sql:string):void {
 const triggers=db.query<{name:string;sql:string},[]>("SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name IN ('personal_process_intents','personal_provider_claims')").all();
 for(const trigger of triggers)db.exec('DROP TRIGGER "'+trigger.name.replaceAll('"','""')+'"');
 db.exec(sql);for(const trigger of triggers)db.exec(trigger.sql);
}
for(const [name,sql] of [
 ['active claim',"UPDATE personal_provider_claims SET phase='spawned',released_at=NULL"],
 ['missing process evidence',"UPDATE personal_process_intents SET os_pgid=NULL"],
 ['missing fingerprint',"UPDATE personal_process_intents SET os_start_fingerprint=NULL"],
 ['operation claim',"UPDATE personal_provider_claims SET purpose='operation'"],
 ['operation snapshot',"UPDATE personal_process_intents SET snapshot_json=json_set(snapshot_json,'$.kind','operation')"],
 ['malformed snapshot',"UPDATE personal_process_intents SET snapshot_json='{'"],
 ['extra snapshot field',"UPDATE personal_process_intents SET snapshot_json=json_set(snapshot_json,'$.requestId','unexpected')"],
 ['snapshot generation mismatch',"UPDATE personal_process_intents SET snapshot_json=json_set(snapshot_json,'$.generation',2)"],
 ['consumer reference',"UPDATE personal_process_intents SET consumer_request_id='consumer'"],
 ['nonordinary health claim',"UPDATE personal_provider_claims SET claim_kind='twin_stream',stream_slot='mention'"],
 ['unspawned intent',"UPDATE personal_process_intents SET phase='armed'"],
] as const)test(`released health preservation rejects ${name} atomically`,()=>{const f=fixture();try{
 corruptFixture(f.db,sql);const before=readFileSync(f.path);expect(()=>run(f.db,f.dir,safe,undefined,gone)).toThrow();expect(readFileSync(f.path)).toEqual(before);
}finally{f.close();}});
for(const [name,evidence] of [
 ['present process',{...gone,readIdentity:()=>({pgid:424242,fingerprint:'ps:old'})}],
 ['remaining process group',{...gone,probeGroup:()=> 'present' as const}],
 ['unavailable process evidence',{...gone,readIdentity:()=>{throw Error('unavailable');}}],
 ['unavailable group evidence',{...gone,probeGroup:()=>{throw Error('unavailable');}}],
] as const)test(`released health preservation rejects ${name} atomically`,()=>{const f=fixture();try{
 const before=readFileSync(f.path);expect(()=>run(f.db,f.dir,safe,undefined,evidence)).toThrow();expect(readFileSync(f.path)).toEqual(before);
}finally{f.close();}});
test('released health preservation resamples absence after writes and rolls back on PID reuse',()=>{const f=fixture();try{
 const before=readFileSync(f.path);let calls=0;expect(()=>run(f.db,f.dir,safe,undefined,{...gone,readIdentity:()=>++calls===1?null:{pgid:424242,fingerprint:'ps:reused'}})).toThrow();expect(calls).toBe(2);expect(readFileSync(f.path)).toEqual(before);
}finally{f.close();}});
