import type {
  AgentDefinition,
  CodingWorkspaceDefinition,
  ConversationInstallation,
} from "../domain.ts";
import { featureEnabled } from "../config/features.ts";
import type { VoxLoomPaths } from "../config/paths.ts";
import { resolveAgentRuntimeModel } from "../accounts/personal-tools/agent-run.ts";
import { LOCAL_EXECUTION_DISABLED_NOTICE } from "../config/local-execution.ts";
import { RuntimeHostError } from "../runtime/runtime-host.ts";
import type {
  CodingTaskScheduleRecord,
  InboxRecord,
  Registry,
} from "../storage/registry.ts";
import type { CodingTaskDelegate, CodingTaskRecord } from "../coding/task-model.ts";
import type { CodingTaskService } from "../coding/task-service.ts";
import type { WorkspaceStore } from "../workspaces/workspace-store.ts";
import {
  buildRemoteDelegateRoster,
  pinRemoteDelegate,
  type QcaDelegateProbe,
} from "../qca/delegate-roster.ts";
import { IntakeDecisionCommandService } from "../intake/intake-events.ts";
import { DurableIntakeService } from "../intake/intake-service.ts";
import type { UnifiedIntakePort, RuntimeImageAttachment } from "../intake/intake-model.ts";
import {
  renderCodingTaskAcknowledgement,
  renderCodingTaskDeferredAcknowledgement,
  renderCodingTaskForegroundPreamble,
  renderCodingTaskRecoveryAcknowledgement,
} from "./task-admission-service.ts";
import { PublicPathPolicy } from "../presentation/public-path-policy.ts";
import { machinePathRoots } from "../config/paths.ts";

const CODING_WORKSPACE_UNAVAILABLE =
  "我判断这是一个编程任务，但当前会话还没有绑定可用的代码工作区。请管理员完成绑定后再试。";
