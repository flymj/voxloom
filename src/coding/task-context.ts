import type { WorkspaceStore } from "../workspaces/workspace-store.ts";
import type {
  CodingTaskAttempt,
  CodingTaskResult,
  LogicalCodingTask,
} from "./task-attempt-model.ts";
import type { CodingTaskRecord } from "./task-model.ts";

/**
 * The identity a completed task's result is retained under. A delegated answer
 * came from the delegate, so the conversation history attributes it there,
 * while the facade keeps the acknowledgement and the terminal context because
 * it still owns the channel the reply arrives on.
 *
 * This decides attribution, not ordering: the terminal and result contexts share
 * a recordedAt, so listRecentCodingContexts tie-breaks them on a random
 * message_id.
 *
 * Neither branch reads executorKind or executorIdentity. Those are technical
 * identifiers — the literal "runtime", or an Aerie data-directory identity hash
 * — and neither is fit to show a user.
 */
export function codingTaskResultActor(task: CodingTaskRecord): {
  actorId: string;
  actorDisplayName: string;
} {
  return task.delegate === null
    ? {
        actorId: task.agentId,
        actorDisplayName: task.agentSnapshot.displayName,
      }
    : {
        actorId: task.delegate.agentId,
        actorDisplayName: task.delegate.displayName,
      };
}

export function retainCodingTaskResultContext(input: {
  store: WorkspaceStore;
  task: LogicalCodingTask;
  attempt: CodingTaskAttempt;
  result: CodingTaskResult;
  actorId: string;
  actorDisplayName: string;
  recordedAt: number;
}): boolean {
  if (
    input.attempt.taskId !== input.task.taskId ||
    input.result.attemptId !== input.attempt.attemptId ||
    input.attempt.resultId !== input.result.resultId
  ) {
    throw new Error("coding task result context identity mismatch");
  }
  const lines = [
    `编程任务 ${input.task.taskId}`,
    `Attempt: ${input.attempt.attemptNumber}`,
    "状态: completed",
    `质量: ${input.result.quality}`,
    `执行结果摘要: ${input.result.summary}`,
    ...(input.result.facts.length === 0
      ? []
      : [`已确认事实: ${input.result.facts.join("；")}`]),
    ...(input.result.gaps.length === 0
      ? []
      : [`已知缺口: ${input.result.gaps.join("；")}`]),
    ...(input.result.artifacts.length === 0
      ? []
      : [`交付物: ${input.result.artifacts.map((item) => item.label).join("；")}`]),
  ];
  return input.store.retainAssistantContextOnce({
    retentionKey: `coding-result:${input.result.resultId}`,
    runtimeRunId: `coding-result-context:${input.result.resultId}`,
    actorId: input.actorId,
    actorDisplayName: input.actorDisplayName,
    text: lines.join("\n"),
    recordedAt: input.recordedAt,
    // L8: result projections inherit the logical task's frozen epoch.
    sourceForgetEpoch: input.store.getCodingTaskSourceForgetEpoch(input.task.taskId),
  });
}

export function retainCodingTaskContext(
  store: WorkspaceStore,
  task: CodingTaskRecord,
  phase: "accepted" | "attention" | "terminal",
  recordedAt: number,
): boolean {
  const eventSourced = store.domainEvents().readAggregate("coding_task", task.taskId)
    .some((event) => event.eventType === "CodingTaskAdmitted");
  if (eventSourced && phase === "terminal" && task.status === "completed") return false;
  const logical = store.getLogicalCodingTask(task.taskId);
  const attemptId = logical?.latestAttemptId ?? `${task.taskId}:attempt:1`;
  const retryGeneration = store.listCodingTaskEvents(task.taskId)
    .filter((event) =>
      event.eventType === "operator.retry" ||
      event.eventType === "operator.activation_resend"
    ).length;
  const legacySuffix = phase === "accepted"
    ? phase
    : [
        `attempt:${retryGeneration}`,
        phase === "attention" ? `attention:${task.status}` : phase,
        `projection:${task.publicProjectionDigest || task.revision}`,
      ].join(":");
  const retentionKey = eventSourced
    ? phase === "accepted"
      ? `coding-ack:${attemptId}`
      : `coding-terminal:${attemptId}`
    : `coding-task:${task.taskId}:${legacySuffix}`;
  const summaryLabel = phase === "accepted" ? "用户请求摘要" : "执行结果摘要";
  const summary = task.publicProjection.summary.trim() ||
    (phase === "accepted" ? "（没有公开请求摘要）" : "（没有公开执行结果）");
  const intention = task.publicProjection.intention.trim() || summary;
  const text = [
    `编程任务 ${task.taskId}`,
    `阶段: ${phase}`,
    `状态: ${task.status}`,
    `${summaryLabel}: ${summary}`,
    `已理解意图: ${intention}`,
    `可恢复: ${task.status === "waiting" ? "是" : "否"}`,
    `集成状态: ${task.integrationState}`,
  ].join("\n");
  return store.retainAssistantContextOnce({
    retentionKey,
    runtimeRunId: `coding-context:${retentionKey}`,
    actorId: task.agentId,
    actorDisplayName: task.agentSnapshot.displayName,
    text,
    recordedAt,
    sourceForgetEpoch: store.getCodingTaskSourceForgetEpoch(task.taskId),
  });
}
