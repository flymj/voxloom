import type { inProcess } from "@aerie/agent-core";
import { featureEnabled } from "../config/features.ts";
import { boardConversationId } from "../channels/board/adapter.ts";
import type { Registry } from "../storage/registry.ts";
import { opsTaskIdSchema, opsTaskTimeSchema, type OpsTask } from "./ops-task-schema.ts";
import { publicExecutionTarget } from "./target-model.ts";
import type { TaskGrant } from "./task-grant.ts";

type Binding = inProcess.RemoteExecutionBinding;
type Facts = NonNullable<Awaited<ReturnType<inProcess.RemoteExecutionHostServices["resolveAuthority"]>>>;
export interface OpsExecutionAuthorityOptions {
  registry: Registry;
  /** Host identity in this isolated account registry; never request-body authority. */
  operatorId: string;
  now?: () => number;
}
const terminal = (task: OpsTask) => ["completed", "failed", "cancelled", "unknown_outcome"].includes(task.status);
function unavailable(): never { throw new Error("ops_execution_unavailable"); }

/** Read-only bridge from independently stored account facts to Runtime preflight.
 * It never issues grants, reads credentials, executes tools or writes run state.
 * A binding is a retained identity/snapshot, NOT cached permission to execute. */
export class OpsExecutionAuthority implements inProcess.RemoteExecutionHostServices {
  private readonly registry: Registry;
  private readonly operatorId: string;
  private readonly clock: () => number;
  constructor(options: OpsExecutionAuthorityOptions) {
    this.registry = options.registry;
    this.operatorId = opsTaskIdSchema.max(128).parse(options.operatorId);
    this.clock = () => opsTaskTimeSchema.parse((options.now ?? Date.now)());
  }

  bindingForTask(taskId: string): Binding {
    return this.registry.atomic(() => {
      const task = this.ownedTask(taskId);
      if (!task || terminal(task) || task.cancellationRequestedAt !== null || task.pendingActionId !== null || !task.grantId) unavailable();
      const grant = this.grants().getLatest(task.grantId);
      if (!grant || !this.matchesGrant(task, grant) || grant.revokedAt !== null || grant.issuedAt > this.clock() || grant.expiresAt <= this.clock()) unavailable();
      const installation = this.registry.getInstallation(task.scope.installationId);
      const agent = this.registry.getAgent(task.scope.agentId);
      if (!installation || installation.state !== "active" || !installation.enabled || installation.agentId !== task.scope.agentId ||
        installation.bindingEpoch !== task.scope.bindingEpoch || !agent?.enabled || agent.kind !== "local" || !featureEnabled("ops")) unavailable();
      return this.binding(task, grant);
    });
  }

