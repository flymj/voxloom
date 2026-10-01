import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { boundKnowloomKbs, type AgentDefinition } from "../domain.ts";
import { BoardChannelService, boardSlotSchema, type Board, type BoardAgentBinding } from "../channels/board/adapter.ts";
import type { CredentialStore } from "../secrets/credential-store.ts";
import type { Registry } from "../storage/registry.ts";
import {
  opsTaskIdSchema, opsTaskPageSchema, opsTaskRevisionSchema, opsTaskTimeSchema,
  type OpsTask, type OpsTaskAction, type OpsTaskEvent, type OpsTaskPage, type OpsTaskRequestInput, type OpsTaskScope,
} from "./ops-task-schema.ts";
import { OpsTaskConflictError, OpsTaskScopeError, type OpsTaskStore } from "./ops-task-store.ts";
import {
  taskGrantNarrowSchema, taskGrantTargetSchema,
  type CurrentTaskGrantContext, type TaskGrant, type TaskGrantAuditRecord, type TaskGrantAuthority,
  type TaskGrantIssuer, type TaskGrantScope, type TaskGrantStore,
} from "./task-grant.ts";
import { publicExecutionTarget, type AgentTargetEligibility } from "./target-model.ts";

const uuid = z.string().uuid().transform(value => value.toLowerCase());
const versions = z.array(taskGrantTargetSchema).max(64)
  .refine(items => new Set(items.map(item => item.targetId)).size === items.length, "duplicate target IDs");
const grantMode = z.enum(["read_only", "full_control"]);
/** Deliberately no default authority or lifetime. Duration and absolute expiry are exclusive. */
export const boardTaskGrantChoiceSchema = z.union([
  z.object({ mode: grantMode, durationMs: opsTaskRevisionSchema }).strict(),
  z.object({ mode: grantMode, expiresAt: opsTaskTimeSchema }).strict(),
]);
export const boardTaskSubmitSchema = boardSlotSchema.extend({
  expectedBindingEpoch: opsTaskRevisionSchema, expectedAgentRevision: opsTaskRevisionSchema,
  clientRequestId: opsTaskIdSchema, prompt: z.string().min(1).max(32_768).refine(value => value.trim().length > 0),
  targets: versions, grant: boardTaskGrantChoiceSchema.optional(),
}).strict();
export const boardTaskRetrySchema = boardTaskSubmitSchema.extend({ predecessorTaskId: opsTaskIdSchema }).strict();
export const boardTaskReadSchema = z.object({ boardId: uuid, taskId: opsTaskIdSchema }).strict();
export const boardTaskListSchema = boardSlotSchema.extend({ bindingEpoch: opsTaskRevisionSchema }).merge(opsTaskPageSchema).strict();
export const boardTaskOwnerListSchema = z.object({ boardId: uuid }).merge(opsTaskPageSchema).strict();
export const boardTaskDetailSchema = boardTaskReadSchema.merge(opsTaskPageSchema).strict();
export const boardTaskCancelSchema = boardTaskReadSchema.extend({ expectedRevision: opsTaskRevisionSchema }).strict();
const revisionRef = z.object({ grantId: uuid, expectedRevision: opsTaskRevisionSchema }).strict();
export const boardTaskIssueGrantSchema = boardTaskCancelSchema.extend({
  choice: boardTaskGrantChoiceSchema,
  supersedes: revisionRef.optional(),
  pendingAction: z.object({ actionId: opsTaskIdSchema, expectedRevision: opsTaskRevisionSchema }).strict().optional(),
}).strict();
export const boardTaskNarrowGrantSchema = boardTaskReadSchema.extend({
  grantId: uuid, expectedGrantRevision: opsTaskRevisionSchema, restriction: taskGrantNarrowSchema,
}).strict();
export const boardTaskRevokeGrantSchema = boardTaskCancelSchema.extend({
  grantId: uuid, expectedGrantRevision: opsTaskRevisionSchema, mode: z.enum(["revoke_only", "revoke_and_cancel"]),
}).strict();
export type BoardTaskGrantChoice = z.input<typeof boardTaskGrantChoiceSchema>;
export type BoardTaskSubmitInput = z.input<typeof boardTaskSubmitSchema>;
export type BoardTaskRetryInput = z.input<typeof boardTaskRetrySchema>;
export type BoardTaskReadInput = z.input<typeof boardTaskReadSchema>;
export type BoardTaskListInput = z.input<typeof boardTaskListSchema>;
export type BoardTaskOwnerListInput = z.input<typeof boardTaskOwnerListSchema>;
export type BoardTaskDetailInput = z.input<typeof boardTaskDetailSchema>;
export type BoardTaskCancelInput = z.input<typeof boardTaskCancelSchema>;
export type BoardTaskIssueGrantInput = z.input<typeof boardTaskIssueGrantSchema>;
export type BoardTaskNarrowGrantInput = z.input<typeof boardTaskNarrowGrantSchema>;
export type BoardTaskRevokeGrantInput = z.input<typeof boardTaskRevokeGrantSchema>;
export interface BoardTaskAdmission { task: OpsTask; duplicate: boolean }
export interface BoardTaskGrantChange { task: OpsTask; grant: TaskGrant }
export interface BoardTaskComposerContext {
  board: Board;
  binding: BoardAgentBinding;
  agent: Pick<AgentDefinition, "agentId" | "displayName" | "revision" | "capabilityPacks" | "skills"> & {
    knowledgeBases: OpsTask["snapshot"]["knowledgeBases"];
  };
  targets: AgentTargetEligibility[];
  manualEffectApprovalAvailable: false;
}
export interface BoardTaskDetail {
  task: OpsTask;
  events: OpsTaskPage<OpsTaskEvent>;
  pendingAction: OpsTaskAction | null;
  grants: TaskGrant[];
  grantAudit: TaskGrantAuditRecord[];
  manualEffectApprovalAvailable: false;
  /** Owner action eligibility computed server-side from durable task/grant facts.
   * The client must not infer these; absent flags fail closed to disabled. */
  actions: { cancel: boolean; retry: boolean; issueGrant: boolean; narrowGrant: boolean; revokeGrant: boolean };
}
export interface OpsAdminOptions {
  registry: Registry;
  credentials: CredentialStore;
  /** Trusted server identity, never supplied by an HTTP request body. */
  operatorId: string;
  now: () => number;
}
const PENDING_GRANT_LIFETIME_MS = 30 * 60_000;

