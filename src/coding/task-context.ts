import type { WorkspaceStore } from "../workspaces/workspace-store.ts";
import type { CodingTaskRecord } from "./task-model.ts";

export function retainCodingTaskContext(
  store: WorkspaceStore,
  task: CodingTaskRecord,
  phase: "accepted" | "attention" | "terminal",
  recordedAt: number,
): boolean {
  const retryGeneration = store.listCodingTaskEvents(task.taskId)
    .filter((event) =>
      event.eventType === "operator.retry" ||
      event.eventType === "operator.activation_resend"
    ).length;
  const suffix = phase === "accepted"
    ? phase
    : [
        `attempt:${retryGeneration}`,
        phase === "attention" ? `attention:${task.status}` : phase,
        `projection:${task.publicProjectionDigest || task.revision}`,
      ].join(":");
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
    `可恢复: ${task.status === "waiting" || task.status === "partial" ? "是" : "否"}`,
    `集成状态: ${task.integrationState}`,
  ].join("\n");
  return store.retainAssistantContextOnce({
    retentionKey: `coding-task:${task.taskId}:${suffix}`,
    runtimeRunId: `coding-context:${task.taskId}:${suffix}`,
    actorId: task.agentId,
    actorDisplayName: task.agentSnapshot.displayName,
    text,
    recordedAt,
  });
}
