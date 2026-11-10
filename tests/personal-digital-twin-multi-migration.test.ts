import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, realpathSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SCHEMA_V35 } from '../src/accounts/personal-tools/control-store.ts';
import { TwinStore } from '../src/accounts/personal-tools/digital-twin/store.ts';
import { runOfflineGateForTest } from '../src/accounts/personal-tools/digital-twin/offline-upgrade-gate.ts';
import { migrateTwins35To36, migrateTwins36To37, migrateTwins37To38 } from '../src/accounts/personal-tools/digital-twin/multi-migration.ts';
import { monitorFixture } from './helpers/twin-monitor.ts';
function open35(root:string) {
 mkdirSync(join(root,'control'),{mode:0o700});
 const db=new Database(join(root,'control/personal-tools.sqlite'));db.exec(SCHEMA_V35);
 return {digitalTwins:()=>new TwinStore(db,()=>true),close:()=>db.close()};
}
const owner='11111111-1111-4111-8111-111111111111';
const identity={ownerAccountId:owner,organizationId:'org',subjectId:'subject',generation:1};
const safe=()=>({supported:true,servicesDisabledAndStopped:true,otherDatabaseHolders:[],oldWorkers:[]});
test('schema36 to 37 adds disabled monitor defaults and one evaluation identity',()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-36-37-')));
 try {
  const control=open35(root);control.digitalTwins().saveConfig(owner,{agentId:'agent',identity},0);
  const [candidate]=control.digitalTwins().saveCandidates(identity,[{conversationId:'room',name:'群'}],10);
  const [group]=control.digitalTwins().selectGroups(identity,[candidate!.id],11);control.close();
  const db=new Database(join(root,'control/personal-tools.sqlite'));
  try {
   db.transaction(()=>{migrateTwins35To36(db);migrateTwins36To37(db);}).immediate();
   expect(db.query('PRAGMA user_version').get()).toEqual({user_version:37});
   expect(db.query('SELECT monitor_enabled,monitor_action FROM twin_groups WHERE id=?').get(group!.id)).toEqual({monitor_enabled:0,monitor_action:'prompt'});
   expect(db.query<{sql:string},[]>("SELECT sql FROM sqlite_master WHERE name='twin_monitor_evaluations'").get()!.sql).toContain('UNIQUE(twin_id,identity_json,conversation_id,message_id)');
   expect(db.query<{sql:string},[]>("SELECT sql FROM sqlite_master WHERE name='twin_instance_triggers'").get()!.sql).toContain('content_monitor');
  } finally {db.close();}
 } finally {rmSync(root,{recursive:true,force:true});}
});

test('schema37 upgrades to 38 through the trusted offline dispatcher',async()=>{
 const {migratePersonalControlToCurrent}=await import('../src/accounts/personal-tools/control-store.ts');
 const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-37-38-')));
 try {
  mkdirSync(join(root,'control'),{mode:0o700});
  const db=new Database(join(root,'control/personal-tools.sqlite'));db.exec(SCHEMA_V35);
  db.transaction(()=>{migrateTwins35To36(db);migrateTwins36To37(db);}).immediate();
  try {
   runOfflineGateForTest(db,root,safe,()=>migratePersonalControlToCurrent(db));
   expect(db.query('PRAGMA user_version').get()).toEqual({user_version:38});
   expect(db.query("SELECT name FROM sqlite_master WHERE name='twin_instance_instructions'").get()).toEqual({name:'twin_instance_instructions'});
  } finally {db.close();}
 } finally {rmSync(root,{recursive:true,force:true});}
});

test('schema37 to38 adds empty twin instructions and preserves existing configuration',()=>{
 const f=monitorFixture();
 try {
  f.db.transaction(()=>migrateTwins37To38(f.db)).immediate();
  expect(f.db.query('PRAGMA user_version').get()).toEqual({user_version:38});
  const current=f.instances.get(f.identity.ownerAccountId,f.instance.id)!;
  expect(current.additionalInstructions).toBe('');
  expect(current.name).toBe(f.instance.name);
  expect(current.agentId).toBe(f.instance.agentId);
  const saved=f.instances.update(f.identity.ownerAccountId,f.instance.id,current.revision,{additionalInstructions:'关注发布和故障'});
  expect(saved.revision).toBe(current.revision+1);
  expect(saved.additionalInstructions).toBe('关注发布和故障');
  expect(f.instances.get(f.identity.ownerAccountId,f.instance.id)?.additionalInstructions).toBe('关注发布和故障');
 } finally {f.close();}
});