/** Synchronous Console domain boundary. Owns neither a task DB nor an execution loop.
 * HTTP authentication and genuine Runtime dispatch/checkpoint/cancellation ports belong to the host. */
export class OpsAdmin {
  readonly boards: BoardChannelService;
  private readonly registry: Registry;
  private readonly tasks: OpsTaskStore;
  private readonly grants: TaskGrantStore;
  private readonly operatorId: string;
  private readonly clock: () => number;
  // A capability scoped to one synchronous trusted service operation, not client evidence.
  private authorization: { taskId: string; action: "issue" | "narrow" | "revoke"; issuer: TaskGrantIssuer } | null = null;

  constructor(options: OpsAdminOptions) {
    this.registry = options.registry;
    this.operatorId = opsTaskIdSchema.max(128).parse(options.operatorId);
    if (typeof options.now !== "function") throw new Error("OpsAdmin clock is required");
    this.clock = () => opsTaskTimeSchema.parse(options.now());
    this.boards = new BoardChannelService({ registry: options.registry, credentials: options.credentials, now: this.clock });
    this.tasks = options.registry.opsTasks(this.clock);
    this.grants = options.registry.taskGrants(this.authority(), this.clock);
  }

  composerContext(input: z.input<typeof boardSlotSchema>): BoardTaskComposerContext {
    const slot = boardSlotSchema.parse(input);
    return this.registry.atomic(() => {
      const { board, binding, agent } = this.activeSlot(slot);
      return { board, binding, agent: { agentId: agent.agentId, displayName: agent.displayName, revision: agent.revision,
        capabilityPacks: [...agent.capabilityPacks], skills: structuredClone(agent.skills),
        knowledgeBases: boundKnowloomKbs(agent).map(kbId => ({ kbId, revision: null })) },
        targets: this.assignedTargets(agent), manualEffectApprovalAvailable: false };
    });
  }

