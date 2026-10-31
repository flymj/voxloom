import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync, realpathSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { SCHEMA_V35 } from '../src/accounts/personal-tools/control-store.ts';
import { runOfflineGateForTest } from '../src/accounts/personal-tools/digital-twin/offline-upgrade-gate.ts';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'twin-gate-'));
  const db = new Database(join(dir, 'db.sqlite'));
  db.exec(`CREATE TABLE personal_provider_claims(released_at INTEGER); CREATE TABLE personal_process_intents(closed_at INTEGER); CREATE TABLE personal_runtime_claims(closed_at INTEGER); CREATE TABLE personal_twin_stream_owners(owner TEXT); CREATE TABLE personal_twin_stream_subscriptions(stopped_at INTEGER); CREATE TABLE twin_active_tasks(task_id TEXT); CREATE TABLE twin_drafts(status TEXT); CREATE TABLE migrated(value INTEGER);`);
  return {dir, db};
}
const safe = () => ({supported:true, servicesDisabledAndStopped:true, otherDatabaseHolders:[], oldWorkers:[]});
test('offline gate rechecks OS evidence and durable state in the write transaction', () => {
  const {dir,db}=fixture(); let calls=0;
  try {
    runOfflineGateForTest(db, dir, () => { calls++; return safe(); }, () => db.exec('INSERT INTO migrated VALUES(1)'));
    expect(calls).toBe(2);
    expect(db.query('SELECT * FROM migrated').all()).toEqual([{value:1}]);
  } finally { db.close(); rmSync(dir,{recursive:true,force:true}); }
});
test('gate rejects stale OS evidence and rolls back the migration', () => {
  const {dir,db}=fixture(); let calls=0;
  try {
    expect(() => runOfflineGateForTest(db, dir, () => ++calls === 1 ? safe() : {...safe(), oldWorkers:[99]}, () => db.exec('INSERT INTO migrated VALUES(1)'))).toThrow();
    expect(db.query('SELECT * FROM migrated').all()).toEqual([]);
  } finally { db.close(); rmSync(dir,{recursive:true,force:true}); }
});
test('gate refuses unresolved durable claims and concurrent or abandoned lease', () => {
  const {dir,db}=fixture();
  try {
    db.exec('INSERT INTO personal_provider_claims VALUES(NULL)');
    expect(() => runOfflineGateForTest(db,dir,safe,()=>{})).toThrow();
    db.exec('DELETE FROM personal_provider_claims');
    expect(() => runOfflineGateForTest(db,dir,safe,()=>runOfflineGateForTest(db,dir,safe,()=>{}))).toThrow();
    expect(db.query('SELECT * FROM migrated').all()).toEqual([]);
  } finally { db.close(); rmSync(dir,{recursive:true,force:true}); }
});

test('Darwin evidence rejects ambiguous launchctl errors and detects other processes', async () => {
  const { parseDarwinEvidenceForTest } = await import('../src/accounts/personal-tools/digital-twin/offline-upgrade-gate.ts');
  const disabled = '"com.voxloom.serve" => true\n"com.voxloom.console" => true\n"com.voxloom.local-executor" => true';
  const absent = {status:113, stderr:'Could not find service'};
  const input = {disabled, serviceResults:[absent,absent,absent], systemExecutor:absent, holders:'42\n77\n', processes:' 42 voxloom offline-upgrade\n 88 /tmp/voxloom serve\n', ownPid:42};
  expect(parseDarwinEvidenceForTest(input)).toEqual({supported:true,servicesDisabledAndStopped:true,otherDatabaseHolders:[77],oldWorkers:[88]});
  expect(parseDarwinEvidenceForTest({...input, serviceResults:[absent,{status:1,stderr:'Permission denied'},absent]}).servicesDisabledAndStopped).toBe(false);
  expect(parseDarwinEvidenceForTest({...input, disabled:disabled.replace('=> true','=> false')}).servicesDisabledAndStopped).toBe(false);
});

test('Darwin evidence accepts actual launchctl disabled words and rejects enabled labels', async () => {
  const {parseDarwinEvidenceForTest}=await import('../src/accounts/personal-tools/digital-twin/offline-upgrade-gate.ts');
  const absent={status:113,stderr:'Could not find service'};
  const disabled=['serve','console','local-executor'].map(x=>`"com.voxloom.${x}" => disabled`).join('\n');
  const input={disabled,serviceResults:[absent,absent,absent],systemExecutor:absent,holders:'',processes:' 1 upgrade',ownPid:1};
  expect(parseDarwinEvidenceForTest(input).servicesDisabledAndStopped).toBe(true);
  expect(parseDarwinEvidenceForTest({...input,disabled:disabled.replace('=> disabled','=> enabled')}).servicesDisabledAndStopped).toBe(false);
});

