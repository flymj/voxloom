import { el, note } from "../../ui/dom.ts";
import { statusBadge } from "../../ui/badges.ts";
import { integer, oneOf, record, text } from "../personal-account/metadata.ts";

export const SCHEDULES_MAX = 20;
export type ScheduleDeliveryOutcome = "pending" | "delivered" | "silent" | "suppressed" | "deferred" | `merged:${number}` | `fallback:${string}`;
export type ScheduleDestination = { kind: "task_page" } | { kind: "conversation"; provider: "dingtalk"; conversationKind: "direct" | "group"; conversationId: string; consentAt: number };
export interface ScheduleItem {
  id: string; summary: string; ownerAccountId: string; agentId: string; agentName: string | null; message: string; enabled: boolean; revision: number; nextRunAt: string | null; destination: ScheduleDestination; lastDeliveryOutcome: ScheduleDeliveryOutcome;
}
export interface ScheduleRun { scheduledFor: string; outcome: "pending" | "created" | "skipped"; reason: string | null; deliveryOutcome: ScheduleDeliveryOutcome }
const iso = (value: unknown): string => { const v = text(value, 40); if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/.test(v) || Number.isNaN(Date.parse(v))) throw new Error("Invalid schedule"); return v; };
const id = (value: unknown): string => { const v = text(value); if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v)) throw new Error("Invalid schedule"); return v; };

function deliveryOutcome(value: unknown): ScheduleDeliveryOutcome {
  const v = text(value);
  if (v !== "pending" && v !== "delivered" && v !== "silent" && v !== "suppressed" && v !== "deferred" && !/^merged:[0-9]{1,16}$/.test(v) && !/^fallback:[a-z0-9_]+(?::[a-z0-9_]+)*$/.test(v)) throw new Error("Invalid schedule");
  return v as ScheduleDeliveryOutcome;
}
function destination(value: unknown): ScheduleDestination {
  const row = record(value);
  if (row.kind === "task_page") return { kind: "task_page" };
  const conversationId = text(row.conversationId, 9);
  if (!/^…[^\u0000-\u001f\u007f-\u009f]{1,4}$/u.test(conversationId)) throw new Error("Invalid schedule");
  return { kind: oneOf(row.kind, ["conversation"] as const), provider: oneOf(row.provider, ["dingtalk"] as const),
    conversationKind: oneOf(row.conversationKind, ["direct", "group"] as const), conversationId, consentAt: integer(row.consentAt) };
}
/** Strict read of GET /personal-schedules. A malformed answer is an error, never a guess. */
function scheduleItem(raw: unknown, full = false): ScheduleItem {
  const row = record(raw), agent = record(row.agent);
  if (typeof row.enabled !== "boolean") throw new Error("Invalid schedule");
  let message: string;
  if (full) {
    if (typeof row.message !== "string" || !row.message.trim() || !row.message.isWellFormed() || row.message.length > 8192 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(row.message)) throw new Error("Invalid schedule");
    message = row.message;
  } else message = text(row.message, 120);
  return { id: id(row.scheduleId), summary: text(row.summary, 400), agentId: text(agent.agentId), ownerAccountId: text(agent.ownerAccountId), agentName: agent.name === null ? null : text(agent.name, 120), message,
    enabled: row.enabled, revision: integer(row.revision, 1), nextRunAt: row.nextRunAt === null ? null : iso(row.nextRunAt), destination: destination(row.destination), lastDeliveryOutcome: deliveryOutcome(row.lastDeliveryOutcome) };
}
export function scheduleList(value: unknown): ScheduleItem[] {
  const rows = record(value).schedules;
  if (!Array.isArray(rows) || rows.length > SCHEDULES_MAX) throw new Error("Invalid schedule");
  const items = rows.map(raw => scheduleItem(raw));
  if (new Set(items.map(item => item.id)).size !== items.length) throw new Error("Invalid schedule");
  return items;
}
/** Detail is independent of the list's one-line, 120-character preview. */
export function scheduleRecord(value: unknown, expectedId: string): ScheduleItem {
  const item = scheduleItem(value, true);
  if (item.id !== expectedId) throw new Error("Invalid schedule");
  return item;
}
export function scheduleRuns(value: unknown): ScheduleRun[] {
  const rows = record(value).runs;
  if (!Array.isArray(rows) || rows.length > 50) throw new Error("Invalid schedule");
  return rows.map(raw => { const row = record(raw); return { scheduledFor: iso(row.scheduledFor), outcome: oneOf(row.outcome, ["pending", "created", "skipped"] as const), reason: row.reason === null ? null : text(row.reason, 64), deliveryOutcome: deliveryOutcome(row.deliveryOutcome) }; });
}

