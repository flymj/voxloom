import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { fail, integer, text } from '../control-validation.ts';
import type { TwinStore } from './store.ts';
import type { TwinIdentity } from './model.ts';
import type { TwinTransportRecord } from './dws-port.ts';
export const TWIN_CATCHUP_SCHEMA = `CREATE TABLE twin_self_catchup(group_id TEXT PRIMARY KEY,owner TEXT NOT NULL,identity_json TEXT NOT NULL,epoch TEXT NOT NULL,enabled_at INTEGER NOT NULL,through_ms INTEGER NOT NULL,revision INTEGER NOT NULL,reason TEXT,state TEXT NOT NULL,baseline_ids TEXT NOT NULL);`;
export type TwinCatchupMessage = Extract<TwinTransportRecord, { type: 'message' | 'mention' }>;
export interface TwinCatchupWindow { kind: 'baseline' | 'messages'; identity: TwinIdentity; groupId: string; conversationId: string; configRevision: number; groupRevision: number; epoch: string; cursorRevision: number; through: number; from: number; to: number; }
interface Row { group_id: string; owner: string; identity_json: string; epoch: string; enabled_at: number; through_ms: number; revision: number; reason: string | null; state: 'initializing' | 'active'; baseline_ids: string; }
export class TwinCatchupStore {
 constructor(private readonly db: Database, private readonly store: TwinStore) {}
 eligible(owner: string) { const config = this.store.getConfig(owner); return config?.enabled ? this.store.listCurrentGroups(owner).filter(g => g.enabled && g.selfTriggerEnabled && g.hostExecutionAuthorized && JSON.stringify(g.identity) === JSON.stringify(config.identity)) : []; }
 private row(groupId: string) { return this.db.query<Row, [string]>('SELECT * FROM twin_self_catchup WHERE group_id=?').get(groupId); }
 /** Ordinary revisions preserve the epoch; actual disable or identity replacement destroys it. */
 sync(owner: string, now = Date.now()): void {
  integer(now); const groups = this.eligible(owner), ids = new Set(groups.map(g => g.id));
  const version=this.db.query<{user_version:number},[]>('PRAGMA user_version').get()!.user_version;
  const rows=version>=36?this.db.query<Row,[string]>(`SELECT c.* FROM twin_self_catchup c JOIN twin_groups g ON g.id=c.group_id JOIN twin_legacy_defaults d ON d.twin_id=g.twin_id AND d.owner=c.owner WHERE c.owner=?`).all(owner):this.db.query<Row,[string]>('SELECT * FROM twin_self_catchup WHERE owner=?').all(owner);
  for (const r of rows) if (!ids.has(r.group_id) || !groups.some(g => g.id === r.group_id && JSON.stringify(g.identity) === r.identity_json)) this.db.query('DELETE FROM twin_self_catchup WHERE group_id=?').run(r.group_id);
  for (const g of groups) this.db.query("INSERT OR IGNORE INTO twin_self_catchup VALUES(?,?,?,?,?,?,1,NULL,'initializing','[]')").run(g.id, owner, JSON.stringify(g.identity), randomUUID(), now, now);
 }
 status(owner: string) { this.store.getConfig(owner); const ids=new Set(this.store.listGroups(owner).map(g=>g.id)); return this.db.query<Row, [string]>('SELECT * FROM twin_self_catchup WHERE owner=? ORDER BY group_id').all(owner).filter(r=>ids.has(r.group_id)).map(r => ({ groupId: r.group_id, epoch: r.epoch, enabledAt: r.enabled_at, through: r.through_ms, reason: r.reason, state: r.state })); }
 active(groupId: string): boolean { return this.row(groupId)?.state === 'active'; }
 acceptsSelfMessage(groupId:string,messageId:string):boolean {const r=this.row(groupId);return r?.state==='active'&&!new Set<string>(JSON.parse(r.baseline_ids)).has(messageId);}
 prepare(owner: string, groupId: string, now = Date.now()): TwinCatchupWindow | null {
  integer(now);
  return this.db.transaction(() => {
   this.sync(owner, now); const g = this.eligible(owner).find(g => g.id === groupId); if (!g) return null;
   const r = this.row(groupId)!;if(now<r.enabled_at)return null;
   if (r.state === 'active' && now - r.through_ms > 1800000) this.db.query("UPDATE twin_self_catchup SET reason='catchup_gap' WHERE group_id=?").run(groupId);
   if (r.reason === 'catchup_gap' || (r.state === 'active' && now - r.through_ms > 1800000)) return null;
   const from = r.state === 'initializing' ? Math.floor((now - 1) / 1000) * 1000 : Math.max(r.enabled_at, r.through_ms - 120000);
   const to = r.state === 'initializing' ? now : Math.min(Math.floor(now / 1000) * 1000, from + 300000);
   if (to <= from || (r.state === 'active' && to <= r.through_ms)) return null;
   return { kind: r.state === 'initializing' ? 'baseline' as const : 'messages' as const, identity: g.identity, groupId: g.id, conversationId: g.conversationId, configRevision: this.store.getConfig(owner)!.revision, groupRevision: g.revision, epoch: r.epoch, cursorRevision: r.revision, through: r.through_ms, from, to };
  }).immediate();
 }
 assertCurrent(w: TwinCatchupWindow, now = Date.now()): void {
  const g = this.eligible(w.identity.ownerAccountId).find(g => g.id === w.groupId), c = this.store.getConfig(w.identity.ownerAccountId), r = this.row(w.groupId);
  if (!g || !c || !r || g.conversationId !== w.conversationId || g.revision !== w.groupRevision || c.revision !== w.configRevision || JSON.stringify(w.identity) !== r.identity_json || r.epoch !== w.epoch || r.revision !== w.cursorRevision || r.through_ms !== w.through || r.reason === 'catchup_gap' || !Number.isSafeInteger(w.from) || !Number.isSafeInteger(w.to) || w.to > now || w.to <= w.from || w.to - w.from > 300000) fail('CONFLICT');
  if (w.kind === 'baseline') { if (r.state !== 'initializing' || w.to<r.enabled_at || w.from !== Math.floor((w.to - 1) / 1000) * 1000) fail('CONFLICT'); }
  else if (w.kind !== 'messages' || r.state !== 'active' || w.from !== Math.max(r.enabled_at, r.through_ms - 120000) || w.to % 1000 !== 0 || w.to <= w.through) fail('CONFLICT');
 }
 reason(w: TwinCatchupWindow, reason: string): void { if (!/^[a-z0-9_]{1,64}$/.test(reason)) fail('INVALID_INPUT'); this.db.transaction(() => { this.assertCurrent(w); this.db.query('UPDATE twin_self_catchup SET reason=? WHERE group_id=?').run(reason, w.groupId); }).immediate(); }
 commitBaseline(w: TwinCatchupWindow, messageIds: readonly string[], now = Date.now()): void {
  if (w.kind !== 'baseline' || !Array.isArray(messageIds) || messageIds.length > 300) fail('INVALID_INPUT'); for (const id of messageIds) text(id, 4096);
  this.db.transaction(() => { this.assertCurrent(w, now); this.db.query("UPDATE twin_self_catchup SET state='active',enabled_at=?,through_ms=?,baseline_ids=?,revision=revision+1,reason=NULL WHERE group_id=?").run(w.from, w.from, JSON.stringify([...new Set(messageIds)]), w.groupId); }).immediate();
 }
 commit(w: TwinCatchupWindow, records: readonly TwinCatchupMessage[], self: string, agentRevision: number, now = Date.now()): void {
  text(self); integer(agentRevision, 1); integer(now); if (w.kind !== 'messages' || !Array.isArray(records) || records.length > 300) fail('INVALID_INPUT');
  this.db.transaction(() => {
   this.assertCurrent(w, now); const baseline = new Set<string>(JSON.parse(this.row(w.groupId)!.baseline_ids));
   for (const event of records) { if (event.type !== 'message' || event.conversationId !== w.conversationId || event.senderId !== self) fail('CONFLICT'); if (!baseline.has(event.messageId)) this.store.ingest(w.identity, event, self, now, agentRevision); }
   const changed = this.db.query('UPDATE twin_self_catchup SET through_ms=?,revision=revision+1,reason=NULL WHERE group_id=? AND epoch=? AND revision=?').run(w.to, w.groupId, w.epoch, w.cursorRevision).changes; if (changed !== 1) fail('CONFLICT');
  }).immediate();
 }
}
