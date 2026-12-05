import {twinContextReadSql} from './passive-observation.ts';
import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { fail, integer, text } from '../control-validation.ts';
import type {TwinHistoryBatch} from './history-batch.ts';
import {memberCoveredThrough} from './history-batch.ts';
import type {TwinCatchupWindow,TwinCatchupMessage} from './catchup-store.ts';
import type { TwinIdentity } from './model.ts';
import type { TwinRouteResult } from './routing.ts';
import { TwinStore } from './store.ts';
export const TWIN_INSTANCE_CATCHUP_SCHEMA = `CREATE TABLE twin_instance_catchup(group_id TEXT PRIMARY KEY REFERENCES twin_groups(id),twin_id TEXT NOT NULL REFERENCES twin_instances(id),owner TEXT NOT NULL,identity_json TEXT NOT NULL,binding_epoch TEXT NOT NULL,epoch TEXT NOT NULL,enabled_at INTEGER NOT NULL,through_ms INTEGER NOT NULL,revision INTEGER NOT NULL,reason TEXT,state TEXT NOT NULL,baseline_ids TEXT NOT NULL);`;
export interface TwinInstanceCatchupWindow extends TwinCatchupWindow {twinId:string}
interface Binding {id:string;twin_id:string;identity_json:string;conversation_id:string;context_epoch:string;revision:number;config_revision:number}
interface Row { twin_id:string;binding_epoch:string; group_id: string; owner: string; identity_json: string; epoch: string; enabled_at: number; through_ms: number; revision: number; reason: string | null; state: 'initializing' | 'active'; baseline_ids: string; }
export class TwinInstanceCatchupStore {
 private readonly contextReadSql: string;
 constructor(private readonly db:Database,private readonly isUserEnabled:(owner:string)=>boolean,private readonly ingestMember?:(window:TwinInstanceCatchupWindow,event:TwinCatchupMessage,self:string,now:number)=>void,private readonly observeMember?:(window:TwinInstanceCatchupWindow,event:TwinCatchupMessage,routed:TwinRouteResult,self:string,now:number)=>void) { this.contextReadSql=twinContextReadSql(db); }
 eligible(owner:string):Binding[] {
  if(!this.isUserEnabled(owner))return [];
  const account=this.db.query<{state:string;generation:number;identity_json:string|null},[string]>("SELECT state,generation,identity_json FROM personal_accounts WHERE user_id=? AND provider='dws'").get(owner);
  if(account?.state!=='connected'||!account.identity_json)return [];
  let pin:{organizationId:string;subjectId:string};try{pin=JSON.parse(account.identity_json);}catch{return [];}if(!pin||typeof pin.organizationId!=='string'||typeof pin.subjectId!=='string')return [];
  return this.db.query<Binding,[string]>(`SELECT g.*,i.revision AS config_revision FROM twin_groups g JOIN twin_instances i ON i.id=g.twin_id AND i.owner=g.owner AND i.identity_json=g.identity_json WHERE g.owner=? AND i.enabled=1 AND i.archived_at IS NULL AND g.enabled=1 AND ${this.contextReadSql}`).all(owner).filter(g=>{const id=JSON.parse(g.identity_json) as TwinIdentity;return id.ownerAccountId===owner&&id.generation===account.generation&&id.organizationId===pin.organizationId&&id.subjectId===pin.subjectId;});
 }
 private row(groupId: string) { return this.db.query<Row, [string]>('SELECT * FROM twin_instance_catchup WHERE group_id=?').get(groupId); }
 /** Ordinary revisions preserve the epoch; actual disable or identity replacement destroys it. */
 sync(owner: string, now = Date.now()): void {
  integer(now); const groups = this.eligible(owner);
  const rows=this.db.query<Row,[string]>('SELECT * FROM twin_instance_catchup WHERE owner=?').all(owner);
  for(const r of rows)if(!this.db.query(`SELECT 1 FROM twin_groups g JOIN twin_instances i ON i.id=g.twin_id AND i.owner=g.owner AND i.identity_json=g.identity_json WHERE g.id=? AND g.owner=? AND g.twin_id=? AND g.identity_json=? AND g.context_epoch=? AND g.enabled=1 AND ${this.contextReadSql} AND i.enabled=1 AND i.archived_at IS NULL`).get(r.group_id,owner,r.twin_id,r.identity_json,r.binding_epoch))this.db.query('DELETE FROM twin_instance_catchup WHERE group_id=?').run(r.group_id);
  for(const g of groups)this.db.query("INSERT OR IGNORE INTO twin_instance_catchup VALUES(?,?,?,?,?,?,?,?,1,NULL,'initializing','[]')").run(g.id,g.twin_id,owner,g.identity_json,g.context_epoch,randomUUID(),now,now);
 }
 status(owner:string,twinId?:string) {if(!this.isUserEnabled(owner))fail('NOT_FOUND');return this.db.query<Row,[string]>(`SELECT c.* FROM twin_instance_catchup c JOIN twin_groups g ON g.id=c.group_id AND g.twin_id=c.twin_id AND g.owner=c.owner JOIN twin_instances i ON i.id=c.twin_id AND i.owner=c.owner WHERE c.owner=? ORDER BY c.group_id`).all(owner).filter(r=>twinId===undefined||r.twin_id===twinId).map(r=>({twinId:r.twin_id,groupId:r.group_id,epoch:r.epoch,enabledAt:r.enabled_at,through:r.through_ms,reason:r.reason,state:r.state})); }
 windows(owner:string,now=Date.now()):TwinInstanceCatchupWindow[]{this.sync(owner,now);return this.eligible(owner).flatMap(g=>{const w=this.prepare(owner,g.id,now);return w?[w]:[];});}
 current(w:TwinCatchupWindow):boolean{try{this.assertCurrent(w);return true;}catch{return false;}}
 active(groupId: string): boolean { return this.row(groupId)?.state === 'active'; }
 acceptsSelfMessage(groupId:string,messageId:string):boolean {const r=this.row(groupId);return r?.state==='active'&&!new Set<string>(JSON.parse(r.baseline_ids)).has(messageId);}
 prepare(owner: string, groupId: string, now = Date.now()): TwinInstanceCatchupWindow | null {
  integer(now);
  return this.db.transaction(() => {
   this.sync(owner, now); const g = this.eligible(owner).find(g => g.id === groupId); if (!g) return null;
   const r = this.row(groupId)!;if(now<r.enabled_at)return null;
   if (r.state === 'active' && now - r.through_ms > 1800000) this.db.query("UPDATE twin_instance_catchup SET reason='catchup_gap' WHERE group_id=?").run(groupId);
   if (r.reason === 'catchup_gap' || (r.state === 'active' && now - r.through_ms > 1800000)) return null;
   const from = r.state === 'initializing' ? Math.floor((now - 1) / 1000) * 1000 : Math.max(r.enabled_at, r.through_ms - 120000);
   const to = r.state === 'initializing' ? now : Math.min(Math.floor(now / 1000) * 1000, from + 300000);
   if (to <= from || (r.state === 'active' && to <= r.through_ms)) return null;
   return { kind: r.state === 'initializing' ? 'baseline' as const : 'messages' as const, twinId:g.twin_id, identity: JSON.parse(g.identity_json), groupId: g.id, conversationId: g.conversation_id, configRevision: g.config_revision, groupRevision: g.revision, epoch: r.epoch, cursorRevision: r.revision, through: r.through_ms, from, to };
  }).immediate();
 }
 assertCurrent(w: TwinCatchupWindow, now = Date.now()): void {
  const g=this.eligible(w.identity.ownerAccountId).find(g=>g.id===w.groupId), r=this.row(w.groupId); const twinId=(w as TwinInstanceCatchupWindow).twinId;
  if (!g || !r || g.twin_id!==twinId || r.twin_id!==twinId || r.binding_epoch!==g.context_epoch || g.conversation_id !== w.conversationId || g.revision !== w.groupRevision || g.config_revision !== w.configRevision || JSON.stringify(w.identity) !== r.identity_json || r.epoch !== w.epoch || r.revision !== w.cursorRevision || r.through_ms !== w.through || r.reason === 'catchup_gap' || !Number.isSafeInteger(w.from) || !Number.isSafeInteger(w.to) || w.to > now || w.to <= w.from || w.to - w.from > 300000) fail('CONFLICT');
  if (w.kind === 'baseline') { if (r.state !== 'initializing' || w.to<r.enabled_at || w.from !== Math.floor((w.to - 1) / 1000) * 1000) fail('CONFLICT'); }
  else if (w.kind !== 'messages' || r.state !== 'active' || w.from !== Math.max(r.enabled_at, r.through_ms - 120000) || w.to % 1000 !== 0 || w.to <= w.through) fail('CONFLICT');
 }
 reason(w: TwinCatchupWindow, reason: string): void { if (!/^[a-z0-9_]{1,64}$/.test(reason)) fail('INVALID_INPUT'); this.db.transaction(() => { this.assertCurrent(w); this.db.query('UPDATE twin_instance_catchup SET reason=? WHERE group_id=?').run(reason, w.groupId); }).immediate(); }
 commitBaseline(w: TwinCatchupWindow, messageIds: readonly string[], now = Date.now()): void {
  if (w.kind !== 'baseline' || !Array.isArray(messageIds) || messageIds.length > 300) fail('INVALID_INPUT'); for (const id of messageIds) text(id, 4096);
  this.db.transaction(() => { this.assertCurrent(w, now); this.db.query("UPDATE twin_instance_catchup SET state='active',enabled_at=?,through_ms=?,baseline_ids=?,revision=revision+1,reason=NULL WHERE group_id=?").run(w.from, w.from, JSON.stringify([...new Set(messageIds)]), w.groupId); }).immediate();
 }
 commitMessages(w:TwinCatchupWindow,batch:TwinHistoryBatch,records:readonly TwinCatchupMessage[],self:string,now=Date.now()):void {
  text(self);integer(now);if(!this.ingestMember)fail('UNAVAILABLE');
  if(w.kind!=='messages'||!Array.isArray(records)||records.length>300)fail('INVALID_INPUT');
  const through=memberCoveredThrough(w,batch.from,batch.to);
  if(through===null||batch.from<w.from||batch.to>w.to||batch.to-batch.from>300000||JSON.stringify(batch.identity)!==JSON.stringify(w.identity)||batch.conversationId!==w.conversationId||!batch.members.some(m=>JSON.stringify(m)===JSON.stringify(w)))fail('CONFLICT');
  const observations:Array<{event:TwinCatchupMessage;routed:TwinRouteResult}>=[];
  this.db.transaction(()=>{
   this.assertCurrent(w,now);const baseline=new Set<string>(JSON.parse(this.row(w.groupId)!.baseline_ids));
   for(const event of records){
    if(event.type!=='message'||event.conversationId!==w.conversationId||!event.senderId)fail('CONFLICT');text(event.messageId,4096);
    if(baseline.has(event.messageId))continue;
    this.ingestMember!(w as TwinInstanceCatchupWindow,event,self,now);
    const identityJson=JSON.stringify(w.identity),trigger=this.db.query('SELECT 1 FROM twin_instance_triggers WHERE twin_id=? AND identity_json=? AND conversation_id=? AND message_id=?').get((w as TwinInstanceCatchupWindow).twinId,identityJson,event.conversationId,event.messageId);
    const context=this.db.query('SELECT 1 FROM twin_instance_context WHERE twin_id=? AND identity_json=? AND conversation_id=? AND message_id=?').get((w as TwinInstanceCatchupWindow).twinId,identityJson,event.conversationId,event.messageId);
    const twins=new TwinStore(this.db,()=>true),knownEcho=twins.knownTwinSent(w.identity,event.conversationId,event.messageId)||twins.knownTwinReplyEcho(w.identity,event,self);
    // Known echoes are durably ignored by the monitor even when self-triggering is enabled; they never need message context.
    const routed:TwinRouteResult=trigger?{state:'routed_alias',recipients:[{twinId:(w as TwinInstanceCatchupWindow).twinId,groupId:w.groupId}],expiresAt:now+86_400_000}:knownEcho?{state:'expired',recipients:[],expiresAt:now+86_400_000}:{state:context?'pending_mention':'suppressed',recipients:[],expiresAt:now+86_400_000};
    observations.push({event,routed});
   }
   this.assertCurrent(w,now);
   if(this.db.query('UPDATE twin_instance_catchup SET through_ms=?,revision=revision+1,reason=NULL WHERE group_id=? AND epoch=? AND revision=?').run(through,w.groupId,w.epoch,w.cursorRevision).changes!==1)fail('CONFLICT');
  }).immediate();
  if(this.observeMember)for(const observation of observations)this.observeMember(w as TwinInstanceCatchupWindow,observation.event,observation.routed,self,now);
 }
}
