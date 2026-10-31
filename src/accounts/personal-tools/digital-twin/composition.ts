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

/** Probe causes map to distinct transport codes so the console can point at the real blocker. */
const PROBE_FAILURES = {
  twin_probe_cancelled: "UNAVAILABLE",
  twin_probe_not_connected: "twin_dws_not_connected",
  twin_probe_commands_not_ready: "twin_dws_not_ready",
  twin_probe_claim_busy: "twin_dws_busy",
  twin_probe_claim_failed: "twin_dws_busy",
  twin_probe_execution_failed: "twin_dws_command_failed",
  twin_probe_authority_invalid: "twin_dws_authority_invalid",
  twin_probe_version_mismatch: "twin_contract_unavailable",
  twin_probe_schema_mismatch: "twin_contract_unavailable",
} as const satisfies Record<TwinProbeFailure,"UNAVAILABLE"|"twin_dws_not_connected"|"twin_dws_not_ready"|"twin_dws_busy"|"twin_dws_command_failed"|"twin_dws_authority_invalid"|"twin_contract_unavailable">;

type Agents = { list(owner: string): Array<{ ownerAccountId: string; agentId: string; revision: number; kind?: string }> };
type Service = { twinAdmissionPort(owner: string, agents: Agents): TwinAdmissionPort };
type Owner = { consumer: TwinTriggerConsumer; delivery: TwinDelivery; listener: ReturnType<typeof createManagedTwinListener>; identity: TwinIdentity; stopRetention: () => void };
const groupView = (group: TwinGroup) => ({ id: group.id, name: group.name, enabled: group.enabled, replyMode: group.replyMode, hostExecutionAuthorized: group.hostExecutionAuthorized, triggerAliases: group.triggerAliases, revision: group.revision, share: { skills: group.shareScope.skills.items.flatMap(item => item.kind === "skill" ? [item.name] : []), plugins: group.shareScope.plugins.map(item => ({ id: item.pluginId, level: item.confirmedLevel })), mcp: group.shareScope.mcp.map(server => ({ serverId: server.serverId, tools: server.tools.map(tool => ({ name: tool.name, level: tool.confirmedLevel })) })) } });
export function guardTwinAdmission(base: TwinAdmissionPort, prepare: (group: TwinGroup) => Promise<"changed" | "unavailable" | null>): TwinAdmissionPort {
  return { ...base, admit: async input => { const issue = await prepare(input.group); if (issue) throw new TwinAdmissionInvalidError(issue === "changed" ? "resource_changed" : "resource_unavailable"); return base.admit(input); } };
}

