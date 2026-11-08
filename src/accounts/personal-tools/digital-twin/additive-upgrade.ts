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
interface Snapshot {schema:SchemaObject[];tables:TableProjection[];foreignKeys:string[]}
function readExactRows(db:Database,sql:string):Record<string,unknown>[] {
 const statement=db.prepare(sql);
 // Bun's runtime supports this statement option before the bundled older typings.
 const exactStatement=statement as typeof statement & {safeIntegers(enabled:boolean):{all():Record<string,unknown>[]}};
 try{return exactStatement.safeIntegers(true).all();}finally{statement.finalize();}
}
function projection(db:Database,name:string,columns:string[]):TableProjection {
 const rows=readExactRows(db,`SELECT ${columns.map(quote).join(',')} FROM ${quote(name)}`);
 return{name,columns,rows:rows.map(row=>digest(columns.map(column=>encoded(row[column])))).sort()};
}
/** Preserve legacy missing plugin-package history, never treat it as repaired.
 * Every other edge, including all Runtime relations, must already be valid. */
function foreignKeyViolations(db:Database):string[] {
 const rows=readExactRows(db,'PRAGMA foreign_key_check');
 const legacyTables=new Set(['plugin_references','plugin_dependency_bindings','plugin_dependency_selections']);
 for(const row of rows)if(typeof row.table!=='string'||!legacyTables.has(row.table)||row.parent!=='plugin_versions')fail();
 return rows.map(row=>digest(Object.keys(row).sort().map(key=>[key,encoded(row[key])]))).sort();
}

function snapshot(db:Database):Snapshot {
 const schema=readFinalizedRows<SchemaObject>(db,'SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name');
 const tables=schema.filter(row=>row.type==='table').map(row=>{
  const columns=readFinalizedRows<{name:string}>(db,`PRAGMA table_xinfo(${quote(row.name)})`).map(column=>column.name);
  return projection(db,row.name,columns);
 });
 return {schema,tables,foreignKeys:foreignKeyViolations(db)};
}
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
 foreignKeyViolations(db);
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
  if(digest(expected.foreignKeys)!==digest(before.foreignKeys))fail();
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
 foreignKeyViolations(db);
 if(readFinalizedRow<{user_version:number}>(db,'PRAGMA user_version')!.user_version!==38)fail();
 if(digest(snapshot(db))!==digest(expected))fail();
}
