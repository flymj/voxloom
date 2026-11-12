import { button, el, note, tableScroll } from "../../ui/dom.ts";

/** What GET /api/auth/v1/agents/:id/record returns (server twin: src/accounts/personal-tools/agent-record.ts). */
export interface AgentRecordSummary { windowDays: number; handled: number; completed: number; failed: number; medianSeconds: number | null; lastActiveAt: string | null }
export interface AgentRecentCall { callId: string; at: number; state: string; durationSeconds: number | null; callerAgentName: string | null; taskId: string | null }
export interface AgentRecordView { record: AgentRecordSummary | null; recent: AgentRecentCall[] }

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const count = (value: unknown): number => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0);
const orNull = (value: unknown): number | null => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null);

export function parseAgentRecord(payload: unknown): AgentRecordView {
  if (!object(payload) || !Array.isArray(payload.recent)) throw new Error("agent_record_invalid");
  const record = object(payload.record) ? { windowDays: count(payload.record.windowDays), handled: count(payload.record.handled), completed: count(payload.record.completed), failed: count(payload.record.failed),
    medianSeconds: orNull(payload.record.medianSeconds), lastActiveAt: typeof payload.record.lastActiveAt === "string" ? payload.record.lastActiveAt : null } : null;
  const recent = payload.recent.flatMap((row): AgentRecentCall[] => object(row) && typeof row.callId === "string" && typeof row.state === "string"
    ? [{ callId: row.callId, at: count(row.at), state: row.state, durationSeconds: orNull(row.durationSeconds),
      callerAgentName: typeof row.callerAgentName === "string" ? row.callerAgentName : null, taskId: typeof row.taskId === "string" ? row.taskId : null }] : []);
  return { record, recent };
}

const STATE_LABELS: Record<string, string> = { submitted: "已提交", running: "进行中", input_required: "等待补充", auth_required: "等待授权", completed: "已完成", failed: "失败", cancelled: "已取消", unknown: "未知" };
export const callStateLabel = (state: string): string => STATE_LABELS[state] ?? "未知";

export function formatDuration(seconds: number | null): string {
  if (seconds === null) return "—";
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes} 分钟` : `${Math.round(seconds / 360) / 10} 小时`;
}

/** Read-only 协作记录 section body: the aggregate and the newest delegated calls. Rows a viewer cannot open carry no link. */
export function renderAgentRecord(view: AgentRecordView, openTask: (taskId: string) => void): HTMLElement {
  const box = el("div", "va-record");
  const record = view.record;
  box.append(el("p", "", record === null ? "近 30 天没有被其他 Agent 委派并结束的任务。"
    : `近 ${record.windowDays} 天被委派 ${record.handled} 次，完成 ${record.completed}，失败 ${record.failed}，完成任务的中位耗时 ${formatDuration(record.medianSeconds)}`
      + (record.lastActiveAt === null ? "。" : `，最近一次结束于 ${new Date(record.lastActiveAt).toLocaleString("zh-CN")}。`)));
  box.append(note("只统计其他 Agent 通过 agent_call 委派给它的任务；已取消和未送达的不计入。无记录不代表表现差。"));
  if (view.recent.length === 0) { box.append(note("还没有被委派过的任务。")); return box; }
  const table = el("table", "agents-table fluid"), head = el("tr");
  for (const label of ["时间", "委派方", "状态", "耗时", ""]) head.append(el("th", "", label));
  table.append(head);
  for (const call of view.recent) {
    const row = el("tr");
    row.append(el("td", "", new Date(call.at).toLocaleString("zh-CN")), el("td", "", call.callerAgentName ?? (call.taskId === null ? "其他账号" : "未知 Agent")), el("td", "", callStateLabel(call.state)), el("td", "", formatDuration(call.durationSeconds)));
    const cell = el("td");
    const taskId = call.taskId;
    if (taskId !== null) cell.append(button("查看协作", () => openTask(taskId), "button small text"));
    row.append(cell); table.append(row);
  }
  box.append(tableScroll(table));
  return box;
}
