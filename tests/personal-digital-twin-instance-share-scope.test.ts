import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {SCHEMA_V35} from '../src/accounts/personal-tools/control-store.ts';
import {migrateTwins35To36,migrateTwins36To37} from '../src/accounts/personal-tools/digital-twin/multi-migration.ts';
import {TwinStore} from '../src/accounts/personal-tools/digital-twin/store.ts';
import {TwinInstances} from '../src/accounts/personal-tools/digital-twin/instances.ts';
import {normalizeTwinShareScope} from '../src/accounts/personal-tools/digital-twin/share-scope.ts';
import type {TwinShareSelection} from '../src/accounts/personal-tools/digital-twin/model.ts';
const owner='11111111-1111-4111-8111-111111111111',other='22222222-2222-4222-8222-222222222222';
const identity={ownerAccountId:owner,organizationId:'org',subjectId:'self',generation:1};
const selection=():TwinShareSelection=>({plugins:[{pluginId:'dws',confirmedLevel:'write',requestedLevel:'write'}],mcp:[],confirmations:[{item:'dws',level:'write',confirmedBy:{kind:'account',id:owner},confirmedAt:10,fingerprint:'proof'}],skills:{items:[{kind:'skill',name:'example-skill'}],maxLevel:'read'}});
function fixture(authorize:((...args:any[])=>boolean)|null=()=>true){const db=new Database(':memory:');db.exec(SCHEMA_V35);const legacy=new TwinStore(db,()=>true);legacy.saveConfig(owner,{agentId:'agent',identity},0);const [candidate]=legacy.saveCandidates(identity,[{conversationId:'room',name:'群'}],1);const [legacyGroup]=legacy.selectGroups(identity,[candidate!.id],2);const old=legacy.updateGroup(owner,legacyGroup!.id,{shareScope:selection()},1).shareScope;db.transaction(()=>{migrateTwins35To36(db);migrateTwins36To37(db);}).immediate();db.query("INSERT INTO personal_accounts(user_id,provider,counter,revision,generation,state,identity_json) VALUES(?,'dws',1,1,1,'connected',?)").run(owner,JSON.stringify({subjectId:'self',organizationId:'org',displayName:'Self'}));const instances=new TwinInstances(db,()=>true,()=>true,authorize??undefined),a=instances.list(owner)[0]!,b=instances.create(owner,{name:'B',agentId:'agent',identity,defaultAliases:['b']});const [c]=instances.saveCandidates(owner,b.id,[{conversationId:'room',name:'群'}],3);const [group]=instances.selectGroups(owner,b.id,[c!.id],4);return{db,instances,a,b,group:group!,legacyGroup:legacyGroup!,old};}
test('extracted normalizer preserves golden legacy fingerprint and strict validation',()=>{expect(normalizeTwinShareScope(selection()).fingerprint).toBe('012d7362323757d6e0d3d73eefdaaecc29214e2efc1845e4c4cea62676991a3e');for(const input of [{...selection(),fingerprint:'forged'},{...selection(),skills:{items:[{kind:'plugin',pluginId:'dws'}],maxLevel:'read'}},{...selection(),plugins:[{pluginId:'dws',confirmedLevel:'admin'}]}])expect(()=>normalizeTwinShareScope(input as any)).toThrow();});
test('knowledge sharing is optional, unique, bounded and part of the scope fingerprint',()=>{
 const base=normalizeTwinShareScope(selection()), withKb=normalizeTwinShareScope({...selection(),knowledge:{items:['kb_a','p:docs/manual']}});
 expect(withKb.knowledge?.items).toEqual(['kb_a','p:docs/manual']);
 expect(withKb.fingerprint).not.toBe(base.fingerprint);
 expect(()=>normalizeTwinShareScope({...selection(),knowledge:{items:['kb_a','kb_a']}})).toThrow();
 expect(()=>normalizeTwinShareScope({...selection(),knowledge:{items:Array.from({length:17},(_,i)=>'kb_'+i)}})).toThrow();
 expect(()=>normalizeTwinShareScope({...selection(),knowledge:{items:['bad ref']}})).toThrow();
});
test('legacy items-only knowledge keeps its exact JSON and golden fingerprint',()=>{
 const legacy=normalizeTwinShareScope({...selection(),knowledge:{items:['kb_a','p:docs/manual']}});
 expect(JSON.stringify(legacy)).toBe('{"plugins":[{"pluginId":"dws","confirmedLevel":"write","requestedLevel":"write"}],"mcp":[],"confirmations":[{"item":"dws","level":"write","confirmedBy":{"kind":"account","id":"11111111-1111-4111-8111-111111111111"},"confirmedAt":10,"fingerprint":"proof"}],"skills":{"items":[{"kind":"skill","name":"example-skill"}],"maxLevel":"read"},"knowledge":{"items":["kb_a","p:docs/manual"]},"fingerprint":"2db67537534f315ec096b2dfb8c9fdf9e91ed62887460b36e8d2893c1d07ec3a"}');
 expect(legacy.knowledge).toEqual({items:['kb_a','p:docs/manual']});
});
test('explicit knowledge modes are strict, valid KB refs and fingerprinted without rewriting legacy data',()=>{
 const legacy=normalizeTwinShareScope({...selection(),knowledge:{items:['kb_a']}});
 const explicit=normalizeTwinShareScope({...selection(),knowledge:{items:['kb_a'],mode:'subset'}});
 const follow=normalizeTwinShareScope({...selection(),knowledge:{items:[],mode:'follow_twin'}});
 expect(explicit.knowledge).toEqual({items:['kb_a'],mode:'subset'});
 expect(explicit.fingerprint).not.toBe(legacy.fingerprint);
 expect(follow.knowledge).toEqual({items:[],mode:'follow_twin'});
 expect(follow.fingerprint).not.toBe(legacy.fingerprint);
 for(const knowledge of [
  {items:['kb_a'],mode:'follow_twin'},
  {items:['kb.bad']},
  {items:['p:Team/shared']},
  {items:['kb_a'],unknown:true},
 ])expect(()=>normalizeTwinShareScope({...selection(),knowledge} as any)).toThrow();
});
test('scope update persists owner-selected knowledge and leaves a no-KB legacy scope byte-identical',()=>{
 const f=fixture();try{const before=normalizeTwinShareScope(selection()), saved=f.instances.updateShareScope(owner,f.b.id,f.group.id,1,{...selection(),knowledge:{items:['kb_a','p:docs/manual']}});
  expect(saved.shareScope.knowledge?.items).toEqual(['kb_a','p:docs/manual']);expect(saved.revision).toBe(2);
  const legacy=f.instances.updateShareScope(owner,f.b.id,f.group.id,2,selection());expect(legacy.shareScope).toEqual(before);expect(legacy.shareScope.knowledge).toBeUndefined();
 }finally{f.db.close();}
});
test('scope update preserves legacy bytes, changes only selected binding revision/scope, not sibling or instance',()=>{const f=fixture();try{const before=f.db.query('SELECT * FROM twin_groups WHERE id=?').get(f.legacyGroup.id),instance=f.instances.get(owner,f.b.id),scope=selection();const saved=f.instances.updateShareScope(owner,f.b.id,f.group.id,1,scope);expect(saved.shareScope).toEqual(f.old);expect(saved.revision).toBe(2);expect(f.db.query('SELECT * FROM twin_groups WHERE id=?').get(f.legacyGroup.id)).toEqual(before);expect(f.instances.get(owner,f.b.id)).toEqual(instance);scope.plugins[0]!.confirmedLevel='high';expect(f.instances.listGroups(owner,f.b.id)[0]!.shareScope.plugins[0]!.confirmedLevel).toBe('write');}finally{f.db.close();}});
test('default-deny resource authority, foreign owner/instance, archived binding and stale CAS cannot write',()=>{const f=fixture(null);try{expect(()=>f.instances.updateShareScope(owner,f.b.id,f.group.id,1,selection())).toThrow();const enabled=new TwinInstances(f.db,()=>true,()=>true,()=>true);expect(()=>enabled.updateShareScope(other,f.b.id,f.group.id,1,selection())).toThrow();expect(()=>enabled.updateShareScope(owner,f.a.id,f.group.id,1,selection())).toThrow();expect(()=>enabled.updateShareScope(owner,f.b.id,f.group.id,2,selection())).toThrow();enabled.archive(owner,f.b.id,1,20);expect(()=>enabled.updateShareScope(owner,f.b.id,f.group.id,1,selection())).toThrow();expect(f.instances.listGroups(owner,f.b.id)[0]!.revision).toBe(1);}finally{f.db.close();}});
test('direct account pin checks reject disconnected, different generation, organization, subject and malformed identities',()=>{for(const patch of ["state='not_connected'","counter=2,generation=2","identity_json='{\"subjectId\":\"other\",\"organizationId\":\"org\"}'","identity_json='{\"subjectId\":\"self\",\"organizationId\":\"other\"}'","identity_json='bad'"]){const f=fixture();try{f.db.exec('UPDATE personal_accounts SET '+patch);expect(()=>f.instances.updateShareScope(owner,f.b.id,f.group.id,1,selection())).toThrow();expect(f.instances.listGroups(owner,f.b.id)[0]!.revision).toBe(1);}finally{f.db.close();}}});
test('resource proof is synchronous and inside transaction; post-proof pin mutation rolls back the entire update',()=>{let db:Database|undefined,seen=false;const f=fixture(()=>{seen=!!db?.inTransaction;db!.query("UPDATE personal_accounts SET state='not_connected'").run();return true;});db=f.db;try{expect(()=>f.instances.updateShareScope(owner,f.b.id,f.group.id,1,selection())).toThrow();expect(seen).toBe(true);expect(f.db.query('SELECT state FROM personal_accounts').get()).toEqual({state:'connected'});expect(f.instances.listGroups(owner,f.b.id)[0]!.revision).toBe(1);}finally{f.db.close();}});