test('each unresolved work class prevents migration', () => {
  const {dir,db}=fixture();
  try {
    for (const [table,values] of [['personal_process_intents','NULL'],['personal_runtime_claims','NULL'],['personal_twin_stream_owners',"'owner'"],['personal_twin_stream_subscriptions','NULL'],['twin_active_tasks',"'task'"],['twin_drafts',"'sending'"]] as const) {
      db.exec(`INSERT INTO ${table} VALUES(${values})`);
      expect(() => runOfflineGateForTest(db,dir,safe,()=>db.exec('INSERT INTO migrated VALUES(1)'))).toThrow();
      db.exec(`DELETE FROM ${table}`);
    }
    expect(db.query('SELECT * FROM migrated').all()).toEqual([]);
  } finally { db.close(); rmSync(dir,{recursive:true,force:true}); }
});
test('migration callback failure rolls back every write', () => {
  const {dir,db}=fixture();
  try {
    expect(() => runOfflineGateForTest(db,dir,safe,()=>{db.exec('INSERT INTO migrated VALUES(1)'); throw Error('fail');})).toThrow();
    expect(db.query('SELECT * FROM migrated').all()).toEqual([]);
  } finally { db.close(); rmSync(dir,{recursive:true,force:true}); }
});

test('a lease left by a terminated process is not automatically reclaimed', () => {
  const {dir,db}=fixture();
  try {
    const child = spawnSync(process.execPath, ['-e', 'require("fs").mkdirSync(process.argv[1])', join(dir,'twin-offline-upgrade.lease')]);
    expect(child.status).toBe(0);
    expect(() => runOfflineGateForTest(db,dir,safe,()=>db.exec('INSERT INTO migrated VALUES(1)'))).toThrow();
    expect(db.query('SELECT * FROM migrated').all()).toEqual([]);
  } finally { db.close(); rmSync(dir,{recursive:true,force:true}); }
});

test('lsof diagnostics and malformed process evidence never become an empty holder list', async () => {
  const { parseLsofForTest, parseDarwinEvidenceForTest } = await import('../src/accounts/personal-tools/digital-twin/offline-upgrade-gate.ts');
  expect(parseLsofForTest({status:1,stdout:'',stderr:''})).toBe('');
  expect(() => parseLsofForTest({status:1,stdout:'',stderr:'permission denied'})).toThrow();
  expect(() => parseLsofForTest({status:0,stdout:'77\n',stderr:'partial scan'})).toThrow();
  expect(() => parseDarwinEvidenceForTest({disabled:'',serviceResults:[],systemExecutor:{status:113,stderr:'Could not find service'},holders:'',processes:'malformed',ownPid:1})).toThrow();
});

test('gate refuses nested transactions and asynchronous callbacks', () => {
  const {dir,db}=fixture();
  try {
    db.exec('BEGIN');
    expect(() => runOfflineGateForTest(db,dir,safe,()=>{})).toThrow();
    db.exec('ROLLBACK');
    expect(() => runOfflineGateForTest(db,dir,safe,(() => Promise.resolve()) as unknown as () => void)).toThrow();
  } finally { db.close(); rmSync(dir,{recursive:true,force:true}); }
});

test('detects reserved worker roles and rejects a loaded system executor', async () => {
  const {parseDarwinEvidenceForTest} = await import('../src/accounts/personal-tools/digital-twin/offline-upgrade-gate.ts');
  const disabled = ['serve','console','local-executor'].map(x => `"com.voxloom.${x}" => true`).join('\n');
  const absent = {status:113, stderr:'Could not find service'};
  const evidence = parseDarwinEvidenceForTest({disabled, serviceResults:[absent,absent,absent], systemExecutor:absent, holders:'', ownPid:1,
    processes:' 1 upgrade\n 22 /usr/local/bin/voxloom --runtime-process-personal-worker-v1\n 23 /usr/local/bin/voxloom --runtime-process-supervisor-v1\n'});
  expect(evidence.oldWorkers).toEqual([22,23]);
  expect(parseDarwinEvidenceForTest({disabled,serviceResults:[absent,absent,absent],systemExecutor:{status:0,stderr:''},holders:'',processes:' 1 upgrade',ownPid:1}).supported).toBe(false);
});