  admit(input: BoardTaskSubmitInput): BoardTaskAdmission {
    return this.admitParsed(boardTaskSubmitSchema.parse(input));
  }

  /** Read-only replay recovery. Does not reactivate bindings, refresh snapshots or renew grants. */
  lookup(input: BoardTaskSubmitInput): OpsTask | null {
    const parsed = boardTaskSubmitSchema.parse(input);
    return this.registry.atomic(() => this.lookupParsed(parsed));
  }

  /** Linked retries are NEW admissions with a complete explicit input, not terminal resets.
   * The store currently requires the same installation epoch as the predecessor. */
  retry(input: BoardTaskRetryInput): BoardTaskAdmission {
    const { predecessorTaskId, ...parsed } = boardTaskRetrySchema.parse(input);
    return this.registry.atomic(() => {
      const predecessor = this.requireTask({ boardId: parsed.boardId, taskId: predecessorTaskId });
      if (!terminal(predecessor)) throw new OpsTaskConflictError("retry requires a terminal predecessor");
      if (predecessor.clientRequestId === parsed.clientRequestId) throw new OpsTaskConflictError("retry requires a new client request ID");
      return this.admitParsed(parsed, predecessor.taskId);
    });
  }

  get(input: BoardTaskReadInput): OpsTask | null {
    const { boardId, taskId } = boardTaskReadSchema.parse(input);
    const task = this.tasks.get(taskId);
    return task !== null && task.scope.provider === "board" && task.scope.boardId === boardId &&
      task.scope.operatorId === this.operatorId && this.boards.getBoard(boardId) !== null ? task : null;
  }

  /** Authenticated operator's board history across slots and epochs; never a model read port. */
  listBoard(input: BoardTaskOwnerListInput): OpsTaskPage<OpsTask> {
    const { boardId, after, limit } = boardTaskOwnerListSchema.parse(input);
    if (this.boards.getBoard(boardId) === null) throw new OpsTaskScopeError("board not found");
    return this.tasks.listBoardForOwner(boardId, this.operatorId, { after, limit });
  }

  /** Exact slot/epoch history, including retained slots. */
  list(input: BoardTaskListInput): OpsTaskPage<OpsTask> {
    const { boardId, agentId, bindingEpoch, after, limit } = boardTaskListSchema.parse(input);
    const binding = this.boards.getBinding({ boardId, agentId });
    if (binding === null) return { items: [], nextCursor: null };
    return this.tasks.listBoard(this.scope(binding, bindingEpoch), { after, limit });
  }

  detail(input: BoardTaskDetailInput): BoardTaskDetail {
    const { boardId, taskId, after, limit } = boardTaskDetailSchema.parse(input);
    return this.registry.atomic(() => {
      const task = this.requireTask({ boardId, taskId });
      const grants = this.grants.listForTask(task.taskId);
      const now = this.clock();
      const terminal = task.status === "completed" || task.status === "failed" ||
        task.status === "cancelled" || task.status === "unknown_outcome";
      const grant = task.grantId === null ? null : grants.find(item => item.grantId === task.grantId) ?? null;
      const grantActive = grant !== null && grant.revokedAt === null && grant.expiresAt > now;
      return { task, events: this.tasks.events(task.taskId, task.scope, { after, limit }),
        pendingAction: task.pendingActionId === null ? null : this.tasks.getAction(task.taskId, task.scope, task.pendingActionId),
        grants, grantAudit: this.grants.auditForTask(task.taskId), manualEffectApprovalAvailable: false,
        actions: {
          cancel: !terminal && task.status !== "cancelling",
          retry: terminal,
          issueGrant: !terminal,
          narrowGrant: !terminal && grantActive === true && grant!.scope.sideEffectCeiling !== "read_only",
          revokeGrant: !terminal && grantActive,
        } };
    });
  }