  resolveAuthority(binding: Binding, targetId: string): Facts | null {
    try {
      return this.registry.atomic(() => {
        const task = this.ownedTask(binding.task_id);
        if (!task || task.grantId !== binding.grant_id) return null;
        const grants = this.grants();
        const grant = grants.getLatest(binding.grant_id);
        if (!grant || !this.matchesGrant(task, grant) || !this.matchesBinding(binding, this.binding(task, grant))) return null;
        const agent = this.registry.getAgent(task.scope.agentId);
        const installation = this.registry.getInstallation(task.scope.installationId);
        const targets = this.registry.executionTargets();
        const config = targets.getTarget(targetId, { includeRetired: true });
        const assignment = targets.bindingFor(task.scope.agentId, targetId);
        if (!agent || !installation || !config || !assignment) return null;
        const now = this.clock();
        const target = publicExecutionTarget(config, now);
        const supersededBy = grants.listForTask(task.taskId).find(item => item.supersedes === grant.grantId)?.grantId ?? null;
        return {
          task: { taskId: task.taskId, agentId: task.scope.agentId, installationId: task.scope.installationId,
            operatorId: task.scope.operatorId, bindingEpoch: task.scope.bindingEpoch,
            active: !terminal(task) && task.cancellationRequestedAt === null && task.pendingActionId === null &&
              task.dispatch?.state === "bound" && task.runId !== null && task.sessionId !== null &&
              (task.status === "queued" || task.status === "running") },
          // The external Aerie protocol still carries the pack list; VoxLoom has no packs (R11), so it reports the fixed exec grant.
          agent: { agentId: agent.agentId, enabled: agent.enabled, capabilityPacks: ["assistant", "exec"] },
          installation: { installationId: installation.installationId, agentId: installation.agentId,
            bindingEpoch: installation.bindingEpoch, enabled: installation.enabled,
            active: installation.state === "active", executionAllowed: agent.kind === "local" && installation.provider === "board" },
          grant: { grantId: grant.grantId, revision: grant.revision, taskId: grant.taskId, grantee: { ...grant.grantee },
            scope: structuredClone(grant.scope), issuedAt: grant.issuedAt, expiresAt: grant.expiresAt, revokedAt: grant.revokedAt, supersededBy },
          target: { targetId: target.targetId, configVersion: target.configVersion, enabled: target.enabled,
            retiredAt: target.retiredAt, enforcement: target.enforcement, pathScopes: [...target.pathScopes], attestationStatus: target.attestationStatus },
          assignment: { agentId: assignment.agentId, targetId: assignment.targetId, revision: assignment.revision,
            enabled: assignment.enabled, unboundAt: assignment.unboundAt },
          // These are verified immutable records, not caller-provided consent.
          // Runtime still selects the exact canonical callDigest and checks waivers.
          exceptions: grants.approvalHistory(grant.grantId).filter(item => item.grantRevision === grant.revision &&
            item.issuedAt <= now && item.expiresAt > now && item.operatorId === task.scope.operatorId),
        };
      });
    } catch {
      // Missing, malformed, or unavailable independent records confer no authority.
      return null;
    }
  }

  private matchesBinding(actual: Binding, expected: Binding): boolean {
    for (const key of ["schema_version", "subject_id", "subject_revision", "installation_id", "binding_epoch",
      "operator_id", "task_id", "grant_id", "source_provider"] as const) {
      if (actual[key] !== expected[key]) return false;
    }
    if (!Number.isSafeInteger(actual.grant_revision) || actual.grant_revision < 1 || actual.grant_revision > expected.grant_revision ||
      !Array.isArray(actual.target_versions) || actual.target_versions.length !== expected.target_versions.length ||
      new Set(actual.target_versions.map(item => item.targetId)).size !== actual.target_versions.length) return false;
    return actual.target_versions.every(item => expected.target_versions.some(ref => ref.targetId === item.targetId && ref.configVersion === item.configVersion));
  }

  private grants() {
    // No write authority is exposed by this adapter. Runtime independently checks
    // the immutable approval history against the exact call and current facts.
    return this.registry.taskGrants({ verifyIssue: () => false, verifyManualApproval: () => false, readCurrentTask: () => false }, this.clock);
  }
  private ownedTask(taskId: string): OpsTask | null {
    const task = this.registry.opsTasks(this.clock).get(taskId);
    if (!task || task.scope.provider !== "board" || task.scope.operatorId !== this.operatorId) return null;
    const board = this.registry.getConnection(task.scope.boardId);
    const installation = this.registry.getInstallation(task.scope.installationId);
    if (board?.provider !== "board" || !board.enabled || !installation || installation.provider !== "board" ||
      installation.connectionId !== board.connectionId || installation.conversationId !== boardConversationId(task.scope.boardId, task.scope.agentId)) return null;
    return task;
  }
  private binding(task: OpsTask, grant: TaskGrant): Binding {
    return { schema_version: "flyclaw.runtime.remote-execution-binding.v1", subject_id: task.scope.agentId,
      subject_revision: task.snapshot.agentRevision, installation_id: task.scope.installationId,
      binding_epoch: task.scope.bindingEpoch, operator_id: task.scope.operatorId, task_id: task.taskId,
      grant_id: grant.grantId, grant_revision: grant.revision, source_provider: task.scope.provider,
      target_versions: structuredClone(task.snapshot.targets) };
  }
  private matchesGrant(task: OpsTask, grant: TaskGrant): boolean {
    return grant.taskId === task.taskId && grant.grantee.agentId === task.scope.agentId &&
      grant.grantee.installationId === task.scope.installationId && grant.grantee.operatorId === task.scope.operatorId &&
      grant.grantee.bindingEpoch === task.scope.bindingEpoch;
  }
}
