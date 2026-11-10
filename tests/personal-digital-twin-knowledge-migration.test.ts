import {expect,test} from 'bun:test';
import {Database} from 'bun:sqlite';
import {chmodSync,mkdtempSync,mkdirSync,readFileSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PersonalControlStore,SCHEMA_V35,migratePersonalControlToCurrent,personalTwinQuarantineMigration} from '../src/accounts/personal-tools/control-store.ts';
import {migrateTwins35To36,migrateTwins37To38,TWIN_MONITOR_SCHEMA,TWIN_INSTANCE_INSTRUCTION_SCHEMA} from '../src/accounts/personal-tools/digital-twin/multi-migration.ts';
import {migrateTwins36To37WithKnowledge,TWIN_KNOWLEDGE_SELECTION_SCHEMA} from '../src/accounts/personal-tools/digital-twin/offline-upgrade-gate.ts';
import {migrateTwins36To37,twin36MigrationPolicy} from '../src/accounts/personal-tools/digital-twin/knowledge-migration.ts';
import {TwinStore} from '../src/accounts/personal-tools/digital-twin/store.ts';
import {TwinInstances} from '../src/accounts/personal-tools/digital-twin/instances.ts';
import {runOfflineGateForTest} from '../src/accounts/personal-tools/digital-twin/offline-upgrade-gate.ts';

const owner='11111111-1111-4111-8111-111111111111';
const identity={ownerAccountId:owner,organizationId:'org',subjectId:'self',generation:1};
const safe=()=>({supported:true,servicesDisabledAndStopped:true,otherDatabaseHolders:[],oldWorkers:[]});
const scope={plugins:[],mcp:[],confirmations:[],skills:{items:[],maxLevel:'read' as const},knowledge:{items:['kb_old']}};