  issueGrant(input: BoardTaskIssueGrantInput): BoardTaskGrantChange {
    const parsed = boardTaskIssueGrantSchema.parse(input);
    return this.registry.atomic(() => {
      let task = this.requireTask(parsed);
      this.assertRevision(task, parsed.expectedRevision);
      this.currentTask(task);
      if ((task.grantId ?? null) !== (parsed.supersedes?.grantId ?? null)) {
        throw new OpsTaskConflictError("explicit current grant predecessor required");
      }
      if (task.pendingActionId !== (parsed.pendingAction?.actionId ?? null)) {
        throw new OpsTaskConflictError("explicit pending grant action required");
      }
      if (task.pendingActionId !== null) {
        const action = this.tasks.getAction(task.taskId, task.scope, task.pendingActionId)!;
        if (action.kind !== "grant" || action.ownerOperatorId !== this.operatorId) throw new OpsTaskScopeError("not an owner grant action");
        if (action.expiresAt <= this.clock()) throw new OpsTaskConflictError("pending grant action expired");
      }
      const scope = this.choiceScope(task, parsed.choice);
      const expiresAt = this.expiry(parsed.choice);
      const issuer = this.issuer("grant");
      const fields = { taskId: task.taskId, grantee: grantee(task), issuer, scope, expiresAt };
      const grant = this.authorized(task.taskId, "issue", issuer, () => this.grants.issue(parsed.supersedes === undefined
        ? fields
        : { ...fields, supersedes: parsed.supersedes.grantId, expectedSupersededRevision: parsed.supersedes.expectedRevision }));
      if (parsed.pendingAction !== undefined) {
        task = this.tasks.answerPendingAction({ taskId: task.taskId, scope: task.scope, expectedRevision: task.revision,
          actionId: parsed.pendingAction.actionId, expectedActionRevision: parsed.pendingAction.expectedRevision,
          operatorId: this.operatorId, sourceEventId: issuer.sourceEventId, response: { kind: "grant", decision: "approve" } }).task;
      }
      task = this.tasks.attachGrant({ taskId: task.taskId, scope: task.scope, expectedRevision: task.revision, grantId: grant.grantId });
      return { task, grant };
    });
  }

  narrowGrant(input: BoardTaskNarrowGrantInput): TaskGrant {
    const parsed = boardTaskNarrowGrantSchema.parse(input);
    return this.registry.atomic(() => {
      const task = this.requireTask(parsed);
      const grant = this.requireGrant(task, parsed.grantId, parsed.expectedGrantRevision);
      if (task.grantId !== grant.grantId) throw new OpsTaskConflictError("grant is not attached to task");
      if (grant.expiresAt <= this.clock()) throw new OpsTaskConflictError("grant expired; explicit reissue required");
      const issuer = this.issuer("narrow");
      return this.authorized(task.taskId, "narrow", issuer,
        () => this.grants.narrow(grant.grantId, grant.revision, parsed.restriction, issuer));
    });
  }

  revokeGrant(input: BoardTaskRevokeGrantInput): BoardTaskGrantChange {
    const parsed = boardTaskRevokeGrantSchema.parse(input);
    return this.registry.atomic(() => {
      let task = this.requireTask(parsed);
      this.assertRevision(task, parsed.expectedRevision);
      let grant = this.requireGrant(task, parsed.grantId, parsed.expectedGrantRevision);
      // Owner revocation/cancellation remains possible after assignment loss, expiry,
      // an epoch change or a prior revocation. It must not depend on live use authority.
      if (grant.revokedAt === null) {
        const issuer = this.issuer("revoke");
        grant = this.authorized(task.taskId, "revoke", issuer, () => this.grants.revoke(grant.grantId, grant.revision, issuer));
      }
      if (parsed.mode === "revoke_and_cancel") task = this.cancelTask(task);
      return { task, grant };
    });
  }

  cancel(input: BoardTaskCancelInput): OpsTask {
    const parsed = boardTaskCancelSchema.parse(input);
    return this.registry.atomic(() => {
      const task = this.requireTask(parsed);
      this.assertRevision(task, parsed.expectedRevision);
      return this.cancelTask(task);
    });
  }

  approveEffect(input: BoardTaskReadInput): never {
    this.requireTask(boardTaskReadSchema.parse(input));
    throw new Error("Manual effect approval unavailable: genuine Runtime checkpoint port required");
  }