test('offline migration retains legacy config and gives it a stable instance identity',()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-35-migrate-')));
 try {
  const control=open35(root);
  control.digitalTwins().saveConfig(owner,{agentId:'agent',identity},0);
  const [candidate]=control.digitalTwins().saveCandidates(identity,[{conversationId:'room',name:'群'}],10);
  const [group]=control.digitalTwins().selectGroups(identity,[candidate!.id],11);
  control.digitalTwins().updateGroup(owner,group!.id,{triggerAliases:['kafe']},1);
  control.close();
  const db=new Database(join(root,'control/personal-tools.sqlite'));
  try {
   db.query('INSERT INTO twin_events(identity_json,conversation_id,message_id,sender_id) VALUES(?,?,?,?)').run(JSON.stringify(identity),'room','old','sender');
   db.query('INSERT INTO twin_events(identity_json,conversation_id,message_id,sender_id,triggered) VALUES(?,?,?,?,1)').run(JSON.stringify(identity),'room','done','sender');
   const old=db.query('SELECT * FROM twin_configs').all();
   runOfflineGateForTest(db,root,safe,()=>migrateTwins35To36(db));
   expect(db.query('PRAGMA user_version').get()).toEqual({user_version:36});
   expect(db.query('SELECT * FROM twin_configs').all()).toEqual(old);
   const instance=db.query('SELECT i.owner,i.agent_id,i.enabled,i.revision FROM twin_instances i JOIN twin_legacy_defaults d ON d.twin_id=i.id').get();
   expect(instance).toEqual({owner,agent_id:'agent',enabled:0,revision:1});
   expect(db.query('SELECT id,revision,trigger_aliases_json,alias_override_json FROM twin_groups').get()).toEqual({id:group!.id,revision:2,trigger_aliases_json:'[\"kafe\"]',alias_override_json:'[\"kafe\"]'});
   expect(db.query('SELECT state,first_intake FROM twin_route_receipts ORDER BY message_id').all()).toEqual([{state:'legacy_routed',first_intake:null},{state:'legacy_time_unknown',first_intake:null}]);
   expect(db.query("SELECT sender_id,message_json FROM twin_events WHERE message_id='old'").get()).toEqual({sender_id:'',message_json:null});
   expect(new TwinStore(db,()=>true).hasLegacyCoverageGap(owner)).toBe(true);
  } finally {db.close();}
 } finally {rmSync(root,{recursive:true,force:true});}
});

test('instance CRUD isolates owners and enforces revisions and disabled creation', async ()=>{
 const {TwinInstances} = await import('../src/accounts/personal-tools/digital-twin/instances.ts');
 const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-instances-')));
 try {
  const control=open35(root); control.close();
  const db=new Database(join(root,'control/personal-tools.sqlite'));
  try {
   runOfflineGateForTest(db,root,safe,()=>migrateTwins35To36(db));
   const store=new TwinInstances(db,()=>true);
   const item=store.create(owner,{name:'小助手',agentId:'a',identity,defaultAliases:['Helper']});
   expect(item).toMatchObject({name:'小助手',enabled:false,revision:1,defaultAliases:['helper'],archivedAt:null});
   expect(store.list(owner)).toHaveLength(1);
   expect(store.get('22222222-2222-4222-8222-222222222222',item.id)).toBeNull();
   expect(()=>store.update(owner,item.id,0,{name:'wrong'})).toThrow();
   const renamed=store.update(owner,item.id,1,{name:'新名字'});
   expect(renamed).toMatchObject({name:'新名字',revision:2});
   expect(store.archive(owner,item.id,2,123)).toMatchObject({enabled:false,archivedAt:123,revision:3});
  } finally {db.close();}
 } finally {rmSync(root,{recursive:true,force:true});}
});

test('inherited aliases conflict atomically across enabled twins in one conversation',async()=>{
 const {TwinInstances}=await import('../src/accounts/personal-tools/digital-twin/instances.ts');
 const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-collision-')));
 try {const control=open35(root);control.close();const db=new Database(join(root,'control/personal-tools.sqlite'));
  try {runOfflineGateForTest(db,root,safe,()=>migrateTwins35To36(db));const store=new TwinInstances(db,()=>true);
   const a=store.create(owner,{name:'A',agentId:'a',identity,defaultAliases:['a']});const b=store.create(owner,{name:'B',agentId:'b',identity,defaultAliases:['b']});
   db.query('UPDATE twin_instances SET enabled=1 WHERE id IN (?,?)').run(a.id,b.id);
   const insert=db.query(`INSERT INTO twin_groups(id,owner,identity_json,organization_id,subject_id,generation,conversation_id,name,enabled,reply_mode,scope_json,revision,twin_id) VALUES(?,?,?,?,?,?,?,?,1,'approval','{}',1,?)`);
   insert.run('ga',owner,JSON.stringify(identity),'org','subject',1,'room','R',a.id);insert.run('gb',owner,JSON.stringify(identity),'org','subject',1,'room','R',b.id);
   expect(()=>store.update(owner,b.id,1,{defaultAliases:['A']})).toThrow();
   expect(store.get(owner,b.id)?.defaultAliases).toEqual(['b']);
   expect(store.get(owner,b.id)?.revision).toBe(1);
  } finally {db.close();}
 } finally {rmSync(root,{recursive:true,force:true});}
});

