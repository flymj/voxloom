export type Schedule =
  | { kind: "once"; timezone: string; at: string }
  | { kind: "interval"; timezone: string; everySeconds: number; startAt?: string }
  | { kind: "daily"; timezone: string; time: string }
  | { kind: "weekly"; timezone: string; time: string; daysOfWeek: number[] };
export type Delivery = { kind: "none" } | { kind: "conversation"; installationId: string } | { kind: "robot"; robotId: string };
export interface Routine {
  routineId: string; displayName: string; agentId: string; message: string; revision: number;
  status: string; enabled: boolean; schedule: Schedule; scheduleLabel: string; nextRunAt: number | null;
  delivery: Delivery; workspaceWrite?: boolean; owner: { kind: string; installationId?: string; senderId?: string; senderDisplayName?: string };
}
export interface Target { targetId: string; kind: "conversation" | "robot"; displayName: string; installationId?: string; robotId?: string }
export interface Draft { displayName: string; agentId: string; message: string; targetId: string; schedule: Schedule; workspaceWrite: boolean }
export interface Preview { schedule: Schedule; description: string; nextRunAt: number | null }
export interface JobSummary { jobId: string; status: string; scheduledFor: number; startedAt: number | null; completedAt: number | null; errorText: string; errorTextTruncated: boolean; deliveryStatus: string; deliveryAnnouncementId: string }
export function targetId(delivery: Delivery): string { return delivery.kind === "none" ? "" : delivery.kind === "robot" ? "robot:" + delivery.robotId : "installation:" + delivery.installationId; }
export function draftOf(routine: Routine | null): Draft { return routine ? { displayName: routine.displayName, agentId: routine.agentId, message: routine.message, targetId: targetId(routine.delivery), schedule: structuredClone(routine.schedule), workspaceWrite: routine.workspaceWrite === true } : { displayName: "", agentId: "", message: "", targetId: "", schedule: { kind: "daily", time: "09:30", timezone: "Asia/Shanghai" }, workspaceWrite: false }; }
export function sameSchedule(a: Schedule, b: Schedule) { return JSON.stringify(a) === JSON.stringify(b); }
export function routineStatus(value: string) { return ({ active: "已启用", paused: "已暂停", finished: "已结束", deleted: "已删除（历史保留）" } as Record<string, string>)[value] || "状态未知 · " + value; }
export function routinePayload(draft: Draft, original: Routine | null, targets: Target[], preview: Preview | null): Record<string, unknown> {
  if (!draft.displayName.trim() || draft.displayName.trim().length > 120 || !draft.agentId || !draft.message.trim() || draft.message.trim().length > 4000) throw new Error("请填写任务名称、Agent 和不超过 4000 字的执行要求。");
  const target = targets.find(t => t.targetId === draft.targetId);
  const retainNone = original?.delivery.kind === "none" && original.agentId === draft.agentId && !draft.targetId;
  if (!target && !retainNone) throw new Error("请选择该 Agent 当前可用的投递目标。");
  const result: Record<string, unknown> = original ? { expectedRevision: original.revision } : {};
  for (const key of ["displayName", "agentId", "message"] as const) { const value = draft[key].trim(); if (!original || value !== original[key]) result[key] = value; }
  if (target && (!original || target.targetId !== targetId(original.delivery))) {
    if (target.kind === "robot" && target.robotId) result.delivery = { kind: "robot", robotId: target.robotId };
    else if (target.kind === "conversation" && target.installationId) result.delivery = { kind: "conversation", installationId: target.installationId };
    else throw new Error("目标身份不完整，请重新读取。");
  }
  if (draft.workspaceWrite !== (original?.workspaceWrite === true)) result.workspaceWrite = draft.workspaceWrite;
  if (!original || !sameSchedule(draft.schedule, original.schedule)) {
    if (!preview || !Number.isSafeInteger(preview.nextRunAt) || preview.nextRunAt === null || preview.nextRunAt < 0) throw new Error("请先预览有效的未来执行时间。");
    result.schedule = preview.schedule; result.expectedNextRunAt = preview.nextRunAt;
  }
  return result;
}