  private admitParsed(input: z.output<typeof boardTaskSubmitSchema>, retryOfTaskId?: string): BoardTaskAdmission {
    return this.registry.atomic(() => {
      const existing = this.lookupParsed(input, retryOfTaskId);
      if (existing !== null) return { task: existing, duplicate: true };
      const { binding, agent } = this.activeSlot(input);
      if (binding.bindingEpoch !== input.expectedBindingEpoch) throw new OpsTaskConflictError("stale board binding epoch");
      if (agent.revision !== input.expectedAgentRevision) throw new OpsTaskConflictError("stale Agent revision");
      const assigned = this.assignedTargets(agent).filter(item => item.binding.enabled);
      for (const target of input.targets) {
        const current = assigned.find(item => item.target.targetId === target.targetId);
        if (current === undefined || !current.target.enabled) throw new OpsTaskScopeError("target is not actively assigned");
        if (current.target.configVersion !== target.configVersion) throw new OpsTaskConflictError("stale target config version");
      }
      if (input.targets.length > 0 && !agent.capabilityPacks.includes("exec")) throw new OpsTaskScopeError("Agent exec capability is required for targets");
      if (input.targets.length === 0 && input.grant !== undefined) throw new OpsTaskScopeError("empty targets cannot request a grant");
      let task = this.tasks.admit({ ...this.request(input, binding, retryOfTaskId), snapshot: { agentRevision: agent.revision,
        skills: structuredClone(agent.skills), knowledgeBases: boundKnowloomKbs(agent).map(kbId => ({ kbId, revision: null })),
        // Admission includes ALL enabled assignments, not just targets explicitly chosen.
        targets: assigned.map(item => ({ targetId: item.target.targetId, configVersion: item.target.configVersion })) } }).task;
      if (input.targets.length > 0) {
        if (input.grant === undefined) {
          task = this.tasks.createPendingAction({ taskId: task.taskId, scope: task.scope, expectedRevision: task.revision,
            actionId: randomUUID(), kind: "grant", ownerOperatorId: this.operatorId,
            prompt: "Choose an explicit, finite task grant before target access. No target operations are authorized yet.",
            expiresAt: opsTaskTimeSchema.parse(this.clock() + PENDING_GRANT_LIFETIME_MS), sourceEventId: this.issuer("pending").sourceEventId }).task;
        } else {
          const scope = this.choiceScope(task, input.grant);
          const expiresAt = this.expiry(input.grant);
          // Durable intent fingerprint in a trusted, generated audit identity. This preserves
          // duration-vs-expiry and mode on replay even after later narrowing/reissue/revocation.
          const issuer = this.issuer("admit", choiceDigest(input.grant));
          const grant = this.authorized(task.taskId, "issue", issuer, () => this.grants.issue({ taskId: task.taskId,
            grantee: grantee(task), issuer, scope, expiresAt }));
          task = this.tasks.attachGrant({ taskId: task.taskId, scope: task.scope, expectedRevision: task.revision, grantId: grant.grantId });
        }
      }
      return { task, duplicate: false };
    });
  }

  private lookupParsed(input: z.output<typeof boardTaskSubmitSchema>, retryOfTaskId?: string): OpsTask | null {
    // Only retained identity is needed here. Do not resolve Agent/target eligibility
    // before checking the accepted request: these resources may have changed or vanished.
    const binding = this.boards.getBinding({ boardId: input.boardId, agentId: input.agentId });
    if (binding === null) return null;
    const task = this.tasks.lookupRequest(this.request(input, binding, retryOfTaskId));
    if (task === null) return null;
    if (task.snapshot.agentRevision !== input.expectedAgentRevision || input.targets.some(target =>
      !task.snapshot.targets.some(admitted => admitted.targetId === target.targetId && admitted.configVersion === target.configVersion))) {
      throw new OpsTaskConflictError("client request version conflict");
    }
    const initial = this.grants.historyForTask(task.taskId).find(grant => grant.issuer.sourceEventId.startsWith("console-admit:"));
    if (initial === undefined ? input.grant !== undefined : input.grant === undefined || !initial.issuer.sourceEventId.endsWith(`:${choiceDigest(input.grant)}`)) {
      throw new OpsTaskConflictError("client request grant choice conflict");
    }
    return task;
  }

