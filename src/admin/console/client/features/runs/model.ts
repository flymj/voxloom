// Browser DTOs mirror AdminService.listTasks/taskDetail; metadata stays lossless.
export interface TaskSummary {
  taskId: string; status: string; revision: number; attemptCount: number;
  requestDigest: string; integrationState: string; notificationState: string;
  admittedAt: number; startedAt: number | null; completedAt: number | null; updatedAt: number;
}
export interface TaskDetail {
  task: TaskSummary & { installationId: string; actorId: string; actorDisplayName: string; request: string; resultText: string; errorText: string; [key: string]: unknown };
  logicalTask: { latestAttemptId: string; [key: string]: unknown } | null;
  attempts: Array<{ attempt: { attemptId: string; revision: number; status: string; [key: string]: unknown }; authority: unknown; result: unknown; runs: unknown[]; deliveries: unknown[]; waitingPrompt?: unknown }>;
  schedule: unknown; runs: unknown[]; events: unknown[]; notification: unknown; messageEffects: unknown[];
  incidentTimeline: { execution?: { lifecycle?: string; quality?: string | null }; delivery?: { acceptance?: string | null; terminal?: string | null }; projection?: { divergent?: boolean; lag?: number; [key: string]: unknown }; events?: unknown[]; telemetry?: unknown };
}
export const taskStates = ["queued", "running", "cancelling", "completed", "failed", "cancelled"] as const;
export function taskState(value: string | null | undefined): string {
  const labels: Record<string, string> = { queued: "排队中", running: "执行中", cancelling: "取消中", completed: "执行完成", failed: "失败", cancelled: "已取消", waiting_user: "等待用户", delivered: "已送达", pending: "等待投递", delivering: "投递中", retry: "等待重试", dead_letter: "投递失败" };
  return labels[value ?? ""] ? `${labels[value!]} · ${value}` : `未知 · ${value || "尚无记录"}`;
}
export function attemptAction(detail: TaskDetail) {
  const latest = detail.logicalTask?.latestAttemptId;
  const attempt = latest ? detail.attempts.find(item => item.attempt.attemptId === latest)?.attempt : detail.attempts.at(-1)?.attempt;
  if (!attempt || !Number.isSafeInteger(attempt.revision) || attempt.revision < 1 || !Number.isSafeInteger(detail.task.revision) || detail.task.revision < 1) return null;
  return { expectedRevision: detail.task.revision, expectedAttemptId: attempt.attemptId, expectedAttemptRevision: attempt.revision };
}