test('migration rejects orphan groups without modifying the old schema',()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-orphan-')));
 try {const control=open35(root);const s=control.digitalTwins();s.saveConfig(owner,{agentId:'a',identity},0);const [c]=s.saveCandidates(identity,[{conversationId:'r',name:'R'}],1);s.selectGroups(identity,[c!.id],2);control.close();const db=new Database(join(root,'control/personal-tools.sqlite'));
  try {db.exec('DELETE FROM twin_configs');expect(()=>runOfflineGateForTest(db,root,safe,()=>migrateTwins35To36(db))).toThrow();expect(db.query('PRAGMA user_version').get()).toEqual({user_version:35});expect(db.query('SELECT count(*) AS n FROM twin_groups').get()).toEqual({n:1});}
  finally{db.close();}
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('switching default receiver invalidates the previous binding revision',async()=>{
 const {TwinInstances}=await import('../src/accounts/personal-tools/digital-twin/instances.ts');const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-default-')));
 try {const c=open35(root);c.close();const db=new Database(join(root,'control/personal-tools.sqlite'));
  try {runOfflineGateForTest(db,root,safe,()=>migrateTwins35To36(db));const s=new TwinInstances(db,()=>true);const a=s.create(owner,{name:'A',agentId:'a',identity,defaultAliases:['a']});const b=s.create(owner,{name:'B',agentId:'b',identity,defaultAliases:['b']});
   const insert=db.query(`INSERT INTO twin_groups(id,owner,identity_json,organization_id,subject_id,generation,conversation_id,name,enabled,reply_mode,scope_json,revision,twin_id,default_receiver) VALUES(?,?,?,?,?,?,?,?,0,'approval','{}',1,?,?)`);
   insert.run('ga',owner,JSON.stringify(identity),'org','subject',1,'room','R',a.id,1);insert.run('gb',owner,JSON.stringify(identity),'org','subject',1,'room','R',b.id,0);
   s.updateGroupRouting(owner,b.id,'gb',1,{defaultReceiver:true});
   expect(()=>s.updateGroupRouting(owner,a.id,'ga',1,{defaultReceiver:true})).toThrow();
   expect(db.query('SELECT id,revision,default_receiver FROM twin_groups ORDER BY id').all()).toEqual([{id:'ga',revision:2,default_receiver:0},{id:'gb',revision:2,default_receiver:1}]);
  }finally{db.close();}
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('migration associates legacy active task and draft without rewriting authority bytes',()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-task-map-')));
 try {const c=open35(root);c.digitalTwins().saveConfig(owner,{agentId:'a',identity},0);c.close();const db=new Database(join(root,'control/personal-tools.sqlite'));
  try {const auth='{"old":"capture"}';db.query('INSERT INTO twin_drafts(id,task_id,owner,identity_json,conversation_id,trigger_message_id,status,revision,draft_json) VALUES(?,?,?,?,?,?,?,?,?)').run('draft','task',owner,JSON.stringify(identity),'room','msg','unknown',1,auth);
   runOfflineGateForTest(db,root,safe,()=>migrateTwins35To36(db));
   expect(db.query('SELECT draft_json,status FROM twin_drafts').get()).toEqual({draft_json:auth,status:'unknown'});
   expect(db.query('SELECT task_id,twin_id FROM twin_legacy_task_owners').get()).toEqual({task_id:'task',twin_id:db.query<{twin_id:string},[]>('SELECT twin_id FROM twin_legacy_defaults').get()!.twin_id});
  }finally{db.close();}
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('disabled binding may hold conflicting alias draft but enabling rejects it',async()=>{
 const {TwinInstances}=await import('../src/accounts/personal-tools/digital-twin/instances.ts');const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-override-')));
 try{const c=open35(root);c.close();const db=new Database(join(root,'control/personal-tools.sqlite'));
  try{runOfflineGateForTest(db,root,safe,()=>migrateTwins35To36(db));const s=new TwinInstances(db,()=>true);const a=s.create(owner,{name:'A',agentId:'a',identity,defaultAliases:['a']});const b=s.create(owner,{name:'B',agentId:'b',identity,defaultAliases:['b']});db.query('UPDATE twin_instances SET enabled=1').run();
   const insert=db.query(`INSERT INTO twin_groups(id,owner,identity_json,organization_id,subject_id,generation,conversation_id,name,enabled,reply_mode,scope_json,revision,twin_id) VALUES(?,?,?,?,?,?,?,?,?,'approval','{}',1,?)`);
   insert.run('ga',owner,JSON.stringify(identity),'org','subject',1,'room','R',1,a.id);insert.run('gb',owner,JSON.stringify(identity),'org','subject',1,'room','R',0,b.id);
   s.updateGroupRouting(owner,b.id,'gb',1,{aliasOverride:['A']});
   expect(()=>s.updateGroupRouting(owner,b.id,'gb',2,{enabled:true})).toThrow();
   expect(db.query('SELECT enabled,revision,alias_override_json FROM twin_groups WHERE id=\'gb\'').get()).toEqual({enabled:0,revision:2,alias_override_json:'["a"]'});
  }finally{db.close();}
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('migration callback failure rolls back schema and retry is idempotent',()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-rollback-')));
 try{const c=open35(root);c.digitalTwins().saveConfig(owner,{agentId:'a',identity},0);c.close();const db=new Database(join(root,'control/personal-tools.sqlite'));
  try{const before=db.query('SELECT type,name,sql FROM sqlite_master ORDER BY type,name').all();expect(()=>runOfflineGateForTest(db,root,safe,()=>{migrateTwins35To36(db);throw Error('abort');})).toThrow();
   expect(db.query('SELECT type,name,sql FROM sqlite_master ORDER BY type,name').all()).toEqual(before);expect(db.query('PRAGMA user_version').get()).toEqual({user_version:35});
   runOfflineGateForTest(db,root,safe,()=>migrateTwins35To36(db));const defaults=db.query('SELECT * FROM twin_legacy_defaults').all();
   runOfflineGateForTest(db,root,safe,()=>migrateTwins35To36(db));expect(db.query('SELECT * FROM twin_legacy_defaults').all()).toEqual(defaults);
  }finally{db.close();}
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('legacy singleton updates remain bound to the persistent default instance',async()=>{
 const {TwinStore}=await import('../src/accounts/personal-tools/digital-twin/store.ts');const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-adapter-')));
 try{const c=open35(root);c.digitalTwins().saveConfig(owner,{agentId:'a',identity},0);c.close();const db=new Database(join(root,'control/personal-tools.sqlite'));
  try{runOfflineGateForTest(db,root,safe,()=>migrateTwins35To36(db));const legacyId=db.query<{twin_id:string},[]>('SELECT twin_id FROM twin_legacy_defaults').get()!.twin_id;const s=new TwinStore(db,()=>true);
   s.saveConfig(owner,{agentId:'b',identity},1);
   expect(db.query('SELECT id,agent_id,revision FROM twin_instances WHERE id=?').get(legacyId)).toEqual({id:legacyId,agent_id:'b',revision:2});
  }finally{db.close();}
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('instance updates and archive fence the legacy singleton adapter',async()=>{
 const {TwinInstances}=await import('../src/accounts/personal-tools/digital-twin/instances.ts');const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-legacy-adapter-')));
 try{const c=open35(root);c.digitalTwins().saveConfig(owner,{agentId:'a',identity},0);c.close();const db=new Database(join(root,'control/personal-tools.sqlite'));
  try{runOfflineGateForTest(db,root,safe,()=>migrateTwins35To36(db));const s=new TwinInstances(db,()=>true),id=s.legacyDefaultId(owner)!;
   s.update(owner,id,1,{agentId:'b'});expect(db.query('SELECT agent_id,revision FROM twin_configs').get()).toEqual({agent_id:'b',revision:2});
   s.archive(owner,id,2,99);expect(db.query('SELECT enabled,revision FROM twin_configs').get()).toEqual({enabled:0,revision:3});
  }finally{db.close();}
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('legacy group operations remain scoped to the default instance and respect sibling aliases',async()=>{
 const {TwinStore}=await import('../src/accounts/personal-tools/digital-twin/store.ts');const {TwinInstances}=await import('../src/accounts/personal-tools/digital-twin/instances.ts');const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-legacy-group-')));
 try{const c=open35(root);const old=c.digitalTwins();old.saveConfig(owner,{agentId:'a',identity},0);const [candidate]=old.saveCandidates(identity,[{conversationId:'room',name:'R'}],1);const [group]=old.selectGroups(identity,[candidate!.id],2);c.close();const db=new Database(join(root,'control/personal-tools.sqlite'));
  try{runOfflineGateForTest(db,root,safe,()=>migrateTwins35To36(db));const s=new TwinStore(db,()=>true),is=new TwinInstances(db,()=>true);const b=is.create(owner,{name:'B',agentId:'b',identity,defaultAliases:['b']});db.query('UPDATE twin_instances SET enabled=1').run();
   db.query(`INSERT INTO twin_groups(id,owner,identity_json,organization_id,subject_id,generation,conversation_id,name,enabled,reply_mode,scope_json,revision,twin_id) VALUES('gb',?,?,?,?,?,?,?,1,'approval','{}',1,?)`).run(owner,JSON.stringify(identity),'org','subject',1,'room','R',b.id);
   expect(s.listGroups(owner).map(g=>g.id)).toEqual([group!.id]);
   expect(()=>s.updateGroup(owner,group!.id,{enabled:true,triggerAliases:['b']},1)).toThrow();
  }finally{db.close();}
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('legacy select creates a binding belonging to its persistent instance',async()=>{
 const {TwinStore}=await import('../src/accounts/personal-tools/digital-twin/store.ts');const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-select-')));
 try {const c=open35(root);c.digitalTwins().saveConfig(owner,{agentId:'a',identity},0);c.close();const db=new Database(join(root,'control/personal-tools.sqlite'));
  try {runOfflineGateForTest(db,root,safe,()=>migrateTwins35To36(db));const s=new TwinStore(db,()=>true);const [candidate]=s.saveCandidates(identity,[{conversationId:'room',name:'R'}],1);const [group]=s.selectGroups(identity,[candidate!.id],2);
   expect(db.query('SELECT twin_id FROM twin_groups WHERE id=?').get(group!.id)).toEqual(db.query('SELECT twin_id FROM twin_legacy_defaults WHERE owner=?').get(owner));
  }finally{db.close();}
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('malformed enabled values cannot bypass instance admission',async()=>{
 const {TwinInstances}=await import('../src/accounts/personal-tools/digital-twin/instances.ts');const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-input-')));
 try{const c=open35(root);c.close();const db=new Database(join(root,'control/personal-tools.sqlite'));
  try{runOfflineGateForTest(db,root,safe,()=>migrateTwins35To36(db));const s=new TwinInstances(db,()=>true),item=s.create(owner,{name:'A',agentId:'a',identity,defaultAliases:['a']});
   for(const value of [1,'1',null]) expect(()=>s.update(owner,item.id,1,{enabled:value} as never)).toThrow();
   expect(s.get(owner,item.id)).toMatchObject({enabled:false,revision:1});
  }finally{db.close();}
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('migration associates legacy twin tasks even without a draft',()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-undrafted-')));
 try{const c=open35(root);c.digitalTwins().saveConfig(owner,{agentId:'a',identity},0);c.close();const db=new Database(join(root,'control/personal-tools.sqlite'));
  try{db.query(`INSERT INTO personal_requests(request_id,user_id,source_key,idempotency_key,admission_json,source_json,agent_json,input,input_digest,policy_json,catalog_revision,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run('task-no-draft',owner,'source','idem','{}','{"provider":"digital_twin"}','{}','','digest','{}',1,1);
   runOfflineGateForTest(db,root,safe,()=>migrateTwins35To36(db));expect(db.query('SELECT task_id FROM twin_legacy_task_owners').get()).toEqual({task_id:'task-no-draft'});
  }finally{db.close();}
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('legacy config and group canonical hashes remain byte-identical after migration',async()=>{
 const {createHash}=await import('node:crypto');const hash=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-hash-')));
 try{const c=open35(root),s=c.digitalTwins();s.saveConfig(owner,{agentId:'a',identity},0);const [candidate]=s.saveCandidates(identity,[{conversationId:'r',name:'R'}],1);s.selectGroups(identity,[candidate!.id],2);
  const configHash=hash(s.getConfig(owner)),groupHash=hash(s.listGroups(owner)[0]);c.close();const db=new Database(join(root,'control/personal-tools.sqlite'));
  try{runOfflineGateForTest(db,root,safe,()=>migrateTwins35To36(db));const migrated=new TwinStore(db,()=>true);expect(hash(migrated.getConfig(owner))).toBe(configHash);expect(hash(migrated.listGroups(owner)[0])).toBe(groupHash);}
  finally{db.close();}
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('migration preserves catchup baseline and queued trigger fields exactly',()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-queue-')));
 try{const c=open35(root),s=c.digitalTwins();s.saveConfig(owner,{agentId:'a',identity},0);const [candidate]=s.saveCandidates(identity,[{conversationId:'r',name:'R'}],1);const [group]=s.selectGroups(identity,[candidate!.id],2);c.close();const db=new Database(join(root,'control/personal-tools.sqlite'));
  try{const ident=JSON.stringify(identity);db.query('INSERT INTO twin_self_catchup VALUES(?,?,?,?,?,?,?,?,?,?)').run(group!.id,owner,ident,'epoch',12,13,3,null,'active','["baseline"]');
   db.query('INSERT INTO twin_triggers(identity_json,conversation_id,message_id,message_json,created_at,agent_id,scope_fingerprint,agent_revision,trigger_reason) VALUES(?,?,?,?,?,?,?,?,?)').run(ident,'r','m','{"text":"hello"}',44,'a','scope',7,'text_alias');
   const before=[db.query('SELECT * FROM twin_self_catchup').all(),db.query('SELECT * FROM twin_triggers').all()];runOfflineGateForTest(db,root,safe,()=>migrateTwins35To36(db));
   expect([db.query('SELECT * FROM twin_self_catchup').all(),db.query('SELECT * FROM twin_triggers').all()]).toEqual(before);
   expect(db.query('SELECT epoch,enabled_at,through_ms,revision,reason,state,baseline_ids FROM twin_instance_catchup').get()).toEqual(db.query('SELECT epoch,enabled_at,through_ms,revision,reason,state,baseline_ids FROM twin_self_catchup').get());
  }finally{db.close();}
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('group routing rejects unknown patch keys without revising the binding',async()=>{
 const {TwinInstances}=await import('../src/accounts/personal-tools/digital-twin/instances.ts');const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-group-input-')));
 try{const c=open35(root);c.digitalTwins().saveConfig(owner,{agentId:'a',identity},0);const [cand]=c.digitalTwins().saveCandidates(identity,[{conversationId:'r',name:'R'}],1);const [g]=c.digitalTwins().selectGroups(identity,[cand!.id],2);c.close();const db=new Database(join(root,'control/personal-tools.sqlite'));
  try{runOfflineGateForTest(db,root,safe,()=>migrateTwins35To36(db));const s=new TwinInstances(db,()=>true),id=s.legacyDefaultId(owner)!;expect(()=>s.updateGroupRouting(owner,id,g!.id,1,{unknown:true} as never)).toThrow();expect(db.query('SELECT revision FROM twin_groups').get()).toEqual({revision:1});}
  finally{db.close();}
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('updating inherited aliases updates the legacy projection and binding revision',async()=>{
 const {TwinInstances}=await import('../src/accounts/personal-tools/digital-twin/instances.ts');const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-inherited-alias-')));
 try{const c=open35(root);c.digitalTwins().saveConfig(owner,{agentId:'a',identity},0);const [cand]=c.digitalTwins().saveCandidates(identity,[{conversationId:'r',name:'R'}],1);const [g]=c.digitalTwins().selectGroups(identity,[cand!.id],2);c.close();const db=new Database(join(root,'control/personal-tools.sqlite'));
  try{runOfflineGateForTest(db,root,safe,()=>migrateTwins35To36(db));const s=new TwinInstances(db,()=>true),id=s.legacyDefaultId(owner)!;s.updateGroupRouting(owner,id,g!.id,1,{aliasOverride:null});s.update(owner,id,1,{defaultAliases:['new']});expect(new TwinStore(db,()=>true).listGroups(owner).find(x=>x.id===g!.id)).toMatchObject({triggerAliases:['new'],revision:3});expect(s.listGroups(owner,id)[0]).toMatchObject({triggerAliases:['new'],revision:3});}
  finally{db.close();}
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('late mention never revives a legacy raw message without trustworthy intake time',()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-no-revive-')));
 try{const c=open35(root),s=c.digitalTwins();s.saveConfig(owner,{agentId:'a',identity},0);s.saveConfig(owner,{agentId:'a',identity,enabled:true},1);const [candidate]=s.saveCandidates(identity,[{conversationId:'r',name:'R'}],1);const [group]=s.selectGroups(identity,[candidate!.id],2);s.updateGroup(owner,group!.id,{enabled:true},1);c.close();const db=new Database(join(root,'control/personal-tools.sqlite'));
  try{db.query('INSERT INTO twin_events(identity_json,conversation_id,message_id,sender_id,message_json) VALUES(?,?,?,?,?)').run(JSON.stringify(identity),'r','old','someone',JSON.stringify({type:'message',conversationId:'r',messageId:'old',senderId:'someone',text:'hello'}));
   runOfflineGateForTest(db,root,safe,()=>migrateTwins35To36(db));const migrated=new TwinStore(db,()=>true);
   expect(migrated.ingest(identity,{type:'mention',conversationId:'r',messageId:'old',senderId:'someone',text:'hello'},'self',100,1)).toBeNull();expect(migrated.pendingTriggers(identity)).toEqual([]);
  }finally{db.close();}
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('legacy catchup sync cannot delete sibling baseline',async()=>{
 const {TwinInstances}=await import('../src/accounts/personal-tools/digital-twin/instances.ts');const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-sibling-baseline-')));
 try{const c=open35(root);c.digitalTwins().saveConfig(owner,{agentId:'a',identity},0);c.close();const db=new Database(join(root,'control/personal-tools.sqlite'));
  try{runOfflineGateForTest(db,root,safe,()=>migrateTwins35To36(db));const instances=new TwinInstances(db,()=>true),b=instances.create(owner,{name:'B',agentId:'b',identity,defaultAliases:['b']});
   db.query(`INSERT INTO twin_groups(id,owner,identity_json,organization_id,subject_id,generation,conversation_id,name,enabled,reply_mode,scope_json,revision,twin_id) VALUES('gb',?,?,?,?,?,?,?,0,'approval','{}',1,?)`).run(owner,JSON.stringify(identity),'org','subject',1,'r','R',b.id);
   db.query('INSERT INTO twin_self_catchup VALUES(?,?,?,?,?,?,?,?,?,?)').run('gb',owner,JSON.stringify(identity),'epoch',1,2,1,null,'active','[]');new TwinStore(db,()=>true).selfCatchup().sync(owner,10);
   expect(db.query('SELECT group_id,epoch FROM twin_self_catchup').get()).toEqual({group_id:'gb',epoch:'epoch'});
   expect(new TwinStore(db,()=>true).selfCatchup().status(owner)).toEqual([]);
  }finally{db.close();}
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('offline upgrade retains the historical v34-to-v35 chain before schema38',async()=>{
 const {migratePersonalControlToCurrent}=await import('../src/accounts/personal-tools/control-store.ts');const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-v34-chain-')));
 try{const c=open35(root);c.digitalTwins().saveConfig(owner,{agentId:'a',identity},0);c.close();const db=new Database(join(root,'control/personal-tools.sqlite'));
  try{db.exec('DROP TABLE twin_self_catchup; PRAGMA user_version=34');runOfflineGateForTest(db,root,safe,()=>migratePersonalControlToCurrent(db));
   expect(db.query('PRAGMA user_version').get()).toEqual({user_version:38});expect(db.query('SELECT agent_id FROM twin_configs').get()).toEqual({agent_id:'a'});expect(db.query("SELECT name FROM sqlite_master WHERE name='twin_self_catchup'").get()).toEqual({name:'twin_self_catchup'});
  }finally{db.close();}
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('versioned delivery authority is scoped to its instance and fenced by archive',async()=>{
 const {TwinInstances}=await import('../src/accounts/personal-tools/digital-twin/instances.ts');const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-authority-')));
 try{const c=open35(root);c.digitalTwins().saveConfig(owner,{agentId:'old',identity},0);c.close();const db=new Database(join(root,'control/personal-tools.sqlite'));
  try{runOfflineGateForTest(db,root,safe,()=>migrateTwins35To36(db));const instances=new TwinInstances(db,()=>true),b=instances.create(owner,{name:'B',agentId:'b',identity,defaultAliases:['b']});db.query('UPDATE twin_instances SET enabled=1 WHERE id=?').run(b.id);
   const scope=JSON.stringify({plugins:[],mcp:[],confirmations:[],skills:{items:[],maxLevel:'read'},fingerprint:'fp'});
   db.query(`INSERT INTO twin_groups(id,owner,identity_json,organization_id,subject_id,generation,conversation_id,name,enabled,reply_mode,scope_json,revision,twin_id) VALUES('gb',?,?,?,?,?,?,?,1,'automatic',?,1,?)`).run(owner,JSON.stringify(identity),'org','subject',1,'room','R',scope,b.id);
   const draft:any={taskId:'task-b',authority:{version:2,twinId:b.id,identity,conversationId:'room',triggerMessageId:'m',senderId:'s',groupId:'gb',configRevision:1,groupRevision:1,replyMode:'automatic',agentId:'b',agentRevision:1,scopeFingerprint:'fp'}};
   const store=new TwinStore(db,()=>true);expect(store.deliveryCurrent(draft)).toBe(true);expect(store.deliveryCurrent({...draft,authority:{...draft.authority,twinId:instances.legacyDefaultId(owner)}})).toBe(false);
   instances.archive(owner,b.id,1,42);expect(store.deliveryCurrent(draft)).toBe(false);
  }finally{db.close();}
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('migrated legacy draft remains current until its group permission is revoked',()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-legacy-authority-')));
 try{const c=open35(root),s=c.digitalTwins();s.saveConfig(owner,{agentId:'a',identity},0);const config=s.saveConfig(owner,{agentId:'a',identity,enabled:true},1);const [candidate]=s.saveCandidates(identity,[{conversationId:'room',name:'R'}],1);const [g0]=s.selectGroups(identity,[candidate!.id],2);const g=s.updateGroup(owner,g0!.id,{enabled:true},1);const draft:any={id:'draft',taskId:'old-task',authority:{identity,conversationId:'room',triggerMessageId:'m',senderId:'member',groupId:g.id,configRevision:config.revision,groupRevision:g.revision,replyMode:g.replyMode,agentId:'a',agentRevision:1,scopeFingerprint:g.shareScope.fingerprint},text:'result',status:'unknown',revision:1};s.insertDelivery(draft);c.close();const db=new Database(join(root,'control/personal-tools.sqlite'));
  try{runOfflineGateForTest(db,root,safe,()=>migrateTwins35To36(db));const migrated=new TwinStore(db,()=>true);expect(migrated.deliveryCurrent(draft)).toBe(true);expect(migrated.deliveryCurrent({...draft,taskId:'unmapped'})).toBe(false);migrated.updateGroup(owner,g.id,{enabled:false},g.revision);expect(migrated.deliveryCurrent(draft)).toBe(false);}
  finally{db.close();}
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('candidate selection is instance scoped and new groups inherit aliases without permission',async()=>{
 const {TwinInstances}=await import('../src/accounts/personal-tools/digital-twin/instances.ts');const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-candidate-scope-')));
 try{const c=open35(root);c.close();const db=new Database(join(root,'control/personal-tools.sqlite'));
  try{runOfflineGateForTest(db,root,safe,()=>migrateTwins35To36(db));const s=new TwinInstances(db,()=>true),a=s.create(owner,{name:'A',agentId:'a',identity,defaultAliases:['a']}),b=s.create(owner,{name:'B',agentId:'b',identity,defaultAliases:['b']});const [candidate]=s.saveCandidates(owner,a.id,[{conversationId:'room',name:'R'}],10);expect(()=>s.selectGroups(owner,b.id,[candidate!.id],11)).toThrow();const [g]=s.selectGroups(owner,a.id,[candidate!.id],11);expect(g).toMatchObject({twinId:a.id,enabled:false,aliasOverride:null,triggerAliases:['a'],hostExecutionAuthorized:false,defaultReceiver:false});}finally{db.close();}
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('instance group edits apply revisioned consent and isolated effective aliases',async()=>{
 const {TwinInstances}=await import('../src/accounts/personal-tools/digital-twin/instances.ts');const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-group-edit-')));
 try{const c=open35(root);c.close();const db=new Database(join(root,'control/personal-tools.sqlite'));try{runOfflineGateForTest(db,root,safe,()=>migrateTwins35To36(db));const s=new TwinInstances(db,()=>true),a=s.create(owner,{name:'A',agentId:'a',identity,defaultAliases:['a']});const [candidate]=s.saveCandidates(owner,a.id,[{conversationId:'r',name:'R'}],1);const [g]=s.selectGroups(owner,a.id,[candidate!.id],2);const changed=s.updateGroupRouting(owner,a.id,g!.id,1,{replyMode:'automatic',hostExecutionAuthorized:true,aliasOverride:['ALT']});expect(changed).toMatchObject({revision:2,replyMode:'automatic',hostExecutionAuthorized:true,aliasOverride:['alt'],triggerAliases:['alt']});expect(()=>s.updateGroupRouting(owner,a.id,g!.id,1,{enabled:true})).toThrow();}finally{db.close();}}finally{rmSync(root,{recursive:true,force:true});}
});

test('enabling instance requires host authorization and rejects alias conflicts atomically',async()=>{
 const {TwinInstances}=await import('../src/accounts/personal-tools/digital-twin/instances.ts');const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-enable-')));
 try{const c=open35(root);c.close();const db=new Database(join(root,'control/personal-tools.sqlite'));try{runOfflineGateForTest(db,root,safe,()=>migrateTwins35To36(db));const untrusted=new TwinInstances(db,()=>true),a=untrusted.create(owner,{name:'A',agentId:'a',identity,defaultAliases:['same']});expect(()=>untrusted.update(owner,a.id,1,{enabled:true})).toThrow();const trusted=new TwinInstances(db,()=>true,()=>true);expect(()=>trusted.update(owner,a.id,1,{enabled:true})).toThrow();db.query("INSERT INTO personal_accounts(user_id,provider,counter,revision,generation,state,identity_json) VALUES(?,'dws',1,1,1,'connected',?)").run(owner,JSON.stringify({organizationId:'org',subjectId:'subject'}));expect(trusted.update(owner,a.id,1,{enabled:true}).enabled).toBe(true);}finally{db.close();}}finally{rmSync(root,{recursive:true,force:true});}
});

test('legacy context is backfilled only to its persistent default binding',async()=>{
 const {TwinReceipts}=await import('../src/accounts/personal-tools/digital-twin/receipts.ts');const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-context-backfill-')));
 try{const c=open35(root),s=c.digitalTwins();s.saveConfig(owner,{agentId:'a',identity},0);s.saveConfig(owner,{agentId:'a',identity,enabled:true},1);const [candidate]=s.saveCandidates(identity,[{conversationId:'r',name:'R'}],1);const [group]=s.selectGroups(identity,[candidate!.id],2);s.updateGroup(owner,group!.id,{enabled:true},1);s.ingest(identity,{type:'message',conversationId:'r',messageId:'old-context',senderId:'member',text:'old'},'self',3,1);c.close();const db=new Database(join(root,'control/personal-tools.sqlite'));
  try{db.query("INSERT INTO personal_accounts(user_id,provider,counter,revision,generation,state,identity_json) VALUES(?,'dws',1,1,1,'connected',?)").run(owner,JSON.stringify({organizationId:'org',subjectId:'subject'}));runOfflineGateForTest(db,root,safe,()=>migrateTwins35To36(db));const twins=new (await import('../src/accounts/personal-tools/digital-twin/instances.ts')).TwinInstances(db,()=>true),legacy=twins.legacyDefaultId(owner)!,b=twins.create(owner,{name:'B',agentId:'b',identity,defaultAliases:['b']});const r=new TwinReceipts(db,()=>true,()=>1);expect(r.context(owner,legacy,identity,'r')).toMatchObject([{messageId:'old-context'}]);expect(r.context(owner,b.id,identity,'r')).toEqual([]);}
  finally{db.close();}
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('instance limit rejects creation atomically at 500',async()=>{const {TwinInstances}=await import('../src/accounts/personal-tools/digital-twin/instances.ts');const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-limit-')));try{const c=open35(root);c.close();const db=new Database(join(root,'control/personal-tools.sqlite'));try{runOfflineGateForTest(db,root,safe,()=>migrateTwins35To36(db));const s=new TwinInstances(db,()=>true),q=db.query('INSERT INTO twin_instances VALUES(?,?,?,?,?,0,1,?,NULL)');db.transaction(()=>{for(let i=0;i<500;i++)q.run(`id-${i}`,owner,'N','a',JSON.stringify(identity),'["a"]');})();expect(()=>s.create(owner,{name:'new',agentId:'a',identity,defaultAliases:['a']})).toThrow();expect(s.list(owner)).toHaveLength(500);}finally{db.close();}}finally{rmSync(root,{recursive:true,force:true});}});