  private request(input: z.output<typeof boardTaskSubmitSchema>, binding: BoardAgentBinding, retryOfTaskId?: string): OpsTaskRequestInput {
    return { scope: this.scope(binding, input.expectedBindingEpoch), clientRequestId: input.clientRequestId, prompt: input.prompt,
      explicitTargetIds: input.targets.map(target => target.targetId).sort(), ...(retryOfTaskId === undefined ? {} : { retryOfTaskId }) };
  }

  private scope(binding: BoardAgentBinding, bindingEpoch = binding.bindingEpoch): OpsTaskScope {
    return { provider: "board", boardId: binding.boardId, installationId: binding.installationId,
      bindingEpoch, agentId: binding.agentId, operatorId: this.operatorId };
  }

  private activeSlot(input: { boardId: string; agentId: string }): { board: Board; binding: BoardAgentBinding; agent: AgentDefinition } {
    const board = this.boards.getBoard(input.boardId);
    const binding = this.boards.getBinding({ boardId: input.boardId, agentId: input.agentId });
    if (board === null || !board.enabled || binding === null || !binding.enabled || binding.state !== "active") {
      throw new OpsTaskScopeError("active board binding required");
    }
    const installation = this.registry.getInstallation(binding.installationId)!;
    // Board admission is current-Agent versioned. Do not silently admit a pinned older Agent.
    if (installation.agentRevisionPolicy !== "follow_latest") throw new OpsTaskScopeError("board requires current Agent revision policy");
    const agent = this.registry.getAgent(binding.agentId);
    if (agent === null || !agent.enabled || agent.kind !== "local") throw new OpsTaskScopeError("active local Agent required; QCA is unsupported");
    return { board, binding, agent };
  }

  private currentTask(task: OpsTask): { agent: AgentDefinition; assigned: AgentTargetEligibility[] } {
    if (terminal(task) || task.cancellationRequestedAt !== null || task.status === "cancelling") throw new OpsTaskConflictError("task is terminal or cancelling");
    const { binding, agent } = this.activeSlot(task.scope);
    if (binding.installationId !== task.scope.installationId || binding.bindingEpoch !== task.scope.bindingEpoch) {
      throw new OpsTaskConflictError("task binding epoch is no longer current");
    }
    if (agent.revision !== task.snapshot.agentRevision) throw new OpsTaskConflictError("task Agent revision is no longer current");
    return { agent, assigned: this.assignedTargets(agent) };
  }

  /** Configuration eligibility with the trusted service clock, never secret resolution. */
  private assignedTargets(agent: AgentDefinition): AgentTargetEligibility[] {
    const targets = this.registry.executionTargets();
    const now = this.clock();
    return targets.listBindings({ agentId: agent.agentId }).flatMap(binding => {
      const config = targets.getTarget(binding.targetId);
      if (config === null) return [];
      const target = publicExecutionTarget(config, now);
      const reason: AgentTargetEligibility["reason"] = !agent.enabled ? "agent_disabled" : !binding.enabled ? "binding_disabled" :
        !target.enabled ? "target_disabled" : target.attestationStatus === "fresh" || target.attestationStatus === "n/a" ? "eligible" : `attestation_${target.attestationStatus}`;
      return [{ binding, target, eligible: reason === "eligible", reason }];
    }).sort((a, b) => a.target.targetId.localeCompare(b.target.targetId));
  }