/** "约 3 小时后" for a future instant; "即将运行" when it is due or past. */
export function untilText(at: string, now = Date.now()): string {
  const seconds = Math.floor((Date.parse(at) - now) / 1000);
  if (!(seconds >= 60)) return "即将运行";
  if (seconds < 3600) return "约 " + Math.floor(seconds / 60) + " 分钟后";
  if (seconds < 86400) return "约 " + Math.floor(seconds / 3600) + " 小时后";
  return "约 " + Math.floor(seconds / 86400) + " 天后";
}
/** The instant exactly as the schedule's own timezone writes it: "10-07 09:00（+08:00）". */
export function wallText(at: string): string { return at.slice(5, 10) + " " + at.slice(11, 16) + "（" + at.slice(19) + "）"; }
const reasons: Record<string, string> = {
  agent_unavailable: "助手不可用", model_unavailable: "模型不可用", user_disabled: "账号已停用", admission_failed: "未能创建任务",
  schedule_changed: "计划已变更", missed_while_down: "服务中断期间错过",
  installation_inactive: "会话绑定已停用", installation_changed: "会话绑定已变化", connection_disabled: "钉钉连接已停用",
  connection_changed: "钉钉连接已变化", recipient_unbound: "钉钉身份已解绑", not_shared_identity_owner: "已不是当前群共享身份所有者",
  private_result: "结果含私人资源", send_uncertain: "上次发送结果不确定",
};
export function destinationText(value: ScheduleDestination): string {
  return value.kind === "task_page" ? "任务页" : (value.conversationKind === "direct" ? "钉钉私聊" : "钉钉群") + " " + value.conversationId;
}
export function deliveryText(outcome: ScheduleDeliveryOutcome): string {
  if (outcome === "delivered") return "已投递";
  if (outcome === "pending") return "等待投递";
  if (outcome === "silent") return "无需通知，未发送";
  if (outcome === "suppressed") return "与上次已告知内容相同，未重复发送";
  if (outcome === "deferred") return "已推迟，稍后发送";
  if (outcome.startsWith("merged:")) return "已合并到另一条消息发送";
  const [, category, detail] = outcome.split(":");
  const reason = category === "binding_invalid" ? "绑定已失效：" + (reasons[detail ?? ""] ?? "会话绑定不可用")
    : category === "send_rejected" ? "发送被拒绝" + (detail && reasons[detail] ? "：" + reasons[detail] : "")
    : reasons[category ?? ""] ?? "其他原因";
  return "已回退任务页：" + reason + "（不重试）";
}
export function runText(run: ScheduleRun): string {
  const state = run.outcome === "created" ? "已创建任务" : run.outcome === "pending" ? "处理中" : "已跳过" + (run.reason ? "：" + (reasons[run.reason] ?? "其他原因") : "");
  return wallText(run.scheduledFor) + " " + state + " · " + deliveryText(run.deliveryOutcome);
}

/** 状态 chip of a schedule row. */
export const scheduleStatus = (item: ScheduleItem): HTMLSpanElement => statusBadge(item.enabled ? "ok" : "neutral", item.enabled ? "运行中" : "已暂停");
/** 下次运行 cell: relative time first, the schedule's own wall clock in the tooltip. */
export function nextRunCell(item: ScheduleItem, now = Date.now()): HTMLElement {
  const cell = el("span", "", item.enabled && item.nextRunAt ? untilText(item.nextRunAt, now) : "—");
  if (item.enabled && item.nextRunAt) cell.title = wallText(item.nextRunAt);
  return cell;
}
/** 计划 cell: the schedule summary with the request it sends underneath. */
export function planCell(item: ScheduleItem): HTMLElement {
  const box = el("div", "vt-plan");
  box.append(el("strong", "", item.summary), el("span", "muted", item.message), el("span", "muted", "结果去向：" + destinationText(item.destination)));
  if (item.destination.kind === "conversation") box.append(el("span", "muted", "授权时间：" + new Date(item.destination.consentAt).toISOString()));
  box.append(el("span", "muted", "最近投递：" + deliveryText(item.lastDeliveryOutcome)));
  return box;
}
/** Detail pane of one schedule: its plan, next run and the last runs. `runs` null = still loading. */
export function scheduleDetail(item: ScheduleItem, runs: readonly ScheduleRun[] | null, now = Date.now()): HTMLElement {
  const box = el("div", "vt-schedule-detail"), head = el("div", "vt-schedule-head");
  head.append(el("h2", "", item.summary), scheduleStatus(item));
  const prompt = el("section", "vt-schedule-prompt-section");
  prompt.append(el("h3", "", "完整提示词"), el("pre", "vt-schedule-prompt", item.message));
  box.append(head, note(item.agentName ?? "助手"), prompt);
  box.append(note(item.enabled && item.nextRunAt ? "下次运行：" + untilText(item.nextRunAt, now) + "，" + wallText(item.nextRunAt) : "下次运行：—"));
  box.append(note("结果去向：" + destinationText(item.destination)));
  if (item.destination.kind === "conversation") {
    box.append(note("授权时间：" + new Date(item.destination.consentAt).toISOString()));
    if (item.destination.conversationKind === "group") box.append(note("仅当前群共享身份所有者可管理群投递。"));
    box.append(note("绑定失效、发送被拒绝或群结果含私人资源时回退任务页，不重试。暂停或删除会阻止排队及发送中的后续投递。"));
  }
  box.append(note("最近投递：" + deliveryText(item.lastDeliveryOutcome)));
  box.append(el("h3", "", "最近运行"));
  if (runs === null) box.append(note("正在读取运行记录…"));
  else if (!runs.length) box.append(note("还没有运行记录。"));
  else for (const run of runs.slice(0, 5)) box.append(note(runText(run)));
  return box;
}
