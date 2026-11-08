import {Database} from 'bun:sqlite';
import {join} from 'node:path';
import {migratePersonalControlToCurrent} from '../../src/accounts/personal-tools/control-store.ts';
import {runOfflineGateForTest} from '../../src/accounts/personal-tools/digital-twin/offline-upgrade-gate.ts';
export function offlineMigrateControlForTest(root:string):void {
 const db=new Database(join(root,'control/personal-tools.sqlite'));
 try{runOfflineGateForTest(db,root,()=>({supported:true,servicesDisabledAndStopped:true,otherDatabaseHolders:[],oldWorkers:[]}),()=>migratePersonalControlToCurrent(db));}finally{db.close();}
}
/** Removes only empty v36/v37/v38 additions when constructing a genuine older fixture. */
export function removeMultiTwinFixtureSchema(db:Database):void {
 for(const name of ['twin_instance_instructions','twin_monitor_evaluations','twin_instances','twin_instance_active','twin_instance_triggers','twin_instance_notices','twin_instance_catchup','twin_instance_history_seen'])if((db.query(`SELECT count(*) AS n FROM ${name}`).get() as {n:number}).n!==0)throw Error('fixture_has_multi_twin_data');
 db.exec('DROP TABLE twin_instance_instructions; DROP TABLE twin_monitor_evaluations; DROP TABLE twin_group_instructions; ALTER TABLE twin_groups DROP COLUMN monitor_enabled; ALTER TABLE twin_groups DROP COLUMN monitor_action; DROP VIEW twin_configs; DROP TABLE twin_instance_catchup; DROP TABLE twin_instance_history_seen; DROP TABLE twin_instance_notices; DROP TABLE twin_instance_active; DROP TABLE twin_instance_context; DROP TABLE twin_instance_triggers; DROP TABLE twin_instance_trigger_history; DROP TABLE twin_alias_reservations; DROP TABLE twin_route_receipts; DROP TABLE twin_legacy_task_owners; DROP TABLE twin_legacy_authority_groups; DROP TABLE twin_legacy_defaults; DROP TABLE twin_instances; CREATE TABLE twin_configs(owner TEXT PRIMARY KEY);');
}
/** SQL preservation seam only: occupied production upgrades must still be rejected byte-for-byte. */
export function migrateOccupiedControlFixture(db:Database,root:string):void {
 const before=db.serialize();let rejected=false;
 try{runOfflineGateForTest(db,root,()=>({supported:true,servicesDisabledAndStopped:true,otherDatabaseHolders:[],oldWorkers:[]}),()=>migratePersonalControlToCurrent(db));}catch(error){if(!(error instanceof Error)||error.message!=='twin_upgrade_durable_work_outstanding')throw error;rejected=true;}
 if(!rejected||!Buffer.from(before).equals(Buffer.from(db.serialize())))throw Error('occupied_fixture_gate_changed_database');
 db.transaction(()=>migratePersonalControlToCurrent(db)).immediate();
}
