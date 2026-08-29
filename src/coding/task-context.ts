import type { WorkspaceStore } from "../workspaces/workspace-store.ts";
import type { CodingTaskRecord } from "./task-model.ts";

export function retainCodingTaskContext(
  store: WorkspaceStore,
  task: CodingTaskRecord,
  phase: "accepted" | "attention" | "terminal",
  recordedAt: number,
): boolean {
  const retryGeneration = store.listCodingTaskEvents(task.taskId)
    .filter((event) => event.eventType === "operator.retry").length;
  const suffix = phase === "accepted"
    ? phase
    : `attempt:${retryGeneration}:${phase === "attention" ? `attention:${task.status}` : phase}`;
  const summary = task.publicProjection.summary.trim() || "（没有公开请求摘要）";
  const intention = task.publicProjection.intention.trim() || summary;
  const text = [
    `编程任务 ${task.taskId}`,
    `阶段: ${phase}`,
    `状态: ${task.status}`,
    `用户请求摘要: ${summary}`,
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
