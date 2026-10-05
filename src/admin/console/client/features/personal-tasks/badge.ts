/** Pure status vocabulary: no DOM and no imports, so servers' type checks and tests can use it. */
export const taskStates = ["waiting_for_account", "waiting_for_approval", "waiting_for_input", "queued", "running", "completed", "failed", "cancelled", "unknown", "unavailable"] as const;
export type TaskState = typeof taskStates[number];
export type TaskAttention = "reply" | "confirm" | "account" | null;
export type BadgeTone = "" | "wait" | "good";
export interface TaskBadge { readonly label: string; readonly tone: BadgeTone }

const byState: Record<TaskState, TaskBadge> = {
  waiting_for_account: { label: "待授权", tone: "wait" },
  waiting_for_approval: { label: "待确认", tone: "wait" },
  waiting_for_input: { label: "待回复", tone: "wait" },
  queued: { label: "进行中", tone: "" },
  running: { label: "进行中", tone: "" },
  completed: { label: "已完成", tone: "good" },
  failed: { label: "已停止", tone: "" },
  cancelled: { label: "已停止", tone: "" },
  unknown: { label: "状态未知", tone: "" },
  unavailable: { label: "暂不可用", tone: "" },
};
const byAttention: Record<Exclude<TaskAttention, null>, TaskBadge> = {
  reply: { label: "待回复", tone: "wait" },
  confirm: { label: "待确认", tone: "wait" },
  account: { label: "待授权", tone: "wait" },
};
/** The one status to badge mapping (09 vocabulary). The server's `attention` wins whenever it is set. */
export function taskBadge(task: { readonly state: TaskState; readonly attention: TaskAttention }): TaskBadge {
  return task.attention ? byAttention[task.attention] : byState[task.state];
}
/** Coarse Chinese relative time ("5 分钟前"); a future or invalid timestamp reads as "刚刚". */
export function relativeTime(timestamp: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (!Number.isFinite(seconds) || seconds < 60) return "刚刚";
  if (seconds < 3600) return Math.floor(seconds / 60) + " 分钟前";
  if (seconds < 86400) return Math.floor(seconds / 3600) + " 小时前";
  if (seconds < 86400 * 30) return Math.floor(seconds / 86400) + " 天前";
  return new Date(timestamp).toISOString().slice(0, 10);
}