  private choiceScope(task: OpsTask, choice: BoardTaskGrantChoice): TaskGrantScope {
    if (task.explicitTargetIds.length === 0) throw new OpsTaskScopeError("empty targets cannot request a grant");
    const { assigned } = this.currentTask(task);
    const selected = task.explicitTargetIds.map(targetId => {
      const snapshot = task.snapshot.targets.find(item => item.targetId === targetId);
      const current = assigned.find(item => item.target.targetId === targetId);
      if (snapshot === undefined || current === undefined || current.target.configVersion !== snapshot.configVersion) {
        throw new OpsTaskConflictError("selected target version is no longer assigned at admission snapshot");
      }
      if (!current.eligible) throw new OpsTaskScopeError(`target is not eligible: ${current.reason}`);
      return current.target;
    });
    if (choice.mode === "read_only") {
      // The approved design gives read/collect to attested restricted_ro targets.
      // Neither those runtime tools nor the attestation probe ship in this
      // release, so a read-only grant would promise operations nothing can
      // perform. Refuse it rather than issue an unkeepable promise.
      throw new OpsTaskScopeError("read-only grants are unavailable: this runtime exposes no read or collect operation");
    }
    const pathScopes = commonPaths(selected.map(target => target.pathScopes));
    if (selected.some(target => target.enforcement !== "supervised")) throw new OpsTaskScopeError("restricted_ro targets cannot receive exec");
    // Only operations this release can actually perform are enumerated: exec plus
    // the host-side human actions. read/collect return with the runtime tools.
    return { targetIds: selected.map(target => ({ targetId: target.targetId, configVersion: target.configVersion })),
      operationKinds: ["exec", "handle_read", "handle_cancel"], sideEffectCeiling: "mutating", pathScopes };
  }

  private authority(): TaskGrantAuthority {
    return {
      verifyManualApproval: () => false,
      readCurrentTask: taskId => {
        const task = this.tasks.get(taskId);
        if (task === null || task.scope.operatorId !== this.operatorId || task.scope.provider !== "board") return false;
        try {
          const { agent, assigned } = this.currentTask(task);
          if (!agent.capabilityPacks.includes("exec")) return false;
          return { task: { taskId: task.taskId, ...grantee(task) }, assignedTargets: eligibleVersions(assigned),
            admissionTargetVersions: structuredClone(task.snapshot.targets) } satisfies CurrentTaskGrantContext;
        } catch { return false; }
      },
      verifyIssue: input => {
        const authorization = this.authorization;
        if (authorization === null || authorization.action !== input.action || authorization.taskId !== input.taskId ||
          authorization.issuer.sourceEventId !== input.issuer.sourceEventId) return false;
        const task = this.tasks.get(input.taskId);
        if (task === null || task.scope.operatorId !== this.operatorId || task.scope.provider !== "board" || this.boards.getBoard(task.scope.boardId) === null) return false;
        let assignedTargets: TaskGrantScope["targetIds"] = [];
        if (input.action !== "revoke") {
          const { agent, assigned } = this.currentTask(task);
          if (!agent.capabilityPacks.includes("exec")) throw new OpsTaskScopeError("Agent exec capability required");
          if (input.expiresAt <= this.clock()) throw new OpsTaskConflictError("grant expired");
          this.assertScope(task, input.scope, assigned);
          assignedTargets = eligibleVersions(assigned);
        }
        // Identity from the durable task, assignments from current configuration,
        // and evidence from the service-created operation, NOT a reflection of input.
        return { task: { taskId: task.taskId, ...grantee(task) }, assignedTargets, issuer: { ...authorization.issuer } };
      },
    };
  }

  private assertScope(task: OpsTask, scope: TaskGrantScope, assigned: AgentTargetEligibility[]): void {
    if (scope.targetIds.length === 0 && (scope.operationKinds.length > 0 || scope.pathScopes.length > 0)) throw new OpsTaskScopeError("empty target set confers no authority");
    for (const ref of scope.targetIds) {
      const target = assigned.find(item => item.target.targetId === ref.targetId);
      if (!task.explicitTargetIds.includes(ref.targetId) || !task.snapshot.targets.some(item => item.targetId === ref.targetId && item.configVersion === ref.configVersion) ||
        target === undefined || !target.eligible || target.target.configVersion !== ref.configVersion) throw new OpsTaskScopeError("target not explicitly selected, eligible and admitted at this version");
      if (scope.operationKinds.includes("exec") && target.target.enforcement !== "supervised") throw new OpsTaskScopeError("restricted_ro cannot receive exec");
      if (scope.pathScopes.some(path => !target.target.pathScopes.some(root => containsPath(root, path)))) throw new OpsTaskScopeError("path scope exceeds target configuration");
    }
    if ((scope.operationKinds.includes("read") || scope.operationKinds.includes("collect")) && scope.pathScopes.length === 0) throw new OpsTaskScopeError("read/collect require explicit path scopes");
  }

