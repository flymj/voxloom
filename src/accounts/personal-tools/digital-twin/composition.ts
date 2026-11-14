import {SharedTwinCatchupRunner} from './shared-catchup-runner.ts';
import type { PersonalControlStore } from "../control-store.ts";
import { fail } from "../control-validation.ts";
import { TwinAdmissionInvalidError, TwinTriggerConsumer, type TwinAdmissionPort } from "./admission.ts";
import { TwinDelivery, deliveryAuthorityFromAdmission, recoverInterruptedDeliveries } from "./delivery.ts";
import { createManagedDwsContractHost } from "./managed-contract.ts";
import { createManagedTwinListener, isTwinContractUnavailable, ManagedTwinDwsPort, twinContractFailure } from "./managed-port.ts";
import { TwinService } from "./service.ts";
import type { TwinDraft, TwinGroup, TwinIdentity } from "./model.ts";
import type { TwinConfigInput, TwinHttpPort } from "./http.ts";
import { TwinResourceAuthority } from "./resource-authority.ts";
import { TwinSharePlanner, type ShareRequest } from "./share-plan.ts";
import { TwinResourceFence, type ResourceFenceKey } from "./resource-fence.ts";
import type { TwinProbeFailure } from "./managed-contract.ts";
import { SharedTwinListener } from './shared-listener.ts';
import { TwinInstanceTriggerConsumer } from './instance-admission.ts';
import { TwinStartupTimeout } from './startup-failure.ts';
import { createTwinInstanceHttpHost, type TwinInstanceKnowledgeReader } from './instance-host.ts';
import { TwinCardStore } from './card-store.ts';
import { cardAwareSender, ensureTwinCard, failTwinCard, refreshTwinCards, settleTwinCards, twinCardFailureReason } from './card-runtime.ts';
import type { TwinCardDwsPort } from './card-port.ts';
import { PersonalTraceStore } from '../../../trace/trace-store.ts';
import { RuntimeMonitorEvaluator, type MonitorCompletionInput, type MonitorModelResolution } from './monitor-model.ts';
import type { TwinMonitorRunner } from './monitor-runner.ts';
import { twinKnowledgeCatalogView, twinKnowledgeFingerprint, twinKnowledgeGrantCurrent, twinKnowledgeRefsAvailable, type TwinKnowledgeContextFact } from './knowledge-context.ts';
import { twinKnowledgeRefsSchema } from './knowledge-selection.ts';

/** Probe causes map to distinct transport codes so the console can point at the real blocker. */
const PROBE_FAILURES = {
  twin_probe_cancelled: "UNAVAILABLE",
  twin_probe_not_connected: "twin_dws_not_connected",
  twin_probe_commands_not_ready: "twin_dws_not_ready",
  twin_probe_claim_busy: "twin_dws_busy",
  twin_probe_claim_failed: "twin_dws_busy",
  twin_probe_timeout:"twin_dws_command_failed",
  twin_probe_execution_failed: "twin_dws_command_failed",
  twin_probe_authority_invalid: "twin_dws_authority_invalid",
  twin_probe_version_mismatch: "twin_contract_unavailable",
  twin_probe_schema_mismatch: "twin_contract_unavailable",
} as const satisfies Record<TwinProbeFailure,"UNAVAILABLE"|"twin_dws_not_connected"|"twin_dws_not_ready"|"twin_dws_busy"|"twin_dws_command_failed"|"twin_dws_authority_invalid"|"twin_contract_unavailable">;

type Agents = { list(owner: string): Array<{ ownerAccountId: string; agentId: string; revision: number; kind?: string }>; knowledge?(owner: string, ref: { ownerAccountId: string; agentId: string }): readonly string[] | null };
type Service = { twinAdmissionPort(owner: string, agents: Agents): TwinAdmissionPort; admitDigitalTwinInstanceTask?: (input: Parameters<import('../service.ts').PersonalToolsService['admitDigitalTwinInstanceTask']>[0]) => ReturnType<import('../service.ts').PersonalToolsService['admitDigitalTwinInstanceTask']>; taskEventsPage?: (userId: string, taskId: string, after: number, limit: number) => { events: import('../run-events/model.ts').LoggedEvent[] }; twinMonitorModel?: (owner: string, agentId: string) => MonitorModelResolution | null; ownerMessageReceipt?: (userId: string, requestId: string, key: string) => import('../owner-message.ts').Receipt | null };
type Owner = { catchup:SharedTwinCatchupRunner; consumer: TwinTriggerConsumer; delivery: TwinDelivery; listener: ReturnType<typeof createManagedTwinListener>; shared:SharedTwinListener|null; startup:AbortController|null; startupTask:Promise<string|null>|null; instances:Map<string,TwinInstanceTriggerConsumer>; identity: TwinIdentity; stopRetention: () => void; monitor: TwinMonitorRunner | undefined };
const groupView = (group: TwinGroup) => ({ id: group.id, name: group.name, enabled: group.enabled, replyMode: group.replyMode, hostExecutionAuthorized: group.hostExecutionAuthorized, selfTriggerEnabled: group.selfTriggerEnabled, triggerAliases: group.triggerAliases, revision: group.revision, instructions: group.instructions, monitorEnabled: group.monitorEnabled, monitorAction: group.monitorAction, share: { skills: group.shareScope.skills.items.flatMap(item => item.kind === "skill" ? [item.name] : []), plugins: group.shareScope.plugins.map(item => ({ id: item.pluginId, level: item.confirmedLevel })), mcp: group.shareScope.mcp.map(server => ({ serverId: server.serverId, tools: server.tools.map(tool => ({ name: tool.name, level: tool.confirmedLevel })) })), knowledge: group.shareScope.knowledge ?? { items: [] } } });
export function guardTwinAdmission(base: TwinAdmissionPort, prepare: (group: TwinGroup) => Promise<"changed" | "unavailable" | null>): TwinAdmissionPort {
  return { ...base, admit: async input => { const issue = await prepare(input.group); if (issue) throw new TwinAdmissionInvalidError(issue === "changed" ? "resource_changed" : "resource_unavailable"); return base.admit(input); } };
}