/** Host-only product composition. Every port uses the service's existing control database. */
export class TwinHost implements TwinHttpPort {
  private readonly managed;
  private readonly twin;
  private readonly owners = new Map<string, Owner>();
  private readonly held = new Set<string>();
  private readonly prepared = new Set<string>();
  private readonly resourceIssues = new Map<string, "changed" | "unavailable">();
  private readonly planner: TwinSharePlanner<TwinGroup> | null;
  private readonly resourceFence: TwinResourceFence;
  private readonly accountFences = new Map<string, { count: number; generation: number; revoked: boolean }>();
  private readonly jobs = new Set<Promise<unknown>>();
  private readonly ownerJobs = new Map<string, Promise<void>>();
  private readonly searches = new Set<AbortController>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private running: Promise<void> | null = null;
  private started = false;
  private stopping = false;
  private stopPromise: Promise<void> | null = null;
  constructor(private readonly control: PersonalControlStore, private readonly service: Service, private readonly agents: Agents, private readonly resources?: TwinResourceAuthority) {
    this.managed = createManagedDwsContractHost(control);
    this.twin = new TwinService(control.digitalTwins(), agents);
    this.resourceFence = new TwinResourceFence(control.plugins().platformRoot);
    const snapshot = (owner: string, id: string) => {
      const store = this.control.digitalTwins(), config = store.getConfig(owner), group = store.listGroups(owner).find(item => item.id === id);
      if (!config || !group || JSON.stringify(config.identity) !== JSON.stringify(group.identity) || JSON.stringify(config.identity) !== JSON.stringify(this.identity(owner))) fail("CONFLICT");
      return { configRevision: config.revision, groupRevision: group.revision, identity: JSON.stringify(config.identity) };
    };
    this.planner = resources ? new TwinSharePlanner({ snapshot, prepare: (owner, _group, selection) => resources.prepare(owner, selection),
      current: (owner, _group, _proof, scope) => resources.current(owner, { ...scope, fingerprint: "pending" }),
      commit: (owner, group, revision, scope) => {
        const previous = this.control.digitalTwins().listGroups(owner).find(item => item.id === group);
        if (!previous || previous.revision !== revision) fail("CONFLICT");
        const confirmedAt = Math.max(Date.now(), ...previous.shareScope.confirmations.map(item => item.confirmedAt + 1));
        return this.control.digitalTwins().updateGroup(owner, group, { shareScope: { ...scope, confirmations: scope.confirmations.map(item => ({ ...item, confirmedAt })) } }, revision);
      }, now: Date.now }) : null;
  }
  private fenceKey(owner: string, group: TwinGroup): ResourceFenceKey { return { owner, identity: JSON.stringify(group.identity), group: group.id, scope: group.shareScope.fingerprint }; }
  private markChanged(owner: string, group: TwinGroup): void {
    this.resourceIssues.set(group.id, "changed"); this.prepared.delete(group.shareScope.fingerprint);
    try { this.resourceFence.mark(this.fenceKey(owner, group)); } catch { this.held.add(owner); }
  }
  noticeTransportCurrent(owner: string): boolean { return !this.stopping && !this.held.has(owner) && !this.accountFences.get(owner)?.count && !this.accountFences.get(owner)?.revoked; }
  resourcesCurrent(owner: string, group: import("./model.ts").TwinGroup): boolean {
    if (this.stopping) return false;
    const scope = group.shareScope, empty = !scope.plugins.length && !scope.mcp.length && !scope.skills.items.length;
    if (this.accountFences.get(owner)?.count || this.accountFences.get(owner)?.revoked) return false;
    if (empty) return scope.confirmations.length === 0;
    try { if (this.resourceFence.has(this.fenceKey(owner, group))) { this.resourceIssues.set(group.id, "changed"); return false; } } catch { this.held.add(owner); return false; }
    const issue = this.resources?.issue(owner, scope) ?? (this.resources ? null : "unavailable");
    if (issue) { if (issue === "changed") this.markChanged(owner, group); else { this.resourceIssues.set(group.id, "unavailable"); this.prepared.delete(scope.fingerprint); } return false; }
    return this.prepared.has(scope.fingerprint);
  }
  private async prepareGroup(owner: string, group: import("./model.ts").TwinGroup): Promise<boolean> {
    const scope = group.shareScope, empty = !scope.plugins.length && !scope.mcp.length && !scope.skills.items.length;
    if (empty) return scope.confirmations.length === 0;
    try { if (this.resourceFence.has(this.fenceKey(owner, group))) { this.resourceIssues.set(group.id, "changed"); return false; } } catch { this.held.add(owner); return false; }
    const issue = this.resources ? await this.resources.refreshIssue(owner, scope) : "unavailable";
    if (issue) { if (issue === "changed") this.markChanged(owner, group); else { this.resourceIssues.set(group.id, issue); this.prepared.delete(scope.fingerprint); } return false; }
    const current = this.control.digitalTwins().listGroups(owner).find(item => item.id === group.id);
    if (!current || current.revision !== group.revision || current.shareScope.fingerprint !== scope.fingerprint || this.resources?.current(owner, scope) !== true) return false;
    this.resourceIssues.delete(group.id); this.prepared.add(scope.fingerprint); return true;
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
  catalog(owner: string) { return this.track(async () => { if (!this.resources) fail("UNAVAILABLE"); return this.resources.catalog(owner); }); }
  async saveConfig(owner: string, input: TwinConfigInput) {
    return this.track(() => this.serialize(owner, async () => {
    if (this.stopping) fail("UNAVAILABLE");
    if (this.accountFences.get(owner)?.count) fail("CONFLICT");
    if (!this.agents.list(owner).some(a => a.ownerAccountId === owner && a.agentId === input.agentId && a.kind === "local")) fail("NOT_FOUND");
    await this.drainOwner(owner, "dws");
    try {
    if (this.accountFences.get(owner)?.count) fail("CONFLICT");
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
    const state = this.held.has(owner) ? { state: "degraded" as const, reason: "cleanup_pending", coverage: "uncertain" as const } : this.owners.get(owner)?.listener.status() ?? { state: "stopped" as const };
    const history = this.control.digitalTwins().triggerHistory(owner).slice(-50).reverse().map(item => ({ reason: item.reason, recordedAt: item.recordedAt }));
    const resourceIssues = this.control.digitalTwins().listCurrentGroups(owner).flatMap(group => { const reason = this.resourceIssues.get(group.id); return reason ? [{ groupId: group.id, groupName: group.name, reason }] : []; });
    return { state: state.state, reason: state.reason ?? null, coverage: state.coverage ?? null, history, resourceIssues };
  }
  async updateGroup(owner: string, id: string, input: { expectedRevision: number; enabled?: boolean; replyMode?: "approval" | "automatic"; hostExecutionAuthorized?: boolean; triggerAliases?: string[] }) {
    return this.track(() => this.serialize(owner, async () => {
    if (this.stopping || this.accountFences.get(owner)?.count) fail("CONFLICT");
    await this.drainOwner(owner, "dws");
    try {
    if (this.accountFences.get(owner)?.count) fail("CONFLICT");
    const identity = this.identity(owner), existing = this.control.digitalTwins().listGroups(owner).find(group => group.id === id);
    if (!existing || JSON.stringify(existing.identity) !== JSON.stringify(identity)) fail("NOT_FOUND");
    const group = this.control.digitalTwins().updateGroup(owner, id, { ...(input.enabled === undefined ? {} : { enabled: input.enabled }), ...(input.replyMode === undefined ? {} : { replyMode: input.replyMode }), ...(input.hostExecutionAuthorized === undefined ? {} : { hostExecutionAuthorized: input.hostExecutionAuthorized }), ...(input.triggerAliases === undefined ? {} : { triggerAliases: input.triggerAliases }) }, input.expectedRevision);
    return groupView(group);
    } finally { if (this.started) await this.reconfigure(owner); }
    }));
  }
  async sharePlan(owner: string, id: string, input: ShareRequest & { expectedRevision: number }) {
    return this.track(async () => {
    if (!this.planner || this.stopping || this.accountFences.get(owner)?.count) fail("UNAVAILABLE");
    const group = this.control.digitalTwins().listGroups(owner).find(item => item.id === id);
    if (!group || group.revision !== input.expectedRevision) fail("CONFLICT");
    return this.planner.plan(owner, id, { skills: input.skills, plugins: input.plugins, mcp: input.mcp });
    });
  }
  async confirmShare(owner: string, id: string, input: { token: string; expectedRevision: number }) {
    return this.track(() => this.serialize(owner, async () => {
    if (!this.planner || this.stopping || this.accountFences.get(owner)?.count) fail("UNAVAILABLE");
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
    const name = this.control.digitalTwins().listGroups(owner).find(group => group.id === draft.authority.groupId)?.name ?? "已移除的群";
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
  private async reconfigure(owner: string): Promise<void> {
    const previous = this.owners.get(owner);
    if (previous) { await previous.listener.stop(); previous.stopRetention(); await previous.delivery.drain(); await previous.consumer.drain(); this.owners.delete(owner); }
    if (this.stopping || this.held.has(owner) || this.accountFences.get(owner)?.count || this.accountFences.get(owner)?.revoked) return;
    const store = this.control.digitalTwins();
    let config; try { config = store.getConfig(owner); } catch { config = null; }
    const identity = config?.identity ?? store.activeForOwner(owner)[0]?.identity ?? store.deliveryHistory(owner, 1)[0]?.authority.identity;
    if (!identity) return;
    const baseAdmission = this.service.twinAdmissionPort(owner, this.agents);
    const admission = guardTwinAdmission(baseAdmission, async group => await this.prepareGroup(owner, group) ? null : this.resourceIssues.get(group.id) ?? "changed");
    const consumer = new TwinTriggerConsumer(store, identity, admission, { resourceNotices: true });
    const delivery = new TwinDelivery(store, consumer, deliveryAuthorityFromAdmission(admission), permits => new ManagedTwinDwsPort(this.control, this.managed, permits));
    const listener = createManagedTwinListener(this.control, this.managed, owner, (i, group, message) => delivery.isKnownSent(i, group, message), {
      agents: this.agents, observeOwnerReply: (i, group, trigger, message) => delivery.observeOwnerReply(i, group, trigger, message),
    });
    const state: Owner = { consumer, delivery, listener, identity, stopRetention: () => {} };
    this.owners.set(owner, state);
    delivery.recoverInterrupted(owner);
    if (config) for (const group of store.listGroups(owner)) if (group.enabled) await this.prepareGroup(owner, group);
    if (!this.stopping) state.stopRetention = consumer.startRetention();
    if (config?.enabled && !this.stopping && !this.accountFences.get(owner)?.count && !this.accountFences.get(owner)?.revoked) await listener.reconcile();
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
    this.timer = setInterval(() => { void this.tick(); }, 1000); this.timer.unref?.();
  }
  private tick(): Promise<void> {
    if (this.stopping) return Promise.resolve();
    if (this.running) return this.running;
    const work = (async () => {
      for (const [owner, state] of this.owners) {
        if (this.stopping) break;
        if (this.accountFences.get(owner)?.count || this.accountFences.get(owner)?.revoked) continue;
        try {
          state.consumer.reconcilePending(); await state.consumer.reconcileActive();
          for (const active of state.consumer.recoverActive()) {
            const result = await state.consumer.result(active.taskId);
            if (result.status === "completed" || result.status === "failed" || result.status === "cancelled") {
              const capture = this.service.twinAdmissionPort(owner, this.agents).snapshot?.(active.taskId);
              const group = this.control.digitalTwins().listGroups(owner).find(item => item.id === capture?.groupId);
              if (group && !await this.prepareGroup(owner, group) && this.noticeForTask(owner, active.taskId, group)) {
                this.control.digitalTwins().recordTwinResult(active.taskId, result.status, result.reason ?? null, Date.now());
                await state.consumer.complete(active.conversationId, active.taskId, result.status);
                continue;
              }
            }
            await state.delivery.reconcileTask(active.taskId);
          }
          for (const draft of this.control.digitalTwins().deliveryPending(owner)) {
            if (draft.kind === "resource_notice") continue;
            const group = this.control.digitalTwins().listGroups(owner).find(item => item.id === draft.authority.groupId);
            if (group && !await this.prepareGroup(owner, group)) this.noticeForTask(owner, draft.taskId, group);
          }
          await state.delivery.sweep(owner);
          for (const draft of this.control.digitalTwins().deliveryPending(owner)) if (draft.status === "pending") {
            const group = this.control.digitalTwins().listGroups(owner).find(item => item.id === draft.authority.groupId);
            if (group && (draft.kind === "resource_notice" || await this.prepareGroup(owner, group))) await state.delivery.resumePending(owner, draft.id);
          }
          const config = this.control.digitalTwins().getConfig(owner);
          if (config?.enabled && JSON.stringify(config.identity) === JSON.stringify(state.identity)) await state.consumer.consumeNext();
        } catch { /* retry on the next tick; durable states remain authoritative */ }
      }
    })();
    this.running = work.finally(() => { this.running = null; });
    return this.running;
  }
  async drainOwner(owner: string, plugin: string): Promise<void> {
    if (plugin !== "dws") return;
    await this.owners.get(owner)?.listener.drain(owner, plugin);
  }
  /** Fence before the first await; release belongs to the exact account operation, never to a timer. */
  async beginAccountChange(owner: string, plugin: string, mode: "authorize" | "check" | "revoke"): Promise<() => void> {
    if (plugin !== "dws") return () => {};
    if (this.stopping) throw Error("twin_host_stopped");
    const fence = this.accountFences.get(owner) ?? { count: 0, generation: 0, revoked: false };
    if (mode === "revoke") { fence.generation++; fence.revoked = true; }
    const generation = fence.generation; fence.count++; this.accountFences.set(owner, fence);
    const draining = this.serialize(owner, async () => {
      const state = this.owners.get(owner);
      if (state) {
        await state.listener.stop(); await this.running;
        state.stopRetention(); await state.delivery.drain(); await state.consumer.drain();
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
    this.stopPromise = this.stopInternal();
    return this.stopPromise;
  }
  private async stopInternal(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    for (const controller of this.searches) controller.abort();
    const listeners = await Promise.allSettled([...this.owners.values()].map(state => state.listener.stop()));
    await Promise.allSettled([...this.jobs]);
    await this.running;
    for (const state of this.owners.values()) { state.stopRetention(); await state.delivery.drain(); await state.consumer.drain(); }
    this.owners.clear(); await this.managed.host.shutdown();
    if (listeners.some(result => result.status === "rejected")) throw Error("cleanup_pending");
  }
  /** Call only after the personal service's execution and provider work has joined. */
  close(): void { this.resourceFence.close(); }
}