  private expiry(choice: BoardTaskGrantChoice): number {
    const now = this.clock();
    const expiry = opsTaskTimeSchema.parse("durationMs" in choice ? now + choice.durationMs : choice.expiresAt);
    if (expiry <= now) throw new OpsTaskConflictError("grant expiry must be finite and in the future");
    return expiry;
  }

  private issuer(action: string, digest?: string): TaskGrantIssuer {
    return { operatorId: this.operatorId, surface: "console", sourceEventId: `console-${action}:${randomUUID()}${digest === undefined ? "" : `:${digest}`}` };
  }

  private authorized<T>(taskId: string, action: "issue" | "narrow" | "revoke", issuer: TaskGrantIssuer, operation: () => T): T {
    if (this.authorization !== null) throw new Error("nested grant authorization is not allowed");
    this.authorization = { taskId, action, issuer };
    try { return operation(); } finally { this.authorization = null; }
  }

  private requireTask(input: BoardTaskReadInput): OpsTask {
    // Project only the read DTO; public methods have already strictly parsed extras.
    const task = this.get({ boardId: input.boardId, taskId: input.taskId });
    if (task === null) throw new OpsTaskScopeError("task not found in board/operator scope");
    return task;
  }

  private requireGrant(task: OpsTask, grantId: string, expectedRevision: number): TaskGrant {
    const grant = this.grants.getLatest(grantId);
    if (grant === null || grant.taskId !== task.taskId || grant.grantee.operatorId !== task.scope.operatorId ||
      grant.grantee.agentId !== task.scope.agentId || grant.grantee.installationId !== task.scope.installationId ||
      grant.grantee.bindingEpoch !== task.scope.bindingEpoch) {
      throw new OpsTaskScopeError("grant not found in task scope");
    }
    if (grant.revision !== expectedRevision) throw new OpsTaskConflictError("grant revision conflict");
    return grant;
  }

  private assertRevision(task: OpsTask, expectedRevision: number): void {
    if (task.revision !== expectedRevision) throw new OpsTaskConflictError("task revision conflict");
  }

  private cancelTask(task: OpsTask): OpsTask {
    if (terminal(task)) return task;
    const control = { taskId: task.taskId, scope: task.scope, expectedRevision: task.revision };
    return task.dispatch === null && task.runId === null
      ? this.tasks.cancelUndispatched({ ...control, sourceEventId: this.issuer("cancel").sourceEventId })
      : this.tasks.requestCancellation(control);
  }
}

function grantee(task: OpsTask): TaskGrant["grantee"] {
  return { installationId: task.scope.installationId, operatorId: task.scope.operatorId, agentId: task.scope.agentId, bindingEpoch: task.scope.bindingEpoch };
}
function terminal(task: OpsTask): boolean { return ["completed", "failed", "cancelled", "unknown_outcome"].includes(task.status); }
function choiceDigest(choice: BoardTaskGrantChoice): string {
  return createHash("sha256").update(JSON.stringify("durationMs" in choice ? { mode: choice.mode, durationMs: choice.durationMs } : { mode: choice.mode, expiresAt: choice.expiresAt })).digest("hex");
}
function eligibleVersions(assigned: AgentTargetEligibility[]): TaskGrantScope["targetIds"] {
  return assigned.filter(item => item.eligible).map(item => ({ targetId: item.target.targetId, configVersion: item.target.configVersion }));
}
function containsPath(root: string, path: string): boolean { return root === "/" || root === path || path.startsWith(`${root}/`); }
/** A grant has one shared path set: intersect roots rather than unioning authority across hosts. */
function commonPaths(sets: string[][]): string[] {
  return sets.reduce((common, roots) => [...new Set(common.flatMap(a => roots.flatMap(b =>
    containsPath(a, b) ? [b] : containsPath(b, a) ? [a] : [])))].sort(), sets[0] ?? []);
}
