import {normalizeTwinShareScope} from './share-scope.ts';
import {normalizeTwinKnowledgeSelection} from './knowledge-selection.ts';
import type {Database} from 'bun:sqlite';
import {randomUUID} from 'node:crypto';
import {normalizeTwinAliases} from './aliases.ts';
import type {TwinIdentity,TwinGroup,TwinCandidate,TwinCandidateInput,TwinShareScope,TwinShareSelection,TwinKnowledgeSelection} from './model.ts';
import {fail, integer, text} from '../control-validation.ts';

export interface TwinInstance {id:string;ownerAccountId:string;name:string;agentId:string;identity:TwinIdentity;enabled:boolean;revision:number;defaultAliases:string[];archivedAt:number|null;additionalInstructions:string;knowledge:TwinKnowledgeSelection}
type Row={id:string;owner:string;name:string;agent_id:string;identity_json:string;enabled:number;revision:number;default_aliases_json:string;archived_at:number|null;knowledge_json?:string};
const view=(r:Row,additionalInstructions=""):TwinInstance=>({id:r.id,ownerAccountId:r.owner,name:r.name,agentId:r.agent_id,identity:JSON.parse(r.identity_json),enabled:!!r.enabled,revision:r.revision,defaultAliases:JSON.parse(r.default_aliases_json),archivedAt:r.archived_at,additionalInstructions,knowledge:normalizeTwinKnowledgeSelection(r.knowledge_json===undefined?undefined:JSON.parse(r.knowledge_json))});
function hasKnowledge(db:Database):boolean {return db.query<{name:string},[]>('PRAGMA table_info(twin_instances)').all().some(column=>column.name==='knowledge_json');}
function aliases(value:unknown):string[] {return normalizeTwinAliases(value);}
export type TwinInstanceGroup = TwinGroup & {twinId:string;aliasOverride:string[]|null;defaultReceiver:boolean;instructions:string};
type BindingRow={id:string;twin_id:string;identity_json:string;conversation_id:string;name:string;enabled:number;reply_mode:'approval'|'automatic';host_execution_authorized:number;self_trigger_enabled:number;trigger_aliases_json:string;alias_override_json:string|null;default_receiver:number;scope_json:string;revision:number;monitor_enabled?:number;monitor_action?:'owner'|'group'|'prompt'};
const emptyScope=()=>normalizeTwinShareScope({plugins:[],mcp:[],confirmations:[],skills:{items:[],maxLevel:'read'}});
function bindingView(r:BindingRow,instance:TwinInstance,instructions:string):TwinInstanceGroup {const override=r.alias_override_json===null?null:normalizeTwinAliases(JSON.parse(r.alias_override_json));return {id:r.id,twinId:r.twin_id,identity:JSON.parse(r.identity_json),conversationId:r.conversation_id,name:r.name,enabled:!!r.enabled,replyMode:r.reply_mode,hostExecutionAuthorized:!!r.host_execution_authorized,selfTriggerEnabled:!!r.self_trigger_enabled,triggerAliases:override??instance.defaultAliases,aliasOverride:override,defaultReceiver:!!r.default_receiver,instructions,shareScope:JSON.parse(r.scope_json),revision:r.revision,monitorEnabled:!!r.monitor_enabled,monitorAction:r.monitor_action??"prompt"};}
export class TwinInstances {
 constructor(private db:Database,private enabled:(owner:string)=>boolean,private readonly authorizeEnable:(instance:TwinInstance)=>boolean=()=>false,private readonly authorizeScope:(instance:TwinInstance,group:TwinInstanceGroup,scope:TwinShareScope)=>boolean=()=>false) {this.db.exec('CREATE TABLE IF NOT EXISTS twin_group_instructions(group_id TEXT PRIMARY KEY,instructions TEXT NOT NULL CHECK(length(instructions)<=4000),updated_at INTEGER NOT NULL)');}
 private promptOf(groupId:string):string {return this.db.query<{instructions:string},[string]>('SELECT instructions FROM twin_group_instructions WHERE group_id=?').get(groupId)?.instructions??'';}
 private hasInstanceInstructions():boolean {return this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='twin_instance_instructions'").get()!==null;}
 private additionalInstructionsOf(twinId:string):string {return this.hasInstanceInstructions()?this.db.query<{instructions:string},[string]>('SELECT instructions FROM twin_instance_instructions WHERE twin_id=?').get(twinId)?.instructions??'':'';}
 private viewOf(row:Row):TwinInstance {return view(row,this.additionalInstructionsOf(row.id));}
 private writeInstanceInstructions(twinId:string,instructions:string,now:number):void {if(!this.hasInstanceInstructions())fail('INVALID_INPUT');this.db.query('INSERT INTO twin_instance_instructions(twin_id,instructions,updated_at) VALUES(?,?,?) ON CONFLICT(twin_id) DO UPDATE SET instructions=excluded.instructions,updated_at=excluded.updated_at').run(twinId,instructions,now);}
 private monitorColumns():boolean {return this.db.query<{name:string},[]>('PRAGMA table_info(twin_groups)').all().some(row=>row.name==='monitor_enabled');}
 private owner(owner:string):void {text(owner);if(!this.enabled(owner))fail('NOT_FOUND');}
 private rebuildReservations(owner:string):void {
  const rows=this.db.query<{id:string;twin_id:string;identity_json:string;conversation_id:string;alias_override_json:string|null;default_aliases_json:string},[string]>(`SELECT g.id,g.twin_id,g.identity_json,g.conversation_id,g.alias_override_json,i.default_aliases_json FROM twin_groups g JOIN twin_instances i ON i.id=g.twin_id WHERE g.owner=? AND g.enabled=1 AND i.enabled=1 AND i.archived_at IS NULL`).all(owner);
  this.db.query('DELETE FROM twin_alias_reservations WHERE owner=?').run(owner);
  for(const row of rows) for(const alias of normalizeTwinAliases(JSON.parse(row.alias_override_json??row.default_aliases_json))) this.db.query('INSERT INTO twin_alias_reservations VALUES(?,?,?,?,?,?)').run(owner,row.identity_json,row.conversation_id,alias,row.twin_id,row.id);
 }
 list(owner:string):TwinInstance[] {this.owner(owner);return this.db.query<Row,[string]>('SELECT * FROM twin_instances WHERE owner=? ORDER BY id').all(owner).map(row=>this.viewOf(row));}
 get(owner:string,id:string):TwinInstance|null {this.owner(owner);text(id);const row=this.db.query<Row,[string,string]>('SELECT * FROM twin_instances WHERE owner=? AND id=?').get(owner,id);return row?this.viewOf(row):null;}
 legacyDefaultId(owner:string):string|null {this.owner(owner);return this.db.query<{twin_id:string},[string]>('SELECT twin_id FROM twin_legacy_defaults WHERE owner=?').get(owner)?.twin_id??null;}
 create(owner:string,input:{name:string;agentId:string;identity:TwinIdentity;defaultAliases:string[];additionalInstructions?:string}):TwinInstance {
  this.owner(owner);text(input.name);text(input.agentId);if(!input.identity || Object.keys(input.identity).sort().join(',')!=='generation,organizationId,ownerAccountId,subjectId' || input.identity.ownerAccountId!==owner)fail('INVALID_INPUT');text(input.identity.organizationId);text(input.identity.subjectId);integer(input.identity.generation,1);const names=aliases(input.defaultAliases),id=randomUUID(),additional=input.additionalInstructions??'';
  if(typeof additional!=='string' || additional.length>4000)fail('INVALID_INPUT');
  return this.db.transaction(()=>{if(this.db.query<{n:number},[string]>('SELECT count(*) AS n FROM twin_instances WHERE owner=?').get(owner)!.n>=500)fail('CONFLICT');const ident=JSON.stringify({ownerAccountId:owner,organizationId:input.identity.organizationId,subjectId:input.identity.subjectId,generation:input.identity.generation}),storedAliases=JSON.stringify(names);if(hasKnowledge(this.db))this.db.query('INSERT INTO twin_instances(id,owner,name,agent_id,identity_json,enabled,revision,default_aliases_json,archived_at,knowledge_json) VALUES(?,?,?,?,?,0,1,?,NULL,?)').run(id,owner,input.name,input.agentId,ident,storedAliases,'{"mode":"inherit"}');else this.db.query('INSERT INTO twin_instances(id,owner,name,agent_id,identity_json,enabled,revision,default_aliases_json,archived_at) VALUES(?,?,?,?,?,0,1,?,NULL)').run(id,owner,input.name,input.agentId,ident,storedAliases);if(additional!=='')this.writeInstanceInstructions(id,additional,Date.now());return this.get(owner,id)!;}).immediate();
 }
 listGroups(owner:string,twinId:string):TwinInstanceGroup[] {
  const instance=this.get(owner,twinId);if(!instance)fail('NOT_FOUND');const prompts=new Map<string,string>(this.db.query<{group_id:string;instructions:string},[string,string]>('SELECT group_id,instructions FROM twin_group_instructions WHERE group_id IN (SELECT id FROM twin_groups WHERE owner=? AND twin_id=?)').all(owner,twinId).map(row=>[row.group_id,row.instructions]));return this.db.query<BindingRow,[string,string]>('SELECT * FROM twin_groups WHERE owner=? AND twin_id=? ORDER BY id').all(owner,twinId).map(row=>bindingView(row,instance,prompts.get(row.id)??''));
 }
 saveCandidates(owner:string,twinId:string,items:TwinCandidateInput[],now:number):TwinCandidate[] {
  integer(now);const instance=this.get(owner,twinId);if(!instance || instance.archivedAt!==null)fail('CONFLICT');if(!Array.isArray(items)||items.length>500)fail('INVALID_INPUT');
  const values=items.map(item=>({id:randomUUID(),conversationId:text(item.conversationId),name:text(item.name),expiresAt:integer(now+600_000)}));
  return this.db.transaction(()=>{const current=this.get(owner,twinId);if(!current||current.revision!==instance.revision||current.archivedAt!==null)fail('CONFLICT');this.db.query('DELETE FROM twin_candidates WHERE owner=? AND twin_id=?').run(owner,twinId);for(const c of values)this.db.query('INSERT INTO twin_candidates(id,owner,identity_json,conversation_id,name,expires_at,twin_id) VALUES(?,?,?,?,?,?,?)').run(c.id,owner,JSON.stringify(instance.identity),c.conversationId,c.name,c.expiresAt,twinId);return values;}).immediate();
 }
 selectGroups(owner:string,twinId:string,ids:string[],now:number):TwinInstanceGroup[] {
  integer(now);if(!Array.isArray(ids)||!ids.length||ids.length>500||new Set(ids).size!==ids.length)fail('INVALID_INPUT');
  return this.db.transaction(()=>{const instance=this.get(owner,twinId);if(!instance||instance.archivedAt!==null)fail('CONFLICT');const ident=JSON.stringify(instance.identity);const result:TwinInstanceGroup[]=[];
   for(const id of ids){text(id);const c=this.db.query<{conversation_id:string;name:string},[string,string,string,number]>('SELECT conversation_id,name FROM twin_candidates WHERE id=? AND owner=? AND twin_id=? AND expires_at>?').get(id,owner,twinId,now);if(!c)fail('CONFLICT');
    this.db.query(`INSERT OR IGNORE INTO twin_groups(id,owner,identity_json,organization_id,subject_id,generation,conversation_id,name,enabled,reply_mode,scope_json,revision,twin_id,alias_override_json) VALUES(?,?,?,?,?,?,?,?,0,'approval',?,1,?,NULL)`).run(randomUUID(),owner,ident,instance.identity.organizationId,instance.identity.subjectId,instance.identity.generation,c.conversation_id,c.name,JSON.stringify(emptyScope()),twinId);
    const row=this.db.query<BindingRow,[string,string,string]>('SELECT * FROM twin_groups WHERE twin_id=? AND identity_json=? AND conversation_id=?').get(twinId,ident,c.conversation_id);if(!row)fail('CONFLICT');result.push(bindingView(row,instance,this.promptOf(row.id)));
   }
   if(this.db.query<{n:number},[string]>('SELECT count(*) AS n FROM twin_groups WHERE twin_id=?').get(twinId)!.n>500)fail('twin_group_limit');return result;
  }).immediate();
 }
 update(owner:string,id:string,expectedRevision:number,patch:{name?:string;agentId?:string;enabled?:boolean;defaultAliases?:string[];additionalInstructions?:string;knowledge?:TwinKnowledgeSelection}):TwinInstance {
  this.owner(owner);integer(expectedRevision,1);
  if(!patch || typeof patch!=='object' || Object.keys(patch).some(k=>!['name','agentId','enabled','defaultAliases','additionalInstructions','knowledge'].includes(k)) || (Object.hasOwn(patch,'enabled') && typeof patch.enabled!=='boolean') || (patch.additionalInstructions!==undefined && (typeof patch.additionalInstructions!=='string'||patch.additionalInstructions.length>4000))) fail('INVALID_INPUT');
  const selection=patch.knowledge===undefined?undefined:normalizeTwinKnowledgeSelection(patch.knowledge);
  if(selection!==undefined&&!hasKnowledge(this.db))fail('UNAVAILABLE');
  return this.db.transaction(()=>{const old=this.get(owner,id);if(!old||old.archivedAt!==null||old.revision!==expectedRevision)fail('CONFLICT');
   if(patch.name!==undefined)text(patch.name);if(patch.agentId!==undefined)text(patch.agentId);const names=patch.defaultAliases===undefined?old.defaultAliases:aliases(patch.defaultAliases),knowledge=selection??old.knowledge;
   if(patch.enabled===true&&!old.enabled) {
    const account=this.db.query<{state:string;generation:number;identity_json:string|null},[string]>("SELECT state,generation,identity_json FROM personal_accounts WHERE user_id=? AND provider='dws'").get(owner);let principal:{organizationId?:string;subjectId?:string}|null=null;try{principal=account?.identity_json?JSON.parse(account.identity_json):null;}catch{}
    if(account?.state!=='connected'||account.generation!==old.identity.generation||principal?.organizationId!==old.identity.organizationId||principal?.subjectId!==old.identity.subjectId||this.authorizeEnable(old)!==true)fail('CONFLICT');
   }
   if(patch.enabled===true&&!old.enabled)for(const group of this.db.query<{id:string},[string]>('SELECT id FROM twin_groups WHERE twin_id=?').all(id))this.db.query('UPDATE twin_groups SET context_epoch=? WHERE id=?').run(randomUUID(),group.id);
   if (old.enabled && patch.defaultAliases !== undefined) {
    const groups=this.db.query<{identity_json:string;conversation_id:string},[string]>('SELECT identity_json,conversation_id FROM twin_groups WHERE twin_id=? AND enabled=1 AND alias_override_json IS NULL').all(id);
    for(const g of groups) {
     const peers=this.db.query<{default_aliases_json:string;alias_override_json:string|null},[string,string,string,string]>(`SELECT i.default_aliases_json,g.alias_override_json FROM twin_groups g JOIN twin_instances i ON i.id=g.twin_id WHERE g.owner=? AND g.identity_json=? AND g.conversation_id=? AND g.enabled=1 AND i.enabled=1 AND i.archived_at IS NULL AND i.id<>?`).all(owner,g.identity_json,g.conversation_id,id);
     for(const peer of peers) if(normalizeTwinAliases(JSON.parse(peer.alias_override_json ?? peer.default_aliases_json)).some(alias=>names.includes(alias))) fail('CONFLICT');
    }
   }
   const name=patch.name??old.name,agentId=patch.agentId??old.agentId,enabled=patch.enabled??old.enabled;
   if(Object.keys(patch).length===1&&patch.knowledge!==undefined&&JSON.stringify(knowledge)===JSON.stringify(old.knowledge))return old;
   const result=hasKnowledge(this.db)
    ?this.db.query('UPDATE twin_instances SET name=?,agent_id=?,enabled=?,revision=revision+1,default_aliases_json=?,knowledge_json=? WHERE owner=? AND id=? AND revision=?').run(name,agentId,Number(enabled),JSON.stringify(names),JSON.stringify(knowledge),owner,id,expectedRevision)
    :this.db.query('UPDATE twin_instances SET name=?,agent_id=?,enabled=?,revision=revision+1,default_aliases_json=? WHERE owner=? AND id=? AND revision=?').run(name,agentId,Number(enabled),JSON.stringify(names),owner,id,expectedRevision);
   if(result.changes!==1)fail('CONFLICT');
   if(patch.additionalInstructions!==undefined)this.writeInstanceInstructions(id,patch.additionalInstructions,Date.now());
   if(patch.defaultAliases!==undefined && JSON.stringify(names)!==JSON.stringify(old.defaultAliases)) this.db.query('UPDATE twin_groups SET trigger_aliases_json=?,revision=revision+1 WHERE owner=? AND twin_id=? AND alias_override_json IS NULL').run(JSON.stringify(names),owner,id);
   try{this.rebuildReservations(owner);}catch(error){if(error instanceof Error && /UNIQUE constraint failed/.test(error.message))fail('CONFLICT');throw error;}
   return this.get(owner,id)!;
  }).immediate();
 }
 updateGroupRouting(owner:string,twinId:string,groupId:string,expectedRevision:number,patch:{defaultReceiver?:boolean;aliasOverride?:string[]|null;enabled?:boolean;replyMode?:'approval'|'automatic';hostExecutionAuthorized?:boolean;selfTriggerEnabled?:boolean;instructions?:string;monitorEnabled?:boolean;monitorAction?:'owner'|'group'|'prompt'}):TwinInstanceGroup {
  this.owner(owner);integer(expectedRevision,1);
  if(!patch || typeof patch!=='object' || Object.keys(patch).some(k=>!['defaultReceiver','aliasOverride','enabled','replyMode','hostExecutionAuthorized','selfTriggerEnabled','instructions','monitorEnabled','monitorAction'].includes(k))) fail('INVALID_INPUT');
  if(patch.instructions!==undefined && (typeof patch.instructions!=='string' || patch.instructions.length>4000)) fail('INVALID_INPUT');
  return this.db.transaction(()=>{
   const twin=this.get(owner,twinId);if(!twin || twin.archivedAt!==null)fail('CONFLICT');
   const monitor=this.monitorColumns()?'monitor_enabled,monitor_action':"0 AS monitor_enabled,'prompt' AS monitor_action";
   const row=this.db.query<{identity_json:string;conversation_id:string;revision:number;enabled:number;alias_override_json:string|null;context_epoch:string;reply_mode:'approval'|'automatic';host_execution_authorized:number;self_trigger_enabled:number;monitor_enabled?:number;monitor_action?:'owner'|'group'|'prompt'},[string,string,string]>(`SELECT identity_json,conversation_id,revision,enabled,alias_override_json,context_epoch,reply_mode,host_execution_authorized,self_trigger_enabled,${monitor} FROM twin_groups WHERE owner=? AND twin_id=? AND id=?`).get(owner,twinId,groupId);
   if(!row || row.revision!==expectedRevision || (patch.defaultReceiver!==undefined && typeof patch.defaultReceiver!=='boolean'))fail('CONFLICT');
   if ((patch.enabled!==undefined && typeof patch.enabled!=='boolean') || (patch.hostExecutionAuthorized!==undefined && typeof patch.hostExecutionAuthorized!=='boolean') || (patch.selfTriggerEnabled!==undefined && typeof patch.selfTriggerEnabled!=='boolean') || (patch.replyMode!==undefined && patch.replyMode!=='approval' && patch.replyMode!=='automatic') || (patch.monitorEnabled!==undefined && typeof patch.monitorEnabled!=='boolean') || (patch.monitorAction!==undefined && !['owner','group','prompt'].includes(patch.monitorAction)))fail('INVALID_INPUT');
   const instructions=patch.instructions??this.promptOf(groupId),monitorEnabled=patch.monitorEnabled??!!row.monitor_enabled;
   if(monitorEnabled && instructions.trim()==='')fail('INVALID_INPUT');
   if(!this.monitorColumns() && (patch.monitorEnabled!==undefined || patch.monitorAction!==undefined))fail('INVALID_INPUT');
   const override=patch.aliasOverride===undefined ? row.alias_override_json : patch.aliasOverride===null ? null : JSON.stringify(normalizeTwinAliases(patch.aliasOverride));
   const active=patch.enabled??!!row.enabled;
   if(active && twin.enabled) {
    const names=normalizeTwinAliases(JSON.parse(override??JSON.stringify(twin.defaultAliases)));
    const peers=this.db.query<{default_aliases_json:string;alias_override_json:string|null},[string,string,string,string]>(`SELECT i.default_aliases_json,g.alias_override_json FROM twin_groups g JOIN twin_instances i ON i.id=g.twin_id WHERE g.owner=? AND g.identity_json=? AND g.conversation_id=? AND g.enabled=1 AND i.enabled=1 AND i.archived_at IS NULL AND g.id<>?`).all(owner,row.identity_json,row.conversation_id,groupId);
    for(const peer of peers) if(normalizeTwinAliases(JSON.parse(peer.alias_override_json??peer.default_aliases_json)).some(alias=>names.includes(alias)))fail('CONFLICT');
   }
   if(patch.defaultReceiver===true) this.db.query('UPDATE twin_groups SET default_receiver=0,revision=revision+1 WHERE owner=? AND identity_json=? AND conversation_id=? AND default_receiver=1 AND id<>?').run(owner,row.identity_json,row.conversation_id,groupId);
   if(this.monitorColumns())this.db.query('UPDATE twin_groups SET default_receiver=COALESCE(?,default_receiver),enabled=?,alias_override_json=?,trigger_aliases_json=?,reply_mode=?,host_execution_authorized=?,self_trigger_enabled=?,monitor_enabled=?,monitor_action=?,context_epoch=?,revision=revision+1 WHERE id=? AND owner=? AND twin_id=?').run(patch.defaultReceiver===undefined?null:Number(patch.defaultReceiver),Number(active),override,override??JSON.stringify(twin.defaultAliases),patch.replyMode??row.reply_mode,Number(patch.hostExecutionAuthorized??!!row.host_execution_authorized),Number(patch.selfTriggerEnabled??!!row.self_trigger_enabled),Number(monitorEnabled),patch.monitorAction??row.monitor_action??'prompt',!row.enabled&&active?randomUUID():row.context_epoch,groupId,owner,twinId);
   else this.db.query('UPDATE twin_groups SET default_receiver=COALESCE(?,default_receiver),enabled=?,alias_override_json=?,trigger_aliases_json=?,reply_mode=?,host_execution_authorized=?,self_trigger_enabled=?,context_epoch=?,revision=revision+1 WHERE id=? AND owner=? AND twin_id=?').run(patch.defaultReceiver===undefined?null:Number(patch.defaultReceiver),Number(active),override,override??JSON.stringify(twin.defaultAliases),patch.replyMode??row.reply_mode,Number(patch.hostExecutionAuthorized??!!row.host_execution_authorized),Number(patch.selfTriggerEnabled??!!row.self_trigger_enabled),!row.enabled&&active?randomUUID():row.context_epoch,groupId,owner,twinId);
   if(patch.instructions!==undefined)this.db.query('INSERT INTO twin_group_instructions(group_id,instructions,updated_at) VALUES(?,?,?) ON CONFLICT(group_id) DO UPDATE SET instructions=excluded.instructions,updated_at=excluded.updated_at').run(groupId,patch.instructions,Date.now());
   this.rebuildReservations(owner);
   const updated=this.db.query<BindingRow,[string,string,string]>('SELECT * FROM twin_groups WHERE owner=? AND twin_id=? AND id=?').get(owner,twinId,groupId);if(!updated)fail('CONFLICT');return bindingView(updated,twin,this.promptOf(groupId));
  }).immediate();
 }
 /** Trusted share confirmation only. The live pin and external resource/Agent
  * proof are rechecked under the same transaction as the binding revision CAS. */
 updateShareScope(owner:string,twinId:string,groupId:string,expectedRevision:number,selection:TwinShareSelection):TwinInstanceGroup {
  this.owner(owner);text(twinId);text(groupId);integer(expectedRevision,1);integer(expectedRevision+1,1);
  const normalized=normalizeTwinShareScope(selection);
  return this.db.transaction(()=>{
   const instance=this.get(owner,twinId);if(!instance||instance.archivedAt!==null)fail('CONFLICT');
   const row=this.db.query<BindingRow,[string,string,string]>('SELECT * FROM twin_groups WHERE owner=? AND twin_id=? AND id=?').get(owner,twinId,groupId);
   if(!row)fail('NOT_FOUND');if(row.revision!==expectedRevision)fail('CONFLICT');
   const binding=bindingView(row,instance,this.promptOf(groupId));
   const expectedIdentity=JSON.stringify(instance.identity);
   if(JSON.stringify(binding.identity)!==expectedIdentity)fail('CONFLICT');
   const pin=()=>{
    const account=this.db.query<{state:string;generation:number;identity_json:string|null},[string]>("SELECT state,generation,identity_json FROM personal_accounts WHERE user_id=? AND provider='dws'").get(owner);
    if(!account||account.state!=='connected'||account.generation!==instance.identity.generation||account.identity_json===null)fail('CONFLICT');
    let identity:unknown;try{identity=JSON.parse(account.identity_json);}catch{fail('CONFLICT');}
    if(!identity||typeof identity!=='object'||Array.isArray(identity))fail('CONFLICT');
    const actual=identity as Record<string,unknown>;
    if(actual.subjectId!==instance.identity.subjectId||actual.organizationId!==instance.identity.organizationId||instance.identity.ownerAccountId!==owner)fail('CONFLICT');
   };
   pin();
   if(this.authorizeScope(structuredClone(instance),structuredClone(binding),structuredClone(normalized))!==true)fail('CONFLICT');
   pin();this.owner(owner);
   const current=this.get(owner,twinId);if(!current||current.archivedAt!==null||current.revision!==instance.revision||JSON.stringify(current.identity)!==expectedIdentity)fail('CONFLICT');
   const changed=this.db.query('UPDATE twin_groups SET scope_json=?,revision=revision+1 WHERE owner=? AND twin_id=? AND id=? AND revision=? AND identity_json=?').run(JSON.stringify(normalized),owner,twinId,groupId,expectedRevision,row.identity_json);
   if(changed.changes!==1)fail('CONFLICT');
   return bindingView(this.db.query<BindingRow,[string,string,string]>('SELECT * FROM twin_groups WHERE owner=? AND twin_id=? AND id=?').get(owner,twinId,groupId)!,current,this.promptOf(groupId));
  }).immediate();
 }
 saveConfiguration(owner:string,twinId:string,expectedRevision:number,patch:{name?:string;agentId?:string;enabled?:boolean;defaultAliases?:string[];additionalInstructions?:string;groups:Array<{id:string;expectedRevision:number;enabled:boolean;replyMode:'approval'|'automatic';hostExecutionAuthorized:boolean;selfTriggerEnabled:boolean;aliasOverride:string[]|null;defaultReceiver:boolean;instructions:string;monitorEnabled:boolean;monitorAction:'owner'|'group'|'prompt'}>}):{instance:TwinInstance;groups:TwinInstanceGroup[]} {
  return this.db.transaction(()=>{
   const before=this.get(owner,twinId);if(!before)fail('NOT_FOUND');
   const aliasesBumped=patch.defaultAliases!==undefined
     && JSON.stringify(normalizeTwinAliases(patch.defaultAliases))!==JSON.stringify(before.defaultAliases);
   const inherited=new Map<string,number>(this.db.query<{id:string;revision:number},[string,string]>('SELECT id,revision FROM twin_groups WHERE owner=? AND twin_id=? AND alias_override_json IS NULL').all(owner,twinId).map(row=>[row.id,row.revision]));
   const {groups:groupPatches,...instancePatch}=patch;
   const instance=this.update(owner,twinId,expectedRevision,instancePatch);
   const groups=groupPatches.map(({id,expectedRevision,...groupPatch})=>{
    // A default-alias change advances every binding that inherited aliases at
    // snapshot time, even if this same patch now pins an override on it.
    let expected=expectedRevision;
    if(aliasesBumped && inherited.get(id)===expectedRevision){
     const row=this.db.query<{revision:number},[string,string,string]>('SELECT revision FROM twin_groups WHERE owner=? AND twin_id=? AND id=?').get(owner,twinId,id);
     if(row && row.revision===expectedRevision+1)expected=row.revision;
    }
    return this.updateGroupRouting(owner,twinId,id,expected,groupPatch);
   });
   return {instance,groups};
  }).immediate();
 }
 archive(owner:string,id:string,expectedRevision:number,now=Date.now()):TwinInstance {
  this.owner(owner);integer(expectedRevision,1);integer(now);
  return this.db.transaction(()=>{const old=this.get(owner,id);if(!old||old.revision!==expectedRevision||old.archivedAt!==null)fail('CONFLICT');this.db.query('UPDATE twin_instances SET enabled=0,archived_at=?,revision=revision+1 WHERE owner=? AND id=?').run(now,owner,id);this.rebuildReservations(owner);return this.get(owner,id)!;}).immediate();
 }
 /** Hard delete of an instance and its routing state. Sent-message and task
  * history stay with the owner; only unsent drafts are withdrawn. */
 delete(owner:string,id:string,expectedRevision:number):void {
  this.owner(owner);integer(expectedRevision,1);
  this.db.transaction(()=>{
   const old=this.get(owner,id);if(!old||old.revision!==expectedRevision)fail('CONFLICT');
   this.db.query('DELETE FROM twin_instance_catchup WHERE twin_id=?').run(id);
   this.db.query('DELETE FROM twin_instance_triggers WHERE twin_id=?').run(id);
   this.db.query('DELETE FROM twin_instance_notices WHERE twin_id=?').run(id);
   this.db.query('DELETE FROM twin_instance_active WHERE twin_id=?').run(id);
   this.db.query('DELETE FROM twin_instance_context WHERE twin_id=?').run(id);
   this.db.query('DELETE FROM twin_instance_trigger_history WHERE twin_id=?').run(id);
   this.db.query('DELETE FROM twin_instance_history_seen WHERE twin_id=?').run(id);
   this.db.query("DELETE FROM twin_drafts WHERE json_extract(draft_json,'$.authority.twinId')=? AND status IN ('pending','awaiting_approval')").run(id);
   this.db.query("DELETE FROM twin_resource_notices WHERE json_extract(authority_json,'$.twinId')=?").run(id);
   if(this.monitorColumns())this.db.query('DELETE FROM twin_monitor_evaluations WHERE twin_id=?').run(id);
   if(this.hasInstanceInstructions())this.db.query('DELETE FROM twin_instance_instructions WHERE twin_id=?').run(id);
   this.db.query('DELETE FROM twin_group_instructions WHERE group_id IN (SELECT id FROM twin_groups WHERE twin_id=?)').run(id);
   this.db.query('DELETE FROM twin_groups WHERE twin_id=?').run(id);
   this.db.query('DELETE FROM twin_candidates WHERE twin_id=?').run(id);
   this.db.query('DELETE FROM twin_legacy_defaults WHERE twin_id=?').run(id);
   this.db.query('DELETE FROM twin_legacy_task_owners WHERE twin_id=?').run(id);
   this.db.query('DELETE FROM twin_legacy_authority_groups WHERE twin_id=?').run(id);
   this.db.query('DELETE FROM twin_alias_reservations WHERE twin_id=?').run(id);
   this.db.query('DELETE FROM twin_instances WHERE owner=? AND id=?').run(owner,id);
   this.rebuildReservations(owner);
  }).immediate();
 }
}
