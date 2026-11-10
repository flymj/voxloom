import {normalizeTwinShareScope as scope} from "./share-scope.ts";
import {TwinInstances} from "./instances.ts";
import {TwinCatchupStore} from "./catchup-store.ts";
import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { matchesTwinAlias, normalizeTwinAliases } from "./aliases.ts";
import { SHARED_MCP_HIGH_HOURLY_LIMIT, SHARED_MCP_WRITE_HOURLY_LIMIT } from "../../../mcp/shared-mcp.ts";
import { fail, integer, text } from "../control-validation.ts";
import type { TwinCandidate, TwinCandidateInput, TwinConfig, TwinConfigInput, TwinDeliveryAuthority, TwinDraft, TwinDraftStatus, TwinGroup, TwinGroupPatch, TwinIdentity, TwinShareScope, TwinShareSelection } from "./model.ts";
import type { TwinTransportRecord } from "./dws-port.ts";

/** DWS may concatenate rendered lines. Preserve every in-line word boundary. */
function matchesReplyEchoText(expected:string, actual:string):boolean {
  expected=expected.trim(); actual=actual.trim();
  if(!expected || expected.length>40000 || actual.length>256*1024) return false;
  let i=0,j=0;
  while(i<expected.length) {
    if(/\s/u.test(expected[i]!)) {
      let lineBreak=false;
      while(i<expected.length && /\s/u.test(expected[i]!)) {lineBreak ||= expected[i]==="\n" || expected[i]==="\r";i++;}
      const start=j;while(j<actual.length && /\s/u.test(actual[j]!))j++;
      if(!lineBreak && j===start) return false;
    } else {
      if(expected[i]!==actual[j]) return false;
      i++;j++;
    }
  }
  return j===actual.length;
}

export const TWIN_SCHEMA = `
CREATE TABLE twin_configs(owner TEXT PRIMARY KEY, agent_id TEXT NOT NULL, identity_json TEXT NOT NULL, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991));
CREATE TABLE twin_candidates(id TEXT PRIMARY KEY, owner TEXT NOT NULL, identity_json TEXT NOT NULL, conversation_id TEXT NOT NULL, name TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE INDEX twin_candidates_owner ON twin_candidates(owner);
CREATE TABLE twin_groups(id TEXT PRIMARY KEY, owner TEXT NOT NULL, identity_json TEXT NOT NULL, organization_id TEXT NOT NULL, subject_id TEXT NOT NULL, generation INTEGER NOT NULL, conversation_id TEXT NOT NULL, name TEXT NOT NULL, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), reply_mode TEXT NOT NULL CHECK(reply_mode IN ('approval','automatic')), scope_json TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
  UNIQUE(owner,organization_id,subject_id,generation,conversation_id));
CREATE INDEX twin_groups_owner ON twin_groups(owner);
`;
export const TWIN_TRANSPORT_SCHEMA = `
CREATE TABLE twin_events (identity_json TEXT NOT NULL, conversation_id TEXT NOT NULL, message_id TEXT NOT NULL, sender_id TEXT NOT NULL, message_json TEXT, mentioned INTEGER NOT NULL DEFAULT 0, triggered INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(identity_json,conversation_id,message_id));
CREATE TABLE twin_context (id INTEGER PRIMARY KEY AUTOINCREMENT, identity_json TEXT NOT NULL, conversation_id TEXT NOT NULL, message_id TEXT NOT NULL, message_json TEXT NOT NULL, UNIQUE(identity_json,conversation_id,message_id));
CREATE INDEX twin_context_partition ON twin_context(identity_json,conversation_id,id);
CREATE TABLE twin_triggers (id INTEGER PRIMARY KEY AUTOINCREMENT, identity_json TEXT NOT NULL, conversation_id TEXT NOT NULL, message_id TEXT NOT NULL, message_json TEXT NOT NULL, claim_token TEXT, claim_until INTEGER, UNIQUE(identity_json,conversation_id,message_id));
`;
export const TWIN_DELIVERY_SCHEMA = `
CREATE TABLE twin_drafts(id TEXT PRIMARY KEY, task_id TEXT NOT NULL UNIQUE, owner TEXT NOT NULL, identity_json TEXT NOT NULL, conversation_id TEXT NOT NULL, trigger_message_id TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL, draft_json TEXT NOT NULL, attempt_token TEXT, attempt_owner_pid INTEGER, attempt_owner_fingerprint TEXT, attempt_boot_id TEXT, attempt_boot_time INTEGER);
CREATE INDEX twin_drafts_reply ON twin_drafts(identity_json,conversation_id,trigger_message_id);
CREATE TABLE twin_owner_replies(identity_json TEXT NOT NULL,conversation_id TEXT NOT NULL,trigger_message_id TEXT NOT NULL,observed_message_id TEXT NOT NULL, observed_at INTEGER NOT NULL, ambiguous INTEGER NOT NULL, PRIMARY KEY(identity_json,conversation_id,trigger_message_id,observed_message_id));
CREATE TABLE twin_result_facts(task_id TEXT NOT NULL, status TEXT NOT NULL, reason TEXT, recorded_at INTEGER NOT NULL, PRIMARY KEY(task_id,status));
`;
export const TWIN_NOTICE_SCHEMA = `
CREATE TABLE twin_resource_notices(notice_id TEXT PRIMARY KEY, draft_id TEXT NOT NULL UNIQUE, identity_json TEXT NOT NULL, conversation_id TEXT NOT NULL, trigger_message_id TEXT NOT NULL, sender_id TEXT NOT NULL, reason TEXT NOT NULL CHECK(reason IN ('resource_changed','resource_unavailable')), source TEXT NOT NULL CHECK(source IN ('trigger','task')), authority_json TEXT NOT NULL, UNIQUE(identity_json,conversation_id,trigger_message_id));
`;
export const noticeText = (reason: "resource_changed" | "resource_unavailable", source: "trigger" | "task") => source === "task"
  ? reason === "resource_changed" ? "本次结果未发送：本群共享授权已发生变化，请共享所有者重新确认授权。" : "本次结果未发送：本群共享授权暂时无法验证，请共享所有者检查连接和授权。"
  : reason === "resource_changed" ? "本次请求未执行：本群共享授权已发生变化，请共享所有者重新确认授权后重新 @。" : "本次请求未执行：本群共享授权暂时无法验证，请共享所有者检查连接和授权后重新 @。";
const emptyScope = () => scope({ plugins: [], mcp: [], confirmations: [], skills: { items: [], maxLevel: "read" } });
function identity(value: TwinIdentity): string {
  if (!value || typeof value !== "object" || Object.keys(value).sort().join(",") !== "generation,organizationId,ownerAccountId,subjectId") fail("INVALID_INPUT");
  return JSON.stringify({ ownerAccountId: text(value.ownerAccountId), organizationId: text(value.organizationId), subjectId: text(value.subjectId), generation: integer(value.generation, 1) });
}
type ConfigRow = { owner: string; agent_id: string; identity_json: string; enabled: number; revision: number };
type GroupRow = { id: string; identity_json: string; conversation_id: string; name: string; enabled: number; reply_mode: "approval" | "automatic"; host_execution_authorized: number; self_trigger_enabled: number; trigger_aliases_json: string; scope_json: string; revision: number; monitor_enabled?: number; monitor_action?: "owner" | "group" | "prompt" };
const configView = (r: ConfigRow): TwinConfig => ({ ownerAccountId: r.owner, agentId: r.agent_id, identity: JSON.parse(r.identity_json), enabled: !!r.enabled, revision: r.revision });
const promptOf = (db: Database, groupId: string): string => { try { return db.query<{instructions:string},[string]>('SELECT instructions FROM twin_group_instructions WHERE group_id=?').get(groupId)?.instructions ?? ""; } catch { return ""; } };
const monitorReady = (db: Database): boolean => db.query<{name:string},[]>('PRAGMA table_info(twin_groups)').all().some(row=>row.name==='monitor_enabled');
const groupView = (r: GroupRow, instructions = ""): TwinGroup => ({ id: r.id, identity: JSON.parse(r.identity_json), conversationId: r.conversation_id, name: r.name, enabled: !!r.enabled, replyMode: r.reply_mode, hostExecutionAuthorized: !!r.host_execution_authorized, selfTriggerEnabled: !!r.self_trigger_enabled, triggerAliases: normalizeTwinAliases(JSON.parse(r.trigger_aliases_json)), shareScope: JSON.parse(r.scope_json), revision: r.revision, instructions, monitorEnabled: !!r.monitor_enabled, monitorAction: r.monitor_action ?? "prompt" });

