import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {randomUUID} from 'node:crypto';
import {SCHEMA_V26,SCHEMA_V35} from '../src/accounts/personal-tools/control-store.ts';
import {migrateTwins35To36,migrateTwins36To37,migrateTwins37To38} from '../src/accounts/personal-tools/digital-twin/multi-migration.ts';
import {QUARANTINE_DDL,prepareQuarantine,readQuarantineFacts,type ExactClaimKey,type TrustedReadContext} from '../src/accounts/personal-tools/digital-twin/runtime-quarantine-producer.ts';
import {quarantineDigest} from '../src/accounts/personal-tools/digital-twin/runtime-quarantine-validation.ts';
function fixture(version:26|35|36|37|38){
 const db=new Database(':memory:');db.exec(version===26?SCHEMA_V26:SCHEMA_V35);if(version>=36)db.transaction(()=>{migrateTwins35To36(db);if(version>=37)migrateTwins36To37(db);if(version>=38)migrateTwins37To38(db);}).immediate();
 const keys:ExactClaimKey[]=[];for(let i=0;i<3;i++){const k={ticket:randomUUID(),ownerNonce:randomUUID(),requestId:randomUUID(),userId:randomUUID(),generation:1};keys.push(k);db.query(`INSERT INTO personal_requests(request_id,user_id,source_key,idempotency_key,admission_json,source_json,agent_json,input,input_digest,policy_json,catalog_revision,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,1)`).run(k.requestId,k.userId,k.requestId,k.requestId,'{}','{}','{}','preserve','digest','{}',1);db.query('INSERT INTO personal_runtime_slots VALUES(?,?,?,?,?)').run(k.requestId,k.userId,1,1,'cleanup_pending');db.query('INSERT INTO personal_runtime_claims VALUES(?,?,?,?,?,?,?,?,?,?)').run(k.ticket,k.ownerNonce,k.requestId,k.userId,1,'cleanup_pending',null,null,1,null);}
 const other=randomUUID();db.query(`INSERT INTO personal_requests(request_id,user_id,source_key,idempotency_key,admission_json,source_json,agent_json,input,input_digest,policy_json,catalog_revision,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,1)`).run(other,keys[0]!.userId,other,other,'{}','{}','{}','unselected original','digest','{}',1);
 db.exec(QUARANTINE_DDL);db.query('INSERT INTO personal_runtime_quarantine_metadata VALUES(1,?)').run(randomUUID());
 const context:TrustedReadContext={file:{canonicalPath:'/fixture/control.sqlite',device:'1',inode:'2',ownerUid:501},session:{bootId:'boot',observedAt:1000,operatorUid:501,migrationDigest:'a'.repeat(64),targetSchema:{version:38,digest:'b'.repeat(64)}},now:1000};
 return {db,keys,other,context};
}
for(const version of [26,35,36,37,38] as const)test(`schema${version} rejects substituted audit triggers before facts/prepare can authorize mutation`,()=>{
 const f=fixture(version);try{
  f.db.exec(`DROP TRIGGER runtime_quarantine_ledger_no_update;CREATE TRIGGER runtime_quarantine_ledger_no_update AFTER INSERT ON personal_runtime_quarantine_ledger BEGIN UPDATE personal_requests SET input='UNSELECTED-MUTATED' WHERE request_id='${f.other}';END;`);
  const before=f.db.serialize();expect(()=>readQuarantineFacts(f.db,f.context)).toThrow();if(version===26||version===35)expect(()=>prepareQuarantine(f.db,f.context,f.keys)).toThrow();expect(f.db.serialize()).toEqual(before);expect(f.db.query('SELECT input,revoked_at FROM personal_requests WHERE request_id=?').get(f.other)).toEqual({input:'unselected original',revoked_at:null});
 }finally{f.db.close();}
});
test('schema26 known base trigger body must match trusted SQL despite identical object and column names',()=>{
 const f=fixture(26);try{f.db.exec(`DROP TRIGGER personal_runtime_claim_immutable;CREATE TRIGGER personal_runtime_claim_immutable AFTER UPDATE ON personal_runtime_claims BEGIN UPDATE personal_requests SET input='MUTATED' WHERE request_id='${f.other}';END;`);expect(()=>prepareQuarantine(f.db,f.context,f.keys)).toThrow();}finally{f.db.close();}
});
test('extra executable audit trigger is rejected even when the six expected objects are unchanged',()=>{
 const f=fixture(35);try{f.db.exec(`CREATE TRIGGER extra_audit_write AFTER INSERT ON personal_runtime_quarantine_ledger BEGIN UPDATE personal_requests SET input='MUTATED';END;`);expect(()=>prepareQuarantine(f.db,f.context,f.keys)).toThrow();}finally{f.db.close();}
});
test('trusted trigger formatting and quoted identifiers are accepted without normalizing string payloads',()=>{
 const f=fixture(26);try{
  f.db.exec(`DROP TRIGGER runtime_quarantine_ledger_no_update;CREATE /* harmless whitespace */ TRIGGER "runtime_quarantine_ledger_no_update" BEFORE UPDATE ON [personal_runtime_quarantine_ledger] BEGIN SELECT RAISE(ABORT, 'append-only quarantine ledger'); END;`);
  expect(()=>readQuarantineFacts(f.db,f.context)).not.toThrow();expect(prepareQuarantine(f.db,f.context,f.keys).database.schema.digest).toBe(quarantineDigest(f.db.query('SELECT type,name,tbl_name,sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type,name').all()));
  f.db.exec(`DROP TRIGGER runtime_quarantine_ledger_no_update;CREATE TRIGGER runtime_quarantine_ledger_no_update BEFORE UPDATE ON personal_runtime_quarantine_ledger BEGIN SELECT RAISE(ABORT,'different literal');END;`);expect(()=>readQuarantineFacts(f.db,f.context)).toThrow();
 }finally{f.db.close();}
});
