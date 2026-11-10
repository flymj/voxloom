import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, check, el, field, input, note, select, status } from "../../ui/dom.ts";
import { boolean, integer, multilineText, oneOf, record, scrub, text, uuid } from "./metadata.ts";
import { createContextualEditorHost } from "../../ui/contextual-editor.ts";
import { createTwinAgentSetup, createTwinDwsSetup } from "./twin-setup.ts";
import { parsePluginCatalog, pluginStatus } from "./plugin-contract.ts";
import {instanceView,instanceAliases,twinInstancesBase} from "./twin-instance-contract.ts";
import { twinCopy } from "./twin-copy.ts";
import { ApiError } from "../../core/errors.ts";
import { createKbPicker, parseVisibleKbs, type VisibleKb } from "../../ui/kb-picker.ts";
import { cloneTwinKnowledge, effectiveTwinKnowledgeRefs, renderTwinKnowledgeEditor, sameTwinKnowledge, selectedTwinKnowledgeRefs, twinKnowledgeContext, twinKnowledgeGrant, type TwinKnowledgeContext, type TwinKnowledgeGrant, type TwinKnowledgeSelection } from "./twin-knowledge.ts";

const legacyBase = "/api/auth/v1/personal-digital-twin";
type Config = { agentId: string; enabled: boolean; revision: number; id?:string; name?:string; defaultAliases?:string[]; archivedAt?:number|null; observer?:{organizationId:string;subjectId:string;generation:number}; additionalInstructions?:string; knowledge?:TwinKnowledgeSelection };
type Level = "read" | "write" | "high";
type Selection = { skills: string[]; plugins: Array<{ id: string; level: Level }>; mcp: Array<{ serverId: string; tools: Array<{ name: string; level: Level }> }>; knowledge: TwinKnowledgeGrant };
type Group = { twinId?:string;aliasOverride?:string[]|null;defaultReceiver?:boolean; id: string; name: string; enabled: boolean; replyMode: "approval" | "automatic"; hostExecutionAuthorized: boolean; selfTriggerEnabled: boolean; triggerAliases: string[]; revision: number; instructions: string; monitorEnabled: boolean; monitorAction: "owner" | "group" | "prompt"; share: Selection };
type Candidate = { id: string; name: string; hint: string; expiresAt: number };
type Draft = { id: string; taskId: string | null; kind: "task" | "resource_notice"; groupName: string; text: string; digest: string; revision: number; status: string };
/** 群角色控制 @ 和关键词路由。主动判断单独配置。 */
type Role = "observe" | "mention" | "keyword";
type GroupDraft = Group & { aliases: string; role: Role };
type TelemetryTasks = { active: number; completed: number; failed: number; cancelled: number };
type TelemetryReplies = Record<string, number>;
type TelemetryExtra = { refused: number; refusedByReason: Record<string, number>; tasks: TelemetryTasks; replies: TelemetryReplies };
type Telemetry = { generatedAt: number; retention: { perGroup: number; recent: number }; totals: { messages: number; senders: number; messages24h: number; triggers: number; pending: number; active: number; lastMessageAt: number | null } & TelemetryExtra; groups: Array<{ id: string; name: string; enabled: boolean; messages: number; senders: number; messages24h: number; triggers: number; pending: number; lastMessageAt: number | null } & TelemetryExtra>; messages: Array<{ id: string; groupId: string; groupName: string; senderId: string; senderName: string | null; text: string; at: number | null; triggered: boolean; outcome: "queued" | "active" | "completed" | "failed" | "cancelled" | "refused" | null; reason: string | null; taskId: string | null; replyStatus: string | null; evaluationId?: string; monitorState?: "pending" | "ignored" | "skipped_triggered" | "skipped_stale" | "matched" | "queued" | "failed" | "overflow"; monitorReason?: string | null }> };
const replyKeys = ["pending","awaiting_approval","sending","accepted","sent","failed","unknown","cancelled","expired","rejected"] as const;
function telemetryExtraOf(r: Record<string, unknown>): TelemetryExtra {
  const t = r.tasks === undefined ? {} : record(r.tasks), p = r.replies === undefined ? {} : record(r.replies), by = r.refusedByReason === undefined ? {} : record(r.refusedByReason);
  const n = (v: unknown) => v === undefined ? 0 : integer(v);
  return { refused: n(r.refused), refusedByReason: Object.fromEntries(Object.entries(by).map(([k, v]) => [k, integer(v)])), tasks: { active: n(t.active), completed: n(t.completed), failed: n(t.failed), cancelled: n(t.cancelled) }, replies: Object.fromEntries(replyKeys.map(k => [k, n(p[k])])) };
}
const statusLabels: Record<string,string> = { pending: "等待发送；帐号忙时将在空闲后自动继续", awaiting_approval: "等待确认", sending: "发送中或状态待确认", accepted: "已提交发送，送达未确认", sent: "已送达", rejected: "已拒绝", cancelled: "已取消", expired: "已过期", failed: "发送失败", unknown: "发送结果未知" };
const GROUP_INSTRUCTIONS_TEMPLATE = twinCopy.groupInstructionsTemplate;
const PROACTIVE_REPLY_TEMPLATE = "结合群里最近的对话，只有当最新消息提出了与你职责相关、尚未解决的问题，或需要你补充可核实的重要信息时才介入。闲聊、重复提问、已经有人答清楚的问题，或你没有把握提供帮助时，保持安静。命中后简短回复，说明依据和不确定之处。";
function configOf(value: unknown,twinId?:string): Config | null { if(twinId)return instanceView(value,twinId); if (value === null) return null; const r = record(value); return { agentId: text(r.agentId, 128), enabled: boolean(r.enabled), revision: integer(r.revision) }; }
function copyConfig(config:Config|null):Config|null{return config?{...config,...(config.knowledge?{knowledge:cloneTwinKnowledge(config.knowledge)}:{})}:null;}
function groupsOf(value: unknown,expectedTwin?:string): Group[] { if (!Array.isArray(value) || value.length > 500) throw Error("invalid groups"); return value.map(item => { const r = record(item), share = record(r.share);if(expectedTwin&&uuid(r.twinId)!==expectedTwin)throw Error("wrong instance group"); if (!Array.isArray(share.skills) || !Array.isArray(share.plugins) || !Array.isArray(share.mcp) || !Array.isArray(r.triggerAliases) || r.triggerAliases.length > 8) throw Error("invalid share"); return { ...(expectedTwin?{twinId:uuid(r.twinId),aliasOverride:r.aliasOverride===null?null:instanceAliases(r.aliasOverride),defaultReceiver:boolean(r.defaultReceiver)}:{}), id: uuid(r.id), name: text(r.name, 512), enabled: boolean(r.enabled), replyMode: oneOf(r.replyMode, ["approval", "automatic"] as const), hostExecutionAuthorized: boolean(r.hostExecutionAuthorized), selfTriggerEnabled: boolean(r.selfTriggerEnabled), triggerAliases: r.triggerAliases.map(item => text(item, 32)), instructions: r.instructions === undefined || r.instructions === null ? "" : multilineText(r.instructions, 4000), revision: integer(r.revision), monitorEnabled: r.monitorEnabled === undefined ? false : boolean(r.monitorEnabled), monitorAction: r.monitorAction === undefined ? "prompt" : oneOf(r.monitorAction, ["owner", "group", "prompt"] as const), share: { skills: share.skills.map(item => text(item, 128)), plugins: share.plugins.map(item => { const p = record(item); return { id: text(p.id, 128), level: oneOf(p.level, ["read", "write", "high"] as const) }; }), mcp: share.mcp.map(item => { const m = record(item); if (!Array.isArray(m.tools)) throw Error("invalid tools"); return { serverId: text(m.serverId, 128), tools: m.tools.map(tool => { const t = record(tool); return { name: text(t.name, 256), level: oneOf(t.level, ["read", "write", "high"] as const) }; }) }; }), knowledge: twinKnowledgeGrant(share.knowledge) } }; }); }
function draftBody(value:unknown):string {if(typeof value!=="string"||value.length>40000||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value))throw Error("invalid draft body");return value;}
function draftsOf(value: unknown): Draft[] { if (!Array.isArray(value) || value.length > 200) throw Error("invalid drafts"); return value.map(item => { const r = record(item), digest = text(r.digest, 64), state = text(r.status, 32), kind = oneOf(r.kind, ["task", "resource_notice"] as const), taskId = r.taskId === null ? null : uuid(r.taskId); if (!/^[a-f0-9]{64}$/.test(digest) || !Object.hasOwn(statusLabels, state) || (kind === "resource_notice") !== (taskId === null)) throw Error("invalid draft"); return { id: uuid(r.id), taskId, kind, groupName: text(r.groupName, 512), text: draftBody(r.text), digest, revision: integer(r.revision), status: state }; }); }
function telemetryOf(value: unknown): Telemetry {
  const r = record(value), retention = record(r.retention), totals = record(r.totals);
  if (!Array.isArray(r.groups) || r.groups.length > 500 || !Array.isArray(r.messages) || r.messages.length > 50) throw Error("invalid telemetry");
  const at = (v: unknown) => v === null || v === undefined ? null : integer(v);
  return { generatedAt: integer(r.generatedAt), retention: { perGroup: integer(retention.perGroup), recent: integer(retention.recent) },
    totals: { messages: integer(totals.messages), senders: integer(totals.senders), messages24h: integer(totals.messages24h), triggers: integer(totals.triggers), pending: integer(totals.pending), active: integer(totals.active), lastMessageAt: at(totals.lastMessageAt), ...telemetryExtraOf(totals) },
    groups: r.groups.map(item => { const g = record(item); return { id: uuid(g.id), name: text(g.name, 512), enabled: boolean(g.enabled), messages: integer(g.messages), senders: integer(g.senders), messages24h: integer(g.messages24h), triggers: integer(g.triggers), pending: integer(g.pending), lastMessageAt: at(g.lastMessageAt), ...telemetryExtraOf(g) }; }),
    messages: r.messages.map(item => { const m = record(item); return { id: text(m.id, 128), groupId: uuid(m.groupId), groupName: text(m.groupName, 512), senderId: text(m.senderId, 128), senderName: m.senderName === null ? null : text(m.senderName, 128), text: text(m.text, 512), at: at(m.at), triggered: boolean(m.triggered), outcome: m.outcome === undefined || m.outcome === null ? null : oneOf(m.outcome, ["queued","active","completed","failed","cancelled","refused"] as const), reason: m.reason === undefined || m.reason === null ? null : text(m.reason, 128), taskId: m.taskId === undefined || m.taskId === null ? null : text(m.taskId, 128), replyStatus: m.replyStatus === undefined || m.replyStatus === null ? null : text(m.replyStatus, 32), ...(m.evaluationId === undefined ? {} : { evaluationId: text(m.evaluationId, 32) }), ...(m.monitorState === undefined ? {} : { monitorState: oneOf(m.monitorState, ["pending", "ignored", "skipped_triggered", "skipped_stale", "matched", "queued", "failed", "overflow"] as const) }), ...(m.monitorReason === undefined ? {} : { monitorReason: m.monitorReason === null ? null : text(m.monitorReason, 160) }) }; }) };
}