export class TwinStore {
  constructor(private readonly db: Database, private readonly isEnabled: (owner: string) => boolean) {}
  legacyAuthorityOwned(owner:string,taskId:string,groupId:string):boolean {
    const id=this.legacyDefaultId(owner);if(!id)return false;
    return !!this.db.query('SELECT 1 FROM twin_legacy_task_owners t JOIN twin_legacy_authority_groups g ON g.twin_id=t.twin_id WHERE t.task_id=? AND g.group_id=? AND t.twin_id=?').get(taskId,groupId,id);
  }
  hasLegacyCoverageGap(owner:string):boolean {
    this.owner(owner);return this.isMulti() && !!this.db.query("SELECT 1 FROM twin_route_receipts WHERE json_extract(identity_json,'$.ownerAccountId')=? AND state='legacy_time_unknown' LIMIT 1").get(owner);
  }
  selfCatchup():TwinCatchupStore {return new TwinCatchupStore(this.db,this);}
  /** Keep host result evidence while a durable consumer or send can still need it. */
  retainsRun(taskId: string, now = Date.now()): boolean {
    if (this.db.query("SELECT 1 FROM twin_active_tasks WHERE task_id=? LIMIT 1").get(taskId)) return true;
    if(this.isMulti() && this.db.query("SELECT 1 FROM twin_instance_active WHERE task_id=? LIMIT 1").get(taskId))return true;
    const row = this.db.query<{status:string;draft_json:string}, [string]>("SELECT status,draft_json FROM twin_drafts WHERE task_id=?").get(taskId);
    if (!row) return false;
    if (row.status === "sending") return true;
    if (row.status !== "pending" && row.status !== "awaiting_approval") return false;
    try { return JSON.parse(row.draft_json).expiresAt > now; } catch { return true; }
  }
  deliveryDraft(id: string): TwinDraft | null {
    const row = this.db.query<{draft_json:string}, [string]>("SELECT draft_json FROM twin_drafts WHERE id=?").get(id);
    return row ? JSON.parse(row.draft_json) as TwinDraft : null;
  }
  deliveryForTask(taskId: string): TwinDraft | null {
    const row = this.db.query<{draft_json:string}, [string]>("SELECT draft_json FROM twin_drafts WHERE task_id=?").get(taskId);
    return row ? JSON.parse(row.draft_json) as TwinDraft : null;
  }
  deliveryCurrent(draft: TwinDraft): boolean {
    try {
      const a = draft.authority;
      if (a.version === 2) {
        if(!a.twinId || !this.isMulti())return false;
        const instance=new TwinInstances(this.db,this.isEnabled).get(a.identity.ownerAccountId,a.twinId);
        const row=this.db.query<GroupRow,[string,string,string]>('SELECT * FROM twin_groups WHERE owner=? AND twin_id=? AND id=?').get(a.identity.ownerAccountId,a.twinId,a.groupId);
        const group=row?groupView(row):null;
        const monitorValid=a.triggerReason!=='content_monitor' || (!!a.evaluationId && group?.monitorEnabled===true && group.monitorAction===a.monitorAction && !!this.db.query('SELECT 1 FROM twin_monitor_evaluations WHERE evaluation_id=? AND twin_id=? AND group_id=? AND state=? AND task_id=? AND group_revision=? AND monitor_action=?').get(a.evaluationId,a.twinId,a.groupId,'queued',draft.taskId,a.groupRevision,a.monitorAction));
        return monitorValid && !!instance?.enabled && instance.archivedAt===null && instance.revision===a.configRevision && instance.agentId===a.agentId && identity(instance.identity)===identity(a.identity)
          && !!group?.enabled && group.revision===a.groupRevision && group.replyMode===a.replyMode && group.conversationId===a.conversationId && identity(group.identity)===identity(a.identity) && group.shareScope.fingerprint===a.scopeFingerprint;
      }
      if(a.twinId!==undefined || a.version!==undefined)return false;
      if(this.isMulti()) {
        const mapped=this.db.query<{twin_id:string},[string]>('SELECT twin_id FROM twin_legacy_task_owners WHERE task_id=?').get(draft.taskId);
        const groupOwner=this.db.query<{twin_id:string},[string]>('SELECT twin_id FROM twin_legacy_authority_groups WHERE group_id=?').get(a.groupId);
        const legacy=this.legacyDefaultId(a.identity.ownerAccountId);
        if(!legacy || mapped?.twin_id!==legacy || groupOwner?.twin_id!==legacy)return false;
      }
      const config = this.getConfig(a.identity.ownerAccountId);
      const group = this.listGroups(a.identity.ownerAccountId).find(g => g.id === a.groupId);
      return !!config?.enabled && config.revision === a.configRevision && config.agentId === a.agentId && identity(config.identity) === identity(a.identity)
        && !!group?.enabled && group.revision === a.groupRevision && group.replyMode === a.replyMode && group.conversationId === a.conversationId
        && identity(group.identity) === identity(a.identity) && group.shareScope.fingerprint === a.scopeFingerprint;
    } catch { return false; }
  }
  insertDelivery(draft: TwinDraft): TwinDraft {
    return this.db.transaction(() => {
      const prior = this.deliveryForTask(draft.taskId); if (prior) return prior;
      const a = draft.authority, ident = identity(a.identity);
      const replied = this.db.query("SELECT 1 FROM twin_owner_replies WHERE identity_json=? AND conversation_id=? AND trigger_message_id=? AND ambiguous=0 LIMIT 1").get(ident,a.conversationId,a.triggerMessageId);
      const result = replied ? { ...draft, status: "cancelled" as const } : draft;
      this.db.query("INSERT INTO twin_drafts(id,task_id,owner,identity_json,conversation_id,trigger_message_id,status,revision,draft_json) VALUES(?,?,?,?,?,?,?,?,?)")
        .run(result.id,result.taskId,a.identity.ownerAccountId,ident,a.conversationId,a.triggerMessageId,result.status,result.revision,JSON.stringify(result));
      return result;
    }).immediate();
  }
  /** Compare-and-swap keeps decision targets immutable and serializes approval, reply and launch. */
  transitionDelivery(id: string, revision: number, from: TwinDraftStatus, status: TwinDraftStatus, now: number,
    receipt?: TwinDraft["receipt"], attempt?: {token:string; pid:number; fingerprint:string; bootId:string|null; bootTime:number}): TwinDraft | null {
    return this.db.transaction(() => {
      const current = this.deliveryDraft(id); if (!current || current.revision !== revision || current.status !== from) return null;
      const next: TwinDraft = { ...current, status, revision: current.revision + 1, updatedAt: now, ...(receipt ? { receipt } : {}) };
      const changed = this.db.query("UPDATE twin_drafts SET status=?,revision=?,draft_json=?,attempt_token=COALESCE(?,attempt_token),attempt_owner_pid=COALESCE(?,attempt_owner_pid),attempt_owner_fingerprint=COALESCE(?,attempt_owner_fingerprint),attempt_boot_id=COALESCE(?,attempt_boot_id),attempt_boot_time=COALESCE(?,attempt_boot_time) WHERE id=? AND revision=? AND status=?")
        .run(status,next.revision,JSON.stringify(next),attempt?.token ?? null,attempt?.pid ?? null,attempt?.fingerprint ?? null,attempt?.bootId ?? null,attempt?.bootTime ?? null,id,revision,from).changes;
      return changed === 1 ? next : null;
    }).immediate();
  }
  /** Only a host-proven unstarted attempt may release its token for a retry or cancellation. */
  releaseUnstartedDelivery(id:string,revision:number,token:string,status:"pending"|"cancelled"|"expired",now:number):TwinDraft|null {
    return this.db.transaction(() => {
      const current=this.deliveryDraft(id);
      if(!current || current.revision!==revision || current.status!=="sending" || this.deliveryAttempt(id)?.token!==token) return null;
      const next:TwinDraft={...current,status,revision:current.revision+1,updatedAt:now};
      const changed=this.db.query("UPDATE twin_drafts SET status=?,revision=?,draft_json=?,attempt_token=NULL,attempt_owner_pid=NULL,attempt_owner_fingerprint=NULL,attempt_boot_id=NULL,attempt_boot_time=NULL WHERE id=? AND revision=? AND status='sending' AND attempt_token=?")
        .run(status,next.revision,JSON.stringify(next),id,revision,token).changes;
      return changed===1?next:null;
    }).immediate();
  }
  deliveryAttempt(id:string): {token:string; pid:number; fingerprint:string; bootId:string|null; bootTime:number} | null {
    const row = this.db.query<{attempt_token:string|null;attempt_owner_pid:number|null;attempt_owner_fingerprint:string|null;attempt_boot_id:string|null;attempt_boot_time:number|null}, [string]>("SELECT attempt_token,attempt_owner_pid,attempt_owner_fingerprint,attempt_boot_id,attempt_boot_time FROM twin_drafts WHERE id=?").get(id);
    return row?.attempt_token && row.attempt_owner_pid && row.attempt_owner_fingerprint && row.attempt_boot_time !== null ? { token:row.attempt_token,pid:row.attempt_owner_pid,fingerprint:row.attempt_owner_fingerprint,bootId:row.attempt_boot_id,bootTime:row.attempt_boot_time } : null;
  }
  deliverySending(owner:string): TwinDraft[] { return this.db.query<{draft_json:string}, [string]>("SELECT draft_json FROM twin_drafts WHERE owner=? AND status='sending'").all(owner).map(r => JSON.parse(r.draft_json)); }
  deliveryPending(owner:string): TwinDraft[] { return this.db.query<{draft_json:string}, [string]>("SELECT draft_json FROM twin_drafts WHERE owner=? AND status IN ('pending','awaiting_approval')").all(owner).map(r => JSON.parse(r.draft_json)); }
  deliveryHistory(owner: string, limit = 100, twinId?:string): TwinDraft[] {
    text(owner); integer(limit, 1); if (limit > 200) fail("INVALID_INPUT");
    if(twinId!==undefined) {
      text(twinId);
      return this.db.query<{draft_json:string},[string,string,string,number]>(`SELECT d.draft_json FROM twin_drafts d WHERE d.owner=? AND ((json_extract(d.draft_json,'$.authority.version')=2 AND json_extract(d.draft_json,'$.authority.twinId')=?) OR (json_type(d.draft_json,'$.authority.version') IS NULL AND json_type(d.draft_json,'$.authority.twinId') IS NULL AND EXISTS(SELECT 1 FROM twin_legacy_task_owners l JOIN twin_instances i ON i.id=l.twin_id JOIN twin_legacy_authority_groups g ON g.twin_id=l.twin_id AND g.group_id=json_extract(d.draft_json,'$.authority.groupId') WHERE l.task_id=d.task_id AND l.twin_id=? AND i.owner=d.owner))) ORDER BY d.rowid DESC LIMIT ?`).all(owner,twinId,twinId,limit).map(row=>JSON.parse(row.draft_json));
    }
    return this.db.query<{draft_json:string}, [string,number]>("SELECT draft_json FROM twin_drafts WHERE owner=? ORDER BY rowid DESC LIMIT ?").all(owner,limit).map(row => JSON.parse(row.draft_json));
  }
  recordTwinResult(taskId:string,status:"completed"|"failed"|"cancelled",reason:string|null,now:number):void {
    this.db.query("INSERT OR IGNORE INTO twin_result_facts VALUES(?,?,?,?)").run(taskId,status,reason,now);
  }
  /** Keep the delivered answer in the group's rolling context; it is not an intake record and never triggers. */
  recordAnswerContext(taskId:string,authority:TwinDeliveryAuthority,text:string,now:number):void {
    if(authority.version!==2 || !authority.twinId) return;
    const body=text.trim(); if(!body) return;
    const group=this.db.query<{identity_json:string;context_epoch:string},[string,string,string]>('SELECT identity_json,context_epoch FROM twin_groups WHERE owner=? AND twin_id=? AND conversation_id=? ORDER BY rowid LIMIT 1').get(authority.identity.ownerAccountId,authority.twinId,authority.conversationId);
    if(!group) return;
    const messageId=`assistant:${taskId}`;
    const message={type:"message",conversationId:authority.conversationId,messageId,senderId:"assistant",senderName:"数字分身",text:body.slice(0,32_768),assistant:true,replyToMessageId:authority.triggerMessageId,at:now};
    this.db.transaction(() => {
      this.db.query('INSERT OR IGNORE INTO twin_instance_context(twin_id,identity_json,conversation_id,message_id,message_json,context_epoch) VALUES(?,?,?,?,?,?)').run(authority.twinId!,group.identity_json,authority.conversationId,messageId,JSON.stringify(message),group.context_epoch);
      this.db.query('DELETE FROM twin_instance_context WHERE twin_id=? AND identity_json=? AND conversation_id=? AND id NOT IN (SELECT id FROM twin_instance_context WHERE twin_id=? AND identity_json=? AND conversation_id=? ORDER BY id DESC LIMIT 500)').run(authority.twinId!,group.identity_json,authority.conversationId,authority.twinId!,group.identity_json,authority.conversationId);
    }).immediate();
  }
  deliveryResultFacts(taskId:string): Array<{status:"completed"|"failed"|"cancelled";reason:string|null;recordedAt:number}> {
    return this.db.query<{status:"completed"|"failed"|"cancelled";reason:string|null;recorded_at:number}, [string]>("SELECT status,reason,recorded_at FROM twin_result_facts WHERE task_id=? ORDER BY rowid").all(taskId)
      .map(row=>({status:row.status,reason:row.reason,recordedAt:row.recorded_at}));
  }
  knownTwinSent(i:TwinIdentity,conversationId:string,messageId:string):boolean {
    return this.db.query("SELECT 1 FROM twin_drafts WHERE identity_json=? AND conversation_id=? AND status IN ('accepted','sent') AND json_extract(draft_json,'$.receipt.messageId')=? LIMIT 1").get(identity(i),conversationId,messageId) !== null;
  }
  /** A transport echo may precede its receipt, or have no final delivery status.
   * Match only our attempted reply, verified self sender and original reply target.
   * Only original line breaks may disappear; in-line word boundaries stay intact. */
  knownTwinReplyEcho(i:TwinIdentity,event:Extract<TwinTransportRecord,{type:"message"|"mention"}>,self:string):boolean {
    if(event.senderId!==self || !event.replyToMessageId) return false;
    return this.db.query<{draft_json:string},[string,string,string]>("SELECT draft_json FROM twin_drafts WHERE identity_json=? AND conversation_id=? AND trigger_message_id=? AND status IN ('sending','accepted','sent','unknown')")
      .all(identity(i),event.conversationId,event.replyToMessageId)
      .some(row=>matchesReplyEchoText((JSON.parse(row.draft_json) as TwinDraft).text,event.text));
  }
  observeTwinOwnerReply(i:TwinIdentity,conversationId:string,triggerMessageId:string,messageId:string,now:number):void {
    const ident=identity(i);
    this.db.transaction(() => {
      const uncertain=this.db.query("SELECT 1 FROM twin_drafts WHERE identity_json=? AND conversation_id=? AND trigger_message_id=? AND status IN ('sending','accepted','sent','unknown') LIMIT 1").get(ident,conversationId,triggerMessageId) !== null;
      this.db.query("INSERT OR IGNORE INTO twin_owner_replies VALUES(?,?,?,?,?,?)").run(ident,conversationId,triggerMessageId,messageId,now,Number(uncertain));
      if (uncertain) return;
      const rows=this.db.query<{draft_json:string}, [string,string,string]>("SELECT draft_json FROM twin_drafts WHERE identity_json=? AND conversation_id=? AND trigger_message_id=? AND status IN ('pending','awaiting_approval')").all(ident,conversationId,triggerMessageId);
      for(const row of rows) {
        const old=JSON.parse(row.draft_json) as TwinDraft, next={...old,status:"cancelled" as const,revision:old.revision+1,updatedAt:now};
        this.db.query("UPDATE twin_drafts SET status=?,revision=?,draft_json=? WHERE id=? AND revision=? AND status=?").run(next.status,next.revision,JSON.stringify(next),old.id,old.revision,old.status);
      }
    }).immediate();
  }
  private terminate(where: string, values: (string | number)[], reason: string, now: number): void {
    this.db.query(`INSERT OR IGNORE INTO twin_trigger_history(identity_json,conversation_id,message_id,reason,recorded_at) SELECT identity_json,conversation_id,message_id,?,? FROM twin_triggers WHERE ${where}`).run(reason, now, ...values);
    this.db.query(`UPDATE twin_events SET message_json=NULL WHERE (identity_json,conversation_id,message_id) IN (SELECT identity_json,conversation_id,message_id FROM twin_triggers WHERE ${where})`).run(...values);
    this.db.query(`DELETE FROM twin_triggers WHERE ${where}`).run(...values);
  }
  private expire(now: number): void {
    this.terminate("created_at<=? AND (identity_json,conversation_id,message_id) NOT IN (SELECT identity_json,conversation_id,message_id FROM twin_active_tasks)", [now - 86_400_000], "expired", now);
  }
  /** Host lifecycle sweep includes old identity generations and disabled owners, without reading any payload. */
  expirePending(owner: string, now = Date.now()): void {
    text(owner); integer(now);
    this.db.transaction(() => {
      this.terminate("json_extract(identity_json,'$.ownerAccountId')=? AND created_at<=? AND (identity_json,conversation_id,message_id) NOT IN (SELECT identity_json,conversation_id,message_id FROM twin_active_tasks)", [owner,now - 86_400_000], "expired", now);
      if(this.isMulti()) {
        this.db.query("INSERT OR IGNORE INTO twin_instance_trigger_history SELECT twin_id,identity_json,conversation_id,message_id,'expired',? FROM twin_instance_triggers WHERE json_extract(identity_json,'$.ownerAccountId')=? AND expires_at<=?").run(now,owner,now);
        this.db.query("DELETE FROM twin_instance_triggers WHERE json_extract(identity_json,'$.ownerAccountId')=? AND expires_at<=?").run(owner,now);
      }
      if(this.isMulti()) this.db.query("UPDATE twin_events SET sender_id='',message_json=NULL WHERE (identity_json,conversation_id,message_id) IN (SELECT identity_json,conversation_id,message_id FROM twin_route_receipts WHERE json_extract(identity_json,'$.ownerAccountId')=? AND state IN ('pending_body','pending_mention','history_routed') AND expires_at<=?)").run(owner,now);
      if(this.isMulti()) this.db.query("UPDATE twin_route_receipts SET state='expired',body=NULL,snapshot_json=NULL,sender_id=NULL,self_id=NULL WHERE json_extract(identity_json,'$.ownerAccountId')=? AND state IN ('pending_body','pending_mention','history_routed') AND expires_at<=?").run(owner,now);
    }).immediate();
  }
  nextPendingExpiry(owner: string): number | null {
    text(owner);
    const row = this.db.query<{oldest:number|null}, [string]>("SELECT min(created_at) AS oldest FROM twin_triggers WHERE json_extract(identity_json,'$.ownerAccountId')=? AND (identity_json,conversation_id,message_id) NOT IN (SELECT identity_json,conversation_id,message_id FROM twin_active_tasks)").get(owner);
    const triggerExpiry=row?.oldest == null ? null : row.oldest+86_400_000;
    const receiptExpiry=this.isMulti()?this.db.query<{expiry:number|null},[string]>("SELECT min(expires_at) AS expiry FROM twin_route_receipts WHERE json_extract(identity_json,'$.ownerAccountId')=? AND state IN ('pending_body','pending_mention','history_routed')").get(owner)?.expiry??null:null;
    const instanceExpiry=this.isMulti()?this.db.query<{expiry:number|null},[string]>("SELECT min(expires_at) AS expiry FROM twin_instance_triggers WHERE json_extract(identity_json,'$.ownerAccountId')=?").get(owner)?.expiry??null:null;
    const values=[triggerExpiry,receiptExpiry,instanceExpiry].filter((v):v is number=>v!==null);return values.length?Math.min(...values):null;
  }
  invalidatePendingIdentity(i: TwinIdentity, now = Date.now()): void {
    const ident = identity(i); integer(now);
    this.db.transaction(() => this.terminate("identity_json=?", [ident], "identity_changed", now)).immediate();
  }
  invalidatePendingAgents(i: TwinIdentity, agent: { agentId: string; revision: number } | null, now = Date.now()): void {
    const ident = identity(i); integer(now);
    const unadmitted = "(identity_json,conversation_id,message_id) NOT IN (SELECT identity_json,conversation_id,message_id FROM twin_active_tasks)";
    if (agent !== null) { text(agent.agentId); integer(agent.revision, 1); }
    this.db.transaction(() => agent === null
      ? this.terminate(`identity_json=? AND ${unadmitted}`, [ident], "agent_unavailable", now)
      : this.terminate(`identity_json=? AND (agent_id<>? OR agent_revision<>?) AND ${unadmitted}`, [ident,agent.agentId,agent.revision], "agent_changed", now)).immediate();
  }
  triggerHistory(owner: string): Array<{ conversationId: string; messageId: string; reason: string; recordedAt: number }> {
    this.owner(owner);
    return this.db.query<{conversation_id:string;message_id:string;reason:string;recorded_at:number}, [string]>("SELECT conversation_id,message_id,reason,recorded_at FROM twin_trigger_history WHERE json_extract(identity_json,'$.ownerAccountId')=? ORDER BY recorded_at,message_id").all(owner)
      .map(row => ({ conversationId: row.conversation_id, messageId: row.message_id, reason: row.reason, recordedAt: row.recorded_at }));
  }
  recordMcpDecision(input: { identity: TwinIdentity; groupId: string; approvalId: string; serverId: string; tool: string; fingerprint: string; level: "write" | "high"; outcome: string; at: number }): void {
    const ident = identity(input.identity); this.owner(input.identity.ownerAccountId);
    for (const value of [input.groupId,input.approvalId,input.serverId,input.tool,input.fingerprint,input.outcome]) text(value);
    if (input.level !== "write" && input.level !== "high") fail("INVALID_INPUT");
    integer(input.at);
    this.db.transaction(() => {
      if (!this.db.query("SELECT 1 FROM twin_groups WHERE id=? AND owner=? AND identity_json=?").get(input.groupId,input.identity.ownerAccountId,ident)) fail("CONFLICT");
      const previous = this.db.query<{server_id:string;tool:string;fingerprint:string;level:string}, [string,string,string,string]>("SELECT server_id,tool,fingerprint,level FROM twin_mcp_audit WHERE identity_json=? AND group_id=? AND approval_id=? AND outcome=?").get(ident,input.groupId,input.approvalId,input.outcome);
      if (previous) {
        if (previous.server_id !== input.serverId || previous.tool !== input.tool || previous.fingerprint !== input.fingerprint || previous.level !== input.level) fail("CONFLICT");
        return;
      }
      if (input.outcome === "approved" && this.countMcpApproved(input.identity,input.groupId,input.level,Math.max(0,input.at - 3_600_000)) >= (input.level === "high" ? SHARED_MCP_HIGH_HOURLY_LIMIT : SHARED_MCP_WRITE_HOURLY_LIMIT)) fail("CONFLICT");
      this.db.query("INSERT INTO twin_mcp_audit VALUES(?,?,?,?,?,?,?,?,?)").run(ident,input.groupId,input.approvalId,input.serverId,input.tool,input.fingerprint,input.level,input.outcome,input.at);
    }).immediate();
  }
  countMcpApproved(i: TwinIdentity, groupId: string, level: "write" | "high", since: number): number {
    const ident = identity(i); this.owner(i.ownerAccountId); text(groupId); integer(since);
    if (level !== "write" && level !== "high") fail("INVALID_INPUT");
    return this.db.query<{count:number}, [string,string,string,number]>("SELECT count(*) AS count FROM twin_mcp_audit WHERE identity_json=? AND group_id=? AND level=? AND outcome='approved' AND recorded_at>=?").get(ident,groupId,level,since)!.count;
  }
  private isMulti():boolean {return this.db.query<{user_version:number},[]>('PRAGMA user_version').get()!.user_version>=36;}
  legacyDefaultId(owner:string):string|null {return this.isMulti()?new TwinInstances(this.db,this.isEnabled).legacyDefaultId(owner):null;}
  private owner(owner: string) { text(owner); if (!this.isEnabled(owner)) fail("NOT_FOUND"); }
  getConfig(owner: string): TwinConfig | null {
    this.owner(owner); const row = this.db.query<ConfigRow, [string]>("SELECT * FROM twin_configs WHERE owner=?").get(owner); return row ? configView(row) : null;
  }
  saveConfig(owner: string, input: TwinConfigInput, expectedRevision: number): TwinConfig {
    this.owner(owner); integer(expectedRevision); integer(expectedRevision + 1, 1); const ident = identity(input.identity); text(input.agentId);
    if (input.identity.ownerAccountId !== owner || (input.enabled !== undefined && typeof input.enabled !== "boolean")) fail("INVALID_INPUT");
    return this.db.transaction(() => {
      const old = this.getConfig(owner); if ((old?.revision ?? 0) !== expectedRevision) fail("CONFLICT");
      if (!old && input.enabled === true) fail("CONFLICT");
      if (old) {
        this.terminate("identity_json=?", [identity(old.identity)], "configuration_changed", Date.now());
      }
      if (old && identity(old.identity) !== ident) {
        this.db.query("DELETE FROM twin_candidates WHERE owner=?").run(owner);
        if(this.isMulti()) this.db.query('UPDATE twin_groups SET enabled=0,host_execution_authorized=0,scope_json=?,revision=revision+1 WHERE owner=? AND twin_id=?').run(JSON.stringify(emptyScope()),owner,this.legacyDefaultId(owner));
        else this.db.query("UPDATE twin_groups SET enabled=0,host_execution_authorized=0,scope_json=?,revision=revision+1 WHERE owner=?").run(JSON.stringify(emptyScope()), owner);
      }
      if (this.db.query<{user_version:number},[]>('PRAGMA user_version').get()!.user_version >= 36) {
        const mapping=this.db.query<{twin_id:string},[string]>('SELECT twin_id FROM twin_legacy_defaults WHERE owner=?').get(owner);
        if(mapping) {
          const result=this.db.query('UPDATE twin_instances SET agent_id=?,identity_json=?,enabled=?,revision=? WHERE id=? AND owner=? AND archived_at IS NULL AND revision=?').run(input.agentId,ident,old && identity(old.identity)===ident?Number(input.enabled??old.enabled):0,expectedRevision+1,mapping.twin_id,owner,expectedRevision);
          if(result.changes!==1) fail('CONFLICT');
        } else {
          if(old) fail('CONFLICT');
          const id=randomUUID();
          const aliases=JSON.stringify([`twin-${id.slice(0,8)}`]);
          if(this.db.query<{name:string},[]>('PRAGMA table_info(twin_instances)').all().some(column=>column.name==='knowledge_json'))this.db.query('INSERT INTO twin_instances(id,owner,name,agent_id,identity_json,enabled,revision,default_aliases_json,archived_at,knowledge_json) VALUES(?,?,?,?,?,0,1,?,NULL,?)').run(id,owner,'数字分身',input.agentId,ident,aliases,'{"mode":"inherit"}');
          else this.db.query('INSERT INTO twin_instances(id,owner,name,agent_id,identity_json,enabled,revision,default_aliases_json,archived_at) VALUES(?,?,?,?,?,0,1,?,NULL)').run(id,owner,'数字分身',input.agentId,ident,aliases);
          this.db.query('INSERT INTO twin_legacy_defaults VALUES(?,?)').run(owner,id);
        }
      } else {
        this.db.query(`INSERT INTO twin_configs VALUES(?,?,?,?,?) ON CONFLICT(owner) DO UPDATE SET agent_id=excluded.agent_id,identity_json=excluded.identity_json,enabled=excluded.enabled,revision=excluded.revision`).run(owner,input.agentId,ident,old && identity(old.identity)===ident?Number(input.enabled??old.enabled):0,expectedRevision+1);
      }
      this.selfCatchup().sync(owner);
      return this.getConfig(owner)!;
    }).immediate();
  }
  private current(i: TwinIdentity): string {
    const ident = identity(i); this.owner(i.ownerAccountId); const c = this.getConfig(i.ownerAccountId);
    if (!c || identity(c.identity) !== ident) fail("CONFLICT"); return ident;
  }
  saveCandidates(i: TwinIdentity, candidates: TwinCandidateInput[], now: number): TwinCandidate[] {
    integer(now); const ident = this.current(i); if (!Array.isArray(candidates) || candidates.length > 500) fail("INVALID_INPUT");
    const values = candidates.map(c => ({ id: randomUUID(), conversationId: text(c.conversationId), name: text(c.name), expiresAt: integer(now + 600_000) }));
    return this.db.transaction(() => {
      this.current(i); if(this.isMulti())this.db.query("DELETE FROM twin_candidates WHERE owner=? AND twin_id=?").run(i.ownerAccountId,this.legacyDefaultId(i.ownerAccountId));else this.db.query("DELETE FROM twin_candidates WHERE owner=?").run(i.ownerAccountId);
      for (const c of values) if(this.isMulti())this.db.query("INSERT INTO twin_candidates(id,owner,identity_json,conversation_id,name,expires_at,twin_id) VALUES(?,?,?,?,?,?,?)").run(c.id,i.ownerAccountId,ident,c.conversationId,c.name,c.expiresAt,this.legacyDefaultId(i.ownerAccountId)); else this.db.query("INSERT INTO twin_candidates VALUES(?,?,?,?,?,?)").run(c.id, i.ownerAccountId, ident, c.conversationId, c.name, c.expiresAt);
      return values;
    }).immediate();
  }
  selectGroups(i: TwinIdentity, ids: string[], now: number): TwinGroup[] {
    integer(now); const ident = this.current(i);
    if (!Array.isArray(ids) || !ids.length || ids.length > 500 || new Set(ids).size !== ids.length) fail("INVALID_INPUT");
    return this.db.transaction(() => {
      this.current(i); const result: TwinGroup[] = [];
      for (const id of ids) {
        text(id); const c = this.isMulti()?this.db.query<{conversation_id:string;name:string},[string,string,string,number,string]>('SELECT conversation_id,name FROM twin_candidates WHERE id=? AND owner=? AND identity_json=? AND expires_at>? AND twin_id=?').get(id,i.ownerAccountId,ident,now,this.legacyDefaultId(i.ownerAccountId)!):this.db.query<{ conversation_id: string; name: string }, [string, string, string, number]>("SELECT conversation_id,name FROM twin_candidates WHERE id=? AND owner=? AND identity_json=? AND expires_at>?").get(id, i.ownerAccountId, ident, now);
        if (!c) fail("CONFLICT");
        const legacy=this.legacyDefaultId(i.ownerAccountId);
        if(this.isMulti()) {
          if(!legacy)fail("CONFLICT");
          this.db.query("INSERT OR IGNORE INTO twin_groups(id,owner,identity_json,organization_id,subject_id,generation,conversation_id,name,enabled,reply_mode,scope_json,revision,twin_id,alias_override_json) VALUES(?,?,?,?,?,?,?,?,?,?,?, ?,?,?)").run(randomUUID(),i.ownerAccountId,ident,i.organizationId,i.subjectId,i.generation,c.conversation_id,c.name,0,"approval",JSON.stringify(emptyScope()),1,legacy,"[]");
        } else this.db.query("INSERT OR IGNORE INTO twin_groups(id,owner,identity_json,organization_id,subject_id,generation,conversation_id,name,enabled,reply_mode,scope_json,revision) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run(randomUUID(), i.ownerAccountId, ident, i.organizationId, i.subjectId, i.generation, c.conversation_id, c.name, 0, "approval", JSON.stringify(emptyScope()), 1);
        const row = this.isMulti()?this.db.query<GroupRow,[string,string,string,string]>('SELECT * FROM twin_groups WHERE owner=? AND twin_id=? AND identity_json=? AND conversation_id=?').get(i.ownerAccountId,legacy!,ident,c.conversation_id):this.db.query<GroupRow, [string, string, string, number, string]>("SELECT * FROM twin_groups WHERE owner=? AND organization_id=? AND subject_id=? AND generation=? AND conversation_id=?").get(i.ownerAccountId, i.organizationId, i.subjectId, i.generation, c.conversation_id); if(!row)fail("CONFLICT");
        result.push(groupView(row,promptOf(this.db,row.id)));
      }
      const count=this.isMulti()?this.db.query<{count:number},[string,string,string]>('SELECT count(*) AS count FROM twin_groups WHERE owner=? AND identity_json=? AND twin_id=?').get(i.ownerAccountId,ident,this.legacyDefaultId(i.ownerAccountId)!)!.count:this.db.query<{count:number},[string,string]>("SELECT count(*) AS count FROM twin_groups WHERE owner=? AND identity_json=?").get(i.ownerAccountId,ident)!.count;
      if(count>500) fail("twin_group_limit");
      return result;
    }).immediate();
  }
  listGroups(owner: string): TwinGroup[] { this.owner(owner); const id=this.legacyDefaultId(owner);if(this.isMulti()) return id?this.db.query<GroupRow,[string,string]>('SELECT * FROM twin_groups WHERE owner=? AND twin_id=? ORDER BY id').all(owner,id).map(row=>groupView(row,promptOf(this.db,row.id))):[];return this.db.query<GroupRow, [string]>("SELECT * FROM twin_groups WHERE owner=? ORDER BY id").all(owner).map(row=>groupView(row,promptOf(this.db,row.id))); }
  listCurrentGroups(owner:string):TwinGroup[] {
    const config=this.getConfig(owner);if(!config)return [];
    const rows=this.isMulti()?this.db.query<GroupRow,[string,string,string]>('SELECT * FROM twin_groups WHERE owner=? AND identity_json=? AND twin_id=? ORDER BY id LIMIT 501').all(owner,identity(config.identity),this.legacyDefaultId(owner)!):this.db.query<GroupRow,[string,string]>("SELECT * FROM twin_groups WHERE owner=? AND identity_json=? ORDER BY id LIMIT 501").all(owner,identity(config.identity));
    if(rows.length>500) fail("twin_group_limit");return rows.map(row=>groupView(row,promptOf(this.db,row.id)));
  }
  context(i: TwinIdentity, conversationId: string): Array<Extract<TwinTransportRecord, {type: "message" | "mention"}>> {
    const ident = this.current(i); text(conversationId);
    if (!this.db.query("SELECT id FROM twin_groups WHERE owner=? AND identity_json=? AND conversation_id=? AND enabled=1").get(i.ownerAccountId,ident,conversationId)) return [];
    return this.db.query<{message_json:string}, [string,string]>("SELECT message_json FROM twin_context WHERE identity_json=? AND conversation_id=? ORDER BY id").all(ident,conversationId).map(row => JSON.parse(row.message_json));
  }
  pendingTriggers(i: TwinIdentity): Array<Extract<TwinTransportRecord, {type: "message" | "mention"}>> {
    const ident = this.current(i);
    return this.db.query<{message_json:string}, [string]>("SELECT t.message_json FROM twin_triggers t JOIN twin_groups g ON g.identity_json=t.identity_json AND g.conversation_id=t.conversation_id AND g.enabled=1 WHERE t.identity_json=? ORDER BY t.id").all(ident).map(row => JSON.parse(row.message_json));
  }
  triggerAgentRevision(i: TwinIdentity, conversationId: string, messageId: string): number | null {
    const ident = this.current(i); text(conversationId); text(messageId);
    return this.db.query<{agent_revision:number}, [string,string,string]>("SELECT agent_revision FROM twin_triggers WHERE identity_json=? AND conversation_id=? AND message_id=?").get(ident,conversationId,messageId)?.agent_revision ?? null;
  }
  claimTrigger(i: TwinIdentity, now = Date.now(), leaseMs = 30_000): {token: string; record: Extract<TwinTransportRecord, {type: "message" | "mention"}>} | null {
    integer(now); integer(leaseMs, 1); if (leaseMs > 300_000) fail("INVALID_INPUT"); integer(now + leaseMs);
    return this.db.transaction(() => {
      const ident = this.current(i); if (!this.getConfig(i.ownerAccountId)?.enabled) return null;
      this.expire(now);
      const row = this.db.query<{id:number;message_json:string}, [string,number,number]>("SELECT t.id,t.message_json FROM twin_triggers t JOIN twin_groups g ON g.identity_json=t.identity_json AND g.conversation_id=t.conversation_id AND g.enabled=1 WHERE t.identity_json=? AND (t.claim_until IS NULL OR t.claim_until<=?) AND NOT EXISTS (SELECT 1 FROM twin_active_tasks a WHERE a.conversation_id=t.conversation_id AND json_extract(a.identity_json,'$.ownerAccountId')=json_extract(t.identity_json,'$.ownerAccountId') AND json_extract(a.identity_json,'$.organizationId')=json_extract(t.identity_json,'$.organizationId')) AND NOT EXISTS (SELECT 1 FROM twin_triggers other WHERE other.identity_json=t.identity_json AND other.conversation_id=t.conversation_id AND other.id<>t.id AND other.claim_until>?) ORDER BY t.id LIMIT 1").get(ident,now,now);
      if (!row) return null;
      const token = randomUUID(); this.db.query("UPDATE twin_triggers SET claim_token=?,claim_until=? WHERE id=?").run(token,now+leaseMs,row.id);
      return { token, record: JSON.parse(row.message_json) };
    }).immediate();
  }
  releaseTrigger(i: TwinIdentity, token: string, now = Date.now()): void { this.finishTrigger(i, token, now, false); }
  cancelTrigger(i: TwinIdentity, token: string, reason: "agent_unavailable" | "agent_changed" | "identity_changed" | "resource_changed" | "resource_unavailable", now = Date.now()): void {
    const ident = this.current(i); text(token); integer(now);
    this.db.transaction(() => {
      if (!this.db.query("SELECT 1 FROM twin_triggers WHERE identity_json=? AND claim_token=? AND claim_until>?").get(ident,token,now)) fail("CONFLICT");
      this.terminate("identity_json=? AND claim_token=? AND claim_until>?", [ident,token,now], reason, now);
    }).immediate();
  }
  /** Atomically preserve the trusted source and fixed public notice before erasing the trigger. */
  refuseWithNotice(i: TwinIdentity, token: string, reason: "resource_changed" | "resource_unavailable", now = Date.now()): TwinDraft {
    const ident = this.current(i); text(token); integer(now);
    if (reason !== "resource_changed" && reason !== "resource_unavailable") fail("INVALID_INPUT");
    return this.db.transaction(() => {
      const row = this.db.query<{conversation_id:string;message_id:string;message_json:string;agent_revision:number}, [string,string,number]>("SELECT conversation_id,message_id,message_json,agent_revision FROM twin_triggers WHERE identity_json=? AND claim_token=? AND claim_until>?").get(ident,token,now);
      if (!row) fail("CONFLICT");
      const config = this.getConfig(i.ownerAccountId), group = this.listGroups(i.ownerAccountId).find(item => item.enabled && item.conversationId === row.conversation_id && identity(item.identity) === ident);
      const account = this.db.query<{state:string;generation:number;identity_json:string|null}, [string]>("SELECT state,generation,identity_json FROM personal_accounts WHERE user_id=? AND provider='dws'").get(i.ownerAccountId);
      const principal = account?.identity_json ? JSON.parse(account.identity_json) : null;
      if (!config?.enabled || identity(config.identity) !== ident || !group || account?.state !== "connected" || account.generation !== i.generation || principal?.subjectId !== i.subjectId || principal?.organizationId !== i.organizationId) fail("CONFLICT");
      const sender = text(JSON.parse(row.message_json).senderId), noticeId = randomUUID(), draftId = randomUUID(), textBody = noticeText(reason, "trigger");
      const authority = { ...(this.isMulti()?{version:2 as const,twinId:this.legacyDefaultId(i.ownerAccountId)!}:{}), identity: i, conversationId: row.conversation_id, triggerMessageId: row.message_id, senderId: sender, groupId: group.id, configRevision: config.revision, groupRevision: group.revision, replyMode: group.replyMode, agentId: config.agentId, agentRevision: row.agent_revision, scopeFingerprint: group.shareScope.fingerprint };
      const replied = this.db.query("SELECT 1 FROM twin_owner_replies WHERE identity_json=? AND conversation_id=? AND trigger_message_id=? AND ambiguous=0 LIMIT 1").get(ident,row.conversation_id,row.message_id);
      const draft: TwinDraft = { kind: "resource_notice", id: draftId, taskId: noticeId, authority, text: textBody, digest: createHash("sha256").update(textBody).digest("hex"), revision: 1, status: replied ? "cancelled" : group.replyMode === "approval" ? "awaiting_approval" : "pending", createdAt: now, updatedAt: now, expiresAt: now + 86_400_000, idempotencyKey: draftId };
      if(authority.version===2)this.db.query("INSERT INTO twin_instance_notices VALUES(?,?,?,?,?,?,?,?,?,?)").run(noticeId,draftId,authority.twinId!,ident,row.conversation_id,row.message_id,sender,reason,"trigger",JSON.stringify(authority));
      else this.db.query("INSERT INTO twin_resource_notices VALUES(?,?,?,?,?,?,?,?,?)").run(noticeId,draftId,ident,row.conversation_id,row.message_id,sender,reason,"trigger",JSON.stringify(authority));
      this.db.query("INSERT INTO twin_drafts(id,task_id,owner,identity_json,conversation_id,trigger_message_id,status,revision,draft_json) VALUES(?,?,?,?,?,?,?,?,?)").run(draftId,noticeId,i.ownerAccountId,ident,row.conversation_id,row.message_id,draft.status,1,JSON.stringify(draft));
      this.terminate("identity_json=? AND claim_token=? AND claim_until>?", [ident,token,now], reason, now);
      return draft;
    }).immediate();
  }
  /** The caller supplies only the host admission snapshot; durable active/draft records corroborate it. */
  noticeForTask(taskId: string, authority: TwinDeliveryAuthority, reason: "resource_changed" | "resource_unavailable", now = Date.now()): TwinDraft | null {
    text(taskId); integer(now);
    // Owner monitoring never falls back to the originating group, including resource failures.
    if (authority.triggerReason === "content_monitor" && authority.monitorAction === "owner") return null;
    return this.db.transaction(() => {
      const ident = identity(authority.identity);
      const prior = this.deliveryForTask(taskId);
      const active = this.db.query<{identity_json:string;conversation_id:string;message_id:string;sender_id:string}, [string]>("SELECT identity_json,conversation_id,message_id,sender_id FROM twin_active_tasks WHERE task_id=?").get(taskId) ?? (authority.version===2 ? this.db.query<{identity_json:string;conversation_id:string;message_id:string;sender_id:string},[string,string]>("SELECT a.identity_json,a.conversation_id,a.message_id,json_extract(r.requester_json,'$.subject_id') AS sender_id FROM twin_instance_active a JOIN personal_requests r ON r.request_id=a.task_id WHERE a.task_id=? AND a.twin_id=?").get(taskId,authority.twinId!) : null);
      if (prior && (prior.kind === "resource_notice" || !["pending", "awaiting_approval", "cancelled"].includes(prior.status) || this.deliveryAttempt(prior.id))) return null;
      if (prior && JSON.stringify(prior.authority) !== JSON.stringify(authority)) fail("CONFLICT");
      if (active && (active.identity_json !== ident || active.conversation_id !== authority.conversationId || active.message_id !== authority.triggerMessageId || active.sender_id !== authority.senderId)) fail("CONFLICT");
      if (!active && !prior) fail("CONFLICT");
      const existing = authority.version===2 ? this.db.query<{draft_id:string},[string,string,string,string]>("SELECT draft_id FROM twin_instance_notices WHERE twin_id=? AND identity_json=? AND conversation_id=? AND trigger_message_id=?").get(authority.twinId!,ident,authority.conversationId,authority.triggerMessageId) : this.db.query<{draft_id:string}, [string,string,string]>("SELECT draft_id FROM twin_resource_notices WHERE identity_json=? AND conversation_id=? AND trigger_message_id=?").get(ident, authority.conversationId, authority.triggerMessageId);
      if (existing) return this.deliveryDraft(existing.draft_id);
      const probe: TwinDraft = { id: "probe", taskId, authority, text: "", digest: "", revision: 1, status: "pending", createdAt: now, updatedAt: now, expiresAt: now + 1, idempotencyKey: "probe" };
      if (!this.deliveryCurrent(probe)) return null;
      const account = this.db.query<{state:string;generation:number;identity_json:string|null}, [string]>("SELECT state,generation,identity_json FROM personal_accounts WHERE user_id=? AND provider='dws'").get(authority.identity.ownerAccountId);
      const principal = account?.identity_json ? JSON.parse(account.identity_json) : null;
      if (account?.state !== "connected" || account.generation !== authority.identity.generation || principal?.subjectId !== authority.identity.subjectId || principal?.organizationId !== authority.identity.organizationId) return null;
      const noticeId = randomUUID(), draftId = randomUUID(), body = noticeText(reason, "task");
      const replied = this.db.query("SELECT 1 FROM twin_owner_replies WHERE identity_json=? AND conversation_id=? AND trigger_message_id=? AND ambiguous=0 LIMIT 1").get(ident, authority.conversationId, authority.triggerMessageId);
      const draft: TwinDraft = { kind: "resource_notice", id: draftId, taskId: noticeId, authority, text: body, digest: createHash("sha256").update(body).digest("hex"), revision: 1, status: replied ? "cancelled" : authority.replyMode === "approval" ? "awaiting_approval" : "pending", createdAt: now, updatedAt: now, expiresAt: now + 86_400_000, idempotencyKey: draftId };
      if (prior && (prior.status === "pending" || prior.status === "awaiting_approval")) this.transitionDelivery(prior.id, prior.revision, prior.status, "cancelled", now);
      if(authority.version===2)this.db.query("INSERT INTO twin_instance_notices VALUES(?,?,?,?,?,?,?,?,?,?)").run(noticeId,draftId,authority.twinId!,ident,authority.conversationId,authority.triggerMessageId,authority.senderId,reason,"task",JSON.stringify(authority));
      else this.db.query("INSERT INTO twin_resource_notices VALUES(?,?,?,?,?,?,?,?,?)").run(noticeId, draftId, ident, authority.conversationId, authority.triggerMessageId, authority.senderId, reason, "task", JSON.stringify(authority));
      this.db.query("INSERT INTO twin_drafts(id,task_id,owner,identity_json,conversation_id,trigger_message_id,status,revision,draft_json) VALUES(?,?,?,?,?,?,?,?,?)").run(draftId, noticeId, authority.identity.ownerAccountId, ident, authority.conversationId, authority.triggerMessageId, draft.status, 1, JSON.stringify(draft));
      return draft;
    }).immediate();
  }
  noticeCurrent(draft: TwinDraft): boolean {
    try {
      if (draft.kind !== "resource_notice" || !this.deliveryCurrent(draft)) return false;
      const row = this.db.query<{draft_id:string;identity_json:string;conversation_id:string;trigger_message_id:string;sender_id:string;reason:"resource_changed"|"resource_unavailable";source:"trigger"|"task";authority_json:string}, [string]>(draft.authority.version===2 ? "SELECT * FROM twin_instance_notices WHERE notice_id=?" : "SELECT * FROM twin_resource_notices WHERE notice_id=?").get(draft.taskId);
      if (!row || row.draft_id !== draft.id || row.identity_json !== identity(draft.authority.identity) || row.conversation_id !== draft.authority.conversationId || row.trigger_message_id !== draft.authority.triggerMessageId || row.sender_id !== draft.authority.senderId || row.authority_json !== JSON.stringify(draft.authority)) return false;
      const body = noticeText(row.reason, row.source); return draft.text === body && draft.digest === createHash("sha256").update(body).digest("hex") && draft.idempotencyKey === draft.id;
    } catch { return false; }
  }
  markTriggerAdmitted(i: TwinIdentity, token: string, taskId: string, now = Date.now()): void {
    text(token); text(taskId); integer(now);
    this.db.transaction(() => {
      const ident = this.current(i);
      const row = this.db.query<{conversation_id:string;message_id:string;message_json:string}, [string,string,number]>("SELECT conversation_id,message_id,message_json FROM twin_triggers WHERE identity_json=? AND claim_token=? AND claim_until>?").get(ident,token,now);
      if (!row) fail("CONFLICT");
      const sender = JSON.parse(row.message_json).senderId;
      text(sender);
      this.db.query("INSERT OR IGNORE INTO twin_active_tasks VALUES(?,?,?,?,?)").run(ident,row.conversation_id,row.message_id,sender,taskId);
      const current = this.db.query<{message_id:string;task_id:string}, [string,string]>("SELECT message_id,task_id FROM twin_active_tasks WHERE identity_json=? AND conversation_id=?").get(ident,row.conversation_id);
      if (current?.message_id !== row.message_id || current.task_id !== taskId) fail("CONFLICT");
    }).immediate();
  }
  activeTriggers(i: TwinIdentity): Array<{ conversationId: string; messageId: string; senderId: string; taskId: string }> {
    const ident = identity(i);
    return this.db.query<{conversation_id:string;message_id:string;sender_id:string;task_id:string}, [string]>("SELECT conversation_id,message_id,sender_id,task_id FROM twin_active_tasks WHERE identity_json=? ORDER BY conversation_id").all(ident)
      .map(row => ({ conversationId: row.conversation_id, messageId: row.message_id, senderId: row.sender_id, taskId: row.task_id }));
  }
  activeForOwner(owner: string): Array<{ identity: TwinIdentity; conversationId: string; messageId: string; senderId: string; taskId: string }> {
    text(owner);
    return this.db.query<{identity_json:string;conversation_id:string;message_id:string;sender_id:string;task_id:string}, [string]>("SELECT identity_json,conversation_id,message_id,sender_id,task_id FROM twin_active_tasks WHERE json_extract(identity_json,'$.ownerAccountId')=? ORDER BY conversation_id").all(owner)
      .map(row => ({ identity: JSON.parse(row.identity_json), conversationId: row.conversation_id, messageId: row.message_id, senderId: row.sender_id, taskId: row.task_id }));
  }
  settleAdmittedTrigger(i: TwinIdentity, conversationId: string, taskId: string, now = Date.now()): void {
    const ident = identity(i); text(conversationId); text(taskId); integer(now);
    this.db.transaction(() => {
      const active = this.db.query<{message_id:string}, [string,string,string]>("SELECT message_id FROM twin_active_tasks WHERE identity_json=? AND conversation_id=? AND task_id=?").get(ident,conversationId,taskId);
      if (!active) fail("CONFLICT");
      this.terminate("identity_json=? AND conversation_id=? AND message_id=?", [ident,conversationId,active.message_id], "settled", now);
    }).immediate();
  }
  completeAdmittedTrigger(i: TwinIdentity, conversationId: string, taskId: string): void {
    const ident = identity(i); text(conversationId); text(taskId);
    this.db.transaction(() => {
      const active = this.db.query<{message_id:string}, [string,string,string]>("SELECT message_id FROM twin_active_tasks WHERE identity_json=? AND conversation_id=? AND task_id=?").get(ident,conversationId,taskId);
      if (!active) fail("CONFLICT");
      this.terminate("identity_json=? AND conversation_id=? AND message_id=?", [ident,conversationId,active.message_id], "settled", Date.now());
      this.db.query("DELETE FROM twin_active_tasks WHERE identity_json=? AND conversation_id=? AND task_id=?").run(ident,conversationId,taskId);
    }).immediate();
  }
  /** Settle only after admission is durably persisted with identity+conversation+message as its idempotency key. */
  settleTrigger(i: TwinIdentity, token: string, now = Date.now()): void { this.finishTrigger(i, token, now, true); }
  private finishTrigger(i: TwinIdentity, token: string, now: number, settle: boolean): void {
    text(token); integer(now);
    this.db.transaction(() => {
      const ident = this.current(i);
      if (settle) {
        if (!this.db.query("SELECT 1 FROM twin_triggers WHERE identity_json=? AND claim_token=? AND claim_until>?").get(ident,token,now)) fail("CONFLICT");
        this.terminate("identity_json=? AND claim_token=? AND claim_until>?", [ident,token,now], "settled", now);
      } else if (this.db.query("UPDATE twin_triggers SET claim_token=NULL,claim_until=NULL WHERE identity_json=? AND claim_token=? AND claim_until>?").run(ident,token,now).changes !== 1) fail("CONFLICT");
    }).immediate();
  }
  ingest(i: TwinIdentity, event: Extract<TwinTransportRecord, {type: "message" | "mention"}>, selfOpenDingTalkId: string, now = Date.now(), agentRevision?: number | null): typeof event | null {
    integer(now);
    const ident = identity(i); text(selfOpenDingTalkId); text(event.conversationId); text(event.messageId); text(event.senderId);
    return this.db.transaction(() => {
      if(this.isMulti() && this.db.query("SELECT 1 FROM twin_route_receipts WHERE identity_json=? AND conversation_id=? AND message_id=? AND state IN ('legacy_time_unknown','legacy_routed','expired')").get(ident,event.conversationId,event.messageId))return null;
      const config = this.getConfig(i.ownerAccountId);
      if (!config?.enabled || identity(config.identity) !== ident) return null;
      const group = this.db.query<{scope_json:string;trigger_aliases_json:string}, [string,string,string]>("SELECT scope_json,trigger_aliases_json FROM twin_groups WHERE owner=? AND identity_json=? AND conversation_id=? AND enabled=1").get(i.ownerAccountId, ident, event.conversationId);
      if (!group) return null;
      if (event.senderId === selfOpenDingTalkId && (!this.selfTriggerEnabled(i, event.conversationId) || this.knownTwinSent(i, event.conversationId, event.messageId) || this.knownTwinReplyEcho(i,event,selfOpenDingTalkId))) return null;
      const inserted = this.db.query("INSERT OR IGNORE INTO twin_events(identity_json,conversation_id,message_id,sender_id) VALUES(?,?,?,?)").run(ident,event.conversationId,event.messageId,event.senderId).changes === 1;
      const existing = this.db.query<{sender_id:string; message_json:string|null; mentioned:number; triggered:number}, [string,string,string]>("SELECT * FROM twin_events WHERE identity_json=? AND conversation_id=? AND message_id=?").get(ident,event.conversationId,event.messageId)!;
      if (existing.sender_id !== event.senderId || existing.triggered) return null;
      // A pre-existing unmentioned row with no payload is an ordinary message whose
      // context body was evicted. The at-me event supplies its own authoritative body.
      const evictedOrdinary = !inserted && existing.message_json === null && !existing.mentioned;
      const message = event.type === "message" ? JSON.stringify(event) : existing.message_json ?? (evictedOrdinary ? JSON.stringify({ ...event, type: "message" }) : null);
      const mentioned = existing.mentioned || event.type === "mention" ? 1 : 0;
      const alias = inserted && event.type === "message" && matchesTwinAlias(event.text, normalizeTwinAliases(JSON.parse(group.trigger_aliases_json)));
      const trigger = !!message && (mentioned === 1 || alias);
      this.db.query("UPDATE twin_events SET message_json=?,mentioned=?,triggered=? WHERE identity_json=? AND conversation_id=? AND message_id=?").run(message,mentioned,Number(trigger),ident,event.conversationId,event.messageId);
      if (trigger) {
        this.expire(now);
        const pending = this.db.query<{count:number}, [string,string]>("SELECT count(*) AS count FROM twin_triggers WHERE identity_json=? AND conversation_id=?").get(ident,event.conversationId)!.count;
        if (!Number.isSafeInteger(agentRevision) || (agentRevision ?? 0) < 1) {
          this.db.query("INSERT OR IGNORE INTO twin_trigger_history VALUES(?,?,?,?,?)").run(ident,event.conversationId,event.messageId,"agent_evidence_missing",now);
        } else if (pending >= 500) {
          this.db.query("INSERT OR IGNORE INTO twin_trigger_history VALUES(?,?,?,?,?)").run(ident,event.conversationId,event.messageId,"overflow",now);
        } else {
          this.db.query("INSERT INTO twin_triggers(identity_json,conversation_id,message_id,message_json,created_at,agent_id,scope_fingerprint,agent_revision,trigger_reason) VALUES(?,?,?,?,?,?,?,?,?)").run(ident,event.conversationId,event.messageId,message!,now,config.agentId,JSON.parse(group.scope_json).fingerprint,agentRevision!,mentioned === 1 ? "platform_mention" : "text_alias");
        }
      }
      if (event.type === "message" && !existing.message_json) {
        this.db.query("INSERT OR IGNORE INTO twin_context(identity_json,conversation_id,message_id,message_json) VALUES(?,?,?,?)").run(ident,event.conversationId,event.messageId,message!);
        this.db.query("DELETE FROM twin_context WHERE identity_json=? AND conversation_id=? AND id NOT IN (SELECT id FROM twin_context WHERE identity_json=? AND conversation_id=? ORDER BY id DESC LIMIT 500)").run(ident,event.conversationId,ident,event.conversationId);
        this.db.query("UPDATE twin_events SET message_json=NULL WHERE identity_json=? AND conversation_id=? AND message_id NOT IN (SELECT message_id FROM twin_context WHERE identity_json=? AND conversation_id=?)").run(ident,event.conversationId,ident,event.conversationId);
      }
      if (trigger && this.db.query("SELECT 1 FROM twin_trigger_history WHERE identity_json=? AND conversation_id=? AND message_id=?").get(ident,event.conversationId,event.messageId)) {
        this.db.query("UPDATE twin_events SET message_json=NULL WHERE identity_json=? AND conversation_id=? AND message_id=?").run(ident,event.conversationId,event.messageId);
      }
      return trigger && this.db.query("SELECT 1 FROM twin_triggers WHERE identity_json=? AND conversation_id=? AND message_id=?").get(ident,event.conversationId,event.messageId) ? JSON.parse(message!) : null;
    }).immediate();
  }
  /** Owner opt-in per group; twin-sent replies stay filtered by delivery evidence. */
  selfTriggerEnabled(i: TwinIdentity, conversationId: string): boolean {
    const ident = identity(i); text(conversationId);
    return !!this.db.query<{self_trigger_enabled:number}, [string,string,string]>("SELECT self_trigger_enabled FROM twin_groups WHERE owner=? AND identity_json=? AND conversation_id=? AND enabled=1").get(i.ownerAccountId, ident, conversationId)?.self_trigger_enabled;
  }
  triggerReason(i: TwinIdentity, conversationId: string, messageId: string): "platform_mention" | "text_alias" | null {
    const row = this.db.query<{ trigger_reason: "platform_mention" | "text_alias" }, [string, string, string]>("SELECT trigger_reason FROM twin_triggers WHERE identity_json=? AND conversation_id=? AND message_id=?").get(identity(i), text(conversationId), text(messageId));
    return row?.trigger_reason ?? null;
  }
  updateGroup(owner: string, id: string, patch: TwinGroupPatch, expectedRevision: number): TwinGroup {
    this.owner(owner); text(id); integer(expectedRevision, 1); integer(expectedRevision + 1, 1);
    if (!patch || typeof patch !== "object" || Object.keys(patch).some(k => !["enabled", "replyMode", "hostExecutionAuthorized", "selfTriggerEnabled", "triggerAliases", "shareScope", "instructions", "monitorEnabled", "monitorAction"].includes(k)) || (patch.enabled !== undefined && typeof patch.enabled !== "boolean") || (patch.hostExecutionAuthorized !== undefined && typeof patch.hostExecutionAuthorized !== "boolean") || (patch.selfTriggerEnabled !== undefined && typeof patch.selfTriggerEnabled !== "boolean") || (patch.replyMode !== undefined && patch.replyMode !== "approval" && patch.replyMode !== "automatic") || (patch.instructions !== undefined && (typeof patch.instructions !== "string" || patch.instructions.length > 4000)) || (patch.monitorEnabled !== undefined && typeof patch.monitorEnabled !== "boolean") || (patch.monitorAction !== undefined && !["owner", "group", "prompt"].includes(patch.monitorAction))) fail("INVALID_INPUT");
    let aliases: string[] | undefined; try { aliases = patch.triggerAliases === undefined ? undefined : normalizeTwinAliases(patch.triggerAliases); } catch { fail("INVALID_INPUT"); }
    const newScope = patch.shareScope === undefined ? undefined : scope(patch.shareScope);
    return this.db.transaction(() => {
      const row = this.db.query<GroupRow, [string, string]>("SELECT * FROM twin_groups WHERE owner=? AND id=?").get(owner, id); if (!row) fail("NOT_FOUND");
      if (row.revision !== expectedRevision) fail("CONFLICT"); this.current(JSON.parse(row.identity_json));
      const instructions=patch.instructions??promptOf(this.db,id),monitorEnabled=patch.monitorEnabled??!!row.monitor_enabled,monitorAction=patch.monitorAction??row.monitor_action??"prompt";
      if(monitorEnabled&&instructions.trim()==="")fail("INVALID_INPUT");
      const legacy=this.legacyDefaultId(owner);
      if(this.isMulti()) {
        if(!legacy || !this.db.query('SELECT 1 FROM twin_groups WHERE id=? AND twin_id=?').get(id,legacy)) fail('NOT_FOUND');
        new TwinInstances(this.db,this.isEnabled).updateGroupRouting(owner,legacy,id,expectedRevision,{...(patch.enabled===undefined?{}:{enabled:patch.enabled}),...(patch.replyMode===undefined?{}:{replyMode:patch.replyMode}),...(patch.hostExecutionAuthorized===undefined?{}:{hostExecutionAuthorized:patch.hostExecutionAuthorized}),...(patch.selfTriggerEnabled===undefined?{}:{selfTriggerEnabled:patch.selfTriggerEnabled}),...(aliases===undefined?{}:{aliasOverride:aliases}),...(patch.instructions===undefined?{}:{instructions:patch.instructions}),...(patch.monitorEnabled===undefined?{}:{monitorEnabled:patch.monitorEnabled}),...(patch.monitorAction===undefined?{}:{monitorAction:patch.monitorAction})});
      }
      this.terminate("identity_json=? AND conversation_id=?", [row.identity_json,row.conversation_id], "group_changed", Date.now());
      if(this.isMulti()&&monitorReady(this.db))this.db.query("UPDATE twin_groups SET enabled=?,reply_mode=?,host_execution_authorized=?,self_trigger_enabled=?,trigger_aliases_json=?,scope_json=?,monitor_enabled=?,monitor_action=?,revision=revision+0 WHERE owner=? AND id=?").run(Number(patch.enabled ?? !!row.enabled), patch.replyMode ?? row.reply_mode, Number(patch.hostExecutionAuthorized ?? !!row.host_execution_authorized), Number(patch.selfTriggerEnabled ?? !!row.self_trigger_enabled), aliases === undefined ? row.trigger_aliases_json : JSON.stringify(aliases), newScope ? JSON.stringify(newScope) : row.scope_json, Number(monitorEnabled), monitorAction, owner, id);
      else {
        if(patch.monitorEnabled!==undefined||patch.monitorAction!==undefined)fail("INVALID_INPUT");
        this.db.query(`UPDATE twin_groups SET enabled=?,reply_mode=?,host_execution_authorized=?,self_trigger_enabled=?,trigger_aliases_json=?,scope_json=?,revision=revision+${this.isMulti()?0:1} WHERE owner=? AND id=?`).run(Number(patch.enabled ?? !!row.enabled), patch.replyMode ?? row.reply_mode, Number(patch.hostExecutionAuthorized ?? !!row.host_execution_authorized), Number(patch.selfTriggerEnabled ?? !!row.self_trigger_enabled), aliases === undefined ? row.trigger_aliases_json : JSON.stringify(aliases), newScope ? JSON.stringify(newScope) : row.scope_json, owner, id);
      }
      if(patch.instructions!==undefined)this.db.query('INSERT INTO twin_group_instructions(group_id,instructions,updated_at) VALUES(?,?,?) ON CONFLICT(group_id) DO UPDATE SET instructions=excluded.instructions,updated_at=excluded.updated_at').run(id,patch.instructions,Date.now());
      this.selfCatchup().sync(owner);
      return groupView(this.db.query<GroupRow, [string, string]>("SELECT * FROM twin_groups WHERE owner=? AND id=?").get(owner, id)!,promptOf(this.db,id));
    }).immediate();
  }
}