/** Host-only product composition. Every port uses the service's existing control database. */
export class TwinHost implements TwinHttpPort {
  readonly instanceHttp: ReturnType<typeof createTwinInstanceHttpHost>;
  /** Optional production reader injected by console-server after the trusted knowledge authority is assembled. */
  knowledgeContext?: TwinInstanceKnowledgeReader;
  private readonly legacyKnowledgeFacts = new Map<string, TwinKnowledgeContextFact>();
  private readonly managed;
  private readonly twin;
  private readonly owners = new Map<string, Owner>();
  private readonly held = new Set<string>();
  private readonly prepared = new Set<string>();
  private readonly resourceIssues = new Map<string, "changed" | "unavailable">();
  private readonly planner: TwinSharePlanner<TwinGroup> | null;
  private readonly resourceFence: TwinResourceFence;
  private readonly cards: TwinCardStore | null;
  private readonly cardPort: TwinCardDwsPort;
  private readonly traces: PersonalTraceStore;
  private readonly accountFences = new Map<string, { count: number; generation: number; revoked: boolean }>();
  private readonly cardFailureAttempts = new Map<string, { attempts: number; nextAt: number }>();
  private readonly jobs = new Set<Promise<unknown>>();
  private readonly ownerJobs = new Map<string, Promise<void>>();
  private readonly searches = new Set<AbortController>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private running: Promise<void> | null = null;
  private started = false;
  private stopping = false;
  private stopPromise: Promise<void> | null = null;
  private readonly platformKnowledge: readonly { id: string; name: string }[];
  constructor(private readonly control: PersonalControlStore, private readonly service: Service, private readonly agents: Agents, private readonly resources?: TwinResourceAuthority, platformKnowledge: readonly { id: string; name: string }[] = [], private readonly monitorCompletion?: { complete: (input: MonitorCompletionInput) => Promise<string> }) {
    this.platformKnowledge = platformKnowledge;
    this.managed = createManagedDwsContractHost(control);
    this.instanceHttp=createTwinInstanceHttpHost(control,agents,this,this.managed,resources);
    this.twin = new TwinService(control.digitalTwins(), agents);
    this.resourceFence = new TwinResourceFence(control.plugins().platformRoot);
    try { this.cards = TwinCardStore.open(control.plugins().platformRoot); } catch { this.cards = null; }
    this.cardPort = new ManagedTwinDwsPort(control, this.managed);
    this.traces = new PersonalTraceStore(control.plugins().platformRoot, { readonly: true });
    const snapshot = (owner: string, id: string) => {
      const store = this.control.digitalTwins(), config = store.getConfig(owner), group = store.listGroups(owner).find(item => item.id === id);
      if (!config || !group || JSON.stringify(config.identity) !== JSON.stringify(group.identity) || JSON.stringify(config.identity) !== JSON.stringify(this.identity(owner))) fail("CONFLICT");
      const fact = this.cachedLegacyKnowledgeFact(owner, config.agentId), grant = group.shareScope.knowledge ?? { items: [] };
      return { configRevision: config.revision, groupRevision: group.revision, identity: JSON.stringify(config.identity), agentRevision: fact.agentRevision, knowledgeFingerprint: twinKnowledgeFingerprint({ agentRefs: fact.agentRefs, selection: { mode: "inherit" }, grant, catalog: fact.catalog }) };
    };
    this.planner = resources ? new TwinSharePlanner({ snapshot, prepare: async (owner, _group, selection) => {
        const agentId=this.control.digitalTwins().getConfig(owner)?.agentId;if(agentId===undefined)fail("CONFLICT");
        const requested=selection.knowledge??{items:[]};
        const authorize=(fact:TwinKnowledgeContextFact)=>{
          if(requested.mode==='follow_twin'||requested.items.some(id=>!fact.agentRefs.includes(id))||new Set(requested.items).size!==requested.items.length)fail("CONFLICT");
          if(this.knowledgeContext&&!twinKnowledgeRefsAvailable(fact,requested.items))fail("CONFLICT");
          const grant={items:[...requested.items],...(requested.mode===undefined?{}:{mode:requested.mode})};
          return {grant,fingerprint:twinKnowledgeFingerprint({agentRefs:fact.agentRefs,selection:{mode:'inherit'},grant,catalog:fact.catalog})};
        };
        const initialFact=await this.readLegacyKnowledgeFact(owner,agentId,true);authorize(initialFact);
        const prepared=await resources.prepare(owner,{skills:selection.skills,plugins:selection.plugins,mcp:selection.mcp});
        // Refresh authority after the final resource await; planner snapshot/current/commit are synchronous from here.
        const currentFact=await this.readLegacyKnowledgeFact(owner,agentId,true),current=authorize(currentFact),proof=JSON.stringify({resources:prepared.proof,knowledge:current.fingerprint});
        return {scope:{...prepared.scope,knowledge:current.grant},proof,preview:[...prepared.preview,...requested.items.map(id=>`知识库 ${id}`)]};
      },
      current: (owner, _group, _proof, scope) => resources.current(owner, { ...scope, fingerprint: "pending" }),
      commit: (owner, group, revision, scope) => {
        const previous = this.control.digitalTwins().listGroups(owner).find(item => item.id === group);
        if (!previous || previous.revision !== revision) fail("CONFLICT");
        const confirmedAt = Math.max(Date.now(), ...previous.shareScope.confirmations.map(item => item.confirmedAt + 1));
        return this.control.digitalTwins().updateGroup(owner, group, { shareScope: { ...scope, confirmations: scope.confirmations.map(item => ({ ...item, confirmedAt })) } }, revision);
      }, now: Date.now }) : null;
  }
  private legacyAgent(owner: string, agentId: string) { return this.agents.list(owner).find(item => item.ownerAccountId === owner && item.agentId === agentId && (item.kind === undefined || item.kind === "local")); }
  private async readLegacyKnowledgeFact(owner: string, agentId: string, allowUnknown = false): Promise<TwinKnowledgeContextFact> {
    const before = this.legacyAgent(owner, agentId); if (!before) fail("CONFLICT");
    let fact: TwinKnowledgeContextFact;
    if (this.knowledgeContext) {
      const value = await this.knowledgeContext(owner, { ownerAccountId: owner, agentId });
      const catalog = twinKnowledgeCatalogView.safeParse(value.catalog), refs = twinKnowledgeRefsSchema.safeParse(value.agentRefs), after = this.legacyAgent(owner, agentId);
      if (!catalog.success || !refs.success || !after || after.revision !== before.revision || value.agentRevision !== after.revision) fail("CONFLICT");
      fact = { agentRevision: after.revision, agentRefs: [...refs.data], catalog: catalog.data };
    } else {
      const refs = this.agents.knowledge?.(owner, { ownerAccountId: owner, agentId }), parsed = twinKnowledgeRefsSchema.safeParse(refs ?? []);
      if ((refs == null && !allowUnknown) || !parsed.success || this.legacyAgent(owner, agentId)?.revision !== before.revision) fail("CONFLICT");
      fact = { agentRevision: before.revision, agentRefs: [...parsed.data], catalog: { status: "unavailable", kbs: [], sourceVersions: {} } };
    }
    this.legacyKnowledgeFacts.set(`${owner}:${agentId}`, fact); return fact;
  }
  private cachedLegacyKnowledgeFact(owner: string, agentId: string): TwinKnowledgeContextFact {
    const fact = this.legacyKnowledgeFacts.get(`${owner}:${agentId}`); if (!fact || this.legacyAgent(owner, agentId)?.revision !== fact.agentRevision) fail("CONFLICT"); return fact;
  }
  private legacyEnableEvidence(fact: TwinKnowledgeContextFact, groups: readonly TwinGroup[]): string {
    return JSON.stringify({ agentRevision: fact.agentRevision, groups: groups.map(group => ({ id: group.id, revision: group.revision, knowledge: twinKnowledgeFingerprint({ agentRefs: fact.agentRefs, selection: { mode: "inherit" as const }, grant: group.shareScope.knowledge ?? { items: [] }, catalog: fact.catalog }) })) });
  }
  private legacyGroupSetEvidence(groups: readonly TwinGroup[]): string { return JSON.stringify(groups.map(group => ({ id: group.id, revision: group.revision }))); }
  private legacyKnowledgeRequired(groups: readonly TwinGroup[]): boolean { return groups.some(group => group.shareScope.knowledge?.mode === "follow_twin" || (group.shareScope.knowledge?.items.length ?? 0) > 0); }
  private assertLegacyEnable(owner: string, agentId: string, evidence: string, fact: TwinKnowledgeContextFact, groups: readonly TwinGroup[]): void {
    if (this.legacyAgent(owner, agentId)?.revision !== fact.agentRevision || evidence !== this.legacyEnableEvidence(fact, groups) || groups.some(group => !twinKnowledgeGrantCurrent(fact, { mode: "inherit" }, group.shareScope.knowledge))) fail("CONFLICT");
  }
  private fenceKey(owner: string, group: TwinGroup): ResourceFenceKey { return { owner, identity: JSON.stringify(group.identity), group: group.id, scope: group.shareScope.fingerprint }; }
  private markChanged(owner: string, group: TwinGroup): void {
    this.resourceIssues.set(group.id, "changed"); this.prepared.delete(group.shareScope.fingerprint); this.freshScopes.delete(group.shareScope.fingerprint);
    try { this.resourceFence.mark(this.fenceKey(owner, group)); } catch { this.held.add(owner); }
  }
  noticeTransportCurrent(owner: string): boolean { return !this.stopping && !this.held.has(owner) && !this.accountFences.get(owner)?.count && !this.accountFences.get(owner)?.revoked; }
  resourcesCurrent(owner: string, group: import("./model.ts").TwinGroup): boolean {
    if (this.stopping) return false;
    const scope = group.shareScope, empty = !scope.plugins.length && !scope.mcp.length && !scope.skills.items.length && (!scope.knowledge || (scope.knowledge.mode !== "follow_twin" && scope.knowledge.items.length === 0));
    if (this.accountFences.get(owner)?.count || this.accountFences.get(owner)?.revoked) return false;
    if (empty) return scope.confirmations.length === 0;
    try { if (this.resourceFence.has(this.fenceKey(owner, group))) { this.resourceIssues.set(group.id, "changed"); return false; } } catch { this.held.add(owner); return false; }
    const issue = this.resources?.issue(owner, scope) ?? (this.resources ? null : "unavailable");
    if (issue) { if (issue === "changed") this.markChanged(owner, group); else { this.resourceIssues.set(group.id, "unavailable"); this.prepared.delete(scope.fingerprint); } return false; }
    return this.prepared.has(scope.fingerprint);
  }
  private readonly freshScopes = new Map<string, number>();
  private async prepareGroup(owner: string, group: import("./model.ts").TwinGroup, options?: { allowRecent?: boolean }): Promise<boolean> {
    const ok = await this.prepareGroupChecked(owner, group, options);
    if (!ok) this.freshScopes.delete(group.shareScope.fingerprint);
    return ok;
  }
  private async prepareGroupChecked(owner: string, group: import("./model.ts").TwinGroup, options?: { allowRecent?: boolean }): Promise<boolean> {
    const scope = group.shareScope, empty = !scope.plugins.length && !scope.mcp.length && !scope.skills.items.length && (!scope.knowledge || (scope.knowledge.mode !== "follow_twin" && scope.knowledge.items.length === 0));
    if (empty) return scope.confirmations.length === 0;
    try { if (this.resourceFence.has(this.fenceKey(owner, group))) { this.resourceIssues.set(group.id, "changed"); return false; } } catch { this.held.add(owner); return false; }
    const lastFresh = this.freshScopes.get(scope.fingerprint);
    const recent = options?.allowRecent === true && lastFresh !== undefined && Date.now() - lastFresh <= 15_000 && this.resources !== undefined;
    const issue = this.resources ? (recent ? this.resources.issue(owner, scope) : await this.resources.refreshIssue(owner, scope)) : "unavailable";
    if (issue) { if (issue === "changed") this.markChanged(owner, group); else { this.resourceIssues.set(group.id, issue); this.prepared.delete(scope.fingerprint); } return false; }
    const current = 'twinId' in group && typeof group.twinId==='string' ? this.control.twinInstances().listGroups(owner,group.twinId).find(item=>item.id===group.id) : this.control.digitalTwins().listGroups(owner).find(item => item.id === group.id);
    if (!current || current.revision !== group.revision || current.shareScope.fingerprint !== scope.fingerprint || this.resources?.current(owner, scope) !== true) return false;
    this.resourceIssues.delete(group.id); this.prepared.add(scope.fingerprint); if (!recent) this.freshScopes.set(scope.fingerprint, Date.now()); return true;
  }
  private monitorFor(identity:TwinIdentity):TwinMonitorRunner|undefined {
    if(!this.monitorCompletion)return undefined;
    const complete=this.monitorCompletion.complete;
    return this.control.twinMonitorRunner({identity,evaluator:new RuntimeMonitorEvaluator({complete,resolveModel:group=>{
      const owner=group.identity.ownerAccountId,instance=this.control.twinInstances().get(owner,group.twinId);
      if(!instance||JSON.stringify(instance.identity)!==JSON.stringify(identity)||!this.service.twinMonitorModel)throw Error('twin_monitor_model_unavailable');
      const resolved=this.service.twinMonitorModel(owner,instance.agentId);if(!resolved)throw Error('twin_monitor_model_unavailable');return resolved;
    }}),maxConcurrentInbox:2,now:Date.now,agentRevision:(owner,id)=>this.agents.list(owner).find(a=>a.ownerAccountId===owner&&a.agentId===id)?.revision??null});
  }
  private instanceConsumer(owner:string,instance:import('./instances.ts').TwinInstance):TwinInstanceTriggerConsumer {
    const queue=this.control.twinReceipts((user,id)=>this.agents.list(user).find(a=>a.ownerAccountId===user&&a.agentId===id)?.revision??null);
    return new TwinInstanceTriggerConsumer(owner,instance.id,instance.identity,queue,{admit:async input=>{
      if(!this.service.admitDigitalTwinInstanceTask)throw Error('twin_instance_admission_unavailable');
      const group=this.control.twinInstances().listGroups(owner,instance.id).find(g=>g.id===input.claim.groupId);
      if(!group || !await this.prepareGroup(owner,group)) {
        const reason=group && this.resourceIssues.get(group.id)==='changed'?'resource_changed':'resource_unavailable';
        queue.refuseUnauthorized(owner,instance.id,Date.now(),input.claim.token,reason);
        throw new TwinAdmissionInvalidError(reason);
      }
      try {
        const result=await this.service.admitDigitalTwinInstanceTask({twinId:instance.id,claim:input.claim,agent:{ownerAccountId:owner,...input.agent}});
        return {taskId:result.request.requestId};
      } catch(error) {
        if(error instanceof TwinAdmissionInvalidError && (error.reason==='resource_changed'||error.reason==='resource_unavailable'))queue.refuseUnauthorized(owner,instance.id,Date.now(),input.claim.token,error.reason);
        throw error;
      }
    }},Date.now,{batch:true});
  }
  async instanceMonitorRetry(owner:string,twinId:string,evaluationId:string) {
    return this.track(()=>this.serialize(owner,async()=>{
      const state=this.owners.get(owner),instance=this.control.twinInstances().get(owner,twinId);
      if(!instance||instance.archivedAt!==null||JSON.stringify(instance.identity)!==JSON.stringify(state?.identity))fail('NOT_FOUND');
      if(!state?.monitor)fail('UNAVAILABLE');
      const evaluation=this.control.twinMonitorStore().get(evaluationId);
      if(!evaluation||evaluation.twinId!==twinId||evaluation.owner!==owner)fail('NOT_FOUND');
      return state.monitor.retry(evaluationId);
    }));
  }
  async instanceChanged(owner:string,twinId:string):Promise<void> {
    return this.track(()=>this.serialize(owner,async()=>{
      if(!this.started)return;
      const state=this.owners.get(owner);
      if(!state || !state.shared) {await this.reconfigure(owner);return;}
      const previousMonitor=state.monitor;
      // Swap the observation target before joining the old evaluator; listener and catch-up never see an empty monitor.
      state.monitor=this.monitorFor(state.identity);
      await previousMonitor?.stop();
      this.control.twinMonitorStore().markIdentityStale(state.identity,Date.now());
      await state.delivery.drainInstance(twinId);
      const instances=this.control.twinInstances().list(owner);
      const live=new Set(instances.filter(instance=>JSON.stringify(instance.identity)===JSON.stringify(state.identity)).map(instance=>instance.id));
      for(const id of [...state.instances.keys()]) if(!live.has(id)) state.instances.delete(id);
      for(const instance of instances) if(JSON.stringify(instance.identity)===JSON.stringify(state.identity)) {
        if(!state.instances.has(instance.id))state.instances.set(instance.id,this.instanceConsumer(owner,instance));
        for(const group of this.control.twinInstances().listGroups(owner,instance.id))if(instance.enabled&&group.enabled)await this.prepareGroup(owner,group);
      }
      try {await state.shared.reconcile();} catch(error) {this.held.add(owner);throw error;}
      state.catchup.start();
    }));
  }
  async instanceDeleted(owner:string,twinId:string):Promise<void> {
    return this.track(()=>this.serialize(owner,async()=>{
      if(!this.started)return;
      const state=this.owners.get(owner);
      state?.instances.delete(twinId);
      if(!state || !state.shared) {await this.reconfigure(owner);return;}
      try {await state.delivery.drainInstance(twinId);} catch {}
      try {await state.shared.reconcile();} catch(error) {this.held.add(owner);throw error;}
      state.catchup.start();
    }));
  }
  async accountTransportStatus(owner:string) {
    const status=await this.status(owner);
    return {state:status.state,reason:status.reason,coverage:status.coverage,lastEventAt:status.lastEventAt};
  }
  instanceHistory(owner:string,twinId:string) {
    const store=this.control.digitalTwins(),receipts=this.control.twinReceipts(()=>null);
    const legacy=this.control.twinInstances().legacyDefaultId(owner)===twinId ? store.triggerHistory(owner).map(item=>({reason:item.reason,recordedAt:item.recordedAt})) : [];
    return [...receipts.history(owner,twinId),...legacy].sort((a,b)=>b.recordedAt-a.recordedAt).slice(0,50);
  }
  async instanceTelemetry(owner:string,twinId:string) {
    return this.control.twinReceipts(()=>null).telemetry(owner,twinId,Date.now());
  }
  instanceResourceIssues(owner:string,twinId:string) {
    return this.control.twinInstances().listGroups(owner,twinId).flatMap(group=>{const reason=this.resourceIssues.get(group.id);return reason?[{groupId:group.id,groupName:group.name,reason}]:[];});
  }
  instanceCatchupStatus(owner:string,twinId:string) {return this.control.twinInstanceCatchup().status(owner,twinId);}
  async instanceDecide(owner:string,twinId:string,id:string,input:{revision:number;digest:string;decision:'approve'|'reject'}) {
    return this.track(async()=>{
      if(this.stopping || !this.started)fail('UNAVAILABLE');
      const instance=this.control.twinInstances().get(owner,twinId),draft=this.control.digitalTwins().deliveryDraft(id),state=this.owners.get(owner);
      if(!instance || instance.archivedAt!==null || !state)fail('CONFLICT');
      if(!draft || draft.authority.identity.ownerAccountId!==owner)fail('NOT_FOUND');
      const authority=draft.authority;
      const belongs=authority.version===2 ? authority.twinId===twinId : authority.version===undefined && authority.twinId===undefined && this.control.twinInstances().legacyDefaultId(owner)===twinId && this.control.digitalTwins().legacyAuthorityOwned(owner,draft.taskId,authority.groupId);
      if(!belongs)fail('NOT_FOUND');
      const group=this.control.twinInstances().listGroups(owner,twinId).find(item=>item.id===draft.authority.groupId);if(!group)fail('CONFLICT');
      if(draft.kind!=='resource_notice' && input.decision==='approve' && !await this.prepareGroup(owner,group)) {this.noticeForTask(owner,draft.taskId,group);return this.draftView(owner,this.control.digitalTwins().deliveryDraft(id)??draft);}
      return this.draftView(owner,await state.delivery.decide(owner,id,input));
    });
  }
  /** Trusted admission preparation, never exposed to HTTP or model callers. */
  async prepareForAdmission(owner: string, group: TwinGroup): Promise<boolean> { return !this.stopping && this.prepareGroup(owner, group); }
  private identity(owner: string): TwinIdentity {
    const account = this.control.accounts(owner).find(item => item.provider === "dws" && item.state === "connected");
    if (!account?.identity?.organizationId || !account.identity.subjectId || !account.generation) fail("UNAVAILABLE");
    const current = this.control.currentBinding(owner, "dws", account.generation);
    if (!current.identity?.organizationId || !current.identity.subjectId) fail("UNAVAILABLE");
    return { ownerAccountId: owner, organizationId: current.identity.organizationId, subjectId: current.identity.subjectId, generation: current.generation };
  }
  private track<T>(work: () => Promise<T>): Promise<T> {
    if (this.stopping) return Promise.reject(Error("twin_host_stopped"));
    const job = Promise.resolve().then(work); this.jobs.add(job);
    void job.then(() => this.jobs.delete(job), () => this.jobs.delete(job));
    return job;
  }
  private serialize<T>(owner: string, work: () => Promise<T>): Promise<T> {
    const previous = this.ownerJobs.get(owner) ?? Promise.resolve();
    const job = previous.then(work, work);
    const settled = job.then(() => undefined, () => undefined);
    this.ownerJobs.set(owner, settled);
    void settled.then(() => { if (this.ownerJobs.get(owner) === settled) this.ownerJobs.delete(owner); });
    return job;
  }
  async config(owner: string) {
    if (this.stopping) fail("UNAVAILABLE");
    const config = this.control.digitalTwins().getConfig(owner);
    return config ? { agentId: config.agentId, enabled: config.enabled, revision: config.revision } : null;
  }
  private async readBaseCatalog(owner: string) { if (!this.resources) fail("UNAVAILABLE"); const catalog=await this.resources.catalog(owner); return {...catalog,platformKnowledge:[...this.platformKnowledge]}; }
  baseCatalog(owner: string) { return this.track(()=>this.readBaseCatalog(owner)); }
  catalog(owner: string) { return this.track(async () => { const catalog=await this.readBaseCatalog(owner),agentId=this.control.digitalTwins().getConfig(owner)?.agentId;if(agentId===undefined)return {...catalog,knowledge:[]};const knowledge=this.agents.knowledge?.(owner,{ownerAccountId:owner,agentId});if(knowledge==null)fail("UNAVAILABLE");return {...catalog,knowledge:[...knowledge]}; }); }
  async saveConfig(owner: string, input: TwinConfigInput) {
    return this.track(() => this.serialize(owner, async () => {
    if (this.stopping) fail("UNAVAILABLE");
    if (this.accountFences.get(owner)?.count) fail("CONFLICT");
    if (!this.agents.list(owner).some(a => a.ownerAccountId === owner && a.agentId === input.agentId && a.kind === "local")) fail("NOT_FOUND");
    const store=this.control.digitalTwins(),before=store.getConfig(owner);if((before?.revision??0)!==input.expectedRevision)fail("CONFLICT");
    const enabling=input.enabled===true&&before!==null&&!before.enabled,enabledGroups=enabling&&before?store.listGroups(owner).filter(group=>group.enabled&&JSON.stringify(group.identity)===JSON.stringify(before.identity)):[],initialGroupSetEvidence=this.legacyGroupSetEvidence(enabledGroups),knowledgeEnable=this.legacyKnowledgeRequired(enabledGroups);
    const initialFact=knowledgeEnable?await this.readLegacyKnowledgeFact(owner,input.agentId):null,initialEvidence=initialFact?this.legacyEnableEvidence(initialFact,enabledGroups):null;
    await this.drainOwner(owner, "dws");
    try {
    if (this.accountFences.get(owner)?.count) fail("CONFLICT");
    const finalFact=knowledgeEnable?await this.readLegacyKnowledgeFact(owner,input.agentId):null;
    // No await below the final authority read: revision/evidence checks and the legacy store CAS are synchronous.
    const current=store.getConfig(owner);if((current?.revision??0)!==input.expectedRevision)fail("CONFLICT");
    const currentGroups=enabling?store.listGroups(owner).filter(group=>group.enabled&&current!==null&&JSON.stringify(group.identity)===JSON.stringify(current.identity)):[];if(enabling&&this.legacyGroupSetEvidence(currentGroups)!==initialGroupSetEvidence)fail("CONFLICT");
    if(initialFact&&finalFact&&initialEvidence)this.assertLegacyEnable(owner,input.agentId,initialEvidence,finalFact,currentGroups);
    const config = this.twin.saveConfig(owner, { agentId: input.agentId, enabled: input.enabled, identity: this.identity(owner) }, input.expectedRevision);
    const fence = this.accountFences.get(owner); if (fence) fence.revoked = false;
    return { agentId: config.agentId, enabled: config.enabled, revision: config.revision };
    } finally { if (this.started) await this.reconfigure(owner); }
    }));
  }
  async search(owner: string, query: string) {
    return this.track(async () => {
    if (this.stopping) fail("UNAVAILABLE");
    const identity = this.identity(owner), config = this.control.digitalTwins().getConfig(owner);
    if (!config || JSON.stringify(config.identity) !== JSON.stringify(identity)) fail("CONFLICT");
    const controller = new AbortController(); this.searches.add(controller);
    let result;
    try { result = await this.twin.searchGroups(new ManagedTwinDwsPort(this.control, this.managed), identity, query, controller.signal); }
    catch (error) {
      const failure = twinContractFailure(error);
      if (failure) fail(PROBE_FAILURES[failure]);
      if (isTwinContractUnavailable(error)) fail("twin_contract_unavailable");
      throw error;
    }
    finally { this.searches.delete(controller); }
    if (JSON.stringify(this.identity(owner)) !== JSON.stringify(identity)) fail("CONFLICT");
    return { complete: result.complete, candidates: result.candidates.map(candidate => ({ id: candidate.id, name: candidate.name, hint: candidate.conversationId.slice(-8), expiresAt: candidate.expiresAt })) };
    });
  }
  async selectGroups(owner: string, ids: string[]) {
    if (this.stopping) fail("UNAVAILABLE");
    const groups = this.control.digitalTwins().selectGroups(this.identity(owner), ids, Date.now());
    return groups.map(groupView);
  }
  async groups(owner: string) {
    if (this.stopping) fail("UNAVAILABLE");
    return this.control.digitalTwins().listCurrentGroups(owner).map(groupView);
  }
  async status(owner: string) {
    if (this.stopping) fail("UNAVAILABLE");
    const running=this.owners.get(owner);
    const state = this.held.has(owner) ? { state: "degraded" as const, reason: "cleanup_pending", coverage: "uncertain" as const } : running?.shared?.status() ?? running?.listener.status() ?? { state: "stopped" as const };
    const history = this.control.digitalTwins().triggerHistory(owner).slice(-50).reverse().map(item => ({ reason: item.reason, recordedAt: item.recordedAt }));
    const resourceIssues = this.control.digitalTwins().listCurrentGroups(owner).flatMap(group => { const reason = this.resourceIssues.get(group.id); return reason ? [{ groupId: group.id, groupName: group.name, reason }] : []; });
    const legacyGap=this.control.digitalTwins().hasLegacyCoverageGap(owner);
    return { state: state.state, reason: state.reason ?? (legacyGap ? "legacy_time_unknown" : null), coverage: state.coverage ?? (legacyGap ? "uncertain" : null), history, resourceIssues, lastEventAt:state.lastEventAt??null, catchup:this.control.digitalTwins().selfCatchup().status(owner).map(item=>({groupId:item.groupId,state:item.state,reason:item.reason,through:item.through})) };
  }
  async updateGroup(owner: string, id: string, input: { expectedRevision: number; enabled?: boolean; replyMode?: "approval" | "automatic"; hostExecutionAuthorized?: boolean; selfTriggerEnabled?: boolean; triggerAliases?: string[]; instructions?: string; monitorEnabled?: boolean; monitorAction?: TwinGroup["monitorAction"] }) {
    return this.track(() => this.serialize(owner, async () => {
    if (this.stopping || this.accountFences.get(owner)?.count) fail("CONFLICT");
    const store=this.control.digitalTwins(),identity=this.identity(owner),beforeConfig=store.getConfig(owner),before=store.listGroups(owner).find(group=>group.id===id);if(!before||JSON.stringify(before.identity)!==JSON.stringify(identity)||before.revision!==input.expectedRevision)fail("NOT_FOUND");
    const enabling=input.enabled===true&&!before.enabled,initialGroupSetEvidence=this.legacyGroupSetEvidence([before]),knowledgeEnable=enabling&&this.legacyKnowledgeRequired([before]),agentId=beforeConfig?.agentId;if(knowledgeEnable&&agentId===undefined)fail("CONFLICT");
    const initialFact=knowledgeEnable?await this.readLegacyKnowledgeFact(owner,agentId!):null,initialEvidence=initialFact?this.legacyEnableEvidence(initialFact,[before]):null;
    await this.drainOwner(owner, "dws");
    try {
    if (this.accountFences.get(owner)?.count) fail("CONFLICT");
    const finalFact=knowledgeEnable?await this.readLegacyKnowledgeFact(owner,agentId!):null;
    // The final reader is followed only by synchronous current checks and the exact group revision CAS.
    const currentIdentity = this.identity(owner), existing = store.listGroups(owner).find(group => group.id === id),currentConfig=store.getConfig(owner);
    if (!existing || JSON.stringify(existing.identity) !== JSON.stringify(currentIdentity) || existing.revision!==input.expectedRevision || currentConfig?.revision!==beforeConfig?.revision || (enabling&&this.legacyGroupSetEvidence([existing])!==initialGroupSetEvidence)) fail("CONFLICT");
    if(initialFact&&finalFact&&initialEvidence)this.assertLegacyEnable(owner,agentId!,initialEvidence,finalFact,[existing]);
    const group = store.updateGroup(owner, id, { ...(input.enabled === undefined ? {} : { enabled: input.enabled }), ...(input.replyMode === undefined ? {} : { replyMode: input.replyMode }), ...(input.hostExecutionAuthorized === undefined ? {} : { hostExecutionAuthorized: input.hostExecutionAuthorized }), ...(input.selfTriggerEnabled === undefined ? {} : { selfTriggerEnabled: input.selfTriggerEnabled }), ...(input.triggerAliases === undefined ? {} : { triggerAliases: input.triggerAliases }), ...(input.instructions === undefined ? {} : { instructions: input.instructions }), ...(input.monitorEnabled === undefined ? {} : { monitorEnabled: input.monitorEnabled }), ...(input.monitorAction === undefined ? {} : { monitorAction: input.monitorAction }) }, input.expectedRevision);
    return groupView(group);
    } finally { if (this.started) await this.reconfigure(owner); }
    }));
  }
  async sharePlan(owner: string, id: string, input: ShareRequest & { expectedRevision: number }) {
    return this.track(async () => {
    if (!this.planner || this.stopping || this.accountFences.get(owner)?.count) fail("UNAVAILABLE");
    const group = this.control.digitalTwins().listGroups(owner).find(item => item.id === id);
    if (!group || group.revision !== input.expectedRevision) fail("CONFLICT");
    const agentId=this.control.digitalTwins().getConfig(owner)?.agentId;if(agentId===undefined)fail("CONFLICT");await this.readLegacyKnowledgeFact(owner,agentId,true);
    return this.planner.plan(owner, id, { skills: input.skills, plugins: input.plugins, mcp: input.mcp, knowledge: input.knowledge ?? { items: [] } });
    });
  }
  async confirmShare(owner: string, id: string, input: { token: string; expectedRevision: number }) {
    return this.track(() => this.serialize(owner, async () => {
    if (!this.planner || this.stopping || this.accountFences.get(owner)?.count) fail("UNAVAILABLE");
    const agentId=this.control.digitalTwins().getConfig(owner)?.agentId;if(agentId===undefined)fail("CONFLICT");await this.readLegacyKnowledgeFact(owner,agentId,true);
    await this.drainOwner(owner, "dws");
    try {
    if (this.accountFences.get(owner)?.count) fail("CONFLICT");
    const group = this.control.digitalTwins().listGroups(owner).find(item => item.id === id);
    if (!group || group.revision !== input.expectedRevision) fail("CONFLICT");
    const updated = await this.planner.confirm(owner, id, input.token);
    return groupView(updated);
    } finally { if (this.started) await this.reconfigure(owner); }
    }));
  }
  private draftView(owner: string, draft: TwinDraft) {
    if (draft.authority.identity.ownerAccountId !== owner) fail("NOT_FOUND");
    const name = draft.authority.version===2 && draft.authority.twinId ? this.control.twinInstances().listGroups(owner,draft.authority.twinId).find(group=>group.id===draft.authority.groupId)?.name ?? "已移除的群" : this.control.digitalTwins().listGroups(owner).find(group => group.id === draft.authority.groupId)?.name ?? "已移除的群";
    return { id: draft.id, kind: draft.kind === "resource_notice" ? "resource_notice" as const : "task" as const, taskId: draft.kind === "resource_notice" ? null : draft.taskId, groupName: name, text: draft.text, digest: draft.digest, revision: draft.revision, status: draft.status, createdAt: draft.createdAt, updatedAt: draft.updatedAt, expiresAt: draft.expiresAt };
  }
  async drafts(owner: string) {
    if (this.stopping) fail("UNAVAILABLE");
    return this.control.digitalTwins().deliveryHistory(owner, 200).map(draft => this.draftView(owner, draft));
  }
  async decide(owner: string, id: string, input: { revision: number; digest: string; decision: "approve" | "reject" }) {
    return this.track(async () => {
    if (this.stopping || !this.started) fail("UNAVAILABLE");
    const state = this.owners.get(owner); if (!state) fail("UNAVAILABLE");
    const draft = this.control.digitalTwins().deliveryDraft(id);
    if (!draft || draft.authority.identity.ownerAccountId !== owner) fail("NOT_FOUND");
    if (draft.status !== "awaiting_approval" || draft.revision !== input.revision || draft.digest !== input.digest) fail("CONFLICT");
    const group = this.control.digitalTwins().listGroups(owner).find(item => item.id === draft.authority.groupId);
    if (!group) fail("CONFLICT");
    if (draft.kind !== "resource_notice" && input.decision === "approve" && !await this.prepareGroup(owner, group)) {
      this.noticeForTask(owner, draft.taskId, group);
      return this.draftView(owner, this.control.digitalTwins().deliveryDraft(id) ?? draft);
    }
    return this.draftView(owner, await state.delivery.decide(owner, id, input));
    });
  }
  private noticeForTask(owner: string, taskId: string, group: TwinGroup) {
    const issue = this.resourceIssues.get(group.id);
    if (!issue) return null;
    const capture = this.service.twinAdmissionPort(owner, this.agents).snapshot?.(taskId);
    if (!capture || capture.groupId !== group.id) return null;
    return this.control.digitalTwins().noticeForTask(taskId, capture, issue === "changed" ? "resource_changed" : "resource_unavailable");
  }
  private async completeDeliveryTask(owner: string, taskId: string, acknowledge: () => Promise<void>): Promise<void> {
    // Delivery may observe a newer terminal state than tick's earlier read,
    // including revoked tasks still reported as unknown/cancelling. Persist the
    // safe resource notice while its corroborating active lock still exists.
    const capture = this.service.twinAdmissionPort(owner, this.agents).snapshot?.(taskId);
    const group = capture?.groupId ? this.control.twinInstances().list(owner)
      .flatMap(instance => this.control.twinInstances().listGroups(owner, instance.id))
      .find(item => item.id === capture.groupId) : undefined;
    const prepared = group === undefined || await this.prepareGroup(owner, group, { allowRecent: true });
    if (this.held.has(owner)) throw Error("twin_resource_unavailable");
    if (group && !prepared) this.noticeForTask(owner, taskId, group);
    await acknowledge();
  }
  private async reconfigure(owner: string): Promise<void> {
    const previous = this.owners.get(owner);
    if (previous) { try { await previous.catchup.stop(); await previous.shared?.stop(); await previous.listener.stop(); await previous.monitor?.stop(); previous.stopRetention(); await previous.delivery.drain(); await previous.consumer.drain(); await Promise.all([...previous.instances.values()].map(c=>c.drain())); this.owners.delete(owner); } catch(error) { this.held.add(owner); throw error; } }
    if (this.stopping || this.held.has(owner) || this.accountFences.get(owner)?.count || this.accountFences.get(owner)?.revoked) return;
    const store = this.control.digitalTwins();
    let config; try { config = store.getConfig(owner); } catch { config = null; }
    const instances = this.control.twinInstances();
    const ownerInstances=()=>{try{return instances.list(owner);}catch{return [];}};
    let connected:TwinIdentity|undefined;try{connected=this.identity(owner);}catch{/* Historical work remains recoverable without a live account. */}
    const identity = connected ?? config?.identity ?? ownerInstances().find(i=>i.enabled && i.archivedAt===null)?.identity ?? store.activeForOwner(owner)[0]?.identity ?? store.deliveryHistory(owner, 1)[0]?.authority.identity;
    if (!identity) return;
    this.control.twinMonitorStore().markIdentityStale(identity,Date.now());
    const baseAdmission = this.service.twinAdmissionPort(owner, this.agents);
    const admission = guardTwinAdmission(baseAdmission, async group => await this.prepareGroup(owner, group) ? null : this.resourceIssues.get(group.id) ?? "changed");
    const consumer = new TwinTriggerConsumer(store, identity, admission, { resourceNotices: true });
    const queue=this.control.twinReceipts((user,id)=>this.agents.list(user).find(a=>a.ownerAccountId===user&&a.agentId===id)?.revision??null);
    const consumers=new Map<string,TwinInstanceTriggerConsumer>();
    for(const instance of ownerInstances()) if(JSON.stringify(instance.identity)===JSON.stringify(identity)) consumers.set(instance.id,this.instanceConsumer(owner,instance));
    const activeInstances=()=>[...consumers.keys()].flatMap(id=>queue.active(owner,id));
    const delivery = new TwinDelivery(store, {
      recoverActive:()=>[...consumer.recoverActive(),...activeInstances()],
      result:taskId=>activeInstances().some(a=>a.taskId===taskId)?admission.result(taskId):consumer.result(taskId),
      complete:async (conversationId,taskId,status)=>this.completeDeliveryTask(owner,taskId,async()=>{const id=[...consumers.keys()].find(id=>queue.active(owner,id).some(a=>a.taskId===taskId));if(id){await consumers.get(id)!.complete(taskId);return;}await consumer.complete(conversationId,taskId,status);}),
    }, deliveryAuthorityFromAdmission(admission), permits => {
      const text = new ManagedTwinDwsPort(this.control, this.managed, permits);
      const cards = this.cards;
      return cards === null ? text : cardAwareSender({ cards, port: this.cardPort, text,
        draftFor: idempotencyKey => this.control.digitalTwins().deliveryDraft(idempotencyKey),
        taskTracePage: (userId, taskId, after, limit) => this.traces.read(userId, taskId, { after, limit }),
        ...(this.service.taskEventsPage === undefined ? {} : { taskEventsPage: (userId: string, taskId: string, after: number, limit: number) => this.service.taskEventsPage!(userId, taskId, after, limit) }) });
    }, Date.now, (userId, taskId, key) => this.service.ownerMessageReceipt?.(userId, taskId, key) ?? null);
    const listener = createManagedTwinListener(this.control, this.managed, owner, (i, group, message) => delivery.isKnownSent(i, group, message), {
      agents: this.agents, observeOwnerReply: (i, group, trigger, message) => delivery.observeOwnerReply(i, group, trigger, message),
    });
    const monitor=this.monitorFor(identity);
    const historyPort=new ManagedTwinDwsPort(this.control,this.managed);
    const catchupStore=this.control.twinInstanceCatchup((user,id)=>this.agents.list(user).find(a=>a.ownerAccountId===user&&a.agentId===id)?.revision??null,(current,event,routed,self)=>state.monitor?.observe(current,event,routed,self));
    const catchup=new SharedTwinCatchupRunner(owner,{eligible:user=>catchupStore.eligible(user).length>0,windows:(user,now)=>catchupStore.windows(user,now),read:(batch,signal)=>historyPort.historyBatch(batch,signal),current:window=>catchupStore.current(window),commitBaseline:(window,ids,now)=>catchupStore.commitBaseline(window,ids,now),commitMessages:(window,batch,records,self,now)=>catchupStore.commitMessages(window,batch,records,self,now),report:(window,reason)=>catchupStore.reason(window,reason)});
    const state: Owner = { catchup, consumer, delivery, listener, shared:null, startup:null, startupTask:null, instances:consumers, identity, stopRetention: () => {}, monitor };
    this.owners.set(owner, state);
    delivery.recoverInterrupted(owner);
    if (config) for (const group of store.listGroups(owner)) if (group.enabled) await this.prepareGroup(owner, group);
    if (!this.stopping) state.stopRetention = consumer.startRetention();
    const demand=()=>ownerInstances().filter(i=>i.enabled&&i.archivedAt===null&&JSON.stringify(i.identity)===JSON.stringify(identity)).flatMap(i=>instances.listGroups(owner,i.id).filter(g=>g.enabled).map(g=>g.conversationId));
    if (connected && demand().length && !this.stopping && !this.accountFences.get(owner)?.count && !this.accountFences.get(owner)?.revoked) {
      const startup=new AbortController();state.startup=startup;
      const signature=()=>JSON.stringify(ownerInstances().filter(i=>i.enabled&&i.archivedAt===null&&JSON.stringify(i.identity)===JSON.stringify(identity)).map(i=>({instance:i,groups:instances.listGroups(owner,i.id).filter(g=>g.enabled)})));
      const initial=signature();
      const startupTask=(async()=>{const delays=[1000,5000,15000];for(let attempt=0;;attempt++){
        if(startup.signal.aborted||this.stopping||signature()!==initial)return null;
        try{return await this.managed.resolveSelf(identity,startup.signal);}catch(error){
          if(!(error instanceof TwinStartupTimeout)||attempt>=delays.length||startup.signal.aborted)throw error;
          await new Promise<void>(resolve=>{const timer=setTimeout(done,delays[attempt]);function done(){clearTimeout(timer);startup.signal.removeEventListener('abort',done);resolve();}startup.signal.addEventListener('abort',done,{once:true});if(startup.signal.aborted)done();});
        }
      }})();state.startupTask=startupTask;
      let self:string|null;try{self=await startupTask;}catch(error){if(error instanceof Error&&error.message==='cleanup_pending')this.held.add(owner);throw error;}finally{if(state.startup===startup)state.startup=null;if(state.startupTask===startupTask)state.startupTask=null;}
      if(startup.signal.aborted || this.stopping || this.accountFences.get(owner)?.count || this.accountFences.get(owner)?.revoked || signature()!==initial)return;
      if(!self)throw Error('self_identity_unverified');
      const port=new ManagedTwinDwsPort(this.control,this.managed,undefined,(i,selection)=>this.managed.selfMatchesSelection(i,selection,self));
      state.shared=new SharedTwinListener(identity,port,demand,event=>{if(store.knownTwinSent(identity,event.conversationId,event.messageId)||store.knownTwinReplyEcho(identity,event,self))return;if(event.senderId===self&&event.replyToMessageId)delivery.observeOwnerReply(identity,event.conversationId,event.replyToMessageId,event.messageId);const routed=queue.ingest(identity,event,self,Date.now());state.monitor?.observe(identity,event,routed,self);});
      await state.shared.reconcile();
      catchup.start();
    }
  }
  async start(): Promise<void> {
    if (this.started || this.stopping) return;
    this.started = true;
    for (const owner of this.control.twinRecoveryOwners()) {
      recoverInterruptedDeliveries(this.control.digitalTwins(),owner);
      if (this.control.hasTwinStreamOwner(owner)) {
        const result = await this.managed.recoverOwner(owner, new AbortController().signal);
        if (result.state !== "recovered") { this.held.add(owner); continue; }
      }
      await this.serialize(owner, () => this.reconfigure(owner));
    }
    await this.tick();
    if(this.stopping)return;
    this.timer = setInterval(() => { void this.tick(); }, 1000); this.timer.unref?.();
  }
  private async ensureCard(owner: string, accepted: NonNullable<Awaited<ReturnType<TwinInstanceTriggerConsumer["consumeNext"]>>>): Promise<void> {
    const cards = this.cards;
    const state = this.owners.get(owner);
    if (cards === null || !state) return;
    await ensureTwinCard({ cards, port: this.cardPort, identity: state.identity }, accepted);
  }

