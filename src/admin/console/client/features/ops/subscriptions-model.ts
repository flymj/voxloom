// Browser-free contract for robot progress subscriptions: the owner-facing wording,
// the wire shape and its parsers. The panel in subscriptions.ts imports these; the
// server test program imports them directly, so nothing here may touch DOM types.
import { bool, envelope, list, number, record, text } from "./model.ts";

/** Lifecycle transitions a subscription may publish. The labels are owner-facing
 * wording, not raw enum values: the push is a progress channel, not a debug dump. */
export const SUBSCRIPTION_TRANSITIONS = ["running", "waiting", "cancelling", "completed", "failed", "cancelled", "unknown_outcome"] as const;
export type SubscriptionTransition = (typeof SUBSCRIPTION_TRANSITIONS)[number];
export const TRANSITION_LABELS: Record<SubscriptionTransition, string> = {
  running: "开始执行", waiting: "等待操作", cancelling: "请求取消",
  completed: "执行完成", failed: "执行失败", cancelled: "已确认取消", unknown_outcome: "结果未知",
};
export const DEFAULT_TRANSITIONS: readonly SubscriptionTransition[] = [...SUBSCRIPTION_TRANSITIONS];
export const DEFAULT_RATE = 10;
export const DEFAULT_COALESCE = 5_000;

export interface Subscription {
  subscriptionId: string; boardId: string; installationId: string; agentId: string;
  taskScope: string | null; robotId: string; enabled: boolean;
  eventFilter: { transitions: SubscriptionTransition[]; includeProgress: boolean };
  rateCapPerMinute: number; coalesceWindowMs: number; revision: number;
  createdAt: number; updatedAt: number;
}
export interface RobotOption { robotId: string; displayName: string; enabled: boolean }
export interface SubscriptionTaskOption { taskId: string; prompt: string; status: string }

function parseTransition(value: unknown): SubscriptionTransition {
  const transition = text(value);
  if (!(SUBSCRIPTION_TRANSITIONS as readonly string[]).includes(transition)) throw new Error("数据契约异常：未知推送事件");
  return transition as SubscriptionTransition;
}
/** The board collection unions every binding's subscriptions, so only the board is
 * asserted here; the panel filters to the selected agent before rendering. */
export function parseSubscription(value: unknown, boardId: string): Subscription {
  const v = record(value), filter = record(v.eventFilter);
  if (text(v.boardId) !== boardId) throw new Error("订阅作用域不一致");
  const transitions = list(filter.transitions, parseTransition, 7);
  // The write contract enforces at least one transition; an empty set is drift, not
  // a benign row, and is refused so the projection never invents a silent subscription.
  if (transitions.length < 1) throw new Error("数据契约异常：推送事件为空");
  return {
    subscriptionId: text(v.subscriptionId), boardId, installationId: text(v.installationId), agentId: text(v.agentId),
    taskScope: v.taskScope === null ? null : text(v.taskScope), robotId: text(v.robotId), enabled: bool(v.enabled),
    eventFilter: { transitions, includeProgress: bool(filter.includeProgress) },
    rateCapPerMinute: number(v.rateCapPerMinute, 1), coalesceWindowMs: number(v.coalesceWindowMs, 0),
    revision: number(v.revision, 1), createdAt: number(v.createdAt), updatedAt: number(v.updatedAt),
  };
}
export function parseRobotOption(value: unknown): RobotOption {
  const v = record(value);
  return { robotId: text(v.robotId), displayName: text(v.displayName), enabled: bool(v.enabled) };
}
/** Validate the board subscription collection envelope and project every row. */
export function parseSubscriptionPage(value: unknown, boardId: string): Subscription[] {
  return list(envelope(value).subscriptions, item => parseSubscription(item, boardId), 1000);
}