function seed36(path:string){
 const db=new Database(path);db.exec(SCHEMA_V35);
 const legacy=new TwinStore(db,()=>true);legacy.saveConfig(owner,{agentId:'agent',identity},0);
 const [candidate]=legacy.saveCandidates(identity,[{conversationId:'room',name:'群'}],1);
 const [selected]=legacy.selectGroups(identity,[candidate!.id],2);
 const group=legacy.updateGroup(owner,selected!.id,{shareScope:scope},1);
 const ident=JSON.stringify(identity);
 db.query('INSERT INTO twin_context(identity_json,conversation_id,message_id,message_json) VALUES(?,?,?,?)').run(ident,'room','context','{"messageId":"context"}');
 db.query('INSERT INTO twin_triggers(identity_json,conversation_id,message_id,message_json,created_at,agent_id,scope_fingerprint,agent_revision,trigger_reason) VALUES(?,?,?,?,?,?,?,?,?)').run(ident,'room','trigger','{"messageId":"trigger"}',3,'agent',group.shareScope.fingerprint,1,'platform_mention');
 db.query('INSERT INTO twin_drafts(id,task_id,owner,identity_json,conversation_id,trigger_message_id,status,revision,draft_json) VALUES(?,?,?,?,?,?,?,?,?)').run('draft','task',owner,ident,'room','trigger','pending',1,'{"authority":{"historical":true}}');
 db.transaction(()=>migrateTwins35To36(db)).immediate();
 const twinId=db.query<{twin_id:string},[string]>('SELECT twin_id FROM twin_legacy_defaults WHERE owner=?').get(owner)!.twin_id;
 db.query('INSERT INTO twin_instance_triggers(twin_id,group_id,identity_json,conversation_id,message_id,message_json,expires_at,config_revision,group_revision,agent_id,agent_revision,scope_fingerprint) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(twinId,group.id,ident,'room','instance-trigger','{"messageId":"instance-trigger"}',100,1,group.revision,'agent',1,group.shareScope.fingerprint);
 return {db,group};
}
function root36(){const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-knowledge-36-')));mkdirSync(join(root,'control'),{mode:0o700});const path=join(root,'control/personal-tools.sqlite');const seeded=seed36(path);chmodSync(path,0o600);return{root,path,...seeded};}
function rows(db:Database){return {
 group:db.query('SELECT * FROM twin_groups').all(),draft:db.query('SELECT * FROM twin_drafts').all(),trigger:db.query('SELECT * FROM twin_instance_triggers').all(),context:db.query('SELECT * FROM twin_instance_context').all(),legacyTasks:db.query('SELECT * FROM twin_legacy_task_owners').all(),legacyGroups:db.query('SELECT * FROM twin_legacy_authority_groups').all(),
};}
function hasKnowledge(db:Database){return db.query<{name:string},[]>('PRAGMA table_info(twin_instances)').all().some(column=>column.name==='knowledge_json');}

test('ordinary startup refuses schema36 without changing bytes; offline 36-to-38 preserves group authority and work',()=>{
 const f=root36();let db=f.db;
 try{
  const beforeRows=rows(db),beforeBytes=readFileSync(f.path);db.close();
  expect(beforeRows.draft).toHaveLength(1);expect(beforeRows.trigger).toHaveLength(1);expect(beforeRows.context).toHaveLength(1);
  expect(()=>PersonalControlStore.open(f.root,{isUserEnabled:()=>true})).toThrow();
  expect(readFileSync(f.path)).toEqual(beforeBytes);
  db=new Database(f.path);runOfflineGateForTest(db,f.root,safe,()=>{migrateTwins36To37WithKnowledge(db);migrateTwins37To38(db);});
  expect(db.query('PRAGMA user_version').get()).toEqual({user_version:38});
  expect(rows(db)).toEqual({...beforeRows,group:beforeRows.group.map(group=>({...(group as Record<string,unknown>),monitor_enabled:0,monitor_action:'prompt'})),trigger:beforeRows.trigger.map(trigger=>({...(trigger as Record<string,unknown>),evaluation_id:null,monitor_action:'prompt',trigger_reason:'platform_mention'}))});expect(hasKnowledge(db)).toBe(true);
  const instances=new TwinInstances(db,()=>true),instance=instances.list(owner)[0]!;
  expect(instance.knowledge).toEqual({mode:'inherit'});
  expect(instances.listGroups(owner,instance.id)[0]!.shareScope.knowledge).toEqual({items:['kb_old']});
  db.close();
  const reopened=PersonalControlStore.open(f.root,{isUserEnabled:()=>true});
  try{expect(reopened.twinInstances().get(owner,instance.id)?.knowledge).toEqual({mode:'inherit'});}finally{reopened.close();}
 }finally{try{db.close();}catch{}rmSync(f.root,{recursive:true,force:true});}
});

test('fresh stores reach 38 and new instances persist inherited knowledge',()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-knowledge-fresh-')));
 try{const control=PersonalControlStore.open(root,{isUserEnabled:()=>true});let id='';try{
  const created=control.twinInstances().create(owner,{name:'new',agentId:'agent',identity,defaultAliases:[]});id=created.id;
  expect(created.knowledge).toEqual({mode:'inherit'});
  expect(control.twinInstances().get(owner,created.id)).toEqual(created);
 }finally{control.close();}
  const db=new Database(join(root,'control/personal-tools.sqlite'),{readonly:true});try{expect(db.query('PRAGMA user_version').get()).toEqual({user_version:38});expect(db.query('SELECT knowledge_json FROM twin_instances WHERE id=?').get(id)).toEqual({knowledge_json:'{"mode":"inherit"}'});}finally{db.close();}
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('35-to-38 dispatcher reaches the combined current schema and historical 37 migration stays idempotent',()=>{
 const db=new Database(':memory:');db.exec(SCHEMA_V35);
 try{db.transaction(()=>migratePersonalControlToCurrent(db)).immediate();expect(db.query('PRAGMA user_version').get()).toEqual({user_version:38});expect(hasKnowledge(db)).toBe(true);
 }finally{db.close();}
 const historical=new Database(':memory:');historical.exec(SCHEMA_V35);
 try{historical.transaction(()=>{migrateTwins35To36(historical);migrateTwins36To37(historical);migrateTwins36To37(historical);}).immediate();
  expect(historical.query('PRAGMA user_version').get()).toEqual({user_version:37});expect(hasKnowledge(historical)).toBe(true);
 }finally{historical.close();}
});

test('an injected failure rolls back the added column and version; unsupported versions never migrate',()=>{
 const f=root36();try{const before=rows(f.db);
  expect(()=>runOfflineGateForTest(f.db,f.root,safe,()=>{migrateTwins36To37(f.db);throw Error('injected');})).toThrow('injected');
  expect(f.db.query('PRAGMA user_version').get()).toEqual({user_version:36});expect(hasKnowledge(f.db)).toBe(false);expect(rows(f.db)).toEqual(before);
  runOfflineGateForTest(f.db,f.root,safe,()=>migrateTwins36To37(f.db));const after=rows(f.db);
  runOfflineGateForTest(f.db,f.root,safe,()=>migrateTwins36To37(f.db));expect(rows(f.db)).toEqual(after);
  f.db.exec('PRAGMA user_version=38');expect(()=>runOfflineGateForTest(f.db,f.root,safe,()=>migrateTwins36To37(f.db))).toThrow('twin_upgrade_invalid_schema');
  expect(f.db.query('PRAGMA user_version').get()).toEqual({user_version:38});
 }finally{f.db.close();rmSync(f.root,{recursive:true,force:true});}
 const old=new Database(':memory:');try{old.exec(SCHEMA_V35);old.transaction(()=>{expect(()=>migrateTwins36To37(old)).toThrow('twin_upgrade_invalid_schema');}).immediate();expect(old.query('PRAGMA user_version').get()).toEqual({user_version:35});}finally{old.close();}
});

test('knowledge patch is strict, persistent and revisioned only when its value changes',()=>{
 const db=new Database(':memory:');db.exec(SCHEMA_V35);db.transaction(()=>{migrateTwins35To36(db);migrateTwins36To37(db);}).immediate();
 try{const store=new TwinInstances(db,()=>true),created=store.create(owner,{name:'A',agentId:'agent',identity,defaultAliases:['a']});
  expect(created.knowledge).toEqual({mode:'inherit'});
  const custom=store.update(owner,created.id,1,{knowledge:{mode:'custom',kbRefs:['kb_private','p:team/shared']}});
  expect(custom).toMatchObject({revision:2,knowledge:{mode:'custom',kbRefs:['kb_private','p:team/shared']}});
  expect(store.get(owner,created.id)).toEqual(custom);expect(store.list(owner)).toEqual([custom]);
  expect(store.update(owner,created.id,2,{knowledge:{mode:'custom',kbRefs:['kb_private','p:team/shared']}})).toEqual(custom);
  expect(()=>store.update(owner,created.id,1,{knowledge:{mode:'custom',kbRefs:[]}})).toThrow();
  for(const knowledge of [{mode:'custom',kbRefs:['kb_a'],extra:true},{mode:'inherit',kbRefs:[]},{mode:'custom',kbRefs:['bad ref']},{mode:'custom',kbRefs:['kb_a','kb_a']}])expect(()=>store.update(owner,created.id,2,{knowledge} as never)).toThrow();
  expect(store.get(owner,created.id)).toEqual(custom);
  const restored=store.update(owner,created.id,2,{knowledge:{mode:'inherit'}});expect(restored).toMatchObject({revision:3,knowledge:{mode:'inherit'}});
  expect(()=>store.update(owner,created.id,3,{knowledge:{mode:'custom',kbRefs:[]},unknown:true} as never)).toThrow();
 }finally{db.close();}
});

test('stored knowledge is schema-validated on every instance view',()=>{
 const db=new Database(':memory:');db.exec(SCHEMA_V35);db.transaction(()=>{migrateTwins35To36(db);migrateTwins36To37(db);}).immediate();
 try{const store=new TwinInstances(db,()=>true),created=store.create(owner,{name:'A',agentId:'agent',identity,defaultAliases:[]});
  for(const stored of ['null','{"mode":"custom","kbRefs":[],"extra":true}','{"mode":"custom","kbRefs":["bad ref"]}']){
   db.query('UPDATE twin_instances SET knowledge_json=? WHERE id=?').run(stored,created.id);
   expect(()=>store.get(owner,created.id)).toThrow();expect(()=>store.list(owner)).toThrow();
  }
 }finally{db.close();}
});

test('schema37 active instance work still refuses the offline gate without relaxing quiescence',()=>{
 const f=root36();try{runOfflineGateForTest(f.db,f.root,safe,()=>migrateTwins36To37(f.db));
  const twin=f.db.query<{id:string},[]>('SELECT id FROM twin_instances').get()!.id,ident=JSON.stringify(identity);
  f.db.query('INSERT INTO twin_instance_active(twin_id,identity_json,conversation_id,message_id,task_id) VALUES(?,?,?,?,?)').run(twin,ident,'room','active-message','active-task');
  expect(()=>runOfflineGateForTest(f.db,f.root,safe,()=>migrateTwins36To37(f.db))).toThrow('twin_upgrade_durable_work_outstanding');
  expect(f.db.query('PRAGMA user_version').get()).toEqual({user_version:37});
  expect(f.db.query('SELECT task_id FROM twin_instance_active').get()).toEqual({task_id:'active-task'});
 }finally{f.db.close();rmSync(f.root,{recursive:true,force:true});}
});

test('migration policy pins source and the complete descriptor ends at 38 without rewriting 35-to-36',()=>{
 expect(twin36MigrationPolicy()).toEqual({migration:migrateTwins36To37.toString()});
 expect(personalTwinQuarantineMigration.policy.sourceVersions).toEqual([26,35,36,37,38]);
 expect(personalTwinQuarantineMigration.policy.targetVersion).toBe(38);
 expect(personalTwinQuarantineMigration.policy.versionMatrix.at(-1)).toEqual([37,38,{migration:migrateTwins37To38.toString(),schema:TWIN_INSTANCE_INSTRUCTION_SCHEMA}]);
 expect(personalTwinQuarantineMigration.policy.versionMatrix.at(-2)).toEqual([36,37,{migration:migrateTwins36To37WithKnowledge.toString(),schema:TWIN_MONITOR_SCHEMA,knowledge:twin36MigrationPolicy(),knowledgeSchema:TWIN_KNOWLEDGE_SELECTION_SCHEMA}]);
 expect(personalTwinQuarantineMigration.policy.versionMatrix.at(-3)).toEqual([35,36,personalTwinQuarantineMigration.policy.multi]);
 expect(personalTwinQuarantineMigration.policy.dispatcher).toBe(migratePersonalControlToCurrent.toString());
});

test('legacy v36 direct fixtures default to inherit without following legacy group subsets',()=>{
 const db=new Database(':memory:');db.exec(SCHEMA_V35);db.transaction(()=>migrateTwins35To36(db)).immediate();
 try{const store=new TwinInstances(db,()=>true),created=store.create(owner,{name:'A',agentId:'agent',identity,defaultAliases:[]});expect(created.knowledge).toEqual({mode:'inherit'});
  const [candidate]=store.saveCandidates(owner,created.id,[{conversationId:'room',name:'群'}],1),[group]=store.selectGroups(owner,created.id,[candidate!.id],2);
  expect(group!.shareScope.knowledge).toBeUndefined();
 }finally{db.close();}
});