const ABSOLUTE_READ_ONLY_MARKERS =
  /(?:只读|不(?:要|需|需要|能|得)?(?:做|进行)?(?:任何|全部|所有)(?:修改|改动|变更|写入)|禁止(?:任何)?(?:修改|改动|变更|写入)|\bread[ -]?only\b|\b(?:do not|don't|without) (?:make|making|perform|performing)?\s*(?:any|all) (?:changes?|writes?|modifications?)\b|\bno (?:changes?|writes?|modifications?) (?:at all\b|to (?:the )?(?:code|source|repository|repo|project|workspace|files?)\b))/iu;
const ENGLISH_WRITE_ACTION =
  "fix|implement|add|remove|delete|refactor|commit|push|deploy|publish|change|update";
const CHINESE_WRITE_ACTION =
  "修改|改掉|改成|改一下|改代码|改实现|改文件|改配置|改逻辑|改模块|改功能|改项目|改仓库|改README|改测试|修复|修一下|新增|添加|增加|加上|加个|加一下|删除|移除|删掉|重构|更新|提交|推送|部署|发布|实现";

function hasEnglishWriteAuthorization(clause: string): boolean {
  const normalized = clause.trim().toLowerCase();
  if (normalized.length === 0) return false;
  if (/^(?:why|how|what|where|when|who|which)\b/u.test(normalized)) {
    return false;
  }

  const patterns = [
    new RegExp(`^(?:please\\s+)?(${ENGLISH_WRITE_ACTION})\\b`, "iu"),
    new RegExp(
      `^(?:can|could|would|will)\\s+you\\s+(?:please\\s+)?(${ENGLISH_WRITE_ACTION})\\b`,
      "iu",
    ),
    new RegExp(
      `^(?:i\\s+(?:want|need)\\s+you\\s+to|(?:please\\s+)?help\\s+me(?:\\s+to)?|go\\s+ahead\\s+and)\\s+(${ENGLISH_WRITE_ACTION})\\b`,
      "iu",
    ),
  ];
  const match = patterns.map((pattern) => pattern.exec(normalized)).find(Boolean);
  if (match === undefined || match === null) return false;
  if (
    normalized.endsWith("?") &&
    !/^(?:please\b|(?:can|could|would|will)\s+you\b|i\s+(?:want|need)\s+you\s+to\b|(?:please\s+)?help\s+me\b|go\s+ahead\s+and\b)/u.test(
      normalized,
    )
  ) {
    return false;
  }

  const action = match[1]?.toLowerCase() ?? "";
  const tail = normalized.slice(match.index + match[0].length).trim();
  if (
    /^(?:failed|failure|status|history|process|workflow|documentation|docs|guide|instructions?|works?|working|means?|meaning|is|was)\b/u.test(
      tail,
    )
  ) {
    return false;
  }
  if ((action === "update" || action === "change") && /^(?:me|us)\b/u.test(tail)) {
    return false;
  }
  return true;
}

function hasChineseWriteAuthorization(clause: string): boolean {
  let normalized = clause.trim();
  if (normalized.length === 0) return false;
  if (
    /^(?:为什么|为何|怎么|如何|什么|哪里|哪(?:个|些|里)?|是否|能否|可否|可不可以|解释|说明|介绍|分析|查看|看看|看一下|我想(?:知道|理解|了解)|帮我(?:看|分析|理解|了解))/u.test(
      normalized,
    )
  ) {
    return false;
  }

  const requestPrefix = /^(?:请你帮我|请帮我|麻烦(?:你)?|帮我|请(?:你)?|直接|现在|开始|继续|只)\s*/u
    .exec(normalized);
  const stronglyDirected = requestPrefix !== null &&
    /^(?:请你帮我|请帮我|麻烦|帮我|请|直接)/u.test(requestPrefix[0]);
  if (requestPrefix !== null) {
    normalized = normalized.slice(requestPrefix[0].length);
  }
  const action = `(?:${CHINESE_WRITE_ACTION})`;
  const startsWithAction = new RegExp(`^${action}`, "u").exec(normalized);
  if (startsWithAction !== null) {
    const tail = normalized.slice(startsWithAction[0].length).trim();
    if (
      /(?:为什么|为何|怎么|如何|是什么|有哪些|有啥|什么|哪些|哪(?:个|些|里)|多少|是否|能否)/u.test(
        tail,
      ) ||
      /^(?:失败|状态|记录|历史|流程|方式|原理|说明)/u.test(
        tail,
      ) ||
      (!stronglyDirected && /(?:吗|呢|[？?])\s*$/u.test(tail))
    ) {
      return false;
    }
    return true;
  }

  if (
    new RegExp(
      `^(?:(?:按[^，。；;！？!?]{1,48})?把|将|给)[^，。；;！？!?]{1,64}${action}`,
      "u",
    ).test(normalized)
  ) {
    return true;
  }
  return new RegExp(
    `^[^，。；;！？!?]{1,48}(?:帮我|替我)(?:把[^，。；;！？!?]{0,48})?${action}`,
    "u",
  ).test(normalized);
}

function hasExplicitWriteAuthorization(message: string): boolean {
  if (ABSOLUTE_READ_ONLY_MARKERS.test(message)) return false;
  return message
    .split(/[,，。；;！!\n]+/u)
    .some((clause) =>
      hasEnglishWriteAuthorization(clause) ||
      hasChineseWriteAuthorization(clause)
    );
}
/**
 * Non-assistant routes carry the source epoch of their reply text (L6/L8):
 * the intake input epoch, or the existing task's frozen epoch on replay.
 */
export type IntakeRoute =
  | { kind: "assistant" }
  | ({
      kind: "coding";
      task: CodingTaskRecord;
      schedule: CodingTaskScheduleRecord;
      ownership:
        | "background_queued"
        | "foreground_owned"
        | "foreground_deferred"
        | "foreign_owned"
        | "terminal";
      message: string;
    } & { sourceForgetEpoch: number | null })
  | { kind: "clarification"; message: string; sourceForgetEpoch: number | null }
  | { kind: "refusal"; message: string; sourceForgetEpoch: number | null };

const STALE_REFERENCE_NOTE = "引用的旧结果因为之后发生过遗忘，已不可用。";

/** One repository the pipeline seam offers a conversation. */
export interface CodingRepositoryChoice {
  workspace: CodingWorkspaceDefinition;
  accessMode: "read_only" | "controlled_write";
  isDefault: boolean;
}

export type CodingRepositorySource = (installation: ConversationInstallation) => readonly CodingRepositoryChoice[];

export class IntakeRouter {
  private readonly delegateProbe: QcaDelegateProbe | undefined;

  constructor(
    private readonly registry: Registry,
    private readonly runtime: UnifiedIntakePort,
    private readonly codingTasks: CodingTaskService,
    private readonly worker: { workerId: string; leaseMs: number },
    private readonly briefBudget: {
      timeoutMs?: number;
      settlementMarginMs?: number;
      maxInboxAttempts?: number;
    } = {},
    delegateProbe?: QcaDelegateProbe,
    private readonly options: {
      localExecutionDisabled?: boolean;
      /** The dispatcher runs unbound coding conversations against the Agent's own working directories. */
      agentWorkspaces?: boolean;
      /** R11: a pipeline-level setting, no longer an Agent field; production never sets it (background). */
      executionMode?: "background" | "foreground";
      /**
       * R12: repositories are not installation configuration and the product supplies none. This seam exists only for a
       * `coding-pipeline` deployment (or a test) that brings its own repository source; unset means "no bound repositories",
       * so a repository task cannot be admitted from intake and the conversation run is the path.
       */
      repositories?: CodingRepositorySource;
      paths?: VoxLoomPaths;
    } = {},
  ) {
    this.delegateProbe = delegateProbe;
  }

  async route(input: {
    installation: ConversationInstallation;
    inbox: InboxRecord;
    agent: AgentDefinition;
    workspace: WorkspaceStore;
    now: number;
    attachments?: ReadonlyArray<RuntimeImageAttachment>;
    conversationContext?: ReadonlyArray<{
      direction: "inbound" | "assistant";
      actorDisplayName: string;
      text: string;
    }>;
    /**
     * L8 step 1: the forget epoch the conversation context was assembled
     * under. Required: the router never reads the current epoch itself.
     */
    sourceForgetEpoch: number | null;
  }): Promise<IntakeRoute> {
    const { installation, inbox, agent, now, workspace } = input;
    const inputEpoch = input.sourceForgetEpoch;
    const commands = new IntakeDecisionCommandService(workspace, { now: () => now });
    // R11: with the coding-pipeline feature off no request ever becomes a coding route.
    const coding = featureEnabled("coding-pipeline");
    const existingAdmission = coding
      ? this.codingTasks.existingForInbox(installation, inbox.inboxId)
      : null;
    if (existingAdmission !== null) {
      const { task: existing, sourceForgetEpoch, incompleteScopedAdmission } = existingAdmission;
      if (
        inbox.attemptCount > 1 &&
        commands.resolveRecorded(inbox.inboxId) !== null
      ) {
        commands.recordReplay({
          inboxId: inbox.inboxId,
          correlationId: inbox.inboxId,
          agentId: agent.agentId,
          inboxAttemptNumber: inbox.attemptCount,
        });
      }
      if (incompleteScopedAdmission) {
        return {
          kind: "refusal",
          message: "这次编程任务的仓库权限未完整保存，任务未继续。请确认仓库范围后重新提交。",
          sourceForgetEpoch,
        };
      }
      const schedule = this.registry.getCodingTaskSchedule(existing.taskId);
      if (schedule === null) {
        throw new Error("existing coding task has no schedule");
      }
      const terminal =
        existing.status === "completed" ||
        existing.status === "failed" ||
        existing.status === "cancelled";
      const liveLease =
        schedule.leaseOwner !== null &&
        schedule.leaseUntil !== null &&
        schedule.leaseUntil >= now;
      const ownership = terminal
        ? "terminal"
        : liveLease && schedule.leaseOwner === this.worker.workerId
        ? "foreground_owned"
        : liveLease
        ? "foreign_owned"
        : existing.executionMode === "background"
        ? "background_queued"
        : "foreground_deferred";
      return {
        kind: "coding",
        task: existing,
        schedule,
        ownership,
        sourceForgetEpoch,
        message: ownership === "foreground_owned"
          ? renderCodingTaskForegroundPreamble(existing.taskBrief)
          : ownership === "foreground_deferred"
          ? renderCodingTaskRecoveryAcknowledgement(
              existing.taskBrief,
              existing.conversationKind,
            )
          : renderCodingTaskAcknowledgement(
              existing.taskBrief,
              existing.conversationKind,
              existing.delegate,
            ),
      };
    }
    if (!coding) {
      return { kind: "assistant" };
    }

    const repositories = (this.options.repositories?.(installation) ?? []).flatMap(binding =>
      binding.workspace.enabled ? [{ ...binding, codingWorkspaceId: binding.workspace.codingWorkspaceId }] : []);
    let codingWorkspace: CodingWorkspaceDefinition | null = repositories.find(item => item.isDefault)?.workspace ?? null;
    const agentWorkspaceAvailable = this.options.agentWorkspaces === true && agent.kind === "local" &&
      codingWorkspace === null && repositories.length === 0;
    const pathPolicy = new PublicPathPolicy({
      roots: repositories.map(item => ({ path: item.workspace.rootPath, displayName: item.workspace.displayName })),
      systemRoots: machinePathRoots(this.registry),
      knownSecrets: [agent.modelId],
      discloseCodePaths: agent.discloseCodePaths,
      allowedPathLiterals: [],
    });
    const conversationContext = (input.conversationContext ?? []).slice(-8).map((message) => ({
      direction: message.direction,
      actorDisplayName: Array.from(pathPolicy.sanitize(message.actorDisplayName)).slice(0, 120).join(""),
      text: Array.from(pathPolicy.sanitize(message.text)).slice(0, 1_000).join(""),
    }));
    const remoteDelegates = buildRemoteDelegateRoster(this.registry, pathPolicy);
    const record = await new DurableIntakeService(this.runtime, commands, {
      pathPolicy,
      ...(this.briefBudget.timeoutMs === undefined
        ? {}
        : { timeoutMs: this.briefBudget.timeoutMs }),
      ...(this.briefBudget.settlementMarginMs === undefined
        ? {}
        : { settlementMarginMs: this.briefBudget.settlementMarginMs }),
    }).resolve({
      inboxId: inbox.inboxId,
      agentId: agent.agentId,
      installationId: installation.installationId,
      correlationId: inbox.inboxId,
      // L8 step 2: intake sessions are split by input epoch.
      sessionScopeId: `intake:${inbox.inboxId}:fe${inputEpoch ?? "unknown"}`,
      workspaceId: installation.workspaceId,
      instructionRevision: agent.revision,
      modelId: this.options.paths === undefined ? agent.modelId : resolveAgentRuntimeModel(this.options.paths, agent, agent.modelId),
      message: inbox.event.text,
      currentTime: now,
      codingWorkspace: agentWorkspaceAvailable
        ? { available: true, displayName: "Agent 默认工作目录" }
        : {
          available: codingWorkspace !== null && codingWorkspace.enabled,
          displayName: codingWorkspace?.displayName ?? "未绑定编程空间",
        },
      repositories: repositories.map(item => ({
        codingWorkspaceId: item.codingWorkspaceId,
        displayName: item.workspace.displayName,
        accessMode: item.accessMode,
        isDefault: item.isDefault,
      })),
      ...(conversationContext.length === 0 ? {} : { conversationContext }),
      ...(remoteDelegates.length === 0 ? {} : { remoteDelegates }),
      ...(input.attachments === undefined || input.attachments.length === 0
        ? {}
        : { attachments: input.attachments }),
    }, {
      codingExecutionMode: this.options.executionMode ?? "background",
      inboxAttemptNumber: Math.max(1, inbox.attemptCount),
      maxInboxAttempts: this.briefBudget.maxInboxAttempts ?? 3,
      sourceForgetEpoch: inputEpoch,
    });
    // L8 step 3: a recorded (or replayed) decision keeps its own frozen epoch.
    const decisionEpoch = record.state === "recorded" ? record.sourceForgetEpoch : inputEpoch;
    if (record.state === "failed") {
      return { kind: "assistant" };
    }
    const decision = record.decision;
    if (decision.status === "clarification_required") {
      return { kind: "clarification", message: decision.question, sourceForgetEpoch: decisionEpoch };
    }
    if (decision.route === "sync_answer") {
      return { kind: "assistant" };
    }
    if (decision.route === "remote_delegate") {
      const delegateAgent = this.registry.getAgent(decision.delegateAgentId);
      const probe = this.delegateProbe;
      const delegate: CodingTaskDelegate | null =
        delegateAgent === null ||
        !delegateAgent.enabled ||
        delegateAgent.kind !== "qca" ||
        !featureEnabled("qca") ||
        probe === undefined
          ? null
          : await pinRemoteDelegate({ probe, agent: delegateAgent }).catch(() => null);
      if (delegate === null) {
        // A hallucinated, disabled, or unreachable delegate must never fail the
        // request, so this deliberately does not do what the unavailable coding
        // workspace below does and refuse. The fallback is not the route this
        // decision names: remote_delegate maps to async_coding
        // (intake-model.ts:267), whereas {kind:"assistant"} is the sync_answer
        // shape. The facade answers inline rather than delegating.
        return { kind: "assistant" };
      }
      if (
        inbox.event.conversationKind !== "group" &&
        inbox.event.conversationKind !== "direct"
      ) {
        throw new Error("coding task source conversation is unsupported");
      }
      const acknowledgement = renderCodingTaskAcknowledgement(
        decision.brief,
        inbox.event.conversationKind,
        delegate,
      );
      const task = this.codingTasks.admitDelegated({
        installation,
        inbox,
        agent,
        delegate,
        sourceForgetEpoch: decisionEpoch,
        brief: decision.brief,
        acknowledgement,
        admittedAt: now,
      });
      const schedule = this.registry.getCodingTaskSchedule(task.taskId);
      if (schedule === null) {
        throw new Error("delegated coding task has no schedule");
      }
      return {
        kind: "coding",
        task,
        schedule,
        ownership: "background_queued",
        message: acknowledgement,
        sourceForgetEpoch: decisionEpoch,
      };
    }
    // Every local (Runtime or Aerie) coding task is admitted below; remote delegates returned above run
    // on another machine. Multi-user mode never runs model-controlled commands under the admin account.
    if (this.options.localExecutionDisabled === true) {
      return { kind: "refusal", message: LOCAL_EXECUTION_DISABLED_NOTICE, sourceForgetEpoch: decisionEpoch };
    }
    // No bound repository, but the Agent owns working directories: the
    // conversation run itself carries that (write-capable) scope, so the
    // request is answered inline instead of being refused or queued as a
    // repository task.
    if (agentWorkspaceAvailable) {
      return { kind: "assistant" };
    }
    if (decision.schemaVersion === "voxloom.intake-decision.v3") {
      const selected = decision.repositories;
      if (selected.some(item => !repositories.some(binding =>
        binding.codingWorkspaceId === item.codingWorkspaceId &&
        (item.accessMode === "read_only" || binding.accessMode === "controlled_write")
      ))) return { kind: "refusal", message: "所选仓库未授权或不允许修改，请检查会话的仓库绑定。", sourceForgetEpoch: decisionEpoch };
      codingWorkspace = repositories.find(item => item.codingWorkspaceId === decision.defaultRepositoryId)?.workspace ?? null;
    } else if (repositories.length > 1) {
      return { kind: "clarification", message: "这个会话绑定了多个仓库。请说明本次任务涉及哪些仓库：" + repositories.map(item => item.workspace.displayName).join("、") + "。", sourceForgetEpoch: decisionEpoch };
    }
    if (codingWorkspace === null || !codingWorkspace.enabled) {
      return { kind: "refusal", message: CODING_WORKSPACE_UNAVAILABLE, sourceForgetEpoch: decisionEpoch };
    }
    const requiresWrite = decision.requiresWrite &&
      hasExplicitWriteAuthorization(inbox.event.text);
    if (
      inbox.event.conversationKind !== "group" &&
      inbox.event.conversationKind !== "direct"
    ) {
      throw new Error("coding task source conversation is unsupported");
    }
    const acknowledgement = renderCodingTaskAcknowledgement(
      decision.brief,
      inbox.event.conversationKind,
    );
    const taskAgent = agent;
    const references = this.codingTasks.referenceResultsForMessage(
      installation,
      inbox.event.text,
      decisionEpoch,
    );
    const referenceResultIds = references.resultIds;
    let admitted = this.codingTasks.admitForIntake({
      installation,
      inbox,
      agent: taskAgent,
      codingWorkspace,
      sourceForgetEpoch: decisionEpoch,
      brief: decision.brief,
      backgroundAcknowledgement: acknowledgement,
      ...(this.options.executionMode === undefined ? {} : { executionMode: this.options.executionMode }),
      workerId: this.worker.workerId,
      leaseMs: this.worker.leaseMs,
      requiresWrite,
      ...(decision.schemaVersion === "voxloom.intake-decision.v3" ? {
        repositories: decision.repositories.map(item => ({
          ...item,
          accessMode: requiresWrite ? item.accessMode : "read_only" as const,
        })),
        defaultRepositoryId: decision.defaultRepositoryId,
      } : repositories[0]?.accessMode === "read_only" ? {
        repositories: [{ codingWorkspaceId: codingWorkspace.codingWorkspaceId, accessMode: "read_only" as const }],
        defaultRepositoryId: codingWorkspace.codingWorkspaceId,
      } : {}),
      ...((decision.schemaVersion === "voxloom.intake-decision.v2" || decision.schemaVersion === "voxloom.intake-decision.v3") &&
        decision.needsRepository !== undefined
        ? { needsRepository: decision.needsRepository }
        : {}),
      ...(referenceResultIds.length === 0 ? {} : { referenceResultIds }),
      admittedAt: now,
    });
    let message = this.options.executionMode === "foreground"
      ? renderCodingTaskForegroundPreamble(decision.brief)
      : acknowledgement;
    if (admitted.disposition === "foreground_deferred") {
      message = renderCodingTaskDeferredAcknowledgement(
        decision.brief,
        inbox.event.conversationKind,
      );
      const task = this.codingTasks.deferForegroundToBackground({
        installation,
        taskId: admitted.task.taskId,
        owner: this.worker.workerId,
        acknowledgement: message,
        now,
      });
      admitted = { ...admitted, task };
    }
    return {
      kind: "coding",
      task: admitted.task,
      schedule: admitted.schedule,
      ownership: admitted.disposition === "existing"
        ? admitted.schedule.leaseOwner === this.worker.workerId &&
            admitted.schedule.leaseUntil !== null &&
            admitted.schedule.leaseUntil >= now
          ? "foreground_owned"
          : admitted.schedule.leaseOwner === null ||
              admitted.schedule.leaseUntil === null ||
              admitted.schedule.leaseUntil < now
          ? "foreground_deferred"
          : "foreign_owned"
        : admitted.disposition,
      message: references.staleDropped ? `${message}\n\n${STALE_REFERENCE_NOTE}` : message,
      sourceForgetEpoch: decisionEpoch,
    };
  }
}
