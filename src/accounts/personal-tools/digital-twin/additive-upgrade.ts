/** Internal preservation checks, never an OS-evidence permit or runtime authority. */
import {Database,type SQLQueryBindings} from 'bun:sqlite';
import {createHash} from 'node:crypto';
import {migrateTwins36To37,migrateTwins37To38} from './multi-migration.ts';
const fail=():never=>{throw Error('twin_upgrade_additive_preservation_failed');};
/** Own reads independently of Bun's small query cache, including on failure. */
export function readFinalizedRows<T>(db:Database,sql:string,...bindings:SQLQueryBindings[]):T[] {
 const statement=db.prepare<T,SQLQueryBindings[]>(sql);
 try{return statement.all(...bindings);}finally{statement.finalize();}
}
export function readFinalizedRow<T>(db:Database,sql:string,...bindings:SQLQueryBindings[]):T|null {
 const statement=db.prepare<T,SQLQueryBindings[]>(sql);
 try{return statement.get(...bindings);}finally{statement.finalize();}
}
function migrateAdditions(db:Database):void {
 const version=readFinalizedRow<{user_version:number}>(db,'PRAGMA user_version')!.user_version;
 if(version===36)migrateTwins36To37(db);
 if(version===36||version===37)migrateTwins37To38(db);
}

const quote=(value:string)=>'"'+value.replaceAll('"','""')+'"';
function encoded(value:unknown):unknown {
 if(typeof value==='bigint')return ['integer',String(value)];
 if(value instanceof Uint8Array)return ['blob',Buffer.from(value).toString('hex')];
 if(typeof value==='number')return ['real',String(value)];
 if(value===null||typeof value==='string')return value;
 return fail();
}
function digest(value:unknown):string{return createHash('sha256').update(JSON.stringify(value)).digest('hex');}
interface TableProjection {name:string;columns:string[];rows:string[]}
interface SchemaObject {type:string;name:string;tbl_name:string;sql:string|null}
interface Snapshot {schema:SchemaObject[];tables:TableProjection[]}
function projection(db:Database,name:string,columns:string[]):TableProjection {
 const statement=db.prepare(`SELECT ${columns.map(quote).join(',')} FROM ${quote(name)}`);
 // Bun's runtime supports this statement option before the bundled older typings.
 const exactStatement=statement as typeof statement & {safeIntegers(enabled:boolean):{all():Record<string,unknown>[]}};
 try{return{name,columns,rows:exactStatement.safeIntegers(true).all().map(row=>digest(columns.map(column=>encoded(row[column])))).sort()};}finally{statement.finalize();}
}
function snapshot(db:Database):Snapshot {
 const schema=readFinalizedRows<SchemaObject>(db,'SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name');
 const tables=schema.filter(row=>row.type==='table').map(row=>{
  const columns=readFinalizedRows<{name:string}>(db,`PRAGMA table_xinfo(${quote(row.name)})`).map(column=>column.name);
  return projection(db,row.name,columns);
 });
 return {schema,tables};
}
function assertForeignKeys(db:Database):void {if(readFinalizedRow(db,'PRAGMA foreign_key_check'))fail();}
/** Exact retained occupation only. This never clears or revokes a row. */
export function retainedCleanupTickets(db:Database):string[] {
 const version=readFinalizedRow<{user_version:number}>(db,'PRAGMA user_version')!.user_version;
 if(![36,37,38].includes(version))throw Error('twin_upgrade_invalid_schema');
 for(const [table,expected] of [
  ['personal_runtime_claims',['ticket','owner_nonce','request_id','user_id','generation','phase','process_ref','connection_ref','created_at','closed_at']],
  ['personal_runtime_slots',['request_id','user_id','generation','revision','phase']],
 ] as const){
  const columns=readFinalizedRows<{name:string}>(db,`PRAGMA table_xinfo(${quote(table)})`).map(row=>row.name).sort();
  if(JSON.stringify(columns)!==JSON.stringify([...expected].sort()))fail();
 }
 assertForeignKeys(db);
 const claims=readFinalizedRows<{ticket:string;request_id:string;user_id:string;generation:number;phase:string}>(db,'SELECT * FROM personal_runtime_claims WHERE closed_at IS NULL ORDER BY ticket');
 const slots=readFinalizedRows<{request_id:string;user_id:string;generation:number;phase:string}>(db,"SELECT * FROM personal_runtime_slots WHERE phase<>'closed'");
 if(claims.length!==slots.length)fail();
 for(const claim of claims){
  const slot=slots.find(row=>row.request_id===claim.request_id);
  const request=readFinalizedRow<{user_id:string}>(db,'SELECT user_id FROM personal_requests WHERE request_id=?',claim.request_id);
  if(claim.phase!=='cleanup_pending'||!slot||slot.phase!=='cleanup_pending'||slot.user_id!==claim.user_id||slot.generation!==claim.generation||request?.user_id!==claim.user_id)fail();
 }
 return claims.map(row=>row.ticket);
}
/** Caller owns the offline IMMEDIATE transaction. Expected schema/data comes
 * only from the two hardwired additive migrations on an isolated preview. */
export function preserveAdditiveUpgrade(db:Database,afterMigrationForTest?:(db:Database)=>void):void {
 if(!db.inTransaction)throw Error('twin_upgrade_invalid_transaction');
 const before=snapshot(db),clone=Database.deserialize(db.serialize());
 let expected:Snapshot;
 try{
  clone.transaction(()=>{migrateAdditions(clone);}).immediate();
  for(const table of before.tables)if(digest(projection(clone,table.name,table.columns))!==digest(table))fail();
  expected=snapshot(clone);
  const sourceVersion=readFinalizedRow<{user_version:number}>(db,'PRAGMA user_version')!.user_version;
  for(const object of before.schema){
   if(sourceVersion===36&&object.type==='table'&&['twin_groups','twin_instance_triggers'].includes(object.name))continue;
   const after=expected.schema.find(row=>row.type===object.type&&row.name===object.name);
   if(!after||digest(after)!==digest(object))fail();
  }
 }finally{clone.close(true);}
 migrateAdditions(db);
 const result:unknown=afterMigrationForTest?.(db);
 if(result&&typeof(result as {then?:unknown}).then==='function')throw Error('twin_upgrade_async_callback');
 assertForeignKeys(db);
 if(readFinalizedRow<{user_version:number}>(db,'PRAGMA user_version')!.user_version!==38)fail();
 if(digest(snapshot(db))!==digest(expected))fail();
}