test('gate operates against the actual current schema without modifying it when refused', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'twin-real-schema-')));
  try {
    mkdirSync(join(root,'control'),{mode:0o700});
    const db = new Database(join(root, 'control/personal-tools.sqlite')); db.exec(SCHEMA_V35);
    try {
      const before = db.query('SELECT type,name,sql FROM sqlite_master ORDER BY type,name').all();
      expect(() => runOfflineGateForTest(db,root,()=>({...safe(),otherDatabaseHolders:[123]}),()=>db.exec('CREATE TABLE unexpected(x)'))).toThrow();
      expect(db.query('SELECT type,name,sql FROM sqlite_master ORDER BY type,name').all()).toEqual(before);
      expect(db.query('PRAGMA user_version').get()).toEqual({user_version:35});
      runOfflineGateForTest(db,root,safe,()=>{});
    } finally { db.close(); }
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test('WAL database headers are refused before a writable open', async () => {
  const {assertRollbackHeaderForTest} = await import('../src/accounts/personal-tools/digital-twin/offline-upgrade-gate.ts');
  const header = Buffer.alloc(100); header[18]=1; header[19]=1;
  expect(() => assertRollbackHeaderForTest(header)).not.toThrow();
  header[18]=2;
  expect(() => assertRollbackHeaderForTest(header)).toThrow();
  expect(() => assertRollbackHeaderForTest(Buffer.alloc(10))).toThrow();
});

test('older schemas check only work tables that existed at that version',()=>{
 const dir=mkdtempSync(join(tmpdir(),'twin-old-gate-')),db=new Database(join(dir,'db.sqlite'));
 try{db.exec('CREATE TABLE personal_provider_claims(released_at INTEGER); CREATE TABLE personal_process_intents(closed_at INTEGER); CREATE TABLE personal_runtime_claims(closed_at INTEGER); PRAGMA user_version=28');
  expect(()=>runOfflineGateForTest(db,dir,safe,()=>{})).not.toThrow();
  db.exec('DROP TABLE personal_process_intents');expect(()=>runOfflineGateForTest(db,dir,safe,()=>{})).toThrow();
 }finally{db.close();rmSync(dir,{recursive:true,force:true});}
});

test('schema36 instance active tasks also block migration',()=>{const {dir,db}=fixture();try{db.exec('CREATE TABLE twin_instance_active(task_id TEXT); INSERT INTO twin_instance_active VALUES(\'active\'); PRAGMA user_version=36');expect(()=>runOfflineGateForTest(db,dir,safe,()=>{})).toThrow();}finally{db.close();rmSync(dir,{recursive:true,force:true});}});

test('Linux evidence requires complete stopped and disabled user/system units and parses workers', async()=>{
 const gate=await import('../src/accounts/personal-tools/digital-twin/offline-upgrade-gate.ts');
 expect(typeof gate.parseLinuxEvidenceForTest).toBe('function');
 const unit='LoadState=loaded\nActiveState=inactive\nSubState=dead\nUnitFileState=disabled\n';
 const input={units:Array(8).fill(unit),holders:'77\n1',processes:'1 upgrade\n88 voxloom --runtime-process-worker\n99 voxloom local-executor',ownPid:1};
 expect(gate.parseLinuxEvidenceForTest(input)).toEqual({supported:true,servicesDisabledAndStopped:true,otherDatabaseHolders:[77],oldWorkers:[88,99]});
 for(const state of ['enabled','static','indirect','']) expect(gate.parseLinuxEvidenceForTest({...input,units:[unit.replace('disabled',state),...input.units.slice(1)]}).servicesDisabledAndStopped).toBe(false);
 expect(gate.parseLinuxEvidenceForTest({...input,units:[unit.replace('inactive','active'),...input.units.slice(1)]}).servicesDisabledAndStopped).toBe(false);
 expect(gate.parseLinuxEvidenceForTest({...input,units:input.units.slice(1)}).servicesDisabledAndStopped).toBe(false);
 expect(gate.parseLinuxEvidenceForTest({...input,units:Array(8).fill(unit.replace('disabled','masked'))}).servicesDisabledAndStopped).toBe(true);
 expect(gate.parseLinuxEvidenceForTest({...input,units:Array(8).fill('LoadState=not-found\nActiveState=inactive\nSubState=dead\nUnitFileState=\n')}).servicesDisabledAndStopped).toBe(true);
 expect(gate.parseLinuxEvidenceForTest({...input,units:[...input.units.slice(0,7),'Access denied']}).servicesDisabledAndStopped).toBe(false);
 expect(()=>gate.parseLinuxEvidenceForTest({...input,holders:'garbage'})).toThrow();
 expect(()=>gate.parseLinuxEvidenceForTest({...input,processes:''})).toThrow();
});