export function createDigitalTwin(ctx: FeatureContext,twinId?:string,initialTab?:string): FeaturePage {
  const base=twinId?twinInstancesBase+"/"+uuid(twinId):legacyBase;
  const node = el("section", twinId ? "page digital-twin-page twin-instance-detail" : "page digital-twin-page"), body = el("div"), message = status();
  node.id = "personal-digital-twin"; node.append(message, body);
  const owner = ctx.session.user?.userId;
  let disposed = false, busy = false, epoch = 0, config: Config | null = null, groups: Group[] = [], drafts: Draft[] = [], candidates: Candidate[] = [], complete = true, searched = false, queryText = "", searchError = "";
  let connection="连接状态未读取";
  let telemetry: Telemetry | null = null;
  let agents: Array<{ id: string; name: string }> = [];
  let knowledgeContext: TwinKnowledgeContext | null = null, knowledgeContextAgentId = "";
  let editor: { groupId: string; revision:number; selection: Selection; catalog: { skills: Array<{ name: string; level: Level }>; plugins: Array<{ id: string; name: string }>; mcp: Array<{ id: string; name: string; available: boolean; tools: Array<{ name: string; level: Level; share: "read" | "write"; readOnly: boolean }> }> }; agentKbs: string[]; kbs: VisibleKb[]; knowledgeStale: boolean; plan: { token: string; preview: string[] } | null } | null = null;
  let listener: { lastEventAt:number|null; catchup:Array<{through:number;groupId:string;state:"initializing"|"active";reason:string|null}>; state: string; reason: string | null; coverage: string | null; history: Array<{ reason: string; recordedAt: number }>; resourceIssues: Array<{ groupName: string; reason: "changed" | "unavailable" }> } | null = null;
  const chosen = new Set<string>();
  const setupHost = el("div"); node.append(setupHost);
  const setup = createContextualEditorHost({...ctx,isCurrent:current},setupHost);
  const requestedTab = twinId && (initialTab === "telemetry" || initialTab === "sharing" || initialTab === "history") ? initialTab : "runtime";
  let configDraft: Config | null = null, configDirty=false, expandedGroup:string|null=null, searchOpen:boolean|undefined, advancedOpen=false, groupFilter="", activeTab:"runtime"|"telemetry"|"sharing"|"history"=requestedTab;
  const groupDrafts=new Map<string,GroupDraft>();
  let saveConflict:{configRevision:number;groups:Map<string,number>}|null=null;
  function noteRealEdit(){if(!saveConflict)return;if(configDraft)configDraft.revision=saveConflict.configRevision;for(const [id,revision] of saveConflict.groups){const draft=groupDrafts.get(id);if(draft)draft.revision=revision;}saveConflict=null;}
  function groupRole(group:Group):Role { if(group.triggerAliases.length)return "keyword"; if(!twinId)return "mention"; return group.defaultReceiver===false ? "observe" : "mention"; }
  function groupDraft(group:Group):GroupDraft {let draft=groupDrafts.get(group.id);if(!draft){draft={...structuredClone(group),aliases:group.triggerAliases.join(", "),role:groupRole(group)};groupDrafts.set(group.id,draft);}return draft;}
  function groupPatch(group:Group,draft:GroupDraft):Record<string,unknown>&{expectedRevision:number}{const aliasValues=draft.aliases.split(/[,\s]+/u).filter(Boolean);return{expectedRevision:draft.revision,enabled:draft.enabled,replyMode:draft.replyMode,hostExecutionAuthorized:draft.hostExecutionAuthorized,selfTriggerEnabled:draft.selfTriggerEnabled,instructions:draft.instructions,monitorEnabled:draft.monitorEnabled,monitorAction:draft.monitorAction,...(twinId?{aliasOverride:draft.role==="keyword"?(draft.aliasOverride===null?null:aliasValues):[],defaultReceiver:draft.role!=="observe"}:{triggerAliases:draft.role==="keyword"?aliasValues:[]})};}
  function groupDirty(group:Group):boolean{const draft=groupDrafts.get(group.id);if(!draft)return false;if(draft.enabled!==group.enabled||draft.replyMode!==group.replyMode||draft.hostExecutionAuthorized!==group.hostExecutionAuthorized||draft.selfTriggerEnabled!==group.selfTriggerEnabled||draft.instructions!==group.instructions||draft.monitorEnabled!==group.monitorEnabled||draft.monitorAction!==group.monitorAction)return true;const patch=groupPatch(group,draft);return twinId?JSON.stringify(patch.aliasOverride)!==JSON.stringify(group.aliasOverride)||draft.defaultReceiver!==group.defaultReceiver:JSON.stringify(patch.triggerAliases)!==JSON.stringify(group.triggerAliases);}
  function knowledgeDirty():boolean{if(!twinId)return false;const draft=configDraft?.knowledge??{mode:"inherit" as const},saved=config?.knowledge??{mode:"inherit" as const};return !sameTwinKnowledge(draft,saved);}
  const dirty=()=>configDirty||groups.some(groupDirty)||!!editor&&JSON.stringify(editor.selection)!==JSON.stringify(groups.find(g=>g.id===editor!.groupId)?.share)||setup.isDirty();
  function help(title:string,copy:string){const details=el("details","twin-help");details.append(el("summary","",title),note(copy));return details;}
  async function openSetup(kind:"agent"|"dws",id:string|null=null){if(!current()||busy||setup.isOpen())return;const result=await setup.open({purpose:"twin-"+kind,title:kind==="agent"?(id?"配置 Agent":"创建 Agent"):"钉钉连接",create:(context,actions)=>kind==="agent"?createTwinAgentSetup(context,id,actions):createTwinDwsSetup(context,actions)});if(!current())return;await refresh();if(result.status==="saved"&&kind==="agent"&&result.resource.resourceId!==(configDraft?.agentId??config?.agentId)){configDraft={...(configDraft??config??{}),agentId:result.resource.resourceId,enabled:configDraft?.enabled??config?.enabled??false,revision:configDraft?.revision??config?.revision??0};configDirty=true;render();}}

  function dispose() { if (disposed) return; disposed = true; epoch++; setup.dispose(); groupDrafts.clear(); chosen.clear(); candidates = []; agents = []; drafts = []; editor = null; knowledgeContext = null; scrub(node); }
  function current() { if (disposed) return false; if (!ctx.isCurrent() || !owner || ctx.session.operator || ctx.session.user?.userId !== owner) { dispose(); return false; } return true; }
  function failureText(error: unknown): string {
    const value=error!==null&&typeof error==="object"?error as {status?:unknown;code?:unknown;message?:unknown}:null,status=typeof value?.status==="number"?value.status:null,code=typeof value?.code==="string"?value.code:"";
    if(status===401)return "授权已失效，请重新连接钉钉 DWS。";
    if((code.startsWith("twin_")||code==="conflict"||code==="not_found"||code==="unavailable")&&typeof value?.message==="string")return value.message;
    return "操作未确认，请重新读取并检查账号授权后再试。";
  }
  async function action(fn: () => Promise<void>, sink: "page" | "search" | "result" = "page") { if (!current() || busy || setup.isOpen()) return; busy = true; for(const control of body.querySelectorAll("button,input,select,textarea"))(control as HTMLInputElement).disabled=true; const ticket = ++epoch; try { await fn(); if (!current() || ticket !== epoch) return; if (sink === "search") searchError = ""; else if(sink!=="result")message.textContent = ""; } catch (error) { if (current() && ticket === epoch) { const text = failureText(error); if (sink === "search") searchError = text; else message.textContent = text; } } finally { if (current() && ticket === epoch) { busy = false; render(); } } }
  async function read() {
    if (!current()) return;
    const [rawAgents, rawConfig, rawGroups, rawDrafts, rawStatus] = await Promise.all([ctx.request("/api/auth/v1/agents"), ctx.request(base + "/config"), ctx.request(base + "/groups"), ctx.request(base + "/drafts"), ctx.request(base + "/status")]);
    if (!current()) return;
    if (!Array.isArray(rawAgents) || rawAgents.length > 200) throw Error("invalid agents");
    const nextAgents = rawAgents.flatMap(item => { const r = record(item); return r.ownerAccountId === owner && r.kind === "local" ? [{ id: text(r.agentId, 128), name: text(r.name, 120) }] : []; });
    const nextConfig = configOf(rawConfig,twinId), nextGroups = groupsOf(rawGroups,twinId), nextDrafts = draftsOf(rawDrafts);
    const s = record(rawStatus);if(twinId&&s.transportScope!=="account")throw Error("invalid transport scope"); if (!Array.isArray(s.history) || s.history.length > 50 || !Array.isArray(s.resourceIssues) || s.resourceIssues.length > 500) throw Error("invalid status");
    const nextListener: NonNullable<typeof listener> = { lastEventAt:s.lastEventAt===undefined||s.lastEventAt===null?null:integer(s.lastEventAt), catchup: Array.isArray(s.catchup)?s.catchup.map(item=>{const r=record(item);return {through:integer(r.through),groupId:uuid(r.groupId),state:oneOf(r.state,["initializing","active"] as const),reason:r.reason===null?null:text(r.reason,128)};}):[], state: oneOf(s.state, ["stopped", "connecting", "ready", "degraded", "held"] as const), reason: s.reason === null ? null : text(s.reason, 128), coverage: s.coverage === null ? null : oneOf(s.coverage, ["uncertain"] as const), history: s.history.map(item => { const r = record(item); return { reason: text(r.reason, 128), recordedAt: integer(r.recordedAt) }; }), resourceIssues: s.resourceIssues.map(item => { const r = record(item); uuid(r.groupId); return { groupName: text(r.groupName, 512), reason: oneOf(r.reason, ["changed", "unavailable"] as const) }; }) };
    agents=nextAgents;config=nextConfig;groups=nextGroups;drafts=nextDrafts;listener=nextListener;
    if(saveConflict){saveConflict.configRevision=nextConfig?.revision??saveConflict.configRevision;saveConflict.groups=new Map(nextGroups.map(group=>[group.id,group.revision]));}
    if(!configDirty)configDraft=copyConfig(config);
    for(const id of groupDrafts.keys())if(!groups.some(g=>g.id===id))groupDrafts.delete(id);
    if(!groups.some(g=>g.id===expandedGroup))expandedGroup=groups[0]?.id??null;
    if(twinId&&nextConfig){
      try{
        const raw=record(await ctx.request(base+"/resources")),nextKnowledge=twinKnowledgeContext(raw.knowledge);
        if(!nextConfig.knowledge||!sameTwinKnowledge(nextKnowledge.selection,nextConfig.knowledge))throw Error("inconsistent instance knowledge");
        if(!current())return;
        knowledgeContext=nextKnowledge;knowledgeContextAgentId=nextConfig.agentId;
      }catch{if(current()){knowledgeContext=null;knowledgeContextAgentId=nextConfig.agentId;}}
    }else{knowledgeContext=null;knowledgeContextAgentId="";}
  }
  async function refresh() { await action(async()=>{await read();try{const catalog=parsePluginCatalog(await ctx.request("/api/auth/v1/plugins"));if(current()){const dws=catalog.find(item=>item.id==="dws");connection=dws?pluginStatus(dws):"未安装";}}catch{if(current())connection="连接状态暂不可用";}if(twinId&&activeTab==="telemetry")telemetry=telemetryOf(await ctx.request(base+"/telemetry"));}); }
  async function loadTelemetry() { if(!twinId)return; await action(async()=>{telemetry=telemetryOf(await ctx.request(base+"/telemetry"));}); }
  function savedKnowledgeRefs():string[]|null{const saved=config?.knowledge??{mode:"inherit" as const};return selectedTwinKnowledgeRefs(saved,knowledgeContext&&config&&knowledgeContextAgentId===config.agentId?knowledgeContext.agentRefs:null);}
  function appendGroupKnowledgeSummary(row:HTMLElement,group:Group,preview=false){
    if(!twinId||!config)return;const selected=savedKnowledgeRefs(),effective=effectiveTwinKnowledgeRefs(selected,group.share.knowledge);
    row.append(note(selected===null?"分身已保存选择的知识库暂不可确认。":"分身已保存选择 "+selected.length+" 个知识库"+(config.knowledge?.mode==="inherit"?"（跟随 Agent）":"（自定义）")+"。"));
    if(effective===null){row.append(note("本群实际生效知识库暂不可计算；请重新读取知识库上下文。"));return;}
    let reason="";if(!effective.length){if(selected?.length===0&&config.knowledge?.mode==="custom")reason="：此分身不使用知识库";else if(group.share.knowledge.mode==="subset"&&!group.share.knowledge.items.length)reason="：空子集未选择知识库";else if(group.share.knowledge.mode==="subset")reason="：群子集与分身当前选择没有交集";else if(selected?.length===0&&config.knowledge?.mode==="inherit")reason="：当前 Agent 默认未关联知识库";}
    row.append(note((preview?"未保存预览：预计生效 ":"本群实际生效 ")+effective.length+" 个知识库"+reason+(preview?"（尚未确认）":"")+"。实例选择与群共享授权是两层设置。"));
  }
  async function discardConfig(){if(!current()||busy||!configDirty)return;const answer=await ctx.dialogs.ask("放弃分身配置修改？","尚未保存的分身与知识库修改将丢失。",[["stay","继续编辑"],["discard","放弃修改"]] as const,"stay");if(current()&&answer==="discard"){configDraft=copyConfig(config);configDirty=false;saveConflict=null;render();}}
  async function saveConfig(){if(saveConflict)throw new ApiError(409,"twin_conflict","配置存在冲突；请先核对最新状态并作真实编辑，不要直接重发。");const draft=configDraft;if(!draft)throw Error("missing config");if(!draft.agentId)throw Error("missing agent");if(twinId){if(config?.archivedAt!=null)throw Error("archived");text(draft.name?.trim(),120);instanceAliases(draft.defaultAliases??[]);multilineText(draft.additionalInstructions??"",4000);}
    const draftKnowledge=draft.knowledge??{mode:"inherit" as const},savedKnowledge=config?.knowledge??{mode:"inherit" as const};
    const body={agentId:draft.agentId,enabled:draft.enabled,expectedRevision:draft.revision,...(twinId?{name:draft.name?.trim(),defaultAliases:draft.defaultAliases??[],additionalInstructions:draft.additionalInstructions??"",...(!sameTwinKnowledge(draftKnowledge,savedKnowledge)?{knowledge:cloneTwinKnowledge(draftKnowledge)}:{})}:{})};
    let raw:unknown;try{raw=await ctx.request(base+"/config",{method:"PATCH",body});}catch(error){if(twinId)await read().catch(()=>{});throw error;}
    if(twinId){let saved;try{saved=instanceView(raw,twinId);if(saved.agentId!==draft.agentId||saved.enabled!==draft.enabled||saved.name!==draft.name?.trim()||JSON.stringify(saved.defaultAliases)!==JSON.stringify(draft.defaultAliases??[])||saved.additionalInstructions!==(draft.additionalInstructions??"")||!sameTwinKnowledge(saved.knowledge,draftKnowledge))throw Error("save response mismatch");}catch(error){await read().catch(()=>{});throw error;}config=saved;configDraft=copyConfig(saved);}configDirty=false;saveConflict=null;await read();
  }
  async function saveAll(){
    if(saveConflict)throw new ApiError(409,"twin_conflict","配置存在冲突；请先核对最新状态并作真实编辑，不要直接重发。");
    const draft=configDraft;if(!twinId||!draft)return;if(knowledgeDirty())throw new ApiError(409,"twin_knowledge_pending","实例知识库修改需先使用“保存分身”单独确认；尚未保存任何统一配置修改。");
    text(draft.name?.trim(),120);if(!draft.name?.trim())throw new ApiError(400,"twin_validation",twinCopy.nameRequired);if(!draft.agentId)throw new ApiError(400,"twin_validation",twinCopy.agentRequired);const defaultAliases=instanceAliases(draft.defaultAliases??[]),additionalInstructions=multilineText(draft.additionalInstructions??"",4000);
    const dirtyGroups=groups.filter(groupDirty);for(const group of dirtyGroups){const local=groupDraft(group),patch=groupPatch(group,local);if(local.role==="keyword"&&(patch.aliasOverride===null?defaultAliases:patch.aliasOverride as string[]).length===0)throw new ApiError(400,"twin_validation",twinCopy.triggerRequired);if(Array.isArray(patch.aliasOverride))instanceAliases(patch.aliasOverride);if(local.monitorEnabled&&!local.instructions.trim())throw new ApiError(400,"twin_validation",twinCopy.monitorRequired(group.name));}
    const count=(configDirty?1:0)+dirtyGroups.length;if(!count)return;const patches=dirtyGroups.map(group=>({id:group.id,...groupPatch(group,groupDraft(group))}));
    let raw:unknown;try{raw=await ctx.request(base+"/configuration",{method:"PUT",body:{expectedRevision:draft.revision,name:draft.name.trim(),agentId:draft.agentId,enabled:draft.enabled,defaultAliases,additionalInstructions,groups:patches}});}catch(error){
      const rawCode=error!==null&&typeof error==="object"?(error as {code?:unknown}).code:undefined,code=typeof rawCode==="string"?rawCode.toLowerCase():"";if(code==="conflict"||code==="not_found"){
        await read().catch(()=>{});saveConflict={configRevision:config?.revision??draft.revision,groups:new Map(groups.map(group=>[group.id,group.revision]))};const changed=patches.find(patch=>{const currentGroup=groups.find(group=>group.id===patch.id);return !currentGroup||currentGroup.revision!==patch.expectedRevision;});let diagnosis:string=twinCopy.conflictUnattributed;
        if(changed){const original=dirtyGroups.find(group=>group.id===changed.id);diagnosis=twinCopy.groupConflict(original?.name??changed.id);}else if(config&&config.revision!==draft.revision)diagnosis=twinCopy.twinConflict;else if(!agents.some(agent=>agent.id===draft.agentId))diagnosis=twinCopy.agentUnavailable;else{const issue=dirtyGroups.find(group=>listener?.resourceIssues.some(item=>item.groupName===group.name));if(issue)diagnosis=twinCopy.resourceChanged(issue.name);}
        throw new ApiError(409,"twin_conflict",diagnosis);
      }throw error;
    }
    try{const result=record(raw),saved=instanceView(result.instance,twinId),savedGroups=groupsOf(result.groups,twinId);if(!sameTwinKnowledge(saved.knowledge,draft.knowledge??{mode:"inherit"}))throw Error("save response mismatch");config=saved;configDraft=copyConfig(saved);configDirty=false;for(const group of savedGroups)groupDrafts.delete(group.id);groups=groups.map(group=>savedGroups.find(savedGroup=>savedGroup.id===group.id)??group);saveConflict=null;await read();message.textContent=twinCopy.saved(count);}catch(error){await read().catch(()=>{});throw error;}
  }
  function render() {
    scrub(body); body.replaceChildren(); if (!current()) return;
    const overview=el("header","twin-toolbar"),workspace=el("div",twinId&&!groups.length?"twin-workbench twin-workbench-empty":"twin-workbench"),sidebar=el("aside","twin-sidebar"),groupSection=el("main","twin-editor"),runtime=el("aside","twin-runtime");
    body.append(overview);workspace.append(sidebar,groupSection,runtime);overview.append(el("h1","",config?.name??"数字分身"));if(twinId)overview.append(button("分身列表",()=>{if(current()&&!busy)ctx.navigate("#digital-twins");}));
    const diagnostics=el("details","twin-diagnostics");diagnostics.append(el("summary","","诊断与覆盖范围"));
    runtime.append(el("h2","","运行状态"));
    function metric(label:string,value:string){const line=el("div","twin-metric");line.append(el("span","",label),el("strong","",value));runtime.append(line);}
    metric("钉钉连接",connection);
    if(twinId&&config?.observer)metric("观察身份",config.observer.organizationId+" / "+config.observer.subjectId);
    if (listener) {
      const labels: Record<string,string> = { stopped: "已停止", connecting: "正在连接", ready: "本地订阅就绪", degraded: "监听不可用", held: "监听等待恢复" };
      const reasons: Record<string,string> = { cleanup_pending: "监听清理未完成，请联系管理员检查后恢复。", self_identity_unverified: "无法确认本人身份，请检查钉钉联系人查询权限。", no_enabled_groups: "请先启用所选群。", listener_error: "监听失败，请检查钉钉授权与群支持情况。" };
      metric(twinId?"共享监听":"监听状态",labels[listener.state] ?? "监听状态不可用");
      if(listener.lastEventAt===null)diagnostics.append(note("云端消息投递尚未确认；本地订阅就绪不代表已收到云端消息。"));else diagnostics.append(note("最近收到云端事件："+new Date(listener.lastEventAt).toLocaleString()));
      if (listener.reason) diagnostics.append(note(reasons[listener.reason] ?? "监听暂不可用，请检查钉钉授权与群支持情况。"));
      if (listener.coverage) diagnostics.append(note("覆盖范围不确定，断线期间可能遗漏消息。"));
      for (const item of listener.history) if (item.reason !== "settled") diagnostics.append(note(new Date(item.recordedAt).toLocaleString()+" · "+(item.reason === "expired" ? "有排队消息已过期。" : item.reason === "resource_unavailable" ? "共享资源暂时无法验证，请恢复连接后在群里重新 @。" : item.reason === "resource_changed" ? "共享资源已变化，请重新确认后在群里重新 @。" : "有排队消息因配置或授权变化而取消。")));
      for (const item of listener.resourceIssues) diagnostics.append(note(item.groupName + (item.reason === "changed" ? "：共享资源已变化，请重新选择并确认。" : "：暂时无法验证共享资源，请检查连接及权限后重试。")));
    }
    const currentConfig=configDraft??{agentId:"",enabled:false,revision:0,additionalInstructions:""};
    const picker=select("twin-agent",[["","请选择 Agent"],...agents.map(agent=>[agent.id,agent.name] as const)],currentConfig.agentId);
    picker.addEventListener("change",()=>{noteRealEdit();configDraft={...(configDraft??currentConfig),agentId:picker.value};configDirty=true;render();});
    const enabled=check("twin-enabled","启用分身",currentConfig.enabled,yes=>{noteRealEdit();configDraft={...(configDraft??currentConfig),enabled:yes};configDirty=true;});
    const agentActions=el("div","twin-actions");
    agentActions.append(button("编辑 Agent",()=>{if(picker.value)void openSetup("agent",picker.value);}),button("创建 Agent",()=>void openSetup("agent")));
    const dwsSettings=button("钉钉连接",()=>void openSetup("dws"));
    const saveTwin=button("保存分身",()=>void action(saveConfig));
    const discard=button("放弃分身草稿",()=>void discardConfig());
    if(twinId){
      const headerActions=el("div","twin-detail-save");
      if(configDirty)headerActions.append(discard);
      const saveAllButton=button(twinCopy.saveAll,()=>void action(saveAll,"result"),"button primary");
      saveTwin.title="保存分身设置和知识库";
      saveAllButton.title=twinCopy.saveScope;
      headerActions.append(saveTwin,saveAllButton);
      overview.append(headerActions);

      const settings=el("section","twin-detail-settings"), fields=el("div","twin-detail-fields"), tools=el("div","twin-detail-tools");
      const name=input("twin-instance-name",currentConfig.name??""),aliases=input("twin-instance-aliases",currentConfig.defaultAliases?.join(", ")??"");
      name.addEventListener("input",()=>{noteRealEdit();configDraft={...(configDraft??currentConfig),name:name.value};configDirty=true;});
      aliases.addEventListener("input",()=>{noteRealEdit();configDraft={...(configDraft??currentConfig),defaultAliases:aliases.value.split(/[,\s]+/u).filter(Boolean)};configDirty=true;});
      fields.append(field("分身名称",name),field("默认 Agent",picker),field("默认触发名（可选）",aliases,"留空时只响应真实 @。多个名称用逗号分隔，最多 8 个。"));
      tools.append(enabled,agentActions);
      settings.append(el("h2","","分身设置"),fields,tools);

      const advanced=el("details","twin-detail-advanced"), advancedFields=el("div","twin-detail-advanced-fields");
      advanced.open=advancedOpen;
      advanced.addEventListener("toggle",()=>{if(advanced.isConnected)advancedOpen=advanced.open;});
      const additional=el("textarea","twin-additional-instructions") as HTMLTextAreaElement;
      additional.id="twin-additional-instructions";
      additional.maxLength=4000;
      additional.value=currentConfig.additionalInstructions??"";
      additional.placeholder=twinCopy.additionalPlaceholder;
      additional.addEventListener("input",()=>{noteRealEdit();configDraft={...(configDraft??currentConfig),additionalInstructions:additional.value};configDirty=true;});
      advancedFields.append(field(twinCopy.additionalInstructions,additional,twinCopy.additionalHelp),renderTwinKnowledgeEditor({selection:currentConfig.knowledge??{mode:"inherit"},context:knowledgeContext,contextAgentId:knowledgeContextAgentId,draftAgentId:currentConfig.agentId,disabled:busy||config?.archivedAt!=null,onChange:selection=>{noteRealEdit();configDraft={...(configDraft??currentConfig),knowledge:cloneTwinKnowledge(selection)};configDirty=true;render();}}));
      advanced.append(el("summary","","追加指令与知识库"),advancedFields);
      settings.append(advanced);
      if(config?.archivedAt!=null)settings.append(note("此分身已归档，配置只读。"));
      if(configDirty&&config&&config.revision!==currentConfig.revision)settings.append(note("分身配置已更新。草稿已保留，请核对最新配置。"));
      body.append(settings);
      runtime.append(dwsSettings);
    }else{
      const basic=el("div","twin-basic");
      basic.append(field("默认 Agent",picker),enabled,saveTwin);
      if(configDirty)basic.append(discard);
      agentActions.append(dwsSettings);
      overview.append(basic,agentActions,el("span","twin-connection-status",connection));
    }
    body.append(workspace);
    runtime.append(button("刷新状态",()=>void refresh()));
    sidebar.append(el("h2","","会话群"));const localFilter=input("twin-group-filter",groupFilter);localFilter.placeholder="筛选已选群";localFilter.setAttribute("aria-label","筛选已选群");localFilter.addEventListener("input",()=>{groupFilter=localFilter.value;for(const item of sidebar.querySelectorAll(".twin-group-choice"))(item as HTMLElement).hidden=!(item.textContent??"").toLocaleLowerCase().includes(groupFilter.toLocaleLowerCase());});
    const groupList=el("nav","twin-group-list");groupList.setAttribute("aria-label","已选会话群");if(!twinId||groups.length)sidebar.append(localFilter,groupList);
    for(const group of groups){const choice=button("",()=>{if(!current()||busy||setup.isOpen())return;expandedGroup=group.id;render();},"twin-group-choice");choice.id="twin-select-"+group.id;choice.setAttribute("aria-pressed",String(expandedGroup===group.id));choice.append(el("strong","",group.name),el("span","",(group.enabled?"已启用":"未启用")+(groupDirty(group)?" · 未保存":"")));choice.hidden=!group.name.toLocaleLowerCase().includes(groupFilter.toLocaleLowerCase());groupList.append(choice);}
    const searchBox=el("details","twin-add-group");searchBox.open=searchOpen??(!!twinId&&!groups.length);searchBox.addEventListener("toggle",()=>{if(searchBox.isConnected)searchOpen=searchBox.open;});searchBox.append(el("summary","","添加会话群"));sidebar.append(searchBox);
    const selected=groups.find(g=>g.id===expandedGroup),editorHeading=el("div","twin-editor-heading");editorHeading.append(el("h2","",selected?.name??"会话配置"),el("span","",selected?"配置版本 v"+selected.revision:"请选择或添加会话群"));groupSection.append(editorHeading);
    const tabs=el("div","twin-tabs");tabs.setAttribute("role","tablist");tabs.setAttribute("aria-label","会话配置");groupSection.append(tabs);
    const tabDefs: ReadonlyArray<readonly ["runtime"|"telemetry"|"sharing"|"history",string]> = twinId ? [["runtime","运行配置"],["telemetry","遥测"],["sharing","共享能力"],["history","日志与诊断"]] : [["runtime","运行配置"],["sharing","共享能力"],["history","日志与诊断"]];
    if(!twinId&&activeTab==="telemetry")activeTab="runtime";
    for(const [id,label] of tabDefs){const tab=button(label,()=>{if(!current()||busy||setup.isOpen())return;activeTab=id;if(id==="telemetry")void loadTelemetry();else render();},"twin-tab");tab.id="twin-tab-"+id;tab.setAttribute("role","tab");tab.setAttribute("aria-selected",String(activeTab===id));tab.setAttribute("aria-controls","twin-tab-content");tabs.append(tab);}
    const content=el("section","twin-tab-content");content.id="twin-tab-content";content.setAttribute("role","tabpanel");content.setAttribute("aria-labelledby","twin-tab-"+activeTab);groupSection.append(content);
    if(selected){metric("回复策略",selected.replyMode==="automatic"?"自动发送":"审批后发送");metric("共享能力",String(selected.share.skills.length+selected.share.plugins.length+selected.share.mcp.length)+" 项");const catchup=listener?.catchup.find(item=>item.groupId===selected.id);if(selected.enabled && selected.hostExecutionAuthorized){metric("群消息补收",catchup?.reason?"暂不可用":catchup?.state==="active"?"已生效":catchup?.state==="initializing"?"准备中":"状态未读取");if(catchup?.reason)runtime.append(help("补收恢复说明","群消息补收暂不可用；消息过密或积压超过30分钟时，请关闭后重新开启以从当前消息开始。"));if(catchup?.state==="active")metric("补收水位",new Date(catchup.through).toLocaleString());}}
    const pending=drafts.filter(d=>d.status==="awaiting_approval").length;runtime.append(button("待审批回复 · "+pending,()=>{if(!current()||busy)return;activeTab="history";render();}));

    if (config) {
      const query = input("twin-search", queryText); query.addEventListener("input", () => { queryText = query.value; }); searchBox.append(field("群名称", query));
      searchBox.append(button("搜索群", () => void action(async () => {
        const r = record(await ctx.request(base + "/group-search", { method: "POST", body: { query: query.value } }));
        if (!Array.isArray(r.candidates) || r.candidates.length > 500) throw Error("invalid candidates");
        candidates = r.candidates.map(item => { const c = record(item); return { id: uuid(c.id), name: text(c.name, 512), hint: text(c.hint, 32), expiresAt: integer(c.expiresAt) }; });
        complete = boolean(r.complete); searched = true; chosen.clear(); searchError = "";
      }, "search")));
      const searchMessage = status(); searchMessage.id = "twin-search-message"; searchMessage.textContent = searchError; searchBox.append(searchMessage);
      if (searched && !candidates.length) searchBox.append(note("没有找到可选择的群。"));
      if (candidates.length || !complete) {
        if (!complete) searchBox.append(note("搜索结果可能不完整，请检查钉钉权限或缩小搜索范围。"));
        for (const candidate of candidates) searchBox.append(check("twin-candidate-" + candidate.id, candidate.name + (candidate.hint && candidates.filter(item => item.name === candidate.name).length > 1 ? " · " + candidate.hint : ""), chosen.has(candidate.id), yes => { if (yes) chosen.add(candidate.id); else chosen.delete(candidate.id); }));
        searchBox.append(button("添加所选群", () => void action(async () => { if (!chosen.size) throw Error("select groups"); await ctx.request(base + "/groups", { method: "POST", body: { candidateIds: [...chosen] } }); chosen.clear(); candidates = []; complete = true; searched = false; await read(); })));
      }
    }
    if(!groups.length&&activeTab!=="history"&&activeTab!=="telemetry"){
      const empty=el("div","twin-group-empty");
      empty.append(el("h3","","还没有会话群"),note(config?"按群名称搜索，再选择要添加的会话群。":"先保存分身配置，再搜索会话群。"));
      if(twinId&&config)empty.append(button("前往群搜索",()=>{searchOpen=true;searchBox.open=true;searchBox.querySelector<HTMLInputElement>("#twin-search")?.focus();}));
      content.append(empty);
    }
    if(activeTab==="telemetry"){
      const section=el("section","twin-telemetry"),head=el("div","twin-telemetry-head");
      head.append(el("p","","统计来自持久化回执；消息流只显示每个群保留窗口内的最近消息。"),button(telemetry?"刷新遥测":"读取遥测",()=>void loadTelemetry()));
      section.append(head);
      if(!telemetry)section.append(note("尚未读取遥测。"));
      else {
        const cards=el("div","twin-telemetry-cards");
        const card=(label:string,value:string,hint?:string)=>{const item=el("div","twin-telemetry-card");item.append(el("span","",label),el("strong","",value));if(hint)item.append(note(hint));cards.append(item);};
        card("保留消息",String(telemetry.totals.messages),"每群最多 "+telemetry.retention.perGroup+" 条");
        card("24 小时消息",String(telemetry.totals.messages24h));
        card("发送者",String(telemetry.totals.senders));
        card("触发（已路由）",String(telemetry.totals.triggers),"已进入此分身队列或已执行的消息");
        card("拒绝",String(telemetry.totals.refused),Object.entries(telemetry.totals.refusedByReason).map(([k,v])=>k+" "+v).join("，")||undefined);
        card("任务（完成/失败/取消）",telemetry.totals.tasks.completed+" / "+telemetry.totals.tasks.failed+" / "+telemetry.totals.tasks.cancelled);
        card("回复（已送达/已提交/待审批/失败或未知）",[telemetry.totals.replies.sent,telemetry.totals.replies.accepted,telemetry.totals.replies.awaiting_approval,(telemetry.totals.replies.failed??0)+(telemetry.totals.replies.unknown??0)].join(" / "));
        card("待处理触发",String(telemetry.totals.pending));
        card("执行中",String(telemetry.totals.active));
        section.append(cards,note("最近收到消息："+(telemetry.totals.lastMessageAt===null?"尚未收到":new Date(telemetry.totals.lastMessageAt).toLocaleString())+" · 统计更新于 "+new Date(telemetry.generatedAt).toLocaleString()));
        if(telemetry.groups.length){
          const table=el("table","twin-telemetry-table"),headRow=el("tr");
          for(const label of ["群","状态","保留消息","24 小时","发送者","触发","拒绝","任务（完成/失败/取消）","待处理","最近消息"])headRow.append(el("th","",label));
          table.append(headRow);
          for(const item of telemetry.groups){const line=el("tr");line.append(el("td","",item.name),el("td","",item.enabled?"已启用":"未启用"),el("td","",String(item.messages)),el("td","",String(item.messages24h)),el("td","",String(item.senders)),el("td","",String(item.triggers)),el("td","",String(item.refused)),el("td","",item.tasks.completed+" / "+item.tasks.failed+" / "+item.tasks.cancelled),el("td","",String(item.pending)),el("td","",item.lastMessageAt===null?"—":new Date(item.lastMessageAt).toLocaleString()));table.append(line);}
          section.append(table);
        } else section.append(note("尚未添加会话群。"));
        section.append(el("h3","","最近消息"),note("仅显示最近 "+telemetry.retention.recent+" 条；超出保留窗口的消息不会出现在这里，但触发统计仍按持久化回执累计。"));
        if(!telemetry.messages.length)section.append(note("尚未收到群消息。收到的消息和主动判断结果会显示在这里。"));
        else {const stream=el("div","twin-message-stream");for(const item of telemetry.messages){const row=el("article","twin-message"),meta=el("div","twin-message-meta");meta.append(el("strong","",item.groupName),el("span","",(item.senderName??(item.senderId||"未知发送者"))+" · "+(item.at===null?"时间未记录":new Date(item.at).toLocaleString())));row.append(meta,el("p","",item.text));if(item.outcome){const labels:Record<string,string>={queued:"已排队",active:"执行中",completed:"已完成",failed:"失败",cancelled:"已取消",refused:"已拒绝"};row.append(el("span","twin-chip twin-chip-accent",labels[item.outcome]!+(item.outcome==="refused"&&item.reason?":"+item.reason:item.outcome==="failed"&&item.reason?":"+item.reason:"")));if(item.replyStatus&&statusLabels[item.replyStatus])row.append(el("span","twin-chip",statusLabels[item.replyStatus]!));}else if(item.triggered)row.append(el("span","twin-chip twin-chip-accent","已触发"));if(item.monitorState){row.append(el("span","twin-chip","监测:"+item.monitorState));if(item.monitorReason)row.append(note(item.monitorReason));if(item.evaluationId&&(item.monitorState==="failed"||item.monitorState==="overflow"))row.append(button("重试监测",()=>void action(async()=>{await ctx.request(base+"/monitor-evaluations/"+item.evaluationId+"/retry",{method:"POST",body:{}});telemetry=telemetryOf(await ctx.request(base+"/telemetry"));})));}stream.append(row);}section.append(stream);}
      }
      content.append(section);
    }
    for (const group of groups.filter(g=>g.id===expandedGroup&&(activeTab==="runtime"||activeTab==="sharing"))) {
      const draft=groupDraft(group);
      const row = el("div", "twin-config-panel"), enabledGroup = check("twin-group-" + group.id, "启用此群", draft.enabled, yes => {noteRealEdit();groupDraft(group).enabled=yes;}), mode = select("twin-mode-" + group.id, [["approval", "审批后发送"], ["automatic", "自动发送"]], draft.replyMode);
      mode.addEventListener("change",()=>{noteRealEdit();groupDraft(group).replyMode=mode.value as Group["replyMode"];});
      if(draft.revision!==group.revision)row.append(note("此群配置已更新。你的未保存修改已保留；请放弃草稿后重新编辑，避免覆盖他人的更改。"));
      const hostAccess = check("twin-host-access-" + group.id, "允许访问本人工作环境", draft.hostExecutionAuthorized, yes=>{noteRealEdit();groupDraft(group).hostExecutionAuthorized=yes;});
      const selfTrigger = check("twin-self-trigger-" + group.id, "处理本人消息", draft.selfTriggerEnabled, yes=>{noteRealEdit();groupDraft(group).selfTriggerEnabled=yes;});
      const aliases = input("twin-aliases-" + group.id, draft.aliases);
      aliases.addEventListener("input",()=>{noteRealEdit();groupDraft(group).aliases=aliases.value;});
      if(activeTab==="runtime"){
        const role = select("twin-role-"+group.id, twinId?[["observe","观察者（不响应 @ 或关键词）"],["mention","仅真实 @ 回复"],["keyword","关键词或 @ 回复"]] as const:[["mention","仅真实 @ 回复"],["keyword","关键词或 @ 回复"]] as const, draft.role);
        role.addEventListener("change",()=>{noteRealEdit();const local=groupDraft(group);local.role=role.value as Role;local.defaultReceiver=local.role!=="observe";local.aliasOverride=local.role==="keyword"?(local.aliasOverride??[]):[];if(local.role!=="keyword")local.aliases="";render();});
        const selfField=field("处理本人消息",selfTrigger.querySelector("input") as HTMLInputElement);selfField.classList.add("twin-self-field");selfField.append(el("span","twin-inline-note","仅控制本人请求是否触发"));
        const controls=el("div","twin-config-grid");controls.append(field("会话启用",enabledGroup.querySelector("input") as HTMLInputElement),field("群角色",role),field("回复策略",mode));
        if(draft.role==="keyword"){
          controls.append(field("触发关键词",aliases));
          if(twinId){const inherit=check("twin-alias-inherit-"+group.id,"继承默认触发名",draft.aliasOverride===null,yes=>{noteRealEdit();const local=groupDraft(group);local.aliasOverride=yes?null:local.aliases.split(/[,\s]+/u).filter(Boolean);render();});aliases.disabled=draft.aliasOverride===null;controls.append(field("触发名来源",inherit.querySelector("input") as HTMLInputElement));}
        }
        controls.append(selfField,field("工作环境访问",hostAccess.querySelector("input") as HTMLInputElement));
        row.append(controls);
        if(draft.role==="observe")row.append(note(draft.enabled?"观察者会保留群聊上下文。@ 和关键词不触发任务；是否主动介入由下方的内容监测决定。":"观察者需要启用此群才会接收消息。"));
        else if(draft.role==="mention")row.append(note("仅真实 @ 时回复；关键词不会触发。"));
        else if(draft.role==="keyword"){if(!draft.aliases.trim())row.append(note("关键词模式需要至少一个触发关键词，否则只能改用「仅真实 @ 回复」。"));else if(twinId&&group.defaultReceiver===false)row.append(note("此群过去只响应关键词；保存后会同时响应真实 @。"));}
        const helpRow=el("div","twin-help-row");helpRow.append(help("群角色说明",twinId?"观察者接收消息，但不响应 @ 或关键词。另行开启内容监测后，观察者也可以主动介入。其他角色可响应真实 @，或同时响应关键词。":"关键词不含 @，用逗号或空格分隔；最多8个，每个1–32位，可用任何语言的文字（含中文）、数字、下划线或连字符，不含 @；避免单字或常见前缀名。留空时仅被真实 @ 触发；自动回复和已知发送不会再次触发。"),help("触发规则",twinId?"触发名不含 @，用逗号或空格分隔；最多8个，每个1–32位，可用任何语言的文字（含中文）、数字、下划线或连字符，不含 @；避免单字或常见前缀名。覆盖值留空时不匹配关键词；无关键词的真实 @ 只交给本会话的默认接收分身。关键词优先，同条消息命中多个分身时各执行一次；自动回复不会触发分身。":"关键词不含 @，用逗号或空格分隔；最多8个，每个1–32位，可用任何语言的文字（含中文）、数字、下划线或连字符，不含 @；避免单字或常见前缀名。留空时仅被真实 @ 触发；自动回复和已知发送不会再次触发。"),help("本人消息说明",twinId?"群内全部成员文本每30秒补收；此开关控制本人消息能否触发任务或主动判断。分身已发送的回复不会再次触发。":"群内全部成员文本每30秒补收；此开关仅控制本人带触发名的消息是否执行，不影响其他成员。"),help("工作环境权限","执行时可访问本人能访问的本地文件、工作目录和工具，可能访问其中的凭据。请只为信任的群开启；发回群里的内容仍受共享设置约束。"));row.append(helpRow);
        const monitorSection=el("section","twin-monitor-section");
        monitorSection.append(el("h3","","主动判断与回复（内容监测）"),note("结合最近群聊判断新消息是否值得介入。没有 @ 或关键词也可以触发；已通过 @ 或关键词触发的消息不会重复处理。"));
        const monitorEnabled=check("twin-monitor-enabled-"+group.id,"主动判断是否介入",draft.monitorEnabled,yes=>{noteRealEdit();groupDraft(group).monitorEnabled=yes;});
        const monitorAction=select("twin-monitor-action-"+group.id,[["owner","只私信我"],["group","回复原群"],["prompt","由 Agent 按说明决定"]],draft.monitorAction);
        monitorAction.addEventListener("change",()=>{noteRealEdit();groupDraft(group).monitorAction=monitorAction.value as Group["monitorAction"];});
        monitorSection.append(monitorEnabled,field("需要介入时",monitorAction),note("回复原群遵循上方的回复策略。监测需要启用分身和此群，并允许此群使用工作环境。"));row.append(monitorSection);
        if(twinId){
          const prompt=el("textarea","twin-instructions-input");prompt.id="twin-monitor-instructions-"+group.id;prompt.value=draft.instructions;prompt.rows=5;prompt.maxLength=4000;prompt.placeholder="写明哪些情况值得介入，哪些情况应保持安静。";
          const count=el("span","twin-instructions-count",draft.instructions.length+"/4000");
          prompt.addEventListener("input",()=>{noteRealEdit();groupDraft(group).instructions=prompt.value;count.textContent=prompt.value.length+"/4000";});
          const fill=button("插入提醒模板",()=>{noteRealEdit();groupDraft(group).instructions=GROUP_INSTRUCTIONS_TEMPLATE;prompt.value=GROUP_INSTRUCTIONS_TEMPLATE;count.textContent=GROUP_INSTRUCTIONS_TEMPLATE.length+"/4000";});
          const insertProactive=button("插入主动回复示例",()=>{
            if(prompt.value.includes(PROACTIVE_REPLY_TEMPLATE))return;
            const next=prompt.value.trim() ? prompt.value+"\n\n"+PROACTIVE_REPLY_TEMPLATE : PROACTIVE_REPLY_TEMPLATE;
            if(next.length>prompt.maxLength){message.textContent="说明最多 4000 个字符，请精简后再插入示例。";return;}
            noteRealEdit();groupDraft(group).instructions=next;prompt.value=next;count.textContent=next.length+"/4000";
          });
          const meta=el("div","twin-instructions-meta");meta.append(count,insertProactive,fill);
          const label=el("label","","何时介入");label.htmlFor=prompt.id;
          const head=el("div","twin-instructions-heading");head.append(label,meta);
          const box=el("div","twin-instructions-field");box.append(head,prompt,note("这段说明会用于判断是否介入，也会作为本群任务的补充指令。"));
          row.append(box);
        }
        const footer=el("footer","twin-editor-footer");footer.append(note("运行配置仅作用于当前会话群。"));if(!twinId)footer.append(button("保存群设置",()=>{const local=groupDraft(group),aliasValues=instanceAliases(local.aliases.split(/[,\s]+/u).filter(Boolean));if(local.role==="keyword"&&!aliasValues.length){message.textContent="请填写至少一个触发关键词，或改用「仅真实 @ 回复」。";return;}if(local.monitorEnabled&&!local.instructions.trim()){message.textContent="启用内容监测前请填写监测说明。";return;}void action(async()=>{await ctx.request(base+"/groups/"+group.id,{method:"PATCH",body:groupPatch(group,local)});groupDrafts.delete(group.id);await read();});}));
        if(groupDirty(group))footer.append(button("放弃群草稿",()=>{void (async()=>{if(!current()||busy)return;const answer=await ctx.dialogs.ask("放弃运行配置修改？","尚未保存的修改将丢失。",[["stay","继续编辑"],["discard","放弃修改"]] as const,"stay");if(current()&&answer==="discard"){groupDrafts.delete(group.id);saveConflict=null;render();}})();}));row.append(footer);
      }
      if(activeTab==="sharing"){
      row.append(note((twinId?"群共享配置：":"已共享 ")+group.share.skills.length+" 个技能、"+group.share.plugins.length+" 个插件、"+group.share.mcp.length+" 个 MCP 服务"+(twinId?"；知识库："+(group.share.knowledge.mode==="follow_twin"?"跟随分身":"子集登记 "+group.share.knowledge.items.length+" 项"):"、"+group.share.knowledge.items.length+" 个知识库")));appendGroupKnowledgeSummary(row,group);row.append(button("配置共享资源", () => void action(async () => {
        if(editor&&JSON.stringify(editor.selection)!==JSON.stringify(groups.find(g=>g.id===editor!.groupId)?.share)){const answer=await ctx.dialogs.ask("重新选择共享资源？","尚未确认的共享选择将丢失。",[["stay","继续编辑"],["discard","放弃选择"]] as const,"stay");if(!current()||answer!=="discard")return;}
        const raw = record(await ctx.request(base + "/resources")); if (!Array.isArray(raw.skills) || !Array.isArray(raw.plugins) || !Array.isArray(raw.mcp)) throw Error("invalid catalog");
        let agentKbs:string[],kbs:VisibleKb[],knowledgeStale=false;
        if(twinId){
          const nextKnowledge=twinKnowledgeContext(raw.knowledge);if(!config?.knowledge||!sameTwinKnowledge(nextKnowledge.selection,config.knowledge))throw Error("inconsistent instance knowledge");
          knowledgeContext=nextKnowledge;knowledgeContextAgentId=config.agentId;agentKbs=[...nextKnowledge.selectedRefs];knowledgeStale=nextKnowledge.catalog.status!=="ready";kbs=nextKnowledge.catalog.kbs.filter(kb=>nextKnowledge.selectedRefs.includes(kb.ref)).map(kb=>knowledgeStale?{...kb,stale:true}:kb);
        }else{
          agentKbs = Array.isArray(raw.knowledge) ? raw.knowledge.map(item => text(item, 512)) : [];
          const platform = Array.isArray(raw.platformKnowledge) ? raw.platformKnowledge.map(item => { const k = record(item), id = text(k.id, 512); return { ref: `p:platform/${id}`, source: "provisioned" as const, sourceId: "p:platform", label: "平台", kbId: id, name: text(k.name, 512), queryable: true, docs: 0 }; }) : [];
          let visible: VisibleKb[] = [];
          try { const parsed = parseVisibleKbs(await ctx.request("/knowledge/visible")); if (parsed === null) throw Error("invalid knowledge catalog"); visible = parsed; } catch { /* Legacy optional catalogs do not block plugin/MCP sharing. */ }
          const platformAllowed = platform.filter(kb => agentKbs.includes(kb.ref));
          kbs = [...platformAllowed, ...visible.filter(kb => agentKbs.includes(kb.ref) && !platformAllowed.some(platformKb => platformKb.ref === kb.ref))];
        }
        const catalog = { skills: raw.skills.map(item => { const v = record(item); return { name: text(v.name, 128), level: oneOf(v.level, ["read", "write", "high"] as const) }; }), plugins: raw.plugins.map(item => { const v = record(item); return { id: text(v.id, 128), name: text(v.name, 256) }; }), mcp: raw.mcp.map(item => { const v = record(item); if (!Array.isArray(v.tools)) throw Error("invalid tools"); return { id: text(v.id, 128), name: text(v.name, 256), available: boolean(v.available), tools: v.tools.map(item => { const t = record(item); return { name: text(t.name, 256), level: oneOf(t.level, ["read", "write", "high"] as const), share: oneOf(t.share, ["read", "write"] as const), readOnly: boolean(t.readOnly) }; }) }; }) };
        editor = { groupId: group.id, revision:group.revision, selection: structuredClone(group.share), catalog, agentKbs, kbs, knowledgeStale, plan: null };
      })));
      if (editor?.groupId === group.id) {
        const edit = editor, selection = edit.selection;
        if(edit.revision!==group.revision)row.append(note("群配置已变化；请重新打开共享资源并确认最新选择。"));
        row.append(note("共享后群成员可使用所选能力；MCP 写工具仍需独立审批。"));
        const skillsGrid=el("div","twin-share-skills"),pluginsGrid=el("div","twin-share-plugins");row.append(skillsGrid,pluginsGrid);
        for (const skill of edit.catalog.skills) skillsGrid.append(check("twin-share-skill-" + skill.name, "技能 " + skill.name + " · " + skill.level, selection.skills.includes(skill.name), yes => { selection.skills = selection.skills.filter(name => name !== skill.name); if (yes) selection.skills.push(skill.name); edit.plan = null; render(); }));
        for (const plugin of edit.catalog.plugins) {
          const levels = select("twin-share-plugin-" + plugin.id, [["", "不共享"], ["read", "读"], ["write", "写"], ["high", "高风险"]], selection.plugins.find(item => item.id === plugin.id)?.level ?? "");
          levels.addEventListener("change", () => { selection.plugins = selection.plugins.filter(item => item.id !== plugin.id); if (levels.value) selection.plugins.push({ id: plugin.id, level: levels.value as Level }); edit.plan = null; render(); });
          pluginsGrid.append(field("插件 " + plugin.name, levels));
        }
        const knowledgeSection=el("div","twin-share-knowledge");row.append(knowledgeSection);
        if(twinId){
          const mode=select("twin-share-knowledge-mode",[["subset","仅共享所选子集"],["follow_twin","跟随此分身（含以后变更）"]],selection.knowledge.mode);
          mode.addEventListener("change",()=>{const next=oneOf(mode.value,["subset","follow_twin"] as const);selection.knowledge={items:next==="follow_twin"?[]:selection.knowledge.items,mode:next};edit.plan=null;render();});
          knowledgeSection.append(field("群知识生效方式",mode),note("分身选择不会自动共享到本群；subset 仅取交集，follow_twin 才跟随分身后续变化。"));appendGroupKnowledgeSummary(knowledgeSection,{...group,share:selection},true);
          if(selection.knowledge.mode==="follow_twin")knowledgeSection.append(note("预览并确认后，本群使用分身当前及以后保存的知识选择。"));
          else{
            knowledgeSection.append(note("从分身已保存选择中勾选本群子集；空子集表示本群不使用知识库。"));
            const picker=createKbPicker(edit.kbs,selection.knowledge.items,refs=>{selection.knowledge={items:refs,mode:"subset"};edit.plan=null;render();},{stale:edit.knowledgeStale});picker.node.id="twin-group-knowledge-picker";const manual=picker.node.querySelector("#kb-picker-manual");if(manual)manual.id="twin-group-kb-manual";knowledgeSection.append(picker.node);
            if(edit.kbs.length<edit.agentKbs.length)knowledgeSection.append(note("有 "+(edit.agentKbs.length-edit.kbs.length)+" 个分身知识库当前列不出来，不会自动扩大。"));
          }
        }else if(!edit.agentKbs.length)knowledgeSection.append(note("该 Agent 尚未绑定知识库；请先在 Agent 配置中添加，再回到这里选择。"));
        else {
          knowledgeSection.append(note("本群可用的 Agent 知识库（只读）。启用后，群成员可以通过分身看到这些知识库的回答。"));
          knowledgeSection.append(createKbPicker(edit.kbs, selection.knowledge.items, refs => { selection.knowledge = {items:refs,mode:"subset"}; edit.plan = null; render(); }).node);
          if(edit.kbs.length<edit.agentKbs.length)knowledgeSection.append(note("有 "+(edit.agentKbs.length-edit.kbs.length)+" 个绑定知识库当前列不出来（可能已撤销或未授权），不会自动扩大。"));
        }
        edit.catalog.mcp.forEach((server, serverIndex) => {
          const serverBox=el("section","twin-share-server");serverBox.append(el("h4","",server.name));row.append(serverBox);
          if (!server.available) { serverBox.append(note(server.name + "：无法读取工具，请检查连接与权限。")); return; }
          server.tools.forEach((tool, toolIndex) => {
            const choices: Array<readonly [string,string]> = [["", "不共享"]];
            if (tool.share === "read") choices.push(["read", "读"]);
            if (tool.share === "write" && !tool.readOnly) { if (tool.level !== "high") choices.push(["write", "写"]); choices.push(["high", "高风险"]); }
            const control = select("twin-share-mcp-" + serverIndex + "-" + toolIndex, choices, selection.mcp.find(item => item.serverId === server.id)?.tools.find(item => item.name === tool.name)?.level ?? "");
            control.addEventListener("change", () => { let item = selection.mcp.find(value => value.serverId === server.id); if (!item) { item = { serverId: server.id, tools: [] }; selection.mcp.push(item); } item.tools = item.tools.filter(value => value.name !== tool.name); if (control.value) item.tools.push({ name: tool.name, level: control.value as Level }); selection.mcp = selection.mcp.filter(value => value.tools.length); edit.plan = null; render(); });
            serverBox.append(field(tool.name, control));
          });
        });
        row.append(button("预览共享", () => void action(async () => { const p = record(await ctx.request(base + "/groups/" + group.id + "/share-plan", { method: "POST", body: { expectedRevision: edit.revision, ...selection, knowledge:twinId?{items:[...selection.knowledge.items],mode:selection.knowledge.mode}:[...selection.knowledge.items] } })); if (!Array.isArray(p.preview) || p.preview.length > 512) throw Error("invalid preview"); edit.plan = { token: uuid(p.token), preview: p.preview.map(item => text(item, 512)) }; })));
        if (edit.plan) { row.append(note("确认后以下能力可在本群使用：")); for (const line of edit.plan.preview) row.append(note(line)); row.append(button("确认共享", () => void action(async () => { const saved=groupsOf([await ctx.request(base + "/groups/" + group.id + "/share-confirm", { method: "POST", body: { token: edit.plan!.token, expectedRevision: edit.revision } })],twinId)[0]!;const local=groupDrafts.get(group.id);if(saved.id!==group.id)throw Error("invalid group");if(local?.revision===edit.revision)local.revision=saved.revision; editor = null; await read(); }))); }
      }
      }
      content.append(row);
    }
    if(activeTab==="history"){
    diagnostics.open=true;content.append(el("h3","","当前分身诊断 · 全部绑定群"),note("显示已有采集数据；监听状态属于帐号共享连接，历史事件属于当前分身的全部绑定群，不按当前群筛选。执行事件见任务详情的 Telemetry 页签。"),diagnostics);
    const draftSection=el("div","twin-drafts");draftSection.append(note("当前分身全部绑定群的回复记录 · "+drafts.length+" 条"));content.append(draftSection);
    for (const draft of drafts) {
      const row = el("div", "twin-draft"), summary=el("div","twin-draft-summary"), detail=el("details","twin-draft-detail"); summary.append(el("strong", "", draft.groupName), el("span","",draft.kind === "resource_notice" ? "共享权限提示" : "任务回复"), el("span","",statusLabels[draft.status]!)); detail.append(el("summary","","详情"),el("p","",draft.text));row.append(summary,detail);
      if(draft.taskId)summary.append(button("查看执行轨迹",()=>{if(current()&&!busy)ctx.navigate("#tasks/"+draft.taskId+"/telemetry");}));
      if (draft.status === "awaiting_approval") for (const [label, decision] of [["批准发送", "approve"], ["拒绝发送", "reject"]] as const) row.append(button(label, () => void action(async () => { await ctx.request(base + "/drafts/" + draft.id + "/decision", { method: "POST", body: { revision: draft.revision, digest: draft.digest, decision } }); await read(); })));
      draftSection.append(row);
    }
    }
    for (const control of body.querySelectorAll("button, input, select, textarea")) (control as HTMLButtonElement).disabled = busy || (control as HTMLButtonElement).disabled;
    if(twinId&&config?.archivedAt!=null){for(const control of body.querySelectorAll("input,select,textarea"))(control as HTMLInputElement).disabled=true;for(const control of body.querySelectorAll("button")){const safe=["分身列表","刷新状态","运行配置","遥测","共享能力","日志与诊断","查看执行轨迹","刷新遥测","读取遥测"].includes(control.textContent??"")||control.classList.contains("twin-group-choice")||(control.textContent??"").startsWith("待审批回复");if(!safe)(control as HTMLButtonElement).disabled=true;}}
  }
  render();
  return { node, refresh, dispose, isBusy: () => busy||setup.isBusy(), isDirty: dirty, beforeLeave: async () => {if(!current())return true;if(busy||!await setup.beforeLeave())return false;if(!dirty())return true;const leave=await ctx.dialogs.ask("离开数字分身配置？","尚未保存的群或分身设置将丢失。",[["stay","继续编辑"],["leave","放弃修改"]] as const,"stay")==="leave";if(leave&&current()){configDraft=copyConfig(config);configDirty=false;saveConflict=null;groupDrafts.clear();editor=null;render();}return leave;} };
}
