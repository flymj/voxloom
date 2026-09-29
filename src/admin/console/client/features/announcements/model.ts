export interface AnnouncementCandidate {
  kind?: "conversation" | "robot"; targetId: string; displayName: string;
  installationId?: string; provider?: string; connectionId?: string; conversationId?: string;
  conversationKind?: "group" | "direct"; senderId?: string; bindingId?: string; robotId?: string;
}
export interface AnnouncementTarget extends AnnouncementCandidate {
  ordinal: number; status: string; attemptCount: number; leaseOwner?: string | null; leaseUntil?: number | null;
  availableAt?: number; providerMessageId: string; lastError: string; deliveredAt?: number | null; memoryRetained?: boolean; updatedAt?: number;
}
export interface Announcement {
  announcementId: string; agentId: string; agentRevision: number; agentDisplayName: string;
  prompt: string; body: string; status: string; revision: number; targetCount: number; deliveredCount: number; failedCount: number;
  createdAt: number; confirmedAt: number | null; updatedAt: number; origin: "operator" | "agent_request";
  title: string; links: Array<{ title: string; url: string }>;
  request: { installationId: string; senderId: string; displayName: string; sourceKind: string; sourceId: string; sourceRunId: string; intentAnchor: string; confirmCode: string; expiresAt: number | null } | null;
  targets: AnnouncementTarget[];
}
export function destination(target: AnnouncementCandidate): string {
  if (target.kind === "robot" && target.robotId) return "robot:" + target.robotId;
  if (target.kind !== "robot" && target.installationId) return "installation:" + target.installationId;
  throw new Error("目标缺少持久身份，请重新读取目标。");
}
export function deliveryUnknown(target: Pick<AnnouncementTarget, "kind" | "status" | "lastError">): boolean {
  return target.kind === "robot" && target.status === "dead_letter" && target.lastError.startsWith("outcome_unknown");
}
export { safeDiagnostic } from "../../core/redact.ts";
export function announcementStatus(value: string): string {
  if (value === "unknown" || value === "outcome_unknown") return "结果未知，可能已送达。请先核对群消息；不会自动重试，重试可能重复发送。 · " + value;
  const labels: Record<string, string> = { draft: "草稿（未发送）", queued: "排队中（未确认送达）", delivering: "投递中", completed: "投递完成", partial: "部分投递", failed: "失败", expired: "已过期", cancelled: "已取消", pending: "等待投递", processing: "处理中", retry: "等待重试", delivered: "已送达", dead_letter: "投递失败", none: "不投递（旧任务）" };
  return labels[value] ? labels[value] + " · " + value : "状态未知，请核对记录 · " + (value || "unknown");
}
export function editable(item: Announcement): boolean { return item.origin === "operator" && item.status === "draft"; }