  private async refreshCards(owner: string): Promise<void> {
    const cards = this.cards;
    const state = this.owners.get(owner);
    if (cards === null || !state) return;
    await refreshTwinCards({ cards, port: this.cardPort, identity: state.identity, owner,
      taskTracePage: (userId, taskId, after, limit) => this.traces.read(userId, taskId, { after, limit }),
      ...(this.service.taskEventsPage === undefined ? {} : { taskEventsPage: (userId: string, taskId: string, after: number, limit: number) => this.service.taskEventsPage!(userId, taskId, after, limit) }) });
  }

  private async failCard(taskId: string, reason: string): Promise<boolean> {
    const cards = this.cards;
    if (cards === null) return false;
    const card = cards.forTask(taskId);
    const state = card ? this.owners.get(card.owner) : undefined;
    if (!card || !state) return false;
    return failTwinCard({ cards, port: this.cardPort, identity: state.identity }, taskId, reason);
  }

  private async failCardThrottled(taskId: string, reason: string): Promise<boolean> {
    const cards = this.cards;
    if (cards === null) return false;
    const now = Date.now();
    const previous = this.cardFailureAttempts.get(taskId);
    if (previous && now < previous.nextAt) return false;
    const settled = await this.failCard(taskId, reason);
    if (settled) { this.cardFailureAttempts.delete(taskId); return true; }
    const attempts = (previous?.attempts ?? 0) + 1;
    // A catch-up probe holds a short DWS claim every 30s; retry quickly off that phase, then space out.
    const delay = [1_000, 2_000, 5_000, 10_000, 30_000][Math.min(attempts - 1, 4)]!;
    if (attempts >= 8) { cards.fallback(taskId, reason, now); this.cardFailureAttempts.delete(taskId); }
    else this.cardFailureAttempts.set(taskId, { attempts, nextAt: now + delay });
    return false;
  }

  /** A task that left the active set without collapsing its card must not leave the group card spinning forever. */
  private async settleCards(owner: string, activeTaskIds: ReadonlySet<string>): Promise<void> {
    const cards = this.cards;
    if (cards === null) return;
    await settleTwinCards({ cards, owner, activeTaskIds,
      facts: taskId => this.control.digitalTwins().deliveryResultFacts(taskId),
      fail: (taskId, reason) => this.failCardThrottled(taskId, reason) });
  }

  private tick(): Promise<void> {
    if (this.stopping) return Promise.resolve();
    if (this.running) return this.running;
    const work = (async () => {
      for (const [owner, state] of this.owners) {
        if (this.stopping) break;
        if (this.accountFences.get(owner)?.count || this.accountFences.get(owner)?.revoked) continue;
        const groupById=(id:string)=>this.control.twinInstances().list(owner).flatMap(instance=>this.control.twinInstances().listGroups(owner,instance.id)).find(group=>group.id===id);
        try {
          // Listener recovery must not strand admitted tasks when subscription cleanup is held.
          // The listener retains its degraded status and fence; delivery checks its own authority.
          try { await state.shared?.reconcile(); } catch { /* Continue task and delivery reconciliation. */ }
          state.consumer.reconcilePending(); await state.consumer.reconcileActive();
          for (const active of state.consumer.recoverActive()) {
            const result = await state.consumer.result(active.taskId);
            if (result.status === "completed" || result.status === "failed" || result.status === "cancelled") {
              const capture = this.service.twinAdmissionPort(owner, this.agents).snapshot?.(active.taskId);
              const group = capture?.groupId ? groupById(capture.groupId) : undefined;
              if (group && !await this.prepareGroup(owner, group, { allowRecent: true }) && this.noticeForTask(owner, active.taskId, group)) {
                this.control.digitalTwins().recordTwinResult(active.taskId, result.status, result.reason ?? null, Date.now());
                await state.consumer.complete(active.conversationId, active.taskId, result.status);
                continue;
              }
            }
            await state.delivery.reconcileTask(active.taskId);
          }
          for (const draft of this.control.digitalTwins().deliveryPending(owner)) {
            if (draft.kind === "resource_notice") continue;
            const group = groupById(draft.authority.groupId);
            if (group && !this.resourcesCurrent(owner, group)) this.noticeForTask(owner, draft.taskId, group);
          }
          await state.delivery.sweep(owner);
          for (const draft of this.control.digitalTwins().deliveryPending(owner)) if (draft.status === "pending") {
            const group = groupById(draft.authority.groupId);
            if (group && (draft.kind === "resource_notice" || await this.prepareGroup(owner, group, { allowRecent: true }))) await state.delivery.resumePending(owner, draft.id);
          }
          const config = this.control.digitalTwins().getConfig(owner);
          if (config?.enabled && JSON.stringify(config.identity) === JSON.stringify(state.identity)) await state.consumer.consumeNext();
          const activeTaskIds = new Set<string>();
          for(const [id,instanceConsumer] of state.instances) {
            try {
              const receipts=this.control.twinReceipts((user,agent)=>this.agents.list(user).find(a=>a.ownerAccountId===user&&a.agentId===agent)?.revision??null);
              receipts.refuseUnauthorized(owner,id,Date.now());
              const accepted = await instanceConsumer.consumeNext();
              if (accepted) await this.ensureCard(owner, accepted);
              for(const active of receipts.active(owner,id)) {
                activeTaskIds.add(active.taskId);
                const port=this.service.twinAdmissionPort(owner,this.agents);
                if(port.refresh !== undefined && !await port.refresh(active.taskId))await port.cancel(active.taskId,'authority_changed');else await port.resume?.(active.taskId);
                const result=await port.result(active.taskId),group=groupById(active.groupId);
                const failure=twinCardFailureReason(result,active.revoked);
                if(failure!==null) await this.failCardThrottled(active.taskId,failure);
                if(group && (result.status==='completed'||result.status==='failed'||result.status==='cancelled') && !await this.prepareGroup(owner,group,{allowRecent:true}) && this.noticeForTask(owner,active.taskId,group)) {
                  this.control.digitalTwins().recordTwinResult(active.taskId,result.status,result.reason??null,Date.now());
                  await instanceConsumer.complete(active.taskId);continue;
                }
                await state.delivery.reconcileTask(active.taskId);
              }
            } catch { /* This instance retries independently; siblings continue. */ }
          }
          await this.settleCards(owner, activeTaskIds);
          await this.refreshCards(owner);
        } catch { /* retry on the next tick; durable states remain authoritative */ }
      }
    })();
    this.running = work.finally(() => { this.running = null; });
    return this.running;
  }
  async drainOwner(owner: string, plugin: string): Promise<void> {
    if (plugin !== "dws") return;
    await this.owners.get(owner)?.catchup.stop();
    await this.owners.get(owner)?.shared?.stop();
    await this.owners.get(owner)?.listener.drain(owner, plugin);
  }
  /** Fence before the first await; release belongs to the exact account operation, never to a timer. */
  async beginAccountChange(owner: string, plugin: string, mode: "authorize" | "check" | "revoke"): Promise<() => void> {
    if (plugin !== "dws") return () => {};
    if (this.stopping) throw Error("twin_host_stopped");
    this.owners.get(owner)?.startup?.abort();
    const fence = this.accountFences.get(owner) ?? { count: 0, generation: 0, revoked: false };
    if (mode === "revoke") { fence.generation++; fence.revoked = true; }
    const generation = fence.generation; fence.count++; this.accountFences.set(owner, fence);
    const draining = this.serialize(owner, async () => {
      const state = this.owners.get(owner);
      if (state) {
        await state.catchup.stop(); await state.shared?.stop(); await state.listener.stop(); await state.monitor?.stop(); await this.running;
        state.stopRetention(); await state.delivery.drain(); await state.consumer.drain(); await Promise.all([...state.instances.values()].map(c=>c.drain()));
        if (this.owners.get(owner) === state) this.owners.delete(owner);
      }
    });
    this.jobs.add(draining); void draining.then(() => this.jobs.delete(draining), () => this.jobs.delete(draining));
    try { await draining; } catch (error) { fence.count--; this.held.add(owner); throw error; }
    let released = false;
    return () => {
      if (released) return; released = true; fence.count--;
      if (!fence.count && generation === fence.generation && !fence.revoked && this.started && !this.stopping) {
        const job = this.serialize(owner, () => this.reconfigure(owner)).then(() => this.tick()).catch(() => { this.held.add(owner); });
        this.jobs.add(job); void job.finally(() => this.jobs.delete(job));
      }
    };
  }
  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopping = true;
    for(const state of this.owners.values())state.startup?.abort();
    this.stopPromise = this.stopInternal();
    return this.stopPromise;
  }
  private async stopInternal(): Promise<void> {
    await this.instanceHttp.stop();
    if (this.timer) clearInterval(this.timer);
    for (const controller of this.searches) controller.abort();
    await Promise.allSettled([...this.owners.values()].flatMap(state=>state.startupTask?[state.startupTask]:[]));
    await Promise.allSettled([...this.owners.values()].map(state=>state.catchup.stop()));
    const listeners = await Promise.allSettled([...this.owners.values()].flatMap(state => [state.listener.stop(),...(state.shared?[state.shared.stop()]:[])]));
    await Promise.allSettled([...this.owners.values()].map(state=>state.monitor?.stop()));
    await Promise.allSettled([...this.jobs]);
    await this.running;
    for (const state of this.owners.values()) { state.stopRetention(); await state.delivery.drain(); await state.consumer.drain(); await Promise.all([...state.instances.values()].map(c=>c.drain())); }
    this.owners.clear(); await this.managed.host.shutdown();
    if (listeners.some(result => result.status === "rejected")) throw Error("cleanup_pending");
  }
  /** Call only after the personal service's execution and provider work has joined. */
  close(): void { this.resourceFence.close(); this.cards?.close(); }
}
